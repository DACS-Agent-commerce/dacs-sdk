import { expect, test, vi } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import {
  createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore, type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { applyRfqTurn, turnRefusal } from "../../src/negotiate/rfqSession.js";
import { prepareRfqTranscript } from "../../src/negotiate/rfqTranscript.js";
import { approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, packetOf, proposalOf, start, talk, type Side } from "../support/negotiationConnection.js";
import { buyer, JOB_ID, listing, message, NOW, proposal, seller } from "../support/negotiationTalk.js";

const ack = { disposition: "acknowledged" } as const;
const stale = { status: "stale" } as const;
const missing = { status: "missing" } as const;
const conflict = { status: "conflict", reason: "RFQ lifecycle state changed concurrently" };
const disappeared = { status: "rejected", reason: "RFQ lifecycle job disappeared" };
const offer = proposal("8");

function restart(side: Side, changes: Partial<Side["options"]>) {
  return createDurableRfqLifecycleClient({ ...side.options, ...changes });
}

test("a transport rejection still counts after a concurrent peer abort", async () => {
  const { buyer: ours } = await talk();
  const client = restart(ours, {
    transport: {
      ...ours.options.transport,
      async publish(packet) {
        await ours.client.receive(packetOf(packet.channelId, seller, "abort", 100, {}));
        return { disposition: "rejected", reason: "not delivered" };
      },
    },
  });
  const result = await client.sendOffer(JOB_ID, offer);
  const record = await ours.record();
  expect(record.session.status).toBe("aborted");
  expect(result).toEqual({ status: "rejected", reason: "not delivered", record });
  expect(record.failure).toEqual({
    failureVersion: "1", class: "transport", packetId: record.outbox[0]!.packet.packetId,
    reason: "not delivered", recordedAt: NOW,
  });
});

test("an acknowledgement cannot take the peer's turn", async () => {
  const { buyer: ours, offered } = await talk();
  await offered();
  const before = await ours.record();
  const packet = packetOf(before.channelId, buyer, "counter", 2, { amount: "9", repliesTo: 1 });
  const entry = { packet, state: "pending" as const, attempts: 0, queuedAt: NOW, updatedAt: NOW };
  const record = { ...before, numberGiven: 2, outbox: [...before.outbox, entry] };
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect((await store.create(record)).status).toBe("created");
  const client = restart(ours, { store, transport: { ...ours.options.transport, async reconcile() { return ack; } } });
  expect(await client.resumeOutbox(JOB_ID)).toMatchObject({
    status: "rejected", code: "negotiation.turn_not_yours", record,
  });
  expect(await store.load("buyer", JOB_ID)).toEqual({ status: "ok", record });
});

test("the seller checks expiry before asking about the buyer's signature", async () => {
  const offered = listing();
  offered.validity.notAfter = NOW + 100;
  const verify = vi.fn(() => "invalid" as const);
  const side = await agreedTalk({ offered, seller: { verifyAgreementContribution: verify } });
  const packet = await proposalOf(side.buyer);
  side.clock(NOW + 101);
  expect(await side.seller.client.receive(packet)).toMatchObject({
    status: "rejected", code: "negotiation.turn_late", reason: "the Listing has run out",
  });
  expect(verify).not.toHaveBeenCalled();
});

test("the proposal and the seller's queued contribution use the arrival clock", async () => {
  const side = await agreedTalk();
  const { options } = side.seller;
  const writes: number[] = [];
  const client = restart(side.seller, {
    verifyAgreementContribution(input) {
      side.at.seller += 10;
      return options.verifyAgreementContribution(input);
    },
    mayCosign() { side.at.seller += 10; return true; },
    store: {
      ...options.store,
      compareAndSwap(...args) {
        writes.push(args[3].updatedAt);
        return options.store.compareAndSwap(...args);
      },
    },
  });
  expect((await client.receive(await proposalOf(side.buyer))).status).toBe("ready");
  const saved = await side.seller.record();
  expect(writes).toEqual([NOW, NOW, side.at.seller]);
  expect(saved.agreementProposal?.arrivedAt).toBe(NOW);
  expect(saved.outbox.at(-1)).toMatchObject({ queuedAt: NOW, updatedAt: side.at.seller });
});

test("a different open revision during approval gives the ended answer", async () => {
  const side = await talk();
  const open = await side.seller.record();
  await side.agreed();
  const { store } = side.seller.options;
  let changed = false;
  const client = restart(side.seller, {
    mayCosign() { changed = true; return true; },
    store: {
      ...store,
      load: (...args) => changed ? { status: "ok", record: open } : store.load(...args),
    },
  });
  expect(await client.receive(await proposalOf(side.buyer))).toMatchObject({
    status: "rejected", code: "negotiation.talk_ended", record: open,
  });
  expect(side.seller.signAgreement).not.toHaveBeenCalled();
});

test("respond asks the policy before returning a saved timeout", async () => {
  const side = await talk();
  side.clock(NOW + 900_001);
  await side.buyer.client.sendOffer(JOB_ID, offer);
  const record = await side.buyer.record();
  expect(record.failure?.class).toBe("timeout");
  const policy = vi.fn(() => ({ action: "accept" as const }));
  const result = await side.buyer.client.respond(JOB_ID, policy);
  expect(policy).toHaveBeenCalledExactlyOnceWith({ role: "buyer", session: record.session });
  expect(result).toStrictEqual({ status: "rejected", reason: record.failure!.reason, record });
});

test("ordinary publish and reconcile do not accept a timestamped acknowledgement", async () => {
  const { buyer: ours } = await talk();
  const receipt = async () => ({ ...ack, verifiedAt: NOW });
  const client = restart(ours, { transport: { publish: receipt, reconcile: receipt } });
  expect(await client.sendOffer(JOB_ID, offer)).toMatchObject({
    status: "indeterminate", reason: "RFQ transport publish threw",
  });
  expect(await client.resumeOutbox(JOB_ID)).toMatchObject({
    status: "indeterminate", reason: "RFQ reconciliation threw",
  });
  const saved = await ours.record();
  expect(saved.outbox[0]).toMatchObject({ state: "indeterminate", attempts: 2 });
  expect(saved.transcript).toEqual([]);
});

test("a read preserves the legacy record shape", async () => {
  const { buyer: ours } = await talk();
  const original = { ...await ours.record() };
  Reflect.deleteProperty(original, "rules");
  Reflect.deleteProperty(original, "processedMessages");
  const store = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
  expect((await store.create(original)).status).toBe("created");
  expect(await store.load("buyer", JOB_ID)).toStrictEqual({ status: "ok", record: original });
  expect(await restart(ours, { store }).getStatus(JOB_ID)).toStrictEqual({ status: "ok", record: original });
});

function refuseStaging(side: Side, refusal: typeof stale | typeof missing) {
  const { store } = side.options;
  const refuse = vi.fn(() => refusal);
  const client = restart(side, {
    store: {
      ...store,
      compareAndSwap: (...args) => args[3].draft ? store.compareAndSwap(...args) : refuse(),
    },
  });
  return { client, refuse };
}

test("sixteen stale writes after signing exhaust the draft retries", async () => {
  const { buyer: ours } = await talk();
  const { client, refuse } = refuseStaging(ours, stale);
  const result = await client.sendOffer(JOB_ID, offer);
  expect(refuse).toHaveBeenCalledTimes(16);
  expect(ours.signMessage).toHaveBeenCalledTimes(1);
  expect(result).toStrictEqual({ status: "conflict", reason: "RFQ draft CAS retry limit reached" });
});

test("the buyer queues at entry time even when signing takes time", async () => {
  const side = await agreedTalk();
  side.buyer.signAgreement.mockImplementationOnce(bytes => {
    side.at.buyer += 40;
    return buyer.sign(bytes);
  });
  expect(await start(side.buyer)).toBe("ready");
  const saved = await side.buyer.record();
  expect(saved.outbox.at(-1)).toMatchObject({ queuedAt: NOW, updatedAt: NOW + 40 });
});

test.each([[stale, conflict], [missing, disappeared]] as const)(
  "a buyer sees the original Agreement write result for %j", async (failure, expected) => {
    const { buyer: ours } = await agreedTalk();
    const { client } = refuseStaging(ours, failure);
    expect(await client.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW))).toStrictEqual(expected);
  },
);

async function leaveAbortDraft(side: Side) {
  side.signMessage.mockImplementationOnce(() => { throw new Error("declined"); });
  await side.client.sendAbort(JOB_ID, "unspecified");
  expect((await side.record()).draft?.type).toBe("abort");
}

test("an unsigned abort can be replaced by an offer with the next number", async () => {
  const { buyer: ours } = await talk();
  await leaveAbortDraft(ours);
  expect((await ours.client.sendOffer(JOB_ID, offer)).status).toBe("ready");
  const saved = await ours.record();
  const bytes = message(saved.channelId, buyer, "offer", 101, { amount: "8" });
  expect(saved.transcript[0]?.message).toBe(Buffer.from(canonicalize(JSON.parse(Buffer.from(bytes).toString()))).toString("base64url"));
});

test("an unsigned abort on either side does not block the Agreement", async () => {
  const side = await agreedTalk();
  await leaveAbortDraft(side.buyer);
  await leaveAbortDraft(side.seller);
  expect(await start(side.buyer)).toBe("ready");
  expect((await side.seller.deliver()).status).toBe("ready");
  expect((await side.buyer.record()).draft).toBeUndefined();
  expect((await side.seller.record()).draft).toBeUndefined();
});

test("the staged packet is published even when reconciliation just confirmed it", async () => {
  const { buyer: ours } = await talk();
  const { store } = ours.options;
  const publish = vi.fn(async () => ack);
  const transport = { publish, async reconcile() { return ack; } };
  const other = restart(ours, { transport });
  const client = restart(ours, {
    transport,
    store: {
      ...store,
      async compareAndSwap(...args) {
        const saved = await store.compareAndSwap(...args);
        if (args[3].outbox.length) await other.resumeOutbox(JOB_ID);
        return saved;
      },
    },
  });
  const result = await client.sendOffer(JOB_ID, offer);
  expect(publish).toHaveBeenCalledExactlyOnceWith((await ours.record()).outbox[0]!.packet);
  expect(result.status).toBe("ready");
});

test("direct session calls use ordinary rules for an implicit counter reply", async () => {
  const side = await talk();
  await side.offered();
  const { session, channelId } = await side.buyer.record();
  const counter = JSON.parse(Buffer.from(message(channelId, seller, "counter", 2, { amount: "9" })).toString());
  expect(turnRefusal(session, counter, false)).toBeNull();
  const next = applyRfqTurn(session, counter, "a".repeat(64), NOW + 1);
  expect(next.standingProposal).toEqual({ ...proposal("9"), proposer: seller.claim, sequence: 2 });
});

test("a non-final transcript proposal preserves the price validator's answer", async () => {
  const side = await agreedTalk();
  await start(side.buyer);
  await side.seller.deliver();
  const record = await side.seller.record();
  const messages = record.transcript.map(entry => JSON.parse(Buffer.from(entry.message, "base64url").toString()));
  messages[0] = JSON.parse(Buffer.from(message(record.channelId, buyer, "offer", 1, { amount: "50" })).toString());
  const input = { session: record.session, agreement: record.agreement!.finalized!, messages, generatedAt: NOW };
  expect(await prepareRfqTranscript(input, () => "pass")).toStrictEqual({
    decision: "fail", reason: "RFQ proposal is outside the signed Listing price band (RFQ-3)",
  });
});

test("a missing record after draft signing is a definite write refusal", async () => {
  const { buyer: ours } = await talk();
  const { client } = refuseStaging(ours, missing);
  expect(await client.sendOffer(JOB_ID, offer)).toStrictEqual(disappeared);
});
