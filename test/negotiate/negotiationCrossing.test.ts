import "../wire/private/revision.js";
import { expect, test } from "vitest";
import {
  createDurableRfqLifecycleClient, durableRfqLifecycleRecordViolation, durableRfqLifecycleTransitionViolation,
  readNegotiationMessage, type DurableRfqLifecycleTransport, type NegotiationSignature, type RfqLifecycleTurnPacket,
} from "../../src/negotiate/index.js";
import { negotiationMembers } from "../../src/negotiate/rfqSession.js";
import { agreedTalk, answer, packetOf, proposalOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { buyer, JOB_ID, NOTHING_HAPPENED, NOW, proposal, seller } from "../support/negotiationTalk.js";

const parameters = { timeoutSec: 300 };
const restart = (side: Side) => createDurableRfqLifecycleClient(side.options);
const numbers = async (side: Side) => (await side.record()).transcript.map(({ sequence }) => sequence);
const receipt = (verifiedAt: number) => ({ disposition: "acknowledged" as const, verifiedAt });
type Packet = RfqLifecycleTurnPacket<NegotiationSignature>;

/** The local box log and verified receipts survive client restarts. */
function delivery() {
  let now = NOW;
  const submitted = new Map<string, number>();
  const proofs = new Map<string, number>();
  const sent: Packet[] = [];
  const transport: DurableRfqLifecycleTransport<NegotiationSignature> = {
    async publish(packet) {
      if (packet.kind !== "turn") throw new Error("expected a turn");
      if (!submitted.has(packet.packetId)) submitted.set(packet.packetId, now);
      sent.push(packet);
      return { disposition: "indeterminate", reason: "no answer" };
    },
    async reconcile({ packetId }) {
      const finish = proofs.get(packetId);
      return finish === undefined ? { disposition: "absent" } : receipt(finish);
    },
  };
  return {
    sent, submitted, proofs,
    at(ms: number) { now = NOW + ms; },
    options: {
      transport, nowMs: () => now, numberFloor: () => 0, mayConfirmReply: () => true,
      firstArrival: () => now, firstSubmitted: (id: string) => submitted.get(id) ?? null,
    },
    async apply(side: Side, packet: Packet) {
      return restart(side).applySavedProof!(JOB_ID, packet.packetId, receipt(proofs.get(packet.packetId)!));
    },
  };
}

/** The host keeps a crossing end separate from the lifecycle timeout. */
async function crossingEnd(side: Side, box: ReturnType<typeof delivery>, held?: Packet) {
  const record = await side.record();
  const waiting = record.outbox.find(({ state }) => state === "indeterminate");
  const stopped = held && !record.inboxPacketIds.includes(held.packetId);
  const proven = record.outbox.some(({ packet }) => box.proofs.has(packet.packetId));
  if (record.failure?.class === "timeout" && waiting && (stopped || proven) &&
      !box.proofs.has(waiting.packet.packetId)) return "channel-failure";
  return record.session.status;
}

async function lostCounter() {
  const box = delivery();
  const opened = await talk({ parameters, seller: box.options });
  await opened.offered();
  box.at(2_000);
  await opened.seller.client.sendCounter(JOB_ID, proposal("9"));
  box.at(5_000);
  const stopped = await opened.seller.client.sendAbort(JOB_ID);
  expect(stopped.status).toBe("indeterminate");
  const [two, again, stop] = box.sent;
  expect(again).toEqual(two);
  expect(stop).toBeDefined();
  expect([...box.submitted.values()]).toEqual([NOW + 2_000, NOW + 5_000]);
  return { ...opened, box, two: two!, stop: stop! };
}

test.each([false, true])("uncertain counter retries before the stop with repeated request %s", async (repeat) => {
  const { seller: side, buyer: peer, box, two, stop } = await lostCounter();
  for (const ms of [100_000, 200_000, 302_000]) {
    box.at(ms);
    const client = restart(side);
    const result = await (repeat ? client.sendAbort(JOB_ID) : client.resumeOutbox(JOB_ID));
    expect(result.status).toBe("indeterminate");
    expect(box.sent.slice(-2)).toEqual([two, stop]);
  }
  expect(side.signMessage).toHaveBeenCalledTimes(2);
  expect(box.sent).toHaveLength(9);
  expect(await answer(restart(peer).receive(stop))).toBe("ready");
  expect(await answer(restart(peer).receive(two))).toBe("talk_ended");
  expect(await numbers(peer)).toEqual([1, 102]);
  expect(await status(peer)).toBe("aborted");
  box.at(302_001);
  expect(await status(side)).toBe("timed-out");
  expect(await numbers(side)).toEqual([1]);
  await restart(side).resumeOutbox(JOB_ID);
  expect(box.sent).toHaveLength(9);
});

test.each([false, true].flatMap((flag) => ["both", "reverse", "stop", "counter"].map((mode) => [flag, mode] as const)))(
  "lost counter with stop delivered first on retry %s and mode %s", async (stopFirst, proofOrder) => {
    const { seller: side, buyer: peer, box, two, stop } = await lostCounter();
    expect(await answer(restart(peer).receive(two))).toBe("ready");
    box.at(100_000);
    await restart(side).resumeOutbox(JOB_ID);
    expect(box.sent.slice(-2)).toEqual([two, stop]);
    for (const packet of stopFirst ? [stop, two] : [two, stop]) {
      expect(await answer(restart(peer).receive(packet))).toBe(packet === two ? "duplicate" : "ready");
    }
    expect(await numbers(peer)).toEqual([1, 2, 102]);
    expect(await status(peer)).toBe("aborted");
    const delivered = proofOrder === "reverse" ? [stop, two] : proofOrder === "both" ? [two, stop]
      : proofOrder === "stop" ? [stop] : [two];
    for (const packet of delivered) {
      box.proofs.set(packet.packetId, NOW + 100_000);
      const waiting = packet === stop && !box.proofs.has(two.packetId);
      expect((await box.apply(side, packet)).status).toBe(waiting ? "indeterminate" : "ready");
      expect(await numbers(side)).toEqual(waiting ? [1] : packet === two ? [1, 2] : [1, 2, 102]);
    }
    if (delivered.length === 2) {
      box.at(306_000);
      expect((await box.apply(side, stop)).status).toBe("ready");
      expect(await numbers(side)).toEqual([1, 2, 102]);
      expect(await status(side)).toBe("aborted");
    } else {
      const higherProven = proofOrder === "stop";
      const limit = higherProven ? 302_000 : 305_000;
      box.at(limit);
      await restart(side).resumeOutbox(JOB_ID);
      expect(box.sent.slice(5)).toEqual([higherProven ? two : stop]);
      box.at(limit + 1);
      expect(await status(side)).toBe("timed-out");
      expect(await numbers(side)).toEqual(higherProven ? [1] : [1, 2]);
      if (higherProven) {
        expect(await crossingEnd(side, box)).toBe("channel-failure");
        expect(box.proofs.get(stop.packetId)).toBe(NOW + 100_000);
        expect((await side.record()).outbox.map(({ packet }) => packet)).toEqual([two, stop]);
      }
    }
  },
);

test.each([false, true].flatMap((flag) => ["counter", "stop", "lost", "unsent"].map((mode) => [flag, mode] as const)))(
  "a crossing stop waits for a submitted counter with malformed ending %s and mode %s", async (bad, order) => {
    const local = delivery();
    const remote = delivery();
    const opened = await talk({ parameters, seller: remote.options });
    await opened.offered();
    const { buyer: ours, seller: theirs } = opened;
    const client = createDurableRfqLifecycleClient({ ...ours.options, ...local.options });
    remote.at(2_000);
    await theirs.client.sendCounter(JOB_ID, proposal("9"));
    const two = remote.sent[0]!;
    if (order === "unsent") remote.submitted.clear();
    local.at(5_000);
    await client.sendAbort(JOB_ID);
    const packet = local.sent[0]!;
    const stop = bad ? packetOf(packet.channelId, buyer, "abort", 101, { body: {} }) : packet;
    const inbound = () => createDurableRfqLifecycleClient({ ...ours.options, ...local.options }).receive(two);
    if (order === "counter") expect((await inbound()).status).toBe("ready");
    const held = await restart(theirs).receive(stop);
    if (order === "unsent") {
      expect(held.status).toBe("ready");
      expect((await theirs.record()).outbox[0]?.state).toBe("rejected");
      expect(await numbers(theirs)).toEqual([1, 101]);
    } else {
      expect(held.status).toBe("indeterminate");
      expect(await numbers(theirs)).toEqual([1]);
      expect((await theirs.record()).inboxPacketIds).not.toContain(stop.packetId);
      await restart(theirs).resumeOutbox(JOB_ID);
      expect(remote.sent).toEqual([two, two]);
      if (order !== "counter") expect((await inbound()).status).toBe("ready");
      expect(await numbers(ours)).toEqual([1, 2]);
      expect((await client.sendAccept(JOB_ID)).status).toBe("rejected");
      if (order === "lost") {
        remote.at(302_001);
        expect(await status(theirs)).toBe("timed-out");
        expect(await crossingEnd(theirs, remote, stop)).toBe("channel-failure");
        expect((await restart(theirs).receive(stop)).status).toBe("rejected");
        expect((await theirs.record()).inboxPacketIds).not.toContain(stop.packetId);
      } else {
        remote.proofs.set(two.packetId, NOW + 2_000);
        expect((await remote.apply(theirs, two)).status).toBe("ready");
        expect(await answer(restart(theirs).receive(stop))).toBe("ready");
        expect(await numbers(theirs)).toEqual([1, 2, 101]);
      }
    }
    const saved = await theirs.record();
    const read = readNegotiationMessage(Buffer.from(stop.message, "base64url"), stop.channelId, negotiationMembers(saved.session));
    if (order !== "lost") {
      expect(saved.session.status).toBe("aborted");
      expect(read.decision === "pass" ? read.summary.reason : "unspecified").toBe("unspecified");
    }
    if (read.decision === "pass" && saved.inboxPacketIds.includes(stop.packetId)) {
      expect((await client.applySavedProof!(JOB_ID, packet.packetId, receipt(NOW + 5_000))).status).toBe("ready");
    }
    local.at(305_001);
    const end = await client.getStatus(JOB_ID);
    expect(end).toMatchObject({ record: { session: { status: bad || order === "lost" ? "timed-out" : "aborted" } } });
    expect(local.sent).toHaveLength(1);
  },
);

test.each([false, true].flatMap((draft) => [2, 4].map((cap) => [draft, cap] as const)))(
  "a crossing result displaces a stop with draft %s and cap %i", async (draft, maxTurns) => {
    const { seller: side, offered, countered, fates, sent } = await talk({ parameters: { maxTurns } });
    await offered();
    await countered();
    if (draft) side.signMessage.mockImplementationOnce(() => { throw new Error("wait"); });
    fates.seller.push("never arrives");
    await side.client.sendAbort(JOB_ID);
    const before = await side.record();
    const wrong = packetOf(before.channelId, buyer, "counter", 3, { amount: "12", repliesTo: 2 });
    expect(await answer(restart(side).receive(wrong))).toBe("ready");
    await restart(side).resumeOutbox(JOB_ID);
    const after = await side.record();
    expect(after).toMatchObject({
      wrongMessage: { packetId: wrong.packetId }, numberGiven: 102, outbox: before.outbox,
      session: { lastSequence: 3, turnCount: 3, status: maxTurns === 2 ? "max-turns" : "aborted" },
    });
    expect(after.draft).toEqual(before.draft);
    expect(sent.seller).toHaveLength(draft ? 1 : 2);
    expect(side.signMessage).toHaveBeenCalledTimes(2);
  },
);

test.each([false, true].flatMap((draft) => [2, 4].map((cap) => [draft, cap] as const)))(
  "a staged wrong turn counted in the floor still displaces a stop with draft %s and cap %i", async (draft, maxTurns) => {
    const box = delivery();
    let floor = 0;
    const { seller: side, offered } = await talk({
      parameters: { ...parameters, maxTurns },
      seller: { ...box.options, numberFloor: () => floor },
    });
    await offered();
    await side.client.sendCounter(JOB_ID, proposal("9"));
    const two = box.sent[0]!;
    floor = 3;
    if (draft) side.signMessage.mockImplementationOnce(() => { throw new Error("wait"); });
    await side.client.sendAbort(JOB_ID);
    const before = await side.record();
    expect(before.numberGiven).toBe(103);
    const wrong = packetOf(before.channelId, buyer, "counter", 3, { amount: "12", repliesTo: 2 });
    expect(await answer(restart(side).receive(wrong))).toBe("ready");
    const sentBeforeResume = box.sent.length;
    await restart(side).resumeOutbox(JOB_ID);
    const after = await side.record();
    expect(after).toMatchObject({
      wrongMessage: { packetId: wrong.packetId }, numberGiven: 103,
      session: { lastSequence: 3, turnCount: 3, status: maxTurns === 2 ? "max-turns" : "aborted" },
    });
    expect(after.outbox[0]?.state).toBe("acknowledged");
    expect(after.outbox.slice(1)).toEqual(before.outbox.slice(1));
    expect(after.transcript.map(({ sequence }) => sequence)).toEqual([1, 2]);
    expect(after.draft).toEqual(before.draft);
    expect(box.sent.length).toBe(sentBeforeResume);
    expect(two.packetId).toBe(before.outbox[0]!.packet.packetId);
  },
);

test("a rejected lower send ends the current retry round and the stop retries on the next round", async () => {
  const { seller: side, box, two, stop } = await lostCounter();
  const baseTransport = side.options.transport;
  let rejectLower = true;
  const result = await createDurableRfqLifecycleClient({
    ...side.options,
    transport: {
      publish: (packet) => baseTransport.publish(packet),
      async reconcile(packet) {
        if (rejectLower && packet.packetId === two.packetId) {
          return { disposition: "rejected", reason: "refused" };
        }
        return baseTransport.reconcile(packet);
      },
    },
  }).resumeOutbox(JOB_ID);
  expect(result.status).toBe("rejected");
  expect(box.sent).toHaveLength(3);
  rejectLower = false;
  await restart(side).resumeOutbox(JOB_ID);
  expect(box.sent).toHaveLength(4);
  expect(box.sent[3]).toEqual(stop);
});

test("equal stop numbers while a lower message is unproven return number_conflict without crediting the lower message", async () => {
  const box = delivery();
  const { seller: side, offered } = await talk({ parameters, seller: box.options });
  await offered();
  await side.client.sendCounter(JOB_ID, proposal("9"));
  await side.client.sendAbort(JOB_ID);
  const before = await side.record();
  const peerStop = packetOf(before.channelId, buyer, "abort", 102, { reason: "withdrawn" });
  expect(await restart(side).receive(peerStop)).toMatchObject({ status: "rejected", code: "negotiation.number_conflict" });
  const after = await side.record();
  expect(after.session.status).toBe("aborted");
  expect(after.transcript.map(({ sequence }) => sequence)).toEqual([1, 102]);
  expect(after.transcript.at(-1)?.message).toBe(peerStop.message);
  expect(after.outbox[0]?.state).toBe("indeterminate");
  expect(after.outbox).toHaveLength(2);
});

test("a peer reject crossing our unproven stop is consumed in order without answering", async () => {
  const box = delivery();
  const { buyer: side } = await talk({ parameters, buyer: box.options });
  await side.client.sendOffer(JOB_ID, proposal("8"));
  const beforeOffer = await side.record();
  box.proofs.set(beforeOffer.outbox[0]!.packet.packetId, NOW);
  expect((await box.apply(side, box.sent[0]!)).status).toBe("ready");
  box.at(5_000);
  await side.client.sendAbort(JOB_ID);
  const reject = packetOf(beforeOffer.channelId, seller, "reject", 2, { reason: "price", repliesTo: 1 });
  expect(await answer(restart(side).receive(reject))).toBe("ready");
  const after = await side.record();
  expect(after.session.status).toBe("rejected");
  expect(after.transcript.map(({ sequence }) => sequence)).toEqual([1, 2]);
  expect(after.inboxPacketIds).toEqual([reject.packetId]);
  expect(side.signMessage).toHaveBeenCalledTimes(2);
});

test.each([false, true].flatMap((draft) => (["buyer", "seller"] as const).map((role) => [draft, role] as const)))(
  "a pending stop with draft %s bars the %s signature", async (draft, role) => {
    const opened = await agreedTalk();
    const side = opened[role];
    if (draft) side.signMessage.mockImplementationOnce(() => { throw new Error("wait"); });
    opened.fates[role].push("never arrives");
    await side.client.sendAbort(JOB_ID);
    const outcome = role === "buyer" ? await start(side) : await answer(side.client.receive(await proposalOf(side)));
    expect(outcome).toBe("turn_not_yours");
    expect(side.signAgreement).not.toHaveBeenCalled();
  },
);

test("a reply to the pending offer settles before our unproven stop", async () => {
  for (const proven of [true, false]) {
    const box = delivery();
    const { buyer: side } = await talk({ parameters, buyer: box.options });
    await side.client.sendOffer(JOB_ID, proposal("8"));
    box.at(5_000);
    await side.client.sendAbort(JOB_ID);
    const stop = box.sent[2]!;
    const counter = packetOf(stop.channelId, seller, "counter", 2, { amount: "9", repliesTo: 1 });
    expect(await answer(restart(side).receive(counter))).toBe("ready");
    expect(await numbers(side)).toEqual([1, 2]);
    expect((await side.record()).inboxPacketIds).toEqual([counter.packetId]);
    expect((await restart(side).sendAccept(JOB_ID)).status).toBe("rejected");
    if (proven) {
      box.proofs.set(stop.packetId, NOW + 5_000);
      expect((await box.apply(side, stop)).status).toBe("ready");
    }
    box.at(305_001);
    expect(await status(side)).toBe(proven ? "aborted" : "timed-out");
    expect(side.signMessage).toHaveBeenCalledTimes(2);
  }
});

test("one simultaneous stop reaches its peer and the other sender runs out of time", async () => {
  const { buyer: ours, seller: theirs, offered, fates, clock } = await talk({ parameters });
  await offered();
  fates.buyer.push("answer lost");
  fates.seller.push("never arrives");
  await ours.client.sendAbort(JOB_ID);
  await theirs.client.sendAbort(JOB_ID);
  expect(await theirs.deliver()).toMatchObject({ status: "rejected", code: "negotiation.number_conflict" });
  clock(NOW + 300_001);
  expect(await status(ours)).toBe("timed-out");
  expect(await status(theirs)).toBe("aborted");
  const saved = await theirs.record();
  expect(await numbers(ours)).toEqual([1]);
  expect(saved.transcript.at(-1)?.message).toBe(((await ours.record()).outbox.at(-1)!.packet as Packet).message);
  expect((await restart(theirs).applySavedProof!(JOB_ID, saved.outbox[0]!.packet.packetId, receipt(NOW))).status).toBe("rejected");
  expect(await theirs.record()).toEqual(saved);
});

test.each(["buyer", "seller"] as const)("broken order at the %s preserves the gap and permits a single local stop", async (role) => {
  let floor = 0;
  const opened = await talk({ parameters, buyer: {
    numberFloor: () => floor, firstSubmitted: () => NOW, mayConfirmReply: () => true, firstArrival: () => NOW,
  } });
  await opened.offered();
  await opened.countered();
  floor = 4;
  await opened.buyer.client.sendAccept(JOB_ID);
  await opened.seller.deliver();
  const side = opened[role];
  const peer = role === "buyer" ? opened.seller : opened.buyer;
  const saved = await side.record();
  expect(await numbers(side)).toEqual([1, 2, 5]);
  expect(saved.session.status).toBe("accepted");
  const earlier = role === "buyer" ? packetOf(saved.channelId, seller, "counter", 4, { amount: "9" })
    : packetOf(saved.channelId, buyer, "counter", 3, { amount: "8" });
  expect(await restart(side).receive(earlier)).toMatchObject({ status: "rejected", code: "negotiation.order_conflict", record: saved });
  expect(await answer(restart(side).sendAbort(JOB_ID, "channel-failure"))).toBe("ready");
  expect(await answer(peer.deliver())).toBe("ready");
  await restart(side).resumeOutbox(JOB_ID);
  for (const end of [side, peer]) {
    expect(await numbers(end)).toEqual([1, 2, 5, 105]);
    expect(await status(end)).toBe("aborted");
    expect((await end.record()).session.agreed).toBeUndefined();
  }
  expect(side.signMessage.mock.calls.at(-1)?.[0].message.body).toMatchObject({ reason: "channel-failure" });
});

test("the invalid offer at seven binds its original bytes and the only permitted suffix", async () => {
  const { seller: side, fates } = await talk({ parameters });
  const initial = await side.record();
  const seven = packetOf(initial.channelId, buyer, "offer", 7, { amount: "12" });
  fates.seller.push("never arrives");
  expect(await answer(side.client.receive(seven))).toBe("ready");
  const failed = await side.record();
  expect(failed).toMatchObject({
    wrongMessage: { sequence: 7, message: seven.message, packetId: seven.packetId }, transcript: [],
    session: {
      lastSequence: 7, turnCount: 1, status: "aborted",
      terminalReason: `The negotiation stopped because a message was invalid. ${NOTHING_HAPPENED}`,
    },
    inboxPacketIds: [seven.packetId], numberGiven: 107,
  });
  expect(failed.session.lastMessageHash).toBe(failed.wrongMessage?.messageHash);
  expect(side.signMessage.mock.calls[0]?.[0].message.body).toMatchObject({ reason: "invalid-message" });
  expect(await answer(restart(side).receive(seven))).toBe("duplicate");
  expect(await answer(restart(side).receive(packetOf(initial.channelId, buyer, "counter", 8, { amount: "8" })))).toBe("talk_ended");
  expect(await answer(restart(side).resumeOutbox(JOB_ID))).toBe("ready");
  const end = await side.record();
  expect(end.session).toEqual({ ...failed.session, lastSequence: 107, lastMessageHash: end.transcript[0]?.messageHash });
  expect(end.wrongMessage).toEqual(failed.wrongMessage);
  expect(await answer(restart(side).receive(seven))).toBe("duplicate");
  expect(await side.record()).toEqual(end);
  expect(durableRfqLifecycleTransitionViolation(failed, end)).toBeNull();
  for (const record of [failed, end]) {
    for (const change of [{ sequence: 8 }, { messageHash: "a".repeat(64) }, { packetId: seven.channelId },
      { message: seven.message + "=" }, { extra: true }]) {
      expect(durableRfqLifecycleRecordViolation({ ...record, wrongMessage: { ...record.wrongMessage, ...change } })).toBeTruthy();
    }
    expect(durableRfqLifecycleRecordViolation({ ...record, inboxPacketIds: [] })).toBeTruthy();
    expect(durableRfqLifecycleRecordViolation({ ...record, wrongMessage: undefined })).toBeTruthy();
  }
  const other = packetOf(initial.channelId, seller, "abort", 107, { reason: "withdrawn" });
  const read = readNegotiationMessage(Buffer.from(other.message, "base64url"), initial.channelId, negotiationMembers(initial.session));
  if (read.decision !== "pass") throw new Error(read.code);
  expect(durableRfqLifecycleRecordViolation({
    ...end, transcript: [{ message: other.message, sequence: 107, messageHash: read.messageHash }],
    session: { ...end.session, lastMessageHash: read.messageHash }, outbox: [{ ...end.outbox[0], packet: other }],
  })).toBeTruthy();
});

test.each([2, 4])("only malformed excess at cap %i warrants an invalid-message stop", async (maxTurns) => {
  for (const valid of [true, false]) {
    const opened = await talk({ parameters: { maxTurns } });
    const side = opened.seller;
    await opened.offered();
    await opened.countered();
    if (maxTurns === 4) {
      await opened.buyer.client.sendCounter(JOB_ID, proposal("8"));
      await side.deliver();
      await opened.countered();
    }
    const before = await side.record();
    const extra = packetOf(before.channelId, buyer, "counter", maxTurns + 1, { amount: valid ? "9" : "12", repliesTo: maxTurns });
    expect(await answer(side.client.receive(extra))).toBe("ready");
    await restart(side).resumeOutbox(JOB_ID);
    const end = await side.record();
    expect(end.session).toMatchObject({ turnCount: maxTurns + 1, status: "max-turns", lastSequence: maxTurns + (valid ? 1 : 101) });
    expect(end.wrongMessage?.packetId).toBe(extra.packetId);
    expect(end.transcript).toHaveLength(maxTurns + Number(!valid));
    expect(end.outbox).toHaveLength(before.outbox.length + Number(!valid));
  }
});

test("the invalid-message stop keeps its original cap across retries and proof recovery", async () => {
  for (const offset of [-1, 0, 1]) {
    const box = delivery();
    const { seller: side } = await talk({ parameters, seller: box.options });
    box.at(290_000);
    const bad = packetOf((await side.record()).channelId, buyer, "offer", 7, { amount: "12" });
    await side.client.receive(bad);
    const stop = box.sent[0]!;
    box.at(300_000);
    await restart(side).resumeOutbox(JOB_ID);
    box.at(301_000);
    await restart(side).resumeOutbox(JOB_ID);
    expect(box.sent).toEqual([stop, stop]);
    box.proofs.set(stop.packetId, NOW + 300_000 + offset);
    expect((await box.apply(side, stop)).status).toBe(offset > 0 ? "rejected" : "ready");
    expect(await numbers(side)).toEqual(offset > 0 ? [] : [107]);
    await restart(side).resumeOutbox(JOB_ID);
    expect(box.sent).toHaveLength(2);
  }
});

test("an exhausted automatic stop retains the counted endpoint on restart", async () => {
  const { seller: side } = await talk();
  const bad = packetOf((await side.record()).channelId, buyer, "offer", Number.MAX_SAFE_INTEGER, { amount: "12" });
  for (const result of [await side.client.receive(bad), await restart(side).resumeOutbox(JOB_ID)]) {
    expect(result).toMatchObject({
      status: "rejected", reason: "RFQ message has no number left",
      record: { session: { turnCount: 1, lastSequence: Number.MAX_SAFE_INTEGER } },
    });
  }
  expect(side.signMessage).not.toHaveBeenCalled();
});
