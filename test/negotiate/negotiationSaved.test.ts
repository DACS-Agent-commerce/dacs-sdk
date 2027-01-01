import "../wire/private/revision.js";
import { describe, expect, test, vi } from "vitest";

import { durableRfqLifecycleRecordViolation } from "../../src/negotiate/durableRfqLifecycle.js";
import * as canonicalSnapshot from "../../src/canonical/snapshot.js";
import {
  rfqLifecyclePacketId,
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  durableRfqLifecycleTransitionViolation,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { answer, packetOf, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOTHING_HAPPENED, NOW, buyer, channelSigner, proposal, seller } from "../support/negotiationTalk.js";

const LIMIT = 900_000;
const LAST_READ = 30_000;
const HOUR = 3_600_000;

const numbers = async (side: Side) => (await side.record()).transcript.map(({ sequence }) => sequence);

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
    const { seller: theirs, offered, clock, network } = await talk();
    await offered();
    theirs.signMessage.mockImplementationOnce((draft) => {
      clock(NOW + wait);
      return channelSigner(seller)(draft);
    });
    expect(await answer(theirs.client.sendCounter(JOB_ID, proposal("9")))).toBe(expected);
    expect(await status(theirs)).toBe(state);
    expect(network.pending(buyer.claim)).toBe(sent);
    expect((await theirs.record()).draft).toBeUndefined();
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
    const { buyer: ours, sent } = await talk();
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
      status: "rejected", code: "negotiation.turn_not_yours",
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
    expect(await answer(ours.client.receive(packet))).toBe("turn_not_yours");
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
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await answer(ours.client.receive(packet))).toBe("price_range");
      const record = await ours.record();
      expect(record.outbox[0]?.state).toBe("acknowledged");
      expect(record.transcript.map(entry => entry.sequence)).toEqual([1]);
      expect(record.inboxPacketIds).toEqual([]);
    }
  });

  test("an answer that names it confirms its receipt", async () => {
    const { buyer: ours, seller: theirs, fates, network } = await talk();
    fates.buyer.push("answer lost");
    await ours.client.sendOffer(JOB_ID, proposal("8"));
    const { channelId } = await ours.record();
    const wrongReply = packetOf(channelId, seller, "counter", 3, { amount: "9", repliesTo: 2 });
    expect(await answer(ours.client.receive(wrongReply))).toBe("turn_reply");
    expect((await ours.record()).session.turnCount).toBe(0);

    await theirs.deliver();
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    expect(await answer(ours.deliver())).toBe("ready");
    expect(await ours.record()).toMatchObject({
      session: { turnCount: 2, status: "open", expectedSender: buyer.claim },
      transcript: [{ sequence: 1 }, { sequence: 2 }],
      outbox: [{ state: "acknowledged" }],
    });
    expect(await answer(ours.client.sendAccept(JOB_ID))).toBe("ready");
    expect(network.pending(seller.claim)).toBe(1);
  });

  test("that the other side refuses is cleared, uses no turn, and its number stays used", async () => {
    const { buyer: ours, seller: theirs, fates } = await talk();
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

  test("is not sent when the other side ends the talk while a person signs", async () => {
    const { buyer: ours, seller: theirs, offered, sent } = await talk();
    await offered();
    theirs.signMessage.mockImplementationOnce(async (draft) => {
      await ours.client.sendAbort(JOB_ID);
      await theirs.deliver();
      return channelSigner(seller)(draft);
    });
    expect(await answer(theirs.client.sendCounter(JOB_ID, proposal("9")))).toBe("talk_ended");
    expect(sent.seller).toHaveLength(0);
    expect((await theirs.record()).draft).toBeUndefined();
    expect(await status(theirs)).toBe("aborted");
  });

  test("that is signed twice at the same time is sent once", async () => {
    const { buyer: ours, sent } = await talk();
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
    expect(await answer(theirs.client.receive(packetOf(channelId, buyer, "abort", 102, {})))).toBe("ready");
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
    expect(await answer(ours.client.receive(afterStop))).toBe("talk_ended");
    await ours.client.resumeOutbox(JOB_ID);
    expect(await status(ours)).toBe("aborted");
    expect(await numbers(ours)).toEqual([101]);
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
    expect(await answer(ours.deliver())).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    expect([await status(ours), await status(theirs)]).toEqual(["aborted", "aborted"]);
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
    });
    expect(result).not.toHaveProperty("code");
    expect(ours.signMessage).toHaveBeenCalledTimes(1);
    expect(sent.buyer).toHaveLength(1);
    clock(NOW + LIMIT + 1);
    expect(await status(ours)).toBe("timed-out");
  });
});

test("an ended talk sends nothing more after a restart", async () => {
  const { buyer: ours, seller: theirs, fates, sent } = await talk();
  fates.buyer.push("never arrives");
  await ours.client.sendOffer(JOB_ID, proposal("8"));
  await theirs.client.sendAbort(JOB_ID);
  await ours.deliver();
  const restarted = createDurableRfqLifecycleClient({ ...ours.options, signChannelMessage: vi.fn() });
  expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("ready");
  expect(sent.buyer).toHaveLength(1);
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
