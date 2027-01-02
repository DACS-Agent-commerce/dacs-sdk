import "../wire/private/revision.js";
import { expect, test } from "vitest";
import {
  createDurableRfqLifecycleClient, durableRfqLifecycleTransitionViolation, readNegotiationEnvelope,
  type DurableRfqLifecycleStore, type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { negotiationMembers } from "../../src/negotiate/rfqSession.js";
import { refuseTurn } from "../../src/negotiate/negotiationRefusals.js";
import { answer, packetOf, status, talk } from "../support/negotiationConnection.js";
import { buyer, channelSigner, JOB_ID, NOW, proposal, seller } from "../support/negotiationTalk.js";

const parameters = { timeoutSec: 300 };
const evidence = {
  numberFloor: () => 0, mayConfirmReply: () => true, firstArrival: () => NOW, firstSubmitted: () => NOW,
};

test.each([true, false])("a signed stop naming the pending offer supplies its own proof %s", async (named) => {
  const { buyer: side, fates } = await talk({ parameters, buyer: evidence });
  fates.buyer.push("never arrives");
  await side.client.sendOffer(JOB_ID, proposal("8"));
  const before = await side.record();
  const packet = packetOf(before.channelId, seller, "abort", 101, named ? { repliesTo: 1 } : {});
  const result = await side.client.receive(packet);
  expect(result.status).toBe(named ? "ready" : "indeterminate");
  const end = await side.record();
  if (!named) {
    expect(end).toEqual(before);
    return;
  }
  expect(end.session).toMatchObject({ status: "aborted", turnCount: 1 });
  expect(end.transcript.map(({ sequence }) => sequence)).toEqual([1, 101]);
  expect(end.inboxPacketIds).toEqual([packet.packetId]);
  expect(end.revision).toBe(before.revision + 1);
  expect(durableRfqLifecycleTransitionViolation(before, end)).toBeNull();
  const client = createDurableRfqLifecycleClient(side.options);
  expect(await answer(client.receive(packet))).toBe("duplicate");
  expect(await side.record()).toEqual(end);
});

test("a peer stop rejects the unsent lower counter in the consumption swap", async () => {
  const { seller: side, offered, fates } = await talk({ parameters, seller: { ...evidence, firstSubmitted: () => null } });
  await offered();
  fates.seller.push("never arrives");
  await side.client.sendCounter(JOB_ID, proposal("9"));
  const before = await side.record();
  const stop = packetOf(before.channelId, buyer, "abort", 101, {});
  const client = createDurableRfqLifecycleClient(side.options);
  expect(await answer(client.receive(stop))).toBe("ready");
  const saved = await side.record();
  expect(saved).toMatchObject({
    revision: before.revision + 1, session: { status: "aborted", turnCount: 1 },
    outbox: [{ state: "rejected", packet: before.outbox[0]?.packet }], numberGiven: 2,
  });
  expect(saved.inboxPacketIds.at(-1)).toBe(stop.packetId);
  await createDurableRfqLifecycleClient(side.options).resumeOutbox(JOB_ID);
  expect(await side.record()).toEqual(saved);
});

test.each([0, 1])("the joint confirmation fixes the buyer scan cap through restart plus %i ms", async (offset) => {
  let first = "";
  const opened = await talk({ parameters, buyer: {
    ...evidence, firstSubmitted: (id) => !first || id === first ? NOW : NOW + 110_000,
  } });
  const side = opened.buyer;
  opened.fates.buyer.push("never arrives", "never arrives", "never arrives");
  await side.client.sendOffer(JOB_ID, proposal("8"));
  const before = await side.record();
  first = before.outbox[0]!.packet.packetId;
  const swaps: Parameters<DurableRfqLifecycleStore<NegotiationSignature>["compareAndSwap"]>[3][] = [];
  const { store } = side.options;
  const client = createDurableRfqLifecycleClient({
    ...side.options,
    store: { ...store, compareAndSwap: (...args) => { swaps.push(args[3]); return store.compareAndSwap(...args); } },
  });
  opened.clock(NOW + 10_000);
  side.signMessage.mockImplementationOnce((draft) => {
    opened.clock(NOW + 110_000);
    return channelSigner(buyer)(draft);
  });
  const bad = packetOf(before.channelId, seller, "counter", 2, { amount: "12", repliesTo: 1 });
  expect(await answer(client.receive(bad))).toBe("ready");
  const joint = swaps[0]!;
  expect(joint).toMatchObject({
    session: { awaitingSince: NOW + 10_000, turnCount: 2 }, wrongMessage: { packetId: bad.packetId },
    outbox: [{ state: "acknowledged" }], transcript: [{ sequence: 1 }],
  });
  expect(durableRfqLifecycleTransitionViolation(before, joint)).toBeNull();
  expect(durableRfqLifecycleTransitionViolation(before, {
    ...joint, session: { ...joint.session, awaitingSince: NOW + 1 },
  })).toBeTruthy();
  const saved = await side.record();
  const stop = saved.outbox[1]!;
  expect(stop.queuedAt).toBe(NOW + 110_000);
  const retry = () => createDurableRfqLifecycleClient(side.options);
  opened.clock(NOW + 340_000);
  await retry().resumeOutbox(JOB_ID);
  opened.clock(NOW + 340_001);
  await retry().resumeOutbox(JOB_ID);
  expect(opened.sent.buyer).toEqual([opened.sent.buyer[0], opened.sent.buyer[1], opened.sent.buyer[1]]);
  const proof = { disposition: "acknowledged" as const, verifiedAt: NOW + 340_000 + offset };
  expect((await retry().applySavedProof!(JOB_ID, stop.packet.packetId, proof)).status).toBe(offset ? "rejected" : "ready");
  expect((await side.record()).session.lastSequence).toBe(offset ? 2 : 102);
});

test("a verified contradictory receipt uses the number conflict decision and one host stop", async () => {
  const { buyer: side, seller: peer, offered, sent } = await talk({ parameters });
  await offered();
  const saved = await side.record();
  const own = saved.transcript[0]!;
  const other = packetOf(saved.channelId, buyer, "offer", 1, { amount: "10" });
  const read = readNegotiationEnvelope(Buffer.from(other.message, "base64url"), saved.channelId, negotiationMembers(saved.session));
  if (read.decision !== "pass") throw new Error(read.code);
  const verified = { sequence: read.unsigned.sequence, messageHash: read.messageHash, channelId: saved.channelId };
  // Only the host sees the verified receipt fields. The lifecycle receives a local stop.
  const contradiction = verified.channelId === saved.channelId && verified.sequence === own.sequence &&
    verified.messageHash !== own.messageHash;
  const decision = contradiction ? refuseTurn("negotiation.number_conflict") : null;
  expect(decision).toMatchObject({ decision: "fail", code: "negotiation.number_conflict" });
  if (decision) await side.client.sendAbort(JOB_ID, "channel-failure");
  expect(await answer(peer.deliver())).toBe("ready");
  for (const end of [side, peer]) {
    expect(await status(end)).toBe("aborted");
    expect((await end.record()).transcript[0]).toEqual(own);
  }
  await createDurableRfqLifecycleClient(side.options).resumeOutbox(JOB_ID);
  expect(sent.buyer).toHaveLength(2);
  expect(side.signMessage.mock.calls[1]?.[0].message.body).toMatchObject({ reason: "channel-failure" });
});

test("a peer reject naming an unconfirmed accept confirms it first then records the ignored reject", async () => {
  const { seller: side, offered, fates } = await talk({ parameters, seller: evidence });
  await offered();
  fates.seller.push("never arrives");
  await side.client.sendAccept(JOB_ID);
  const before = await side.record();
  const reject = packetOf(before.channelId, buyer, "reject", 3, { repliesTo: 2 });
  const first = await createDurableRfqLifecycleClient(side.options).receive(reject);
  expect(first.status).toBe("indeterminate");
  const confirmed = await side.record();
  expect(confirmed).toMatchObject({
    revision: before.revision + 1,
    session: { status: "accepted", lastSequence: 2, turnCount: 1 },
    transcript: [{ sequence: 1 }, { sequence: 2 }],
    processedMessages: [],
    inboxPacketIds: before.inboxPacketIds,
  });
  expect(durableRfqLifecycleTransitionViolation(before, confirmed)).toBeNull();
  const second = await createDurableRfqLifecycleClient(side.options).receive(reject);
  expect(second.status).toBe("ready");
  const saved = await side.record();
  expect(saved).toMatchObject({
    revision: confirmed.revision + 1,
    session: confirmed.session,
    transcript: confirmed.transcript,
    inboxPacketIds: [...before.inboxPacketIds, reject.packetId],
  });
  expect(saved.processedMessages).toHaveLength(1);
  expect(saved.processedMessages?.[0]?.sequence).toBe(3);
  expect(durableRfqLifecycleTransitionViolation(confirmed, saved)).toBeNull();
});

test("a reply naming an unconfirmed offer past the pending stop submission deadline confirms only the offer", async () => {
  const submitted = new Map<string, number>();
  const { buyer: side, fates, clock } = await talk({
    parameters,
    buyer: { ...evidence, firstSubmitted: (id) => submitted.get(id) ?? null },
  });
  fates.buyer.push("never arrives", "never arrives");
  await side.client.sendOffer(JOB_ID, proposal("8"));
  const offerId = (await side.record()).outbox[0]!.packet.packetId;
  submitted.set(offerId, NOW);
  clock(NOW + 5_000);
  await side.client.sendAbort(JOB_ID);
  const before = await side.record();
  const stopId = before.outbox[1]!.packet.packetId;
  submitted.set(stopId, NOW + 5_000);
  clock(NOW + 306_000);
  const reply = packetOf(before.channelId, seller, "counter", 2, { amount: "9", repliesTo: 1 });
  const result = await createDurableRfqLifecycleClient(side.options).receive(reply);
  expect(result).toMatchObject({ status: "rejected", code: "negotiation.turn_late" });
  const after = await side.record();
  expect(after.transcript.map(({ sequence }) => sequence)).toEqual([1]);
  expect(after.inboxPacketIds).toEqual([]);
  expect(after.outbox[0]?.state).toBe("acknowledged");
});

test("a timely peer reply naming a pending invalid-message stop confirms it before returning talk_ended", async () => {
  const { seller: side, fates } = await talk({ parameters, seller: evidence });
  const initial = await side.record();
  fates.seller.push("never arrives");
  const bad = packetOf(initial.channelId, buyer, "offer", 7, { amount: "12" });
  expect(await answer(side.client.receive(bad))).toBe("ready");
  const before = await side.record();
  const reply = packetOf(initial.channelId, buyer, "counter", 108, { amount: "8", repliesTo: 107 });
  const result = await createDurableRfqLifecycleClient(side.options).receive(reply);
  expect(result).toMatchObject({ status: "rejected", code: "negotiation.talk_ended" });
  const after = await side.record();
  expect(after.outbox[0]?.state).toBe("acknowledged");
  expect(after.transcript.map(({ sequence }) => sequence)).toEqual([107]);
  expect(after.session.lastSequence).toBe(107);
  expect(after.inboxPacketIds).toEqual([bad.packetId]);
  expect(durableRfqLifecycleTransitionViolation(before, after)).toBeNull();
});
