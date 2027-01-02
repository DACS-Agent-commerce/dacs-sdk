import "../wire/private/revision.js";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { durableRfqLifecycleRecordViolation } from "../../src/negotiate/durableRfqLifecycle.js";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import * as canonicalSnapshot from "../../src/canonical/snapshot.js";
import {
  rfqLifecyclePacketId,
  createDurableRfqLifecycleClient,
  createFsDurableRfqLifecycleStore,
  createInMemoryDurableRfqLifecycleStore,
  durableRfqLifecycleTransitionViolation,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
  type SavedProof,
} from "../../src/negotiate/index.js";
import { agreedTalk, answer, packetOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOTHING_HAPPENED, NOW, buyer, channelSigner, proposal, seller } from "../support/negotiationTalk.js";

const LIMIT = 900_000;
const LAST_READ = 30_000;
const HOUR = 3_600_000;

const numbers = async (side: Side) => (await side.record()).transcript.map(({ sequence }) => sequence);

const hashOf = (packet: ReturnType<typeof packetOf>) => {
  const unsigned = JSON.parse(Buffer.from(packet.message, "base64url").toString("utf8"));
  delete unsigned.signature;
  return sha256Hex(canonicalize(unsigned));
};

function repack(packet: ReturnType<typeof packetOf>) {
  const { packetId, ...body } = packet;
  body.message = Buffer.from(" " + Buffer.from(packet.message, "base64url").toString()).toString("base64url");
  const otherId = rfqLifecyclePacketId(body);
  expect(otherId).not.toBe(packetId);
  return { ...body, packetId: otherId };
}

async function acceptedAtFive() {
  const opened = await talk();
  await opened.offered();
  await opened.countered();
  const side = opened.seller;
  const { channelId } = await side.record();
  const accept = packetOf(channelId, buyer, "accept", 5, { acceptedSequence: 2, repliesTo: 2 });
  expect(await answer(side.client.receive(accept))).toBe("ready");
  return { side, channelId, opened };
}

test("ignored turns raise only the processed and allocation maxima on restore", async () => {
  const { side, channelId, opened } = await acceptedAtFive();
  const before = await side.record();
  expect(before.processedMessages).toEqual([]);
  const nine = packetOf(channelId, buyer, "offer", 9, { body: { extra: true } });
  opened.clock(NOW + 7);
  expect(await answer(side.client.receive(nine))).toBe("ready");
  const saved = await side.record();
  expect(saved).toEqual({
    ...before, updatedAt: NOW + 7, revision: before.revision + 1,
    inboxPacketIds: [...before.inboxPacketIds, nine.packetId],
    processedMessages: [{ sequence: 9, messageHash: hashOf(nine) }],
  });
  const restart = createDurableRfqLifecycleClient(side.options);
  expect(await answer(restart.receive(nine))).toBe("duplicate");
  expect(await answer(restart.receive(repack(nine)))).toBe("duplicate");
  expect(await answer(restart.receive(packetOf(channelId, buyer, "reject", 9, {})))).toBe("number_conflict");
  expect(await answer(restart.receive(packetOf(channelId, buyer, "abort", 8, {})))).toBe("order_conflict");
  expect(await side.record()).toEqual(saved);
  expect(await answer(restart.sendAbort(JOB_ID))).toBe("ready");
  expect(await side.record()).toMatchObject({
    session: { status: "aborted", lastSequence: 109, turnCount: 2 }, numberGiven: 109,
    processedMessages: saved.processedMessages,
  });
});

test("only lower ignored turns precede a pending stop on restore", async () => {
  const { side, channelId, opened } = await acceptedAtFive();
  opened.fates.seller.push("answer lost");
  await side.client.sendAbort(JOB_ID);
  const pending = await side.record();
  expect(pending.outbox.at(-1)?.state).toBe("indeterminate");
  expect(pending.numberGiven).toBe(105);
  const restart = createDurableRfqLifecycleClient(side.options);
  const reject = (sequence: number) => packetOf(channelId, buyer, "reject", sequence, {});
  const lower = reject(104);
  expect(await answer(restart.receive(lower))).toBe("ready");
  const saved = await side.record();
  expect(saved.session).toEqual(pending.session);
  expect(saved.processedMessages).toEqual([{ sequence: 104, messageHash: hashOf(lower) }]);
  expect(await answer(restart.receive(reject(105)))).toBe("number_conflict");
  expect((await restart.receive(reject(106))).status).toBe("indeterminate");
  expect(await side.record()).toEqual(saved);
  expect(await answer(restart.resumeOutbox(JOB_ID))).toBe("ready");
  const ended = await side.record();
  expect(ended).toMatchObject({
    session: { status: "aborted", lastSequence: 105, turnCount: 2 },
    outbox: [{ state: "acknowledged" }, { state: "acknowledged" }],
    processedMessages: saved.processedMessages,
  });
  expect(await answer(restart.receive(reject(106)))).toBe("talk_ended");
  expect(await side.record()).toEqual(ended);
});

test.each(["aborted", "timed-out"])("ignored repeats stay duplicates in a restored %s talk", async (ending) => {
  const { side, channelId, opened } = await acceptedAtFive();
  const ignored = packetOf(channelId, buyer, "reject", 9, {});
  expect(await answer(side.client.receive(ignored))).toBe("ready");
  if (ending === "aborted") {
    expect(await answer(side.client.receive(packetOf(channelId, buyer, "abort", 10, {})))).toBe("ready");
  } else {
    opened.clock(NOW + LIMIT + 1);
  }
  expect(await status(side)).toBe(ending);
  const ended = await side.record();
  expect(ended.session.lastSequence).toBe(ending === "aborted" ? 10 : 5);
  expect(ended.processedMessages).toEqual([{ sequence: 9, messageHash: hashOf(ignored) }]);
  const restart = createDurableRfqLifecycleClient(side.options);
  expect(await answer(restart.receive(ignored))).toBe("duplicate");
  expect(await answer(restart.receive(repack(ignored)))).toBe("duplicate");
  expect(await side.record()).toEqual(ended);
});

test("replay binds the price, actor, signed packets and exact ignored history", async () => {
  const { side, channelId } = await acceptedAtFive();
  const before = await side.record();
  const { processedMessages, ...incomplete } = before;
  expect(processedMessages).toEqual([]);
  expect(durableRfqLifecycleRecordViolation(incomplete)).toBeTruthy();
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect((await store.create(before)).status).toBe("created");
  const restored = createDurableRfqLifecycleClient({ ...side.options, store });
  const six = packetOf(channelId, buyer, "reject", 6, {});
  const nine = packetOf(channelId, buyer, "offer", 9, { amount: "8" });
  await side.client.receive(six);
  const mid = await side.record();
  expect(durableRfqLifecycleTransitionViolation(incomplete, mid)).toBeTruthy();
  expect(durableRfqLifecycleTransitionViolation(before, mid)).toBeNull();
  expect(await restored.receive(six)).toEqual({ status: "ready", record: mid });
  await side.client.receive(nine);
  const full = await side.record();
  const [first, second] = full.processedMessages;
  expect(durableRfqLifecycleRecordViolation(full)).toBeNull();
  for (const processedMessages of [
    null, {}, [], [first], [second, first], [first, first], [first, { ...second, sequence: 6 }],
    [first, { ...second, sequence: Number.MAX_SAFE_INTEGER + 1 }], [{ ...first, sequence: 5 }, second],
    [{ ...first, sequence: 1.5 }, second], [first, { ...second, messageHash: "x" }],
    [first, { ...second, messageHash: first!.messageHash }], [first, { ...second, extra: true }],
  ]) expect(durableRfqLifecycleRecordViolation({ ...full, processedMessages })).toBeTruthy();
  const changed = { ...full, processedMessages: [{ ...first, sequence: 7 }, second] };
  expect(durableRfqLifecycleRecordViolation(changed)).toBeNull();
  expect(durableRfqLifecycleTransitionViolation(mid, changed)).toBeTruthy();
  expect(durableRfqLifecycleTransitionViolation(mid, { ...full, processedMessages: [
    { ...first, messageHash: "a".repeat(64) }, second,
  ] })).toBeTruthy();
  const badPrice = structuredClone(full);
  badPrice.session.standingProposal!.price.amount = "8";
  badPrice.session.agreed!.amount = "8";
  expect(durableRfqLifecycleRecordViolation(badPrice)).toBeTruthy();
  const noProof = structuredClone(full);
  noProof.outbox[0]!.state = "indeterminate";
  expect(durableRfqLifecycleRecordViolation(noProof)).toBeTruthy();
  const stale = packetOf(channelId, buyer, "accept", 5, { acceptedSequence: 1 });
  const forged = structuredClone(full);
  const messageHash = hashOf(stale);
  forged.transcript[2] = { sequence: 5, message: stale.message, messageHash };
  forged.session.lastMessageHash = messageHash;
  forged.session.agreed!.messageHash = messageHash;
  forged.inboxPacketIds[1] = stale.packetId;
  expect(durableRfqLifecycleRecordViolation(forged)).toBeTruthy();
  const wrongSender = packetOf(channelId, seller, "offer", 1, { amount: "8" });
  const entry = { sequence: 1, message: wrongSender.message, messageHash: hashOf(wrongSender) };
  expect(durableRfqLifecycleRecordViolation({ ...full, transcript: [entry, ...full.transcript.slice(1)] })).toBeTruthy();
  const swapped = [...full.inboxPacketIds].reverse();
  expect(durableRfqLifecycleRecordViolation({ ...full, inboxPacketIds: swapped })).toBeTruthy();
  const corrupt = { ...full, processedMessages: [second!, first!] };
  const restart = createDurableRfqLifecycleClient({
    ...side.options, store: { ...side.options.store, load: () => ({ status: "ok", record: corrupt }) },
  });
  expect((await restart.getStatus(JOB_ID)).status).toBe("corrupt");
});

test("pending answers have distinct numbers from applied and ignored inputs on restore", async () => {
  const { side, channelId } = await acceptedAtFive();
  expect(await answer(side.client.receive(packetOf(channelId, buyer, "reject", 9, {})))).toBe("ready");
  const saved = await side.record();
  const check = (numberGiven: number, state: "pending" | "indeterminate") => {
    const packet = packetOf(channelId, seller, "counter", numberGiven, { repliesTo: 1, amount: "9" });
    const entry = { packet, state, attempts: state === "pending" ? 0 : 1, queuedAt: NOW, updatedAt: NOW };
    return durableRfqLifecycleRecordViolation({ ...saved, numberGiven, outbox: [...saved.outbox, entry] });
  };
  expect([check(5, "pending"), check(9, "indeterminate")]).toEqual([expect.any(String), expect.any(String)]);
});

test.each(["reject", "counter"])("a %s confirms the pending acceptance and is saved as ignored", async (type) => {
  const { buyer: ours, offered, countered, fates } = await talk();
  await offered();
  await countered();
  fates.buyer.push("answer lost");
  await ours.client.sendAccept(JOB_ID);
  const pending = await ours.record();
  expect(pending.outbox.at(-1)?.state).toBe("indeterminate");
  const reply = packetOf(pending.channelId, seller, type, 4, { repliesTo: 3, amount: "8" });
  expect((await ours.client.receive(reply)).status).toBe("indeterminate");
  const confirmed = await ours.record();
  expect(confirmed).toMatchObject({
    revision: pending.revision + 1,
    session: { status: "accepted", lastSequence: 3, turnCount: 2 },
    transcript: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }],
    outbox: [{ state: "acknowledged" }, { state: "acknowledged" }],
    inboxPacketIds: pending.inboxPacketIds,
    processedMessages: [],
  });
  const restart = createDurableRfqLifecycleClient(ours.options);
  expect(await answer(restart.receive(reply))).toBe("ready");
  const saved = await ours.record();
  expect(saved).toMatchObject({
    revision: confirmed.revision + 1,
    session: confirmed.session,
    transcript: confirmed.transcript,
    outbox: confirmed.outbox,
    inboxPacketIds: [...pending.inboxPacketIds, reply.packetId],
    processedMessages: [{ sequence: 4, messageHash: hashOf(reply) }],
  });
  expect(await answer(restart.receive(reply))).toBe("duplicate");
  expect(await ours.record()).toEqual(saved);
});

test("abort numbers are checked against applied and ignored turns after one contribution", async () => {
  const { buyer: ours } = await agreedTalk();
  await start(ours);
  const { channelId, agreement } = await ours.record();
  expect(agreement?.contributions).toHaveLength(1);
  expect(agreement?.finalized).toBeUndefined();
  const nine = packetOf(channelId, seller, "reject", 9, {});
  expect(await answer(ours.client.receive(nine))).toBe("ready");
  const saved = await ours.record();
  const abort = (sequence: number) => answer(ours.client.receive(packetOf(channelId, seller, "abort", sequence, {})));
  // A peer abort cannot cancel a signed buyer proposal; numbers are still checked first.
  expect([await abort(2), await abort(4), await abort(9)]).toEqual([
    "number_conflict", "order_conflict", "number_conflict",
  ]);
  expect(await ours.client.receive(packetOf(channelId, seller, "abort", 10, {}))).toMatchObject({
    status: "rejected", code: "negotiation.talk_accepted",
  });
  const ended = await ours.record();
  expect(ended.failure).toBeUndefined();
  expect(ended).toEqual(saved);
});

test("a contribution permits ordered ignored input and a saved final preserves the record", async () => {
  const { buyer: ours, seller: theirs } = await agreedTalk();
  await start(ours);
  const signed = await ours.record();
  expect(signed.agreement?.contributions).toHaveLength(1);
  const collision = packetOf(signed.channelId, seller, "counter", 2, { amount: "8" });
  expect(await answer(ours.client.receive(collision))).toBe("number_conflict");
  expect(await ours.record()).toEqual(signed);
  const offer = packetOf(signed.channelId, seller, "offer", 9, { amount: "9" });
  expect(await answer(ours.client.receive(offer))).toBe("ready");
  expect((await ours.record()).processedMessages).toEqual([{ sequence: 9, messageHash: hashOf(offer) }]);
  await theirs.deliver();
  const held = (await theirs.record()).outbox.find(({ packet }) => packet.kind === "agreement-contribution");
  expect(held).toMatchObject({ state: "pending", attempts: 0 });
  await ours.client.receive(held!.packet);
  for (const side of [ours, theirs]) {
    const saved = await side.record();
    expect(saved.agreement?.finalized).toBeDefined();
    const peer = side === ours ? seller : buyer;
    const stop = packetOf(saved.channelId, peer, "abort", 10, {});
    expect(await answer(side.client.receive(stop))).toBe("talk_accepted");
    await side.client.receive(packetOf(saved.channelId, peer, "counter", 11, { amount: "9" }));
    expect(await side.record()).toEqual(saved);
    expect(saved).not.toHaveProperty("closedAt");
  }
});

describe("the time limit", () => {
  test("ends a talk without any message, on each side by its own clock", async () => {
    const { buyer: ours, seller: theirs, offered, clock } = await talk();
    await offered();
    clock(NOW + LIMIT);
    expect([await status(ours), await status(theirs)]).toEqual(["open", "open"]);
    clock(NOW + LIMIT + 1);
    expect(await status(theirs)).toBe("timed-out");
    // The buyer waits for an answer and gives its last read 30 seconds.
    expect(await status(ours)).toBe("open");
    clock(NOW + LIMIT + LAST_READ + 1);
    expect(await status(ours)).toBe("timed-out");
    const { session, failure, transcript } = await ours.record();
    expect(session.terminalReason).toBe(`No answer in time. ${NOTHING_HAPPENED}`);
    expect(failure).toMatchObject({ class: "timeout", recordedAt: NOW + LIMIT + LAST_READ + 1 });
    expect(transcript).toHaveLength(1);
  });

  test("an answer that the buyer finds in its last read is on time, and a later one is not", async () => {
    for (const [wait, expected] of [[LAST_READ, "ready"], [LAST_READ + 1, "turn_late"]] as const) {
      const { buyer: ours, seller: theirs, offered, clock } = await talk();
      await offered();
      await theirs.client.sendCounter(JOB_ID, proposal("9"));
      clock(NOW + LIMIT + wait);
      expect(await answer(ours.deliver())).toBe(expected);
    }
    // The seller's side has no such read.
    const { buyer: ours, seller: theirs, offered, countered, clock } = await talk();
    await offered();
    await countered();
    await ours.client.sendAccept(JOB_ID);
    clock(NOW + LIMIT + 1);
    expect(await answer(theirs.deliver())).toBe("turn_late");
  });

  test("ends an agreed price that nobody follows up", async () => {
    const { buyer: ours, seller: theirs, offered, clock } = await talk();
    await offered();
    await theirs.client.sendAccept(JOB_ID);
    await ours.deliver();
    clock(NOW + LIMIT);
    expect([await status(ours), await status(theirs)]).toEqual(["accepted", "accepted"]);
    clock(NOW + LIMIT + 1);
    expect([await status(ours), await status(theirs)]).toEqual(["timed-out", "timed-out"]);
  });

  test("starts again when a message of this side is first sent, and once more when its receipt is confirmed", async () => {
    const { buyer: ours, seller: theirs, offered, fates, clock } = await talk();
    await offered();
    clock(NOW + LIMIT);
    fates.seller.push("never arrives");
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    clock(NOW + 2 * LIMIT);
    expect(await status(theirs)).toBe("open");
    await theirs.client.resumeOutbox(JOB_ID);
    clock(NOW + 3 * LIMIT);
    expect(await status(theirs)).toBe("open");
    clock(NOW + 3 * LIMIT + 1);
    expect(await status(theirs)).toBe("timed-out");
    expect(await status(ours)).toBe("timed-out");

    const unconfirmed = await talk();
    await unconfirmed.offered();
    unconfirmed.fates.seller.push("never arrives", "never arrives");
    await unconfirmed.seller.client.sendCounter(JOB_ID, proposal("9"));
    unconfirmed.clock(NOW + LIMIT);
    // Sending the same bytes again doesn't make the talk longer.
    await unconfirmed.seller.client.resumeOutbox(JOB_ID);
    unconfirmed.clock(NOW + LIMIT + 1);
    expect(await status(unconfirmed.seller)).toBe("timed-out");
  });

  test.each([
    ["a minute", 60_000, "ready", "open", 1],
    ["901 seconds", 901_000, "turn_late", "timed-out", 0],
  ])("a person who needs %s to sign a counter", async (_name, wait, expected, state, sent) => {
    const { seller: theirs, offered, clock, network } = await talk({ hosted: false });
    await offered();
    theirs.signMessage.mockImplementationOnce((draft) => {
      clock(NOW + wait);
      return channelSigner(seller)(draft);
    });
    expect(await answer(theirs.client.sendCounter(JOB_ID, proposal("9")))).toBe(expected);
    expect(await status(theirs)).toBe(state);
    expect(network.pending(buyer.claim)).toBe(sent);
    expect((await theirs.record()).draft).toBeUndefined();
    expect((await theirs.record()).numberGiven).toBe(2);
  });
});

describe("a clock that is set back", () => {
  test("makes a talk longer by no more than the time it was set back", async () => {
    const { seller: theirs, offered, clock } = await talk();
    clock(NOW + 60_000);
    await offered();
    // From here the clock shows one hour less than the time that has really passed.
    const shows = (passed: number) => clock(NOW + 60_000 + passed - HOUR);
    shows(0);
    expect(await status(theirs)).toBe("open");
    shows(LIMIT + HOUR);
    expect(await status(theirs)).toBe("open");
    shows(LIMIT + HOUR + 1);
    expect(await status(theirs)).toBe("timed-out");
  });

  test("never brings back a late message and never opens an ended talk", async () => {
    const { buyer: ours, seller: theirs, offered, countered, clock, network } = await talk();
    await offered();
    await countered();
    await ours.client.sendAccept(JOB_ID);
    const accept = network.take(seller.claim);
    clock(NOW + LIMIT + 1);
    expect(await answer(theirs.client.receive(accept))).toBe("turn_late");
    for (const back of [NOW + LIMIT, NOW, NOW - HOUR, 0]) {
      clock(back);
      expect(await answer(theirs.client.receive(accept))).toBe("turn_late");
      expect(await answer(theirs.client.sendAccept(JOB_ID))).toBe("turn_late");
      expect(await status(theirs)).toBe("timed-out");
    }
  });

  test("is no error, and the next message carries the last saved time", async () => {
    const { buyer: ours, seller: theirs, offered, countered, clock } = await talk();
    clock(NOW + 60_000);
    await offered();
    clock(NOW + 60_000 - HOUR);
    await countered();
    expect(await answer(ours.client.sendAccept(JOB_ID))).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(theirs.signMessage.mock.calls[0]![0].message.sentAt).toBe(NOW + 60_000);
    expect(await status(theirs)).toBe("accepted");
  });
});

describe("a message of this side", () => {
  test("is saved before it is shown, and saved again before it is sent", async () => {
    let free = Infinity;
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const store: DurableRfqLifecycleStore<NegotiationSignature> = {
      ...base,
      compareAndSwap: (...values) =>
        (free -= 1) < 0 ? { status: "unavailable", reason: "no space left" } : base.compareAndSwap(...values),
    };
    const { buyer: ours, sent } = await talk({ buyer: { store } });
    free = 0;
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("not_saved");
    expect(ours.signMessage).not.toHaveBeenCalled();
    free = 1;
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("not_saved");
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    expect(sent.buyer).toHaveLength(0);
    expect((await ours.record()).draft).toEqual(ours.signMessage.mock.calls[0]![0].message);
    free = Infinity;
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("ready");
    expect(ours.signMessage.mock.calls[1]).toEqual(ours.signMessage.mock.calls[0]);
  });

  test("is shown again as it was, and another message gets another number", async () => {
    const { buyer: ours, at, sent } = await talk();
    const cancel = () => { throw new Error("not now"); };
    ours.signMessage.mockImplementationOnce(cancel).mockImplementationOnce(cancel).mockImplementationOnce(cancel);
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    at.buyer += 5_000;
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    // A new client on the same store is what a restart is.
    await createDurableRfqLifecycleClient(ours.options).resumeOutbox(JOB_ID);
    const [first, again, restarted] = ours.signMessage.mock.calls.map(([draft]) => draft);
    expect(again).toEqual(first);
    expect(restarted).toEqual(first);
    expect(sent.buyer).toHaveLength(0);

    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8.5")))).toBe("ready");
    expect(ours.signMessage.mock.calls[3]![0].message).toMatchObject({ sequence: 2, sentAt: NOW + 5_000 });
    expect(await ours.record()).toMatchObject({ numberGiven: 2, session: { lastSequence: 2, turnCount: 1 } });
  });

  test("that was saved earlier is signed only after the host's rules are asked again", async () => {
    const rules = { most: "9" };
    const asked: unknown[] = [];
    const { buyer: ours, sent } = await talk({ hosted: false });
    ours.signMessage.mockImplementation((draft, { jobId, resumed }) => {
      const { price } = draft.message.body as { price: { amount: string } };
      asked.push([jobId, resumed, price.amount]);
      if (asked.length === 1) throw new Error("the program stops here");
      if (resumed && Number(price.amount) > Number(rules.most)) throw new Error("above the limit");
      return channelSigner(buyer)(draft);
    });
    await ours.client.sendOffer(JOB_ID, proposal("9"));
    const { draft } = await ours.record();
    rules.most = "8";
    const restarted = createDurableRfqLifecycleClient(ours.options);
    expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("rejected: RFQ channel signing failed");
    expect(sent.buyer).toHaveLength(0);
    expect((await ours.record()).draft).toEqual(draft);
    rules.most = "9";
    expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("ready");
    expect(sent.buyer).toHaveLength(1);
    expect(asked).toEqual([[JOB_ID, false, "9"], [JOB_ID, true, "9"], [JOB_ID, true, "9"]]);
  });

  test("is not shown again after the end of its time", async () => {
    const { buyer: ours, clock } = await talk();
    ours.signMessage.mockImplementationOnce(() => { throw new Error("not now"); });
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    clock(NOW + LIMIT + 1);
    expect(await ours.client.resumeOutbox(JOB_ID)).toMatchObject({
      status: "rejected", record: { session: { status: "timed-out" } },
    });
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
  });

  test("uses its turn when its receipt is confirmed, and until then only a stop is signed", async () => {
    const { buyer: ours, fates, sent } = await talk();
    fates.buyer.push("never arrives");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    expect(await ours.record()).toMatchObject({ transcript: [], session: { turnCount: 0 } });
    for (const other of [
      ours.client.sendOffer(JOB_ID, proposal("8.5")),
      ours.client.sendCounter(JOB_ID, proposal("8.5")),
      ours.client.sendAccept(JOB_ID),
      ours.client.sendReject(JOB_ID),
    ]) expect(await answer(other)).toBe("turn_not_yours");
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    expect(await answer(ours.client.resumeOutbox(JOB_ID))).toBe("ready");
    expect(sent.buyer[1]).toBe(sent.buyer[0]);
    expect(await ours.record()).toMatchObject({ transcript: [{ sequence: 1 }], session: { turnCount: 1 } });
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
  });

  test("a locally routed outbox packet requires a message signed by this side", async () => {
    const { buyer: ours, fates } = await talk();
    fates.buyer.push("never arrives");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const record = await ours.record();
    expect(durableRfqLifecycleRecordViolation(record)).toBeNull();
    const { packetId, ...peer } = packetOf(record.channelId, seller, "offer", 1, { amount: "8" });
    const routed = { ...peer, sender: buyer.claim, recipient: seller.claim };
    const packet = { ...routed, packetId: rfqLifecyclePacketId(routed) };
    expect(packet.packetId).not.toBe(packetId);
    const outbox = [{ ...record.outbox[0]!, packet }];
    expect(durableRfqLifecycleRecordViolation({ ...record, outbox })).toBe("outbox routing or state is inconsistent");
  });

  test("a signed counter in the outbox requires the local reply form", async () => {
    const { seller: theirs, offered, fates } = await talk();
    await offered();
    fates.seller.push("never arrives");
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const record = await theirs.record();
    expect(durableRfqLifecycleRecordViolation(record)).toBeNull();
    for (const fields of [{}, { refs: {} }, { repliesTo: 1, extension: true }]) {
      const packet = packetOf(record.channelId, seller, "counter", 2, { amount: "9", ...fields });
      const outbox = [{ ...record.outbox[0]!, packet }];
      expect(durableRfqLifecycleRecordViolation({ ...record, outbox })).toBe("outbox routing or state is inconsistent");
    }
  });

  test.each([
    ["counter", {}], ["counter", { refs: {} }],
    ["reject", {}], ["reject", { refs: {} }],
  ] as const)("an out-of-turn %s with %j leaves the offer unconfirmed", async (type, fields) => {
    const { buyer: ours, fates, sent } = await talk();
    fates.buyer.push("never arrives");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const before = await ours.record();
    expect(before).toMatchObject({ outbox: [{ state: "indeterminate" }], transcript: [], session: { turnCount: 0 } });
    const packet = packetOf(before.channelId, seller, type, 2, { amount: "9", ...fields });
    await expect(ours.client.receive(packet)).resolves.toMatchObject({
      status: "indeterminate",
    });
    expect(await ours.record()).toEqual(before);
    expect(sent.buyer).toHaveLength(1);
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
  });

  test.each([3, 4])("an unnamed counter stays unconfirmed with a limit of %i", async (maxTurns) => {
    const { buyer: ours, seller: theirs, offered, countered, fates } = await talk({ parameters: { maxTurns } });
    await offered();
    await countered();
    fates.buyer.push("never arrives");
    await ours.client.sendCounter(JOB_ID, proposal("8"));
    const before = await ours.record();
    expect(before.outbox.at(-1)?.state).toBe("indeterminate");
    const packet = packetOf(before.channelId, seller, "counter", 4, { amount: "9" });
    expect((await ours.client.receive(packet)).status).toBe("indeterminate");
    expect(await ours.record()).toEqual(before);
    for (const side of [ours, theirs]) {
      expect((await side.record()).session).toMatchObject({ status: "open", turnCount: 2, lastSequence: 2 });
    }
  });

  test("a signed reply proves receipt independently of the counter price", async () => {
    const { buyer: ours, fates } = await talk();
    fates.buyer.push("answer lost");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { channelId } = await ours.record();
    const packet = packetOf(channelId, seller, "counter", 2, { amount: "50", repliesTo: 1 });
    expect(await answer(ours.client.receive(packet))).toBe("ready");
    const record = await ours.record();
    expect(record.outbox[0]?.state).toBe("acknowledged");
    expect(record.transcript.map(entry => entry.sequence)).toEqual([1, 102]);
    expect(record.inboxPacketIds).toEqual([packet.packetId]);
    expect(record.wrongMessage?.packetId).toBe(packet.packetId);
    expect(record.session).toMatchObject({ status: "aborted", turnCount: 2 });
    expect(record.session.agreed).toBeUndefined();
    expect(await answer(ours.client.receive(packet))).toBe("duplicate");
    expect(await ours.record()).toEqual(record);
  });

  test("an answer that names it confirms its receipt", async () => {
    const { buyer: ours, seller: theirs, fates, network } = await talk();
    fates.buyer.push("answer lost");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { channelId } = await ours.record();
    const pending = await ours.record();
    const wrongReply = packetOf(channelId, seller, "counter", 3, { amount: "9", repliesTo: 2 });
    expect((await ours.client.receive(wrongReply)).status).toBe("indeterminate");
    expect((await ours.record()).session.turnCount).toBe(0);

    await theirs.deliver();
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    expect(await answer(ours.deliver())).toBe("ready");
    expect(await ours.record()).toMatchObject({
      session: { turnCount: 2, status: "open", expectedSender: buyer.claim },
      transcript: [{ sequence: 1 }, { sequence: 2 }],
      outbox: [{ state: "acknowledged" }],
    });
    const joint = structuredClone(await ours.record());
    expect(durableRfqLifecycleTransitionViolation(pending, joint)).toBeNull();
    const unrelated = packetOf(channelId, seller, "counter", 2, { amount: "9" });
    const messageHash = hashOf(unrelated);
    joint.transcript[1] = { sequence: 2, message: unrelated.message, messageHash };
    joint.session.lastMessageHash = messageHash;
    joint.inboxPacketIds[0] = unrelated.packetId;
    expect(durableRfqLifecycleRecordViolation(joint)).toBeNull();
    expect(durableRfqLifecycleTransitionViolation(pending, joint)).toBeTruthy();
    expect(await answer(ours.client.sendAccept(JOB_ID))).toBe("ready");
    expect(network.pending(seller.claim)).toBe(1);
  });

  test("that the other side refuses is cleared, uses no turn, and its number stays used", async () => {
    const { buyer: ours, seller: theirs, fates } = await talk({ hosted: false });
    fates.buyer.push("refused");
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("rejected: The transport reported that delivery was refused. Nothing was bought or paid.");
    const refused = await ours.record();
    expect(refused).toMatchObject({ numberGiven: 1, transcript: [], session: { status: "open", turnCount: 0 } });
    expect(refused.failure).toBeUndefined();
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await numbers(ours)).toEqual([2]);
    expect(await numbers(theirs)).toEqual([2]);
  });

  test("reserves its number before signing even when the buyer sends a conflicting turn", async () => {
    const { seller: theirs, offered } = await talk();
    await offered();
    theirs.signMessage.mockImplementationOnce(() => { throw new Error("not signed"); });
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const saved = await theirs.record();
    expect(saved.draft).toMatchObject({ type: "counter", sequence: 2 });
    const collision = packetOf(saved.channelId, buyer, "counter", 2, { amount: "8" });
    expect(await answer(theirs.client.receive(collision))).toBe("number_conflict");
    expect(await theirs.record()).toEqual(saved);
  });

  test("is not sent when the other side ends the talk while a person signs", async () => {
    const { buyer: ours, seller: theirs, offered, sent } = await talk({ hosted: false });
    await offered();
    theirs.signMessage.mockImplementationOnce(async (draft) => {
      await ours.client.sendAbort(JOB_ID);
      await theirs.deliver();
      return channelSigner(seller)(draft);
    });
    expect(await answer(theirs.client.sendCounter(JOB_ID, proposal("9")))).toBe("talk_ended");
    expect(sent.seller).toHaveLength(0);
    expect((await theirs.record()).draft).toBeUndefined();
    expect((await theirs.record()).numberGiven).toBe(2);
    expect(await status(theirs)).toBe("aborted");
  });

  test("that is signed twice at the same time is sent once", async () => {
    const { buyer: ours, sent } = await talk({ hosted: false });
    ours.signMessage.mockImplementationOnce(() => { throw new Error("not now"); });
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const twice = await Promise.all([
      ours.client.sendOffer(JOB_ID, proposal("8")),
      ours.client.resumeOutbox(JOB_ID),
    ]);
    expect(ours.signMessage).toHaveBeenCalledTimes(3);
    expect(twice.map((result) => result.status).sort()).toEqual(["conflict", "ready"]);
    expect(sent.buyer).toHaveLength(1);
    expect(await numbers(ours)).toEqual([1]);
  });

  test("the file store refuses a rolled-back offer at the history check and keeps the saved offer", async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), "dacs-rfq-rollback-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const store = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir, role: "buyer", integrityKey: randomBytes(32),
    });
    const { buyer: ours, offered } = await talk({ buyer: { store } });
    await offered();
    const saved = await ours.record();
    expect(saved.outbox[0]).toMatchObject({ state: "acknowledged", attempts: 1 });
    const rollback = {
      ...saved, revision: saved.revision + 1, updatedAt: saved.updatedAt + 1,
      outbox: [{ ...saved.outbox[0]!, state: "pending" as const, attempts: 0 }],
    };
    await expect(store.compareAndSwap("buyer", JOB_ID, saved.revision, rollback)).resolves.toEqual({
      status: "corrupt", reason: "RFQ history does not match the checkpoint",
    });
    expect(await ours.record()).toEqual(saved);
  });

  test("is refused by the store when it was not saved unsigned, or when its number was used before", async () => {
    const { buyer: ours } = await talk();
    ours.signMessage.mockImplementationOnce(() => { throw new Error("not now"); });
    const opened = await ours.record();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const drafted = await ours.record();
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { outbox } = await ours.record();
    const change = (
      prior: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>,
      patch: Partial<DurableRfqLifecycleRecord<NegotiationSignature>>,
    ) => {
      const next = { ...structuredClone(prior), ...patch, revision: prior.revision + 1 };
      if (patch.outbox !== undefined) delete next.draft;
      return durableRfqLifecycleTransitionViolation(prior, next);
    };
    const pending = [{ ...outbox[0]!, state: "pending" as const, attempts: 0 }];
    expect(change(drafted, { outbox: pending })).toBeNull();
    expect(change(opened, { numberGiven: 1, outbox: pending })).toBe("a message was signed before it was saved");
    const dearer = { ...drafted.draft!, body: { rfqBodyVersion: "1" as const, price: { amount: "8.5", currency: "DEM" as const } } };
    expect(change(drafted, { draft: dearer as typeof drafted.draft & object }))
      .toBe("a number of this side was given out twice");
  });
});

describe("a stop", () => {
  test("that crosses a counter ends the talk on both sides, and the counter stays in the record", async () => {
    const { buyer: ours, seller: theirs, offered, fates } = await talk();
    await offered();
    fates.buyer.push("answer lost");
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    await ours.client.sendAbort(JOB_ID);
    expect(await answer(ours.deliver())).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await answer(ours.client.resumeOutbox(JOB_ID))).toBe("ready");
    expect([await status(ours), await status(theirs)]).toEqual(["aborted", "aborted"]);
    expect([await numbers(ours), await numbers(theirs)]).toEqual([[1, 2, 101], [1, 2, 101]]);
    expect(ours.signMessage).toHaveBeenCalledTimes(2);
  });

  test("with the number of a message that waits for its receipt is refused", async () => {
    const { seller: theirs, offered, fates } = await talk();
    await offered();
    fates.seller.push("never arrives");
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const { channelId } = await theirs.record();
    expect(await answer(theirs.client.receive(packetOf(channelId, buyer, "abort", 2, {})))).toBe("number_conflict");
    const stop = packetOf(channelId, buyer, "abort", 102, {});
    expect((await theirs.client.receive(stop)).status).toBe("indeterminate");
    expect(await numbers(theirs)).toEqual([1]);
    expect(await answer(theirs.client.resumeOutbox(JOB_ID))).toBe("ready");
    expect(await answer(theirs.client.receive(stop))).toBe("ready");
    expect(await status(theirs)).toBe("aborted");
  });

  test("goes out over a message without a receipt, and nothing after it counts", async () => {
    const { buyer: ours, seller: theirs, fates, sent } = await talk();
    fates.buyer.push("answer lost", "never arrives", "never arrives");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    await ours.client.sendAbort(JOB_ID, "withdrawn");
    // A second request sends the same stop again.
    await ours.client.sendAbort(JOB_ID, "unspecified");
    expect(ours.signMessage).toHaveBeenCalledTimes(2);
    expect(sent.buyer[2]).toBe(sent.buyer[1]);
    const { channelId } = await ours.record();
    const afterStop = packetOf(channelId, seller, "counter", 500, { amount: "9", repliesTo: 1 });
    expect((await ours.client.receive(afterStop)).status).toBe("indeterminate");
    expect(await numbers(ours)).toEqual([1]);
    await ours.client.resumeOutbox(JOB_ID);
    expect(await status(ours)).toBe("aborted");
    expect(await numbers(ours)).toEqual([1, 101]);
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect(await numbers(theirs)).toEqual([1, 101]);
  });

  test("from both sides at the same time ends the talk on both sides", async () => {
    const { buyer: ours, seller: theirs, offered, fates } = await talk();
    await offered();
    fates.buyer.push("answer lost");
    fates.seller.push("answer lost");
    await ours.client.sendAbort(JOB_ID);
    await theirs.client.sendAbort(JOB_ID);
    for (const side of [ours, theirs]) {
      expect(await side.deliver()).toMatchObject({ status: "rejected", code: "negotiation.number_conflict" });
      const saved = await side.record();
      expect(saved.session.status).toBe("aborted");
      expect(saved.transcript.map((entry) => entry.sequence)).toEqual([1, 101]);
      expect(saved.outbox.at(-1)?.state).toBe("indeterminate");
      expect(await reopen(side).resumeOutbox(JOB_ID)).toEqual({ status: "ready", record: saved });
    }
    expect((await ours.record()).transcript.at(-1)).not.toEqual((await theirs.record()).transcript.at(-1));
  });

  test("without a number left is not sent, and the talk ends by its time", async () => {
    const { buyer: ours, offered, clock, sent } = await talk();
    await offered();
    const { channelId } = await ours.record();
    const last = packetOf(channelId, seller, "counter", Number.MAX_SAFE_INTEGER, { amount: "9", repliesTo: 1 });
    expect(await answer(ours.client.receive(last))).toBe("ready");
    const result = await ours.client.sendAbort(JOB_ID);
    expect(result).toMatchObject({
      status: "rejected",
      sentence: "There is no number left for your message, so it wasn't sent. " +
        `The negotiation ends when its time is over. ${NOTHING_HAPPENED}`,
      reason: "RFQ message has no number left",
    });
    expect(result).not.toHaveProperty("code");
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    expect(sent.buyer).toHaveLength(1);
    clock(NOW + LIMIT + 1);
    expect(await status(ours)).toBe("timed-out");
  });
});

test("an ended talk sends nothing more after a restart", async () => {
  const { buyer: ours, seller: theirs, fates, sent } = await talk({ buyer: { ...hooks(), firstSubmitted: () => null } });
  fates.buyer.push("never arrives");
  await ours.client.sendOffer(JOB_ID, proposal("8"));
  await theirs.client.sendAbort(JOB_ID);
  await ours.deliver();
  const restarted = createDurableRfqLifecycleClient({ ...ours.options, signChannelMessage: vi.fn() });
  expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("ready");
  expect(sent.buyer).toHaveLength(1);
  expect((await ours.record()).outbox[0]?.state).toBe("rejected");
  expect(await status(ours)).toBe("aborted");
});

describe("packet size on receipt", () => {
  test("refuses a megabyte, nested fields and an oversized total before copying", async () => {
    const { seller: theirs } = await talk();
    const { channelId } = await theirs.record();
    const packet = packetOf(channelId, buyer, "offer", 1, { amount: "8" });
    const large = "a".repeat(1_048_576);
    const copy = vi.spyOn(canonicalSnapshot, "snapshotCanonicalJsonRead");
    try {
      for (const fields of [
        { message: large }, { jobId: large }, { sender: large }, { packetId: large },
        { kind: "agreement-proposal", plan: { draft: { terms: large } } },
        { kind: "agreement-contribution", sellerContribution: { signature: { value: large } } },
        { extra: Array(9).fill("a".repeat(8192)) },
        { extra: "€".repeat(6000) },
      ]) {
        const result = await theirs.client.receive({ ...packet, ...fields });
        expect(copy).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          status: "rejected", code: "negotiation.message_too_large",
          sentence: "The other side sent a message that is too long. It was ignored.",
        });
      }
    } finally {
      copy.mockRestore();
    }
  });

  test("applies the 4096 byte limit to the decoded message", async () => {
    const { seller: theirs } = await talk();
    const { channelId } = await theirs.record();
    const { packetId, ...packet } = packetOf(channelId, buyer, "offer", 1, { amount: "8" });
    expect(rfqLifecyclePacketId(packet)).toBe(packetId);
    for (const [size, code] of [[4096, "message_not_json"], [4097, "message_too_large"]] as const) {
      const body = { ...packet, message: Buffer.alloc(size, 0xff).toString("base64url") };
      expect(await answer(theirs.client.receive({ ...body, packetId: rfqLifecyclePacketId(body) }))).toBe(code);
    }
  });
});

const receipt = (verifiedAt: number) => ({ disposition: "acknowledged" as const, verifiedAt });
const parameters = { timeoutSec: 300, maxTurns: 4 };
type Evidence = Required<Pick<Side["options"], "numberFloor" | "firstSubmitted" | "firstArrival" | "mayConfirmReply">>;
const hooks = (): Evidence => ({
  numberFloor: () => 0,
  firstSubmitted: () => NOW,
  firstArrival: () => NOW,
  mayConfirmReply: () => true,
});
const reopen = (side: Side) => createDurableRfqLifecycleClient(side.options);

async function pendingOffer(options: Evidence = hooks()) {
  const opened = await talk({ parameters, buyer: options });
  const side = opened.buyer;
  opened.fates.buyer.push("never arrives");
  expect((await side.client.sendOffer(JOB_ID, proposal("8"))).status).toBe("indeterminate");
  const pending = await side.record();
  const id = pending.outbox[0]!.packet.packetId;
  const reply = packetOf(pending.channelId, seller, "counter", 2, { repliesTo: 1, amount: "9" });
  return { ...opened, side, pending, id, reply };
}

test.each(["receipt", "reply"])("a first passing %s credits only its submitted packet at the inclusive cutoff", async (kind) => {
  for (const finish of [301_000, 301_999, 302_000, 302_001]) {
    let submitted: number | null = null;
    let firstPass = "";
    const { side, pending, clock, sent, id, reply } = await pendingOffer({
      ...hooks(), firstSubmitted: () => submitted, mayConfirmReply: (hash) => hash === firstPass,
    });
    const timely = finish <= 302_000;
    expect((await side.client.applySavedProof!(JOB_ID, id, receipt(NOW))).status).toBe("rejected");
    submitted = NOW + 2_000;
    for (const retry of [100_000, 200_000]) {
      clock(NOW + retry);
      expect(await status(side)).toBe("open");
    }
    firstPass = timely ? hashOf(reply) : "";
    clock(NOW + 303_000);
    const proof: SavedProof<NegotiationSignature> = kind === "reply" ? reply : receipt(NOW + finish);
    const restarted = reopen(side);
    const apply = () => restarted.applySavedProof!(JOB_ID, id, proof);
    const result = await apply();
    expect(result.status).toBe(timely ? "ready" : "rejected");
    const loaded = await restarted.getStatus(JOB_ID);
    expect(loaded).toMatchObject({ status: "ok", record: {
      numberGiven: 1, inboxPacketIds: [], session: { status: timely ? "open" : "timed-out", turnCount: timely ? 1 : 0 },
    } });
    if (timely) {
      expect((await side.record()).session.awaitingSince).toBe(NOW + 303_000);
      expect((await apply()).record).toEqual(result.record);
      expect(durableRfqLifecycleTransitionViolation(pending, (await side.record()))).toBeNull();
      clock(NOW + 633_001);
      expect(await answer(restarted.receive(reply))).toBe("turn_late");
      expect(await numbers(side)).toEqual([1]);
    } else {
      expect((await restarted.applySavedProof!(JOB_ID, id, receipt(NOW + 302_000))).status).toBe("rejected");
      expect(await numbers(side)).toEqual([]);
    }
    expect(sent.buyer).toHaveLength(1);
    expect(side.signMessage).toHaveBeenCalledTimes(1);
  }
});

test("receipt verification during publish and reconciliation precedes expiry", async () => {
  for (const reconcile of [false, true]) {
    const clock = { now: NOW };
    const accepted = () => {
      clock.now = NOW + 303_000;
      return receipt(NOW + 302_000);
    };
    let submitted: number | null = null;
    const { buyer: side } = await talk({ parameters, buyer: {
      ...hooks(), nowMs: () => clock.now, firstSubmitted: () => submitted,
      transport: {
        async publish() {
          submitted = clock.now = NOW + 2_000;
          return reconcile ? { disposition: "indeterminate", reason: "waiting" } : accepted();
        },
        async reconcile() { return accepted(); },
      },
    } });
    await side.client.sendOffer(JOB_ID, proposal("8"));
    if (reconcile) await side.client.resumeOutbox(JOB_ID);
    expect(await side.record()).toMatchObject({ session: { turnCount: 1, awaitingSince: NOW + 303_000 },
      outbox: [{ state: "acknowledged", queuedAt: NOW }] });
  }
});

test("a numbered receipt requires an exact local verification time and a pending target", async () => {
  const { side, id, pending } = await pendingOffer();
  for (const invalid of [{ disposition: "acknowledged" }, { ...receipt(NOW), extra: true },
    receipt(-1), receipt(1.5), receipt(NOW - 1), receipt(NOW + 1), receipt(Number.MAX_SAFE_INTEGER + 1)]) {
    expect((await side.client.applySavedProof!(JOB_ID, id, invalid as SavedProof<NegotiationSignature>)).status).toBe("rejected");
  }
  expect((await side.client.applySavedProof!(JOB_ID, "other", receipt(NOW))).status).toBe("rejected");
  expect(await side.record()).toEqual(pending);
  const { buyer: other } = await talk({ buyer: { transport: {
    async publish() { return { disposition: "acknowledged" }; },
    async reconcile() { return { disposition: "acknowledged" }; },
  } } });
  expect((await other.client.sendOffer(JOB_ID, proposal("8"))).status).toBe("indeterminate");
  expect((await other.client.resumeOutbox(JOB_ID)).status).toBe("indeterminate");
  expect(await numbers(other)).toEqual([]);
});

test("only a higher signed peer reply naming this turn can prove it", async () => {
  const { side, id, reply, pending } = await pendingOffer();
  const { channelId } = pending;
  const own = packetOf(channelId, buyer, "counter", 2, { amount: "9", repliesTo: 1 });
  const { packetId, ...route } = reply;
  const reflected = { ...route, message: own.message };
  const self = { ...reflected, packetId: rfqLifecyclePacketId(reflected) };
  expect(self.packetId).not.toBe(packetId);
  for (const packet of [own, self, { ...reply, packetId: "other" },
    packetOf(channelId, seller, "counter", 1, { amount: "9", repliesTo: 1 }),
    packetOf(channelId, seller, "counter", 2, { amount: "9" }),
    packetOf(channelId, seller, "counter", 3, { amount: "9", repliesTo: 2 })]) {
    expect((await side.client.applySavedProof!(JOB_ID, id, packet)).status).toBe("rejected");
  }
  expect((await side.client.receive(self)).status).toBe("rejected");
  expect((await side.client.applySavedProof!(JOB_ID, "other", reply)).status).toBe("rejected");
  expect(await side.record()).toEqual(pending);
});

test("a later read waits for a separate receipt and dispatch consumes the staged reply once", async () => {
  const { side, id, reply, pending } = await pendingOffer({ ...hooks(), mayConfirmReply: () => false });
  side.options.mayConfirmReply = () => true;
  expect((await side.client.receive(reply)).status).toBe("indeterminate");
  expect((await side.client.applySavedProof!(JOB_ID, id, reply)).status).toBe("rejected");
  expect(await side.record()).toEqual(pending);
  side.options.mayConfirmReply = () => false;
  const restarted = reopen(side);
  expect((await restarted.receive(reply)).status).toBe("indeterminate");
  await restarted.applySavedProof!(JOB_ID, id, receipt(NOW));
  expect(await numbers(side)).toEqual([1]);
  expect((await restarted.receive(reply)).status).toBe("ready");
  const after = await side.record();
  expect((await restarted.receive(reply)).status).toBe("duplicate");
  await restarted.applySavedProof!(JOB_ID, id, receipt(NOW));
  expect(await side.record()).toEqual(after);
  expect(after).toMatchObject({ numberGiven: 1, session: { turnCount: 2 }, inboxPacketIds: [reply.packetId] });
});

test("a live timely reply proves delivery before expiry even with an out-of-band price", async () => {
  for (const amount of ["9", "12"]) {
    let initial: string | undefined;
    const { side, pending, clock, id } = await pendingOffer({
      ...hooks(), firstSubmitted: (packet) => !initial || packet === initial ? NOW : NOW + 301_000,
    });
    initial = id;
    const packet = packetOf(pending.channelId, seller, "counter", 2, { amount, repliesTo: 1 });
    clock(NOW + 301_000);
    const result = await side.client.receive(packet);
    expect(result.status).toBe("ready");
    if (amount === "12") expect(await side.record()).toMatchObject({
      wrongMessage: { packetId: packet.packetId }, session: { turnCount: 2, status: "aborted" },
    });
    expect(await numbers(side)).toEqual(amount === "9" ? [1, 2] : [1, 102]);
    expect((await side.record()).outbox[0]?.state).toBe("acknowledged");
  }
});

test("the staged counter between a send and its proof has its own swap", async () => {
  for (const separate of [true, false]) {
    const { seller: side, offered, fates } = await talk({ parameters, seller: hooks() });
    await offered();
    fates.seller.push("never arrives");
    await side.client.sendCounter(JOB_ID, proposal("9"));
    const before = await side.record();
    const id = before.outbox[0]!.packet.packetId;
    const three = packetOf(before.channelId, buyer, "counter", 3, { amount: "8" });
    const five = packetOf(before.channelId, buyer, "accept", 5, { acceptedSequence: 2, repliesTo: 2 });
    if (separate) {
      expect((await side.client.receive(three)).status).toBe("indeterminate");
      expect(await side.record()).toEqual(before);
      await reopen(side).applySavedProof!(JOB_ID, id, five);
      expect(await numbers(side)).toEqual([1, 2]);
      expect((await side.record()).inboxPacketIds).toEqual(before.inboxPacketIds);
      expect((await reopen(side).receive(three)).status).toBe("ready");
      expect(await numbers(side)).toEqual([1, 2, 3]);
      expect((await reopen(side).receive(five)).status).toBe("ready");
      expect(await side.record()).toMatchObject({ wrongMessage: { sequence: 5 }, session: { status: "aborted", turnCount: 4 } });
    } else {
      expect((await side.client.receive(five)).status).toBe("ready");
      expect(await numbers(side)).toEqual([1, 2, 5]);
      expect(await side.record()).toMatchObject({ revision: before.revision + 1, session: { status: "accepted" } });
    }
  }
});

test("reject and proposal wait behind accept and retain their original evidence", async () => {
  let arrival: number | null = null;
  const options = { ...hooks(), numberFloor: () => 4, firstArrival: () => arrival };
  const { seller: side, buyer: other, offered, fates, clock, network } = await talk({ parameters, seller: options });
  await offered();
  side.options.numberFloor = () => 20;
  fates.seller.push("answer lost");
  await side.client.sendAccept(JOB_ID);
  const before = await side.record();
  expect(before.numberGiven).toBe(5);
  await other.deliver();
  await start(other);
  const packet = network.take(seller.claim);
  const six = packetOf(before.channelId, buyer, "reject", 6, {});
  for (const input of [six, packet]) expect((await side.client.receive(input)).status).toBe("indeterminate");
  expect(await side.record()).toEqual(before);
  await reopen(side).applySavedProof!(JOB_ID, before.outbox[0]!.packet.packetId, receipt(NOW));
  expect((await reopen(side).receive(six)).status).toBe("ready");
  expect(await side.record()).toMatchObject({ session: { status: "accepted", lastSequence: 5, turnCount: 1 },
    processedMessages: [{ sequence: 6, messageHash: hashOf(six) }] });
  expect((await side.client.receive(packet)).status).toBe("indeterminate");
  expect((await side.record()).agreementProposal).toBeUndefined();
  arrival = NOW + 1;
  clock(NOW + 100);
  expect(await answer(reopen(side).receive(packet))).toBe("seller_deciding");
  expect((await side.record()).agreementProposal?.arrivedAt).toBe(arrival);
  expect(side.signAgreement).not.toHaveBeenCalled();
});

test("a non-abort reply naming a pending accept confirms it before being ignored", async () => {
  for (const [kind, fields] of [
    ["reject", { repliesTo: 5 }],
    ["counter", { amount: "8", repliesTo: 5 }],
    ["offer", { repliesTo: 5, body: { extra: true } }],
  ] as const) {
    const { seller: side, offered, fates, clock } = await talk({
      parameters,
      seller: { ...hooks(), numberFloor: () => 4, firstSubmitted: () => NOW },
    });
    await offered();
    fates.seller.push("answer lost");
    await side.client.sendAccept(JOB_ID);
    const before = await side.record();
    const six = packetOf(before.channelId, buyer, kind, 6, fields);
    clock(NOW + 301_000);
    const first = await side.client.receive(six);
    expect(first.status).toBe("indeterminate");
    expect(await side.record()).toMatchObject({
      session: { status: "accepted", lastSequence: 5, turnCount: 1 },
      outbox: [{ state: "acknowledged" }],
      inboxPacketIds: before.inboxPacketIds,
      processedMessages: [],
    });
    expect(await numbers(side)).toEqual([1, 5]);
    expect(await status(side)).toBe("accepted");
    expect((await reopen(side).receive(six)).status).toBe("ready");
    expect(await side.record()).toMatchObject({
      session: { status: "accepted", lastSequence: 5, turnCount: 1 },
      inboxPacketIds: [...before.inboxPacketIds, six.packetId],
      processedMessages: [{ sequence: 6, messageHash: hashOf(six) }],
    });
    expect((await reopen(side).receive(six)).status).toBe("duplicate");
  }
});

test("applySavedProof rejects agreement packets, already recorded turns and unnumbered targets", async () => {
  const { side, id, reply, pending } = await pendingOffer();
  const recordedStore: DurableRfqLifecycleStore<NegotiationSignature> = {
    ...side.options.store,
    load: async () => ({ status: "ok", record: { ...pending, inboxPacketIds: [reply.packetId] } }),
  };
  const recordedClient = createDurableRfqLifecycleClient({ ...side.options, store: recordedStore });
  expect((await recordedClient.applySavedProof!(JOB_ID, id, reply)).status).toBe("rejected");
  expect(await side.record()).toEqual(pending);

  const { buyer: ours, offered, countered, fates } = await talk({ parameters });
  await offered();
  await countered();
  expect(await answer(ours.client.sendAccept(JOB_ID))).toBe("ready");
  fates.buyer.push("never arrives");
  expect(await start(ours)).toMatch(/^indeterminate\b/);
  const withProposal = await ours.record();
  const proposalPacket = withProposal.outbox.find(({ packet }) => packet.kind === "agreement-proposal")!.packet;
  expect(await ours.client.applySavedProof!(JOB_ID, proposalPacket.packetId, receipt(NOW))).toMatchObject({
    status: "rejected",
    reason: "RFQ proof requires a numbered packet",
  });
  expect(await ours.record()).toEqual(withProposal);
  expect(await side.client.applySavedProof!(JOB_ID, id, proposalPacket as unknown as SavedProof<NegotiationSignature>)).toMatchObject({
    status: "rejected",
    reason: "RFQ saved proof is malformed",
  });
  expect(await side.record()).toEqual(pending);
});

test("hosted receive checks a proving reply at max(awaitingSince, queuedAt) + T", async () => {
  for (const offset of [305_000, 305_001]) {
    const { buyer: side, fates, clock } = await talk({ parameters });
    clock(NOW + 5_000);
    fates.buyer.push("never arrives");
    expect((await side.client.sendOffer(JOB_ID, proposal("8"))).status).toBe("indeterminate");
    const before = await side.record();
    expect(before.session.awaitingSince).toBe(NOW);
    expect(before.outbox[0]!.queuedAt).toBe(NOW + 5_000);
    const reply = packetOf(before.channelId, seller, "counter", 2, { amount: "9", repliesTo: 1 });
    clock(NOW + offset);
    const result = await side.client.receive(reply);
    if (offset === 305_000) {
      expect(result.status).toBe("ready");
      expect(await numbers(side)).toEqual([1, 2]);
      expect((await side.record()).outbox[0]?.state).toBe("acknowledged");
    } else {
      expect(result).toMatchObject({ status: "rejected", code: "negotiation.turn_late" });
      expect(await numbers(side)).toEqual([]);
      expect((await side.record()).outbox[0]?.state).toBe("indeterminate");
    }
  }
});

test("a hosted unconfirmed buyer offer has no final scan", async () => {
  const { buyer: ours, seller: theirs, fates, clock } = await talk({ parameters });
  fates.buyer.push("never arrives");
  await ours.client.sendOffer(JOB_ID, proposal("8"));
  clock(NOW + 300_000);
  expect(await status(ours)).toBe("open");
  clock(NOW + 300_001);
  expect([await status(ours), await status(theirs)]).toEqual(["timed-out", "timed-out"]);
  expect(await numbers(ours)).toEqual([]);
});

test("the earlier accept and later stop use their own submission times in order", async () => {
  const submitted = new Map<string, number>();
  const { seller: side, offered, fates, clock } = await talk({ parameters, seller: {
    ...hooks(), firstSubmitted: (id) => submitted.get(id) ?? null,
  } });
  await offered();
  fates.seller.push("never arrives", "never arrives", "never arrives");
  await side.client.sendAccept(JOB_ID);
  const accept = (await side.record()).outbox[0]!.packet.packetId;
  submitted.set(accept, NOW + 2_000);
  clock(NOW + 250_000);
  await side.client.sendAbort(JOB_ID);
  const stop = (await side.record()).outbox[1]!.packet.packetId;
  submitted.set(stop, NOW + 250_000);
  expect((await side.client.applySavedProof!(JOB_ID, stop, receipt(NOW + 250_000))).status).toBe("indeterminate");
  expect(await numbers(side)).toEqual([1]);
  clock(NOW + 303_000);
  expect((await reopen(side).applySavedProof!(JOB_ID, accept, receipt(NOW + 302_001))).status).toBe("rejected");
  expect((await reopen(side).applySavedProof!(JOB_ID, accept, receipt(NOW + 302_000))).status).toBe("ready");
  expect(await numbers(side)).toEqual([1, 2]);
  clock(NOW + 551_000);
  expect((await reopen(side).applySavedProof!(JOB_ID, stop, receipt(NOW + 550_001))).status).toBe("rejected");
  expect((await reopen(side).applySavedProof!(JOB_ID, stop, receipt(NOW + 550_000))).status).toBe("ready");
  expect(await numbers(side)).toEqual([1, 2, 102]);
  expect(await status(side)).toBe("aborted");
});

test("incomplete or invalid job evidence holds allocation and confirmation", async () => {
  const { buyer: side } = await talk({ buyer: { ...hooks(), numberFloor: () => -1 } });
  expect((await side.client.sendOffer(JOB_ID, proposal("8"))).status).toBe("indeterminate");
  expect(side.signMessage).not.toHaveBeenCalled();
  const partial = { ...side.options };
  delete partial.firstSubmitted;
  expect(() => createDurableRfqLifecycleClient(partial)).toThrow();
  for (const invalid of [undefined, "not-a-function", new Proxy(() => null, {})]) {
    expect(() => createDurableRfqLifecycleClient({
      ...side.options,
      firstSubmitted: invalid as unknown as typeof side.options.firstSubmitted,
    })).toThrow();
  }
  const { side: other, id, pending } = await pendingOffer({ ...hooks(), firstSubmitted: () => NOW - 1 });
  expect((await other.client.applySavedProof!(JOB_ID, id, receipt(NOW))).status).toBe("indeterminate");
  expect(await other.record()).toEqual(pending);
});

test("A price talk host leaves a saved unversioned offer as it is and permits no more turns", async () => {
  const opened = await talk();
  await opened.offered();
  const side = opened.seller;
  const { processedMessages, ...saved } = structuredClone(await side.record());
  delete saved.rules;
  delete saved.agreementSigning;
  expect(processedMessages).toEqual([]);
  const offer = packetOf(saved.channelId, buyer, "offer", 1, { body: { price: { amount: "8", currency: "DEM" } } });
  const messageHash = hashOf(offer);
  saved.session.lastMessageHash = messageHash;
  saved.transcript = [{ sequence: 1, messageHash, message: offer.message }];
  saved.inboxPacketIds = [offer.packetId];
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect((await store.create(saved as DurableRfqLifecycleRecord<NegotiationSignature>)).status).toBe("created");
  const client = createDurableRfqLifecycleClient({ ...side.options, store });
  // The record was opened under the ordinary rules, so only an ordinary host may go on with it.
  const otherRules = { status: "unavailable", reason: "RFQ lifecycle rules differ from the saved negotiation" };
  expect(await client.getStatus(JOB_ID)).toEqual(otherRules);
  await client.sendCounter(JOB_ID, proposal("9"));
  await client.resumeOutbox(JOB_ID);
  await client.receive(packetOf(saved.channelId, buyer, "abort", 2, {}));
  opened.clock(saved.session.awaitingSince + saved.session.timeoutMs + 1);
  expect(await client.getStatus(JOB_ID)).toEqual(otherRules);
  expect(side.signMessage).not.toHaveBeenCalled();
  expect(await store.load("seller", JOB_ID)).toEqual({ status: "ok", record: saved });
});
