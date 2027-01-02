import "../wire/private/revision.js";
import { afterEach, describe, expect, test, vi } from "vitest";

import { sha256Hex } from "../../src/canonical/hash.js";
import { canonicalize } from "../../src/canonical/jcs.js";
import {
  createDurableRfqLifecycleClient,
  createInMemoryDurableRfqLifecycleStore,
  deadlineOf,
  durableRfqLifecycleBindingHash,
  durableRfqLifecycleRecordViolation,
  durableRfqLifecycleTransitionViolation,
  rfqLifecyclePacketId,
  type DurableRfqLifecycleRecord,
  type DurableRfqLifecycleRole,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
  type RfqLifecyclePacket,
} from "../../src/negotiate/index.js";
import { agreementPacketOf, approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, answer, packetOf, proposalOf, start, status, talk, type Side } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, agreementSigner, buyer, proposal, seller } from "../support/negotiationTalk.js";

const TURN_MS = 300_000;
const LAST_READ_MS = 30_000;

interface TalkGate {
  reserved: boolean;
  closedAt: number | null;
  boundHash: string | null;
  unpaidEnd: string | null;
  personalStop: boolean;
  evidence: unknown[];
  adopted: number;
  bound: number;
  sent: number;
  stopped: boolean;
}

const freshGate = (): TalkGate => ({
  reserved: false,
  closedAt: null,
  boundHash: null,
  unpaidEnd: null,
  personalStop: false,
  evidence: [],
  adopted: 0,
  bound: 0,
  sent: 0,
  stopped: false,
});

const cloneGate = (gate: TalkGate): TalkGate => structuredClone(gate);

const heldResponse = (record: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>) =>
  record.outbox.find(({ packet }) => packet.kind === "agreement-contribution");

const abortPacket = (
  channelId: string,
  from: typeof buyer | typeof seller,
  sequence: number,
  reason = "withdrawn",
  extra: Record<string, unknown> = {},
) => packetOf(channelId, from, "abort", sequence, { reason, ...extra });

/** Signs raw abort bytes with an arbitrary body object so malformed bodies reach the receiver. */
function rawAbortPacket(
  channelId: string,
  from: typeof buyer | typeof seller,
  sequence: number,
  body: Record<string, unknown>,
  refs?: Record<string, unknown>,
) {
  const fields = {
    canonicalChannelMessageVersion: "1",
    channelId,
    sequence,
    sender: from.claim,
    sentAt: NOW,
    type: "abort",
    body,
    ...(refs === undefined ? {} : { refs }),
  };
  const messageHash = sha256Hex(canonicalize(fields));
  const signature = {
    signatureVersion: "1",
    signer: from.claim,
    algorithm: "ed25519",
    value: Buffer.from(from.sign(Buffer.from(`dacs-canonical-channel-message:v1:${messageHash}`))).toString("base64url"),
  };
  const packet = {
    packetVersion: "1" as const,
    kind: "turn" as const,
    jobId: JOB_ID,
    channelId,
    sender: from.claim,
    recipient: from === buyer ? seller.claim : buyer.claim,
    message: Buffer.from(JSON.stringify({ ...fields, signature })).toString("base64url"),
  };
  return { ...packet, packetId: rfqLifecyclePacketId(packet) };
}

/** Models the host closure gate over durable lifecycle records. */
function evaluateClosureGate(
  gate: TalkGate,
  record: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>,
  now: number,
  deadline: number,
): TalkGate {
  const next = cloneGate(gate);
  if (next.closedAt !== null) return next;
  const finalized = record.agreement?.finalized;
  if (!finalized || record.failure !== undefined || next.unpaidEnd !== null || next.personalStop) {
    if (finalized && next.unpaidEnd === null && next.personalStop) {
      next.unpaidEnd = "aborted";
      next.evidence.push(finalized);
    }
    return next;
  }
  if (now > deadline) {
    next.unpaidEnd = "timeout";
    next.evidence.push(finalized);
    return next;
  }
  next.closedAt = now;
  return next;
}

function runPostClosure(
  gate: TalkGate,
  record: Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>,
  role: DurableRfqLifecycleRole,
): TalkGate {
  const next = cloneGate(gate);
  if (next.closedAt === null) return next;
  const hash = record.agreement?.plan.agreementHash;
  if (!hash) return next;
  if (role === "seller") {
    next.boundHash = hash;
    next.bound += 1;
    next.sent += 1;
  } else {
    next.adopted += 1;
  }
  return next;
}

function applyLateEvidence(gate: TalkGate, event: unknown): TalkGate {
  const next = cloneGate(gate);
  next.evidence.push(event);
  return next;
}

async function persistStore() {
  return createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
}

async function reopen(side: Side) {
  const store = side.options.store;
  return createDurableRfqLifecycleClient({ ...side.options, store });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buyer aborted failure validation and ending attribution", () => {
  async function buyerWithProposal() {
    const opened = await agreedTalk();
    expect(await start(opened.buyer)).toBe("ready");
    return opened;
  }

  test("refuses seller abort and still honors a previously saved failure on restart", async () => {
    const { buyer: ours, clock } = await buyerWithProposal();
    const before = await ours.record();
    expect(before.agreement?.contributions).toHaveLength(1);
    expect(before.agreement?.finalized).toBeUndefined();

    const abort = abortPacket(before.channelId, seller, 104, "withdrawn");
    clock(NOW + 12_000);
    expect(await answer(ours.client.receive(abort))).toBe("talk_accepted");
    expect(await ours.record()).toEqual(before);
    expect(await answer(ours.client.receive(abort))).toBe("talk_accepted");
    expect(await ours.record()).toEqual(before);

    // Keep the replay checks for records saved under the earlier rule.
    const legacy = {
      ...before, updatedAt: NOW + 12_000, revision: before.revision + 1,
      inboxPacketIds: [...before.inboxPacketIds, abort.packetId],
      failure: {
        failureVersion: "1" as const, class: "aborted" as const,
        packetId: abort.packetId, reason: "withdrawn", recordedAt: NOW + 12_000,
      },
    };
    expect((await ours.options.store.compareAndSwap("buyer", JOB_ID, before.revision, legacy)).status).toBe("written");
    const ended = await ours.record();
    expect(ended.failure).toEqual({
      failureVersion: "1",
      class: "aborted",
      packetId: abort.packetId,
      reason: "withdrawn",
      recordedAt: NOW + 12_000,
    });
    expect(ended.session).toEqual(before.session);
    expect(ended.transcript).toEqual(before.transcript);
    expect(ended.agreement).toEqual(before.agreement);
    expect(ended.outbox).toEqual(before.outbox);
    expect(ended.inboxPacketIds).toEqual([...before.inboxPacketIds, abort.packetId]);
    expect(durableRfqLifecycleRecordViolation(ended)).toBeNull();
    expect(durableRfqLifecycleTransitionViolation(before, ended)).toBeNull();

    // Saved failure blocks resend, signing, duplicate abort, and late complete.
    expect(await answer(ours.client.receive(abort))).toBe("rejected: withdrawn");
    expect(await ours.client.resumeOutbox(JOB_ID)).toMatchObject({
      status: "rejected",
      reason: "withdrawn",
      record: ended,
    });
    expect(await answer(ours.client.startAgreement(JOB_ID, approvalOf(ended, NOW))))
      .toBe("rejected: withdrawn");
    const lateComplete = await agreementPacketOf(ended, "seller", agreementSigner(seller), NOW);
    expect(await answer(ours.client.receive(lateComplete))).toBe("rejected: withdrawn");
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
  });

  test.each<[string, (channelId: string) => ReturnType<typeof rawAbortPacket>]>([
    ["legacy abort reason", (channelId) => rawAbortPacket(channelId, seller, 104, { rfqBodyVersion: "1", reason: "stopped" })],
    ["extra body property", (channelId) => rawAbortPacket(channelId, seller, 104, { rfqBodyVersion: "1", reason: "withdrawn", extra: 1 })],
    ["future reply reference", (channelId) => rawAbortPacket(channelId, seller, 104, { rfqBodyVersion: "1", reason: "withdrawn" }, { repliesTo: 200 })],
  ])("refuses malformed seller abort (%s) without recording a failure or packetId", async (_name, make) => {
    const { buyer: ours } = await buyerWithProposal();
    const before = await ours.record();
    const packet = make(before.channelId);
    expect(await answer(ours.client.receive(packet))).toBe("talk_accepted");
    const held = await ours.record();
    expect(held).toEqual(before);
    expect(held.failure).toBeUndefined();
    expect(held.inboxPacketIds).not.toContain(packet.packetId);
  });

  test("validates local contradiction without packetId and rejects every invalid mutation", { timeout: 30_000 }, async () => {
    const { buyer: ours, seller: theirs } = await buyerWithProposal();
    const before = await ours.record();
    const localContradiction = {
      ...before,
      revision: before.revision + 1,
      failure: {
        failureVersion: "1" as const,
        class: "aborted" as const,
        reason: "channel-failure",
        recordedAt: NOW,
      },
    };
    expect(durableRfqLifecycleRecordViolation(localContradiction)).toBeNull();
    expect(durableRfqLifecycleTransitionViolation(before, localContradiction)).toBeNull();

    const abort = abortPacket(before.channelId, seller, 104, "channel-failure");
    const linked = {
      ...before,
      revision: before.revision + 1,
      inboxPacketIds: [...before.inboxPacketIds, abort.packetId],
      failure: {
        failureVersion: "1" as const,
        class: "aborted" as const,
        packetId: abort.packetId,
        reason: "channel-failure",
        recordedAt: NOW,
      },
    };
    expect(durableRfqLifecycleRecordViolation(linked)).toBeNull();
    expect(durableRfqLifecycleTransitionViolation(before, linked)).toBeNull();

    // Mutate every new field of aborted failure and verify rejection.
    expect(durableRfqLifecycleRecordViolation({
      ...linked,
      failure: { ...linked.failure, reason: "stopped" },
    })).toBe("aborted lifecycle failure is inconsistent");
    expect(durableRfqLifecycleRecordViolation({
      ...localContradiction,
      failure: { ...localContradiction.failure, reason: "withdrawn" },
    })).toBe("aborted lifecycle failure is inconsistent");
    expect(durableRfqLifecycleRecordViolation({
      ...linked,
      inboxPacketIds: before.inboxPacketIds,
    })).toBe("aborted lifecycle failure is inconsistent");
    expect(durableRfqLifecycleRecordViolation({
      ...linked,
      failure: { ...linked.failure, recordedAt: before.session.awaitingSince - 1 },
    })).toBe("terminal lifecycle failure is malformed");
    expect(durableRfqLifecycleRecordViolation({
      ...linked,
      failure: { ...linked.failure, recordedAt: linked.updatedAt + 1 },
    })).toBe("aborted lifecycle failure is inconsistent");
    // When awaitingSince is later than createdAt, recordedAt before awaitingSince hits the aborted check.
    const laterAccept = await talk({ parameters: { timeoutSec: 300 } });
    laterAccept.clock(NOW);
    await laterAccept.offered();
    await laterAccept.countered();
    laterAccept.clock(NOW + 5_000);
    await laterAccept.buyer.client.sendAccept(JOB_ID);
    await laterAccept.seller.deliver();
    expect(await start(laterAccept.buyer, NOW + 5_000)).toBe("ready");
    const laterBefore = await laterAccept.buyer.record();
    const laterAbort = abortPacket(laterBefore.channelId, seller, 104, "withdrawn");
    expect(durableRfqLifecycleRecordViolation({
      ...laterBefore,
      revision: laterBefore.revision + 1,
      inboxPacketIds: [...laterBefore.inboxPacketIds, laterAbort.packetId],
      failure: {
        failureVersion: "1",
        class: "aborted",
        packetId: laterAbort.packetId,
        reason: "withdrawn",
        recordedAt: NOW + 4_999,
      },
    })).toBe("aborted lifecycle failure is inconsistent");
    expect(durableRfqLifecycleRecordViolation({
      ...localContradiction,
      inboxPacketIds: [...before.inboxPacketIds, abort.packetId],
    })).toBe("RFQ history does not match the checkpoint");
    expect(durableRfqLifecycleRecordViolation({
      ...linked,
      inboxPacketIds: [abort.packetId, ...before.inboxPacketIds],
    })).toBe("RFQ history does not match the checkpoint");

    // Seller, non-accepted session, missing agreement, or finalized agreement all fail.
    const sellerRecord = await theirs.record();
    expect(durableRfqLifecycleRecordViolation({
      ...sellerRecord,
      revision: sellerRecord.revision + 1,
      failure: localContradiction.failure,
    })).toBe("aborted lifecycle failure is inconsistent");
    const noAgreement: Record<string, unknown> = { ...localContradiction, revision: localContradiction.revision + 1 };
    delete noAgreement.agreement;
    expect(durableRfqLifecycleRecordViolation(noAgreement))
      .toBe("aborted lifecycle failure is inconsistent");
    const withFinal = {
      ...localContradiction,
      revision: localContradiction.revision + 1,
      agreement: {
        ...localContradiction.agreement!,
        contributions: [localContradiction.agreement!.contributions[0]!, localContradiction.agreement!.contributions[0]!],
        finalized: {},
      },
    };
    expect(durableRfqLifecycleRecordViolation(withFinal))
      .toBe("aborted lifecycle failure is inconsistent");
    const abortedSession = {
      ...localContradiction.session,
      status: "aborted" as const,
      terminalReason: "Seller ended the negotiation.",
    };
    delete abortedSession.agreed;
    expect(durableRfqLifecycleRecordViolation({
      ...localContradiction,
      session: abortedSession,
      bindingHash: durableRfqLifecycleBindingHash("buyer", abortedSession, localContradiction.authority),
    })).toBe("aborted lifecycle failure is inconsistent");

    // Transition cannot modify transcript, processedMessages, outbox, or drop/replace failure.
    expect(durableRfqLifecycleTransitionViolation(before, {
      ...linked,
      processedMessages: [...before.processedMessages, { sequence: 9, messageHash: "b".repeat(64) }],
    })).toBe("next record: RFQ history does not match the checkpoint");
    expect(durableRfqLifecycleTransitionViolation(before, {
      ...linked,
      inboxPacketIds: [...before.inboxPacketIds, abort.packetId],
      outbox: [...before.outbox],
      transcript: [...before.transcript, before.transcript[0]!],
    })).toContain("next record:");
    expect(durableRfqLifecycleTransitionViolation(linked, {
      ...linked,
      revision: linked.revision + 1,
      failure: { ...linked.failure, reason: "withdrawn" },
    })).toBe("terminal lifecycle failure was removed or replaced");
    const cleared: Record<string, unknown> = { ...localContradiction, revision: localContradiction.revision + 1 };
    delete cleared.failure;
    expect(durableRfqLifecycleTransitionViolation(localContradiction, cleared))
      .toBe("terminal lifecycle failure was removed or replaced");

    // Transition cannot change agreement or outbox alongside a packetless local contradiction.
    const preProposal = {
      ...before,
      outbox: before.outbox.slice(0, -1),
    };
    delete preProposal.agreement;
    expect(durableRfqLifecycleTransitionViolation(preProposal, {
      ...before,
      revision: preProposal.revision + 1,
      outbox: preProposal.outbox,
      failure: localContradiction.failure,
    })).toBe("aborted failure must atomically record only the failure and optional inbox id");

    const pendingBefore = {
      ...before,
      outbox: before.outbox.map((entry, idx) =>
        idx === before.outbox.length - 1 ? { ...entry, state: "pending" as const, attempts: 0 } : entry),
    };
    const pendingAfter = {
      ...pendingBefore,
      revision: pendingBefore.revision + 1,
      failure: localContradiction.failure,
      outbox: pendingBefore.outbox.map((entry, idx) =>
        idx === pendingBefore.outbox.length - 1 ? { ...entry, attempts: 1 } : entry),
    };
    expect(durableRfqLifecycleTransitionViolation(pendingBefore, pendingAfter))
      .toBe("aborted failure must atomically record only the failure and optional inbox id");
  });

  test("accepts channel-failure abort without packetId when applied through store CAS and blocks actions", async () => {
    const { buyer: ours } = await buyerWithProposal();
    const before = await ours.record();
    const noId = {
      ...before,
      revision: before.revision + 1,
      failure: {
        failureVersion: "1" as const,
        class: "aborted" as const,
        reason: "channel-failure",
        recordedAt: NOW,
      },
    };
    const write = await ours.options.store.compareAndSwap("buyer", JOB_ID, before.revision, noId);
    expect(write.status).toBe("written");
    const restarted = await reopen(ours);
    expect(await restarted.resumeOutbox(JOB_ID)).toMatchObject({
      status: "rejected",
      reason: "channel-failure",
    });
    expect(await answer(restarted.startAgreement(JOB_ID, approvalOf(before, NOW))))
      .toBe("rejected: channel-failure");
  });
});

describe("seller response release is held until closure and binding", () => {
  test("never publishes on finalization or resumeOutbox, and leaves unmarked final unchanged on peer turns", async () => {
    const { buyer: ours, seller: theirs, network, sent } = await agreedTalk();
    expect(await start(ours)).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");

    const finalized = await theirs.record();
    expect(finalized.agreement?.finalized?.signatures).toHaveLength(2);
    const held = heldResponse(finalized);
    expect(held).toMatchObject({ state: "pending", attempts: 0 });
    expect(network.pending(buyer.claim)).toBe(0);
    expect(sent.seller).not.toContain("agreement-contribution");

    // Restart and resumeOutbox must keep the response held.
    const restarted = await reopen(theirs);
    expect(await answer(restarted.resumeOutbox(JOB_ID))).toBe("ready");
    expect(network.pending(buyer.claim)).toBe(0);
    expect(sent.seller).not.toContain("agreement-contribution");
    expect(await theirs.record()).toEqual(finalized);

    // Peer turns against a saved final return talk_accepted and leave L unchanged.
    const stop = abortPacket(finalized.channelId, buyer, 104, "withdrawn");
    expect(await answer(restarted.receive(stop))).toBe("talk_accepted");
    expect(await theirs.record()).toEqual(finalized);
  });
});

describe("stop table rows with crash before and after closedAt", () => {
  test("verified final without closedAt vs with closedAt on restart", async () => {
    const sellerStore = await persistStore();
    const buyerStore = await persistStore();
    const opened = await agreedTalk({ buyer: { store: buyerStore }, seller: { store: sellerStore } });
    expect(await start(opened.buyer)).toBe("ready");
    expect(await answer(opened.seller.deliver())).toBe("ready");
    const sellerFinal = await opened.seller.record();
    const response = heldResponse(sellerFinal)!.packet;
    expect(await answer(opened.buyer.client.receive(response))).toBe("ready");

    // Crash BEFORE closedAt with an earlier stop recorded in talk: neither side marks, adopts, binds, or sends.
    for (const [role, store] of [["buyer", buyerStore], ["seller", sellerStore]] as const) {
      const gate = freshGate();
      gate.reserved = true;
      gate.stopped = true;
      gate.unpaidEnd = "aborted";
      const loaded = await store.load(role, JOB_ID);
      expect(loaded.status).toBe("ok");
      if (loaded.status !== "ok") return;
      const afterGate = runPostClosure(
        evaluateClosureGate(gate, loaded.record, NOW + 1_000, NOW + TURN_MS),
        loaded.record,
        role,
      );
      expect(afterGate.closedAt).toBeNull();
      expect(afterGate.adopted).toBe(0);
      expect(afterGate.bound).toBe(0);
      expect(afterGate.sent).toBe(0);
    }

    // Crash BEFORE closedAt with NO earlier end and in time: restart saves closedAt, then binds/sends or adopts.
    const sellerClosed = runPostClosure(
      evaluateClosureGate({ ...freshGate(), reserved: true }, sellerFinal, NOW + 1_000, NOW + TURN_MS),
      sellerFinal,
      "seller",
    );
    expect(sellerClosed.closedAt).toBe(NOW + 1_000);
    expect(sellerClosed.bound).toBe(1);
    expect(sellerClosed.sent).toBe(1);

    // Crash AFTER closedAt: later stop, contradiction, and mismatching complete stay evidence only.
    const buyerFinal = await opened.buyer.record();
    const buyerClosed = evaluateClosureGate(
      { ...freshGate(), reserved: true },
      buyerFinal,
      NOW + 1_000,
      NOW + TURN_MS + LAST_READ_MS,
    );
    expect(buyerClosed.closedAt).toBe(NOW + 1_000);
    const mismatch = await agreementPacketOf(buyerFinal, "seller", agreementSigner(seller), NOW + 1);
    const afterMismatch = await opened.buyer.client.receive(mismatch);
    expect(afterMismatch.status).toBe("rejected");
    const afterStop = await answer(opened.buyer.client.receive(abortPacket(buyerFinal.channelId, seller, 105)));
    expect(afterStop).toBe("talk_accepted");
    const withEvidence = applyLateEvidence(
      applyLateEvidence(buyerClosed, mismatch),
      abortPacket(buyerFinal.channelId, seller, 105),
    );
    expect(withEvidence.closedAt).toBe(NOW + 1_000);
    expect(withEvidence.evidence).toHaveLength(2);
    expect(await opened.buyer.record()).toEqual(buyerFinal);
    expect(await answer(opened.buyer.client.sendAbort(JOB_ID))).toBe("talk_accepted");
  });

  test("before any Agreement reservation, abort or draft stop bars signing", async () => {
    const opened = await agreedTalk();
    const { buyer: ours, seller: theirs } = opened;
    opened.fates.seller.push("answer lost");
    expect((await theirs.client.sendAbort(JOB_ID, "withdrawn")).status).toBe("indeterminate");
    const gate = freshGate();
    expect(gate.closedAt).toBeNull();
    expect(await answer(theirs.client.receive(await proposalOf(theirs)))).toBe("turn_not_yours");
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);
    expect(gate.adopted).toBe(0);
    expect(gate.bound).toBe(0);
    expect(gate.sent).toBe(0);

    // Ordinary abort after seller received proposal (before reservation) ends session aborted.
    const second = await agreedTalk();
    const proposalPacket = await proposalOf(second.seller);
    const decideLater = createDurableRfqLifecycleClient({ ...second.seller.options, mayCosign: () => false });
    expect(await answer(decideLater.receive(proposalPacket))).toBe("seller_deciding");
    expect((await second.seller.record()).agreement).toBeUndefined();
    expect(await answer(second.seller.client.receive(abortPacket(
      (await second.seller.record()).channelId,
      buyer,
      104,
      "withdrawn",
    )))).toBe("ready");
    expect(await status(second.seller)).toBe("aborted");
    expect(second.seller.signAgreement).toHaveBeenCalledTimes(0);
    expect(await answer(ours.client.sendOffer(JOB_ID, proposal("8")))).toBe("talk_accepted");
  });

  test("buyer with one contribution handles peer abort and local contradiction with zero side effects", async () => {
    const { buyer: ours } = await agreedTalk();
    const gate = freshGate();
    gate.reserved = true;
    expect(await start(ours)).toBe("ready");
    const before = await ours.record();
    const peerAbort = abortPacket(before.channelId, seller, 104, "withdrawn");
    expect(await answer(ours.client.receive(peerAbort))).toBe("talk_accepted");
    const afterRestart = await reopen(ours);
    const loaded = await afterRestart.getStatus(JOB_ID);
    expect(loaded.status).toBe("ok");
    if (loaded.status !== "ok") return;
    expect(loaded.record).toEqual(before);
    expect(runPostClosure(evaluateClosureGate(gate, loaded.record, NOW + 1_000, NOW + TURN_MS), loaded.record, "buyer"))
      .toMatchObject({ closedAt: null, adopted: 0, bound: 0, sent: 0 });
  });

  test("possibly signed seller receiving peer abort (including malformed) ends unpaid in talk alone", async () => {
    const sellerStore = await persistStore();
    let abortResult: string | undefined;
    const sellerGate = freshGate();
    sellerGate.reserved = true;
    let sellerClientRef: ReturnType<typeof createDurableRfqLifecycleClient<NegotiationSignature>>;
    const customSign = vi.fn(async (bytes: Uint8Array) => {
      const sig = seller.sign(bytes);
      if (abortResult === undefined) {
        const rec = await opened.seller.record();
        // Malformed abort arrives during signing -> talk records unpaid unspecified stop.
        const malformed = rawAbortPacket(rec.channelId, buyer, 104, { rfqBodyVersion: "1", reason: "stopped" });
        sellerGate.evidence.push(malformed);
        sellerGate.unpaidEnd = "aborted";
        sellerGate.stopped = true;
        abortResult = await answer(sellerClientRef.receive(malformed));
      }
      return sig;
    });
    const opened = await agreedTalk({
      seller: {
        store: sellerStore,
        agreementSigner: {
          ...agreementSigner(seller),
          sign: customSign,
        },
      },
    });
    sellerClientRef = opened.seller.client;
    expect(await start(opened.buyer)).toBe("ready");
    // The peer stop ends the talk but cannot establish that the signer did nothing.
    const outcome = await opened.seller.deliver();
    expect(outcome).not.toHaveProperty("code");
    expect(outcome).toMatchObject({
      status: "indeterminate", reason: "Agreement signing outcome is unknown",
    });
    expect(abortResult).toBe("ready");
    expect(customSign).toHaveBeenCalledTimes(1);
    expect((await opened.seller.record()).agreement).toBeUndefined();
    expect(opened.sent.seller).not.toContain("agreement-contribution");

    // Restart from saved state: no completion, no binding, no send.
    const loaded = await sellerStore.load("seller", JOB_ID);
    expect(loaded.status).toBe("ok");
    if (loaded.status !== "ok") return;
    expect(loaded.record).toMatchObject({
      agreementSigning: "reserved",
      session: { status: "aborted", lastSequence: 104, terminalReason: "Buyer ended the negotiation." },
    });
    const afterRestart = runPostClosure(
      evaluateClosureGate(sellerGate, loaded.record, NOW + 1_000, NOW + TURN_MS),
      loaded.record,
      "seller",
    );
    expect(afterRestart).toMatchObject({ closedAt: null, unpaidEnd: "aborted", adopted: 0, bound: 0, sent: 0 });
  });

  test("personal Stop after reservation and before closedAt ends locally without send or adoption", async () => {
    const opened = await agreedTalk();
    expect(await start(opened.buyer)).toBe("ready");
    const buyerGate = { ...freshGate(), reserved: true, personalStop: true };
    expect(await answer(opened.seller.deliver())).toBe("ready");
    const sellerFinal = await opened.seller.record();
    const response = heldResponse(sellerFinal)!.packet;
    expect(await answer(opened.buyer.client.receive(response))).toBe("ready");
    const buyerFinal = await opened.buyer.record();

    // Before closedAt: personal Stop wins -> unpaid in talk alone, no adoption, binding, or send.
    const stoppedBuyer = runPostClosure(
      evaluateClosureGate(buyerGate, buyerFinal, NOW + 1_000, NOW + TURN_MS + LAST_READ_MS),
      buyerFinal,
      "buyer",
    );
    expect(stoppedBuyer).toMatchObject({ closedAt: null, unpaidEnd: "aborted", adopted: 0, bound: 0, sent: 0 });

    const stoppedSeller = runPostClosure(
      evaluateClosureGate({ ...freshGate(), reserved: true, personalStop: true }, sellerFinal, NOW + 1_000, NOW + TURN_MS),
      sellerFinal,
      "seller",
    );
    expect(stoppedSeller).toMatchObject({ closedAt: null, unpaidEnd: "aborted", adopted: 0, bound: 0, sent: 0 });

    // After closedAt: talk closure stands; personal Stop belongs only to the separate purchase.
    const closedBuyer = evaluateClosureGate({ ...freshGate(), reserved: true }, buyerFinal, NOW + 1_000, NOW + TURN_MS);
    expect(closedBuyer.closedAt).toBe(NOW + 1_000);
    expect(evaluateClosureGate({ ...closedBuyer, personalStop: true }, buyerFinal, NOW + 2_000, NOW + TURN_MS).closedAt)
      .toBe(NOW + 1_000);
  });
});

describe("changedSince fresh timestamps and async wait gating", () => {
  test("gates seller proposal save when abort arrives during verifyAgreementContribution", async () => {
    let injected = false;
    let sellerRef: Side;
    const { seller: theirs } = await agreedTalk({
      seller: {
        async verifyAgreementContribution() {
          if (!injected) {
            injected = true;
            const rec = await sellerRef.record();
            await sellerRef.client.receive(abortPacket(rec.channelId, buyer, 104, "withdrawn"));
          }
          return "valid" as const;
        },
      },
    });
    sellerRef = theirs;
    const mayCosign = vi.fn(() => true);
    const client = createDurableRfqLifecycleClient({ ...theirs.options, mayCosign });
    const packet = await proposalOf(theirs);
    expect(await answer(client.receive(packet))).toBe("talk_ended");
    expect(mayCosign).toHaveBeenCalledTimes(0);
    expect((await theirs.record()).agreementProposal).toBeUndefined();
    expect(theirs.signAgreement).toHaveBeenCalledTimes(0);

    // Also catch expiry during verifyAgreementContribution when revision does not change.
    const expiring = await agreedTalk({
      parameters: { timeoutSec: 300 },
      seller: {
        async verifyAgreementContribution() {
          expiring.clock(NOW + TURN_MS + 1);
          return "valid" as const;
        },
      },
    });
    const expiringCosign = vi.fn(() => true);
    const expiringClient = createDurableRfqLifecycleClient({ ...expiring.seller.options, mayCosign: expiringCosign });
    const expiringProposal = await proposalOf(expiring.seller);
    expect(await answer(expiringClient.receive(expiringProposal))).toBe("turn_late");
    expect(expiringCosign).toHaveBeenCalledTimes(0);
    expect((await expiring.seller.record()).agreementProposal).toBeUndefined();
  });

  test("uses fresh clock time for outbox queuedAt and updatedAt while preserving seller arrivedAt", async () => {
    const { buyer: ours, seller: theirs, at } = await agreedTalk({
      buyer: {
        agreementSigner: {
          ...agreementSigner(buyer),
          sign(bytes) {
            at.buyer = NOW + 25_000;
            return buyer.sign(bytes);
          },
        },
      },
      seller: {
        agreementSigner: {
          ...agreementSigner(seller),
          sign(bytes) {
            at.seller = NOW + 40_000;
            return seller.sign(bytes);
          },
        },
      },
    });
    expect(await start(ours, NOW)).toBe("ready");
    const buyerSaved = await ours.record();
    expect(buyerSaved.outbox.at(-1)).toMatchObject({ queuedAt: NOW + 25_000, updatedAt: NOW + 25_000 });
    expect(buyerSaved.updatedAt).toBe(NOW + 25_000);

    at.seller = NOW + 10_000;
    expect(await answer(theirs.deliver())).toBe("ready");
    const sellerSaved = await theirs.record();
    expect(sellerSaved.agreementProposal?.arrivedAt).toBe(NOW + 10_000);
    expect(heldResponse(sellerSaved)).toMatchObject({ queuedAt: NOW + 40_000, updatedAt: NOW + 40_000 });
    expect(sellerSaved.updatedAt).toBe(NOW + 40_000);
  });

  test("refuses an abort during verification and saves the verified final", async () => {
    let injected = false;
    let buyerRef: Side;
    const { buyer: ours, seller: theirs } = await agreedTalk({
      buyer: {
        async verifyAgreementContribution() {
          if (!injected) {
            injected = true;
            const rec = await buyerRef.record();
            expect(await answer(buyerRef.client.receive(abortPacket(rec.channelId, seller, 104, "withdrawn"))))
              .toBe("talk_accepted");
          }
          return "valid" as const;
        },
      },
    });
    buyerRef = ours;
    expect(await start(ours)).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    const held = heldResponse(await theirs.record())!.packet;
    expect(await answer(ours.client.receive(held))).toBe("ready");
    const saved = await ours.record();
    expect(saved.failure).toBeUndefined();
    expect(saved.agreement?.finalized).toEqual((await theirs.record()).agreement?.finalized);
    expect(saved.agreement?.finalized?.signatures).toHaveLength(2);
  });

  test("updates buyer finalized updatedAt with fresh clock time after verification", async () => {
    const { buyer: ours, seller: theirs, at } = await agreedTalk({
      buyer: {
        async verifyAgreementContribution() {
          at.buyer = NOW + 55_000;
          return "valid" as const;
        },
      },
    });
    expect(await start(ours)).toBe("ready");
    expect(await answer(theirs.deliver())).toBe("ready");
    const held = heldResponse(await theirs.record())!.packet;
    expect(await answer(ours.client.receive(held))).toBe("ready");
    const saved = await ours.record();
    expect(saved.agreement?.finalized?.signatures).toHaveLength(2);
    expect(saved.updatedAt).toBe(NOW + 55_000);
  });
});

describe("slow store with accept and proposal saved at the same time", () => {
  test.each<[string, "buyer" | "seller", number, boolean]>([
    ["buyer at exact limit", "buyer", NOW + 610_000, true],
    ["buyer 1 ms past limit", "buyer", NOW + 610_001, false],
    ["seller at exact limit", "seller", NOW + 580_000, true],
    ["seller 1 ms past limit", "seller", NOW + 580_001, false],
  ])("%s marks closedAt only within its bound", async (_label, role, finishAt, shouldClose) => {
    const acceptAt = NOW + 280_000;
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const clock = { now: acceptAt };
    const slowStore: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...args) => base.load(...args),
      create: (rec) => base.create(rec),
      compareAndSwap(r, jobId, rev, next) {
        if (next.agreement?.finalized !== undefined) {
          // Pre-write updatedAt was stamped at 609_999 / 579_999; the post-write read lands at finishAt.
          clock.now = finishAt;
        }
        return base.compareAndSwap(r, jobId, rev, next);
      },
    };
    const opened = await talk({
      parameters: { timeoutSec: 300 },
      buyer: {
        store: role === "buyer" ? slowStore : createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
        nowMs: () => clock.now,
      },
      seller: {
        mayCosign: () => true,
        store: role === "seller" ? slowStore : createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
        nowMs: () => clock.now,
      },
    });
    clock.now = NOW;
    await opened.offered();
    clock.now = NOW + 10_000;
    await opened.countered();
    clock.now = acceptAt;
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();

    expect(await start(opened.buyer, acceptAt)).toBe("ready");
    expect((await opened.buyer.record()).outbox.at(-1)?.queuedAt).toBe(acceptAt);

    clock.now = role === "seller" ? NOW + 579_999 : acceptAt;
    if (role === "seller") {
      // Save proposal at acceptAt first, then simulate slow final write ending at finishAt.
      const packet = await proposalOf(opened.seller, acceptAt);
      const sellerWait = createDurableRfqLifecycleClient({
        ...opened.seller.options,
        nowMs: () => acceptAt,
        firstArrival: () => acceptAt,
        mayCosign: () => false,
      });
      expect(await answer(sellerWait.receive(packet))).toBe("seller_deciding");
      expect((await opened.seller.record()).agreementProposal?.arrivedAt).toBe(acceptAt);
      clock.now = NOW + 579_999;
      expect(await answer(opened.seller.client.receive(packet))).toBe("ready");
    } else {
      expect(await answer(opened.seller.deliver())).toBe("ready");
      const held = heldResponse(await opened.seller.record())!.packet;
      clock.now = NOW + 609_999;
      expect(await answer(opened.buyer.client.receive(held))).toBe("ready");
    }

    const record = await opened[role].record();
    const deadline = role === "seller"
      ? record.agreementProposal!.arrivedAt + TURN_MS
      : record.outbox.find(({ packet }) => packet.kind === "agreement-proposal")!.queuedAt + TURN_MS + LAST_READ_MS;
    const gate = runPostClosure(
      evaluateClosureGate({ ...freshGate(), reserved: true }, record, clock.now, deadline),
      record,
      role,
    );
    expect(gate.closedAt).toBe(shouldClose ? finishAt : null);
    expect(gate.unpaidEnd).toBe(shouldClose ? null : "timeout");
    expect(gate.adopted).toBe(role === "buyer" && shouldClose ? 1 : 0);
    expect(gate.bound).toBe(role === "seller" && shouldClose ? 1 : 0);
    expect(gate.sent).toBe(role === "seller" && shouldClose ? 1 : 0);

    // Later writes cannot move closedAt, and a mark without finalized stays null.
    if (shouldClose) {
      expect(evaluateClosureGate(gate, record, finishAt + 9_999, deadline).closedAt).toBe(finishAt);
    }
    const withoutFinal = { ...record, agreement: undefined };
    expect(evaluateClosureGate({ ...freshGate(), reserved: true }, withoutFinal, acceptAt, deadline).closedAt)
      .toBeNull();
  });

  test.each<[string, "buyer" | "seller", number, boolean]>([
    ["buyer with earlier accept at exact limit", "buyer", NOW + 610_000, true],
    ["buyer with earlier accept 1 ms past limit", "buyer", NOW + 610_001, false],
    ["seller with earlier accept at exact limit", "seller", NOW + 580_000, true],
    ["seller with earlier accept 1 ms past limit", "seller", NOW + 580_001, false],
  ])("%s uses proposal queuedAt/arrivedAt via deadlineOf", async (_label, role, finishAt, shouldClose) => {
    const acceptAt = NOW + 20_000;
    const savedAt = NOW + 280_000;
    const base = createInMemoryDurableRfqLifecycleStore<NegotiationSignature>();
    const clock = { now: NOW };
    const slowStore: DurableRfqLifecycleStore<NegotiationSignature> = {
      load: (...args) => base.load(...args),
      create: (rec) => base.create(rec),
      compareAndSwap(r, jobId, rev, next) {
        if (next.agreement?.finalized !== undefined) {
          clock.now = finishAt;
        }
        return base.compareAndSwap(r, jobId, rev, next);
      },
    };
    const opened = await talk({
      parameters: { timeoutSec: 300 },
      buyer: {
        store: role === "buyer" ? slowStore : createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
        nowMs: () => clock.now,
        agreementSigner: {
          ...agreementSigner(buyer),
          sign(bytes) {
            clock.now = savedAt;
            return buyer.sign(bytes);
          },
        },
      },
      seller: {
        mayCosign: () => true,
        store: role === "seller" ? slowStore : createInMemoryDurableRfqLifecycleStore<NegotiationSignature>(),
        nowMs: () => clock.now,
      },
    });
    await opened.offered();
    clock.now = NOW + 10_000;
    await opened.countered();
    clock.now = acceptAt;
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();

    expect(await start(opened.buyer, acceptAt)).toBe("ready");
    const buyerSaved = await opened.buyer.record();
    expect(buyerSaved.session.awaitingSince).toBe(acceptAt);
    expect(buyerSaved.outbox.at(-1)?.queuedAt).toBe(savedAt);
    expect(deadlineOf(buyerSaved)).toBe(NOW + 610_000);

    if (role === "seller") {
      const packet = await proposalOf(opened.seller, acceptAt);
      const sellerWait = createDurableRfqLifecycleClient({
        ...opened.seller.options,
        nowMs: () => savedAt,
        mayCosign: () => false,
      });
      expect(await answer(sellerWait.receive(packet))).toBe("seller_deciding");
      const sellerWaitRec = await opened.seller.record();
      expect(sellerWaitRec.session.awaitingSince).toBe(acceptAt);
      expect(sellerWaitRec.agreementProposal?.arrivedAt).toBe(savedAt);
      expect(deadlineOf(sellerWaitRec)).toBe(NOW + 580_000);
      clock.now = NOW + 579_999;
      expect(await answer(opened.seller.client.receive(packet))).toBe("ready");
    } else {
      clock.now = savedAt;
      expect(await answer(opened.seller.deliver())).toBe("ready");
      const held = heldResponse(await opened.seller.record())!.packet;
      clock.now = NOW + 609_999;
      expect(await answer(opened.buyer.client.receive(held))).toBe("ready");
    }

    const record = await opened[role].record();
    const deadline = deadlineOf(record);
    expect(deadline).toBe(role === "seller" ? NOW + 580_000 : NOW + 610_000);
    const gate = evaluateClosureGate({ ...freshGate(), reserved: true }, record, clock.now, deadline);
    expect(gate.closedAt).toBe(shouldClose ? finishAt : null);
    expect(gate.unpaidEnd).toBe(shouldClose ? null : "timeout");
  });
});

describe("rare cases with one end per side", () => {
  test("buyer timeout vs seller timeout when proposal or complete never arrives", async () => {
    const opened = await talk({ parameters: { timeoutSec: 300 } });
    await opened.offered();
    await opened.countered();
    await opened.buyer.client.sendAccept(JOB_ID);
    await opened.seller.deliver();
    opened.fates.buyer.push("never arrives");
    expect((await opened.buyer.client.startAgreement(JOB_ID, approvalOf(await opened.buyer.record(), NOW))).status)
      .toBe("indeterminate");

    // Seller accept wait ends at +300 s; buyer awaiting complete ends at +330 s.
    opened.clock(NOW + TURN_MS + 1);
    expect(await status(opened.seller)).toBe("timed-out");
    expect(await status(opened.buyer)).toBe("accepted");
    expect((await opened.buyer.record()).failure).toBeUndefined();

    opened.clock(NOW + TURN_MS + LAST_READ_MS + 1);
    expect((await opened.buyer.record()).failure).toBeUndefined();
    expect(await status(opened.buyer)).toBe("accepted");
    expect((await opened.buyer.record()).failure).toMatchObject({ class: "timeout" });
  });

  test("broken order after reservation and before closedAt returns order_conflict and keeps record intact", async () => {
    const opened = await talk({ parameters: { timeoutSec: 300 }, seller: { mayCosign: () => true } });
    await opened.offered();
    await opened.countered();
    // Accept jumps to 5 so sequence 4 is unseen below highest processed 5.
    const accept5 = packetOf((await opened.buyer.record()).channelId, buyer, "accept", 5, { acceptedSequence: 2, repliesTo: 2 });
    const buyerSaved = await opened.buyer.record();
    // Drive seller side with accept 5.
    expect(await answer(opened.seller.client.receive(accept5))).toBe("ready");
    const sellerAccepted = await opened.seller.record();
    const proposal = await proposalOf(opened.seller, NOW);
    const decideLater = createDurableRfqLifecycleClient({ ...opened.seller.options, mayCosign: () => false });
    expect(await answer(decideLater.receive(proposal))).toBe("seller_deciding");

    const unseen3 = packetOf(sellerAccepted.channelId, buyer, "counter", 3, { amount: "8.5", repliesTo: 2 });
    expect(await answer(opened.seller.client.receive(unseen3))).toBe("order_conflict");
    expect((await opened.seller.record()).agreement).toBeUndefined();
    expect(buyerSaved.session.status).toBe("open");
  });

  test("mismatching complete before closure leaves buyer record unchanged", async () => {
    const { buyer: ours, seller: theirs } = await agreedTalk();
    expect(await start(ours)).toBe("ready");
    const before = await ours.record();
    const wrongPacket: RfqLifecyclePacket<NegotiationSignature> = await agreementPacketOf(
      await theirs.record(),
      "seller",
      agreementSigner(seller),
      NOW + 500,
    );
    expect(await answer(ours.client.receive(wrongPacket)))
      .toBe("rejected: seller agreement contribution is missing or substituted");
    expect(await ours.record()).toEqual(before);
    expect(ours.signAgreement).toHaveBeenCalledTimes(1);
  });
});

describe("review corrections for finalized records, waits, failures, and draft stops", () => {
  test("ignores rejected agreement-proposal redrive and late publish result after buyer finalization", async () => {
    let releaseLatePublish: ((value: { disposition: "rejected"; reason: string }) => void) | undefined;
    const reconcile = vi.fn(async () => ({ disposition: "rejected" as const, reason: "relay refused" }));
    const { buyer: ours, seller: theirs } = await agreedTalk();
    const agreed = await ours.record();
    const proposal = await proposalOf(ours, NOW);
    const stalledClient = createDurableRfqLifecycleClient({
      ...ours.options,
      transport: {
        publish: () => new Promise((resolve) => { releaseLatePublish = resolve; }),
        reconcile,
      },
    });
    const pendingStart = stalledClient.startAgreement(JOB_ID, approvalOf(agreed, NOW));
    await vi.waitFor(async () => {
      expect((await ours.record()).agreement?.contributions).toHaveLength(1);
      expect(releaseLatePublish).toBeDefined();
    });
    const buyerStaged = await ours.record();
    const staged = buyerStaged.outbox.find(({ packet }) => packet.kind === "agreement-proposal")!;
    expect(staged).toMatchObject({ state: "pending", packet: { kind: "agreement-proposal" } });
    const stagedProposal = staged.packet;
    expect(await answer(theirs.client.receive(stagedProposal))).toBe("ready");
    const held = heldResponse(await theirs.record())!.packet;
    expect(await answer(stalledClient.receive(held))).toBe("ready");
    // The seller's valid contribution proves arrival before publish returns.
    const confirmed = await ours.record();
    expect(confirmed.outbox).toContainEqual({ ...staged, state: "acknowledged", updatedAt: NOW });

    // Late rejected publish result must not stamp transport failure onto the finalized record.
    releaseLatePublish!({ disposition: "rejected", reason: "relay refused" });
    const publishResult = await pendingStart;
    expect(publishResult.status).toBe("ready");
    const finalized = await ours.record();
    expect(finalized.agreement?.finalized?.signatures).toHaveLength(2);
    expect(finalized.failure).toBeUndefined();
    expect(finalized).toEqual(confirmed);

    // resumeOutbox must not redrive the old agreement-proposal once finalized.
    const resumed = await stalledClient.resumeOutbox(JOB_ID);
    expect(resumed.status).toBe("ready");
    expect(reconcile).not.toHaveBeenCalled();
    expect(await ours.record()).toEqual(confirmed);
    expect(await answer(stalledClient.receive(held))).toBe("duplicate");
    expect(await answer(stalledClient.receive(proposal))).toBe("rejected: RFQ packet routing does not bind this session");

    // Record validation rejects terminal transport failure on a finalized record.
    const proposalEntry = finalized.outbox.find(({ packet }) => packet.kind === "agreement-proposal")!;
    expect(durableRfqLifecycleRecordViolation({
      ...finalized,
      revision: finalized.revision + 1,
      outbox: finalized.outbox.map((entry) =>
        entry.packet.packetId === proposalEntry.packet.packetId
          ? { ...entry, state: "rejected" as const, reason: "relay refused", updatedAt: NOW }
          : entry),
      failure: {
        failureVersion: "1",
        class: "transport",
        packetId: proposalEntry.packet.packetId,
        reason: "relay refused",
        recordedAt: NOW,
      },
    })).toBe("terminal transport failure does not match the rejected outbox entry");
  });

  test("resumeOutbox does not redrive indeterminate agreement-proposal after buyer finalization", async () => {
    const reconcile = vi.fn(async () => ({ disposition: "rejected" as const, reason: "relay refused" }));
    const { buyer: ours, seller: theirs } = await agreedTalk();
    const agreed = await ours.record();
    const buyerTurnClient = createDurableRfqLifecycleClient({
      ...ours.options,
      transport: {
        publish: () => Promise.resolve({ disposition: "indeterminate", reason: "timeout" }),
        reconcile,
      },
    });
    expect((await buyerTurnClient.startAgreement(JOB_ID, approvalOf(agreed, NOW))).status)
      .toBe("indeterminate");
    const stagedProposal = (await ours.record()).outbox.find(({ packet }) => packet.kind === "agreement-proposal")!.packet;
    expect(await answer(theirs.client.receive(stagedProposal))).toBe("ready");
    const held = heldResponse(await theirs.record())!.packet;
    expect(await answer(buyerTurnClient.receive(held))).toBe("ready");

    reconcile.mockClear();
    expect((await buyerTurnClient.resumeOutbox(JOB_ID)).status).toBe("ready");
    expect(reconcile).not.toHaveBeenCalled();
    expect((await ours.record()).failure).toBeUndefined();
    expect(await answer(buyerTurnClient.receive(held))).toBe("duplicate");
  });

  test.each<[string, { notAfter?: number; deadlineSecAfterCommit?: number }, number]>([
    ["Listing expiry", { notAfter: NOW + 10_000 }, NOW + 10_001],
    ["delivery deadline", { deadlineSecAfterCommit: 10 }, NOW + 10_001],
    ["600s generatedAt skew", { deadlineSecAfterCommit: 3_600 }, NOW + 600_001],
  ])("startAgreement rechecks %s after slow buyer signing", { timeout: 30_000 }, async (_label, overrides, signedAt) => {
    let now = NOW;
    const base = await agreedTalk();
    const baseListing = (await base.buyer.record()).authority.verifiedListing.listing;
    const customListing = {
      ...baseListing,
      pipeline: baseListing.pipeline.map((step) =>
        step.kind === "negotiate-rfq" ? { ...step, parameters: { ...step.parameters, timeoutSec: 14_400 } } : step),
      terms: {
        ...baseListing.terms,
        ...(overrides.deadlineSecAfterCommit === undefined
          ? {}
          : { deadlineSecAfterCommit: overrides.deadlineSecAfterCommit }),
      },
      validity: {
        ...baseListing.validity,
        ...(overrides.notAfter === undefined ? {} : { notAfter: overrides.notAfter }),
      },
    };
    const sign = vi.fn(async (bytes: Uint8Array) => {
      const signature = buyer.sign(bytes);
      now = signedAt;
      return signature;
    });
    const { buyer: ours, sent } = await agreedTalk({
      offered: customListing,
      buyer: {
        nowMs: () => now,
        agreementSigner: { ...agreementSigner(buyer), sign },
      },
    });
    const approval = approvalOf(await ours.record(), NOW);
    const unknown = { status: "indeterminate", reason: "Agreement signing outcome is unknown" };
    const first = await ours.client.startAgreement(JOB_ID, approval);
    expect(first).toMatchObject(unknown);
    expect(first).not.toHaveProperty("code");
    expect(now).toBe(signedAt);
    const reserved = await ours.record();
    expect(reserved.agreementSigning).toBe("reserved");
    expect(reserved.agreement).toBeUndefined();
    expect(reserved.outbox.some(({ packet }) => packet.kind === "agreement-proposal")).toBe(false);
    // A missed deadline after signing cannot authorize a second signature.
    const retried = await ours.client.startAgreement(JOB_ID, approval);
    expect(retried).toMatchObject(unknown);
    expect(retried).not.toHaveProperty("code");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(await ours.record()).toEqual(reserved);
    expect(sent.buyer.filter((kind) => kind === "agreement-proposal")).toHaveLength(0);
  });

  test("preserves saved failure reason and turn_late code across changedSince, enqueueTurn, receiveAgreementProposal, resumeOutbox, and startAgreement", { timeout: 30_000 }, async () => {
    // 1. The seller times out during verification, before saving a proposal.
    const sellerReason = "No answer in time. Nothing was bought or paid.";
    const { buyer: ours, seller: theirs, at } = await agreedTalk({
      parameters: { timeoutSec: 60 },
      seller: {
        async verifyAgreementContribution() {
          at.seller = NOW + 60_001;
          return "valid" as const;
        },
      },
    });
    expect(await start(ours)).toBe("ready");
    const prop = (await ours.record()).outbox.find(({ packet }) => packet.kind === "agreement-proposal")!.packet;
    const freshProp = await proposalOf(ours, NOW + 1);
    expect(await theirs.client.receive(prop)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: sellerReason,
    });
    const expired = await theirs.record();
    expect(expired.agreementProposal).toBeUndefined();
    expect(expired.failure).toMatchObject({ class: "timeout", reason: sellerReason });
    // Fresh agreement-proposal after seller timeout also preserves failure reason.
    expect(await theirs.client.receive(freshProp)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: sellerReason,
    });
    expect(await theirs.record()).toEqual(expired);

    // 2. Buyer timeout after starting agreement includes negotiation.turn_late code on resumeOutbox and startAgreement.
    // The same proposal is still unanswered on the buyer's independent clock.
    at.buyer = NOW + 90_001;
    expect(await ours.client.resumeOutbox(JOB_ID)).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "No answer in time.",
    });
    // The buyer already saved a signature, so the assurance is absent.
    expect((await ours.record()).failure).toMatchObject({ class: "timeout", reason: "No answer in time." });
    expect(await ours.client.startAgreement(JOB_ID, approvalOf(await ours.record(), NOW))).toMatchObject({
      status: "rejected",
      code: "negotiation.turn_late",
      reason: "No answer in time.",
    });

    // 3. Buyer with saved aborted failure refuses sendAbort (enqueueTurn) with saved failure.reason.
    const aborted = await agreedTalk();
    expect(await start(aborted.buyer)).toBe("ready");
    const rec = await aborted.buyer.record();
    const stop = abortPacket(rec.channelId, seller, 104, "withdrawn");
    expect(await answer(aborted.buyer.client.receive(stop))).toBe("talk_accepted");
    expect(await aborted.buyer.record()).toEqual(rec);
    expect((await aborted.buyer.options.store.compareAndSwap("buyer", JOB_ID, rec.revision, {
      ...rec, revision: rec.revision + 1, inboxPacketIds: [...rec.inboxPacketIds, stop.packetId],
      failure: { failureVersion: "1", class: "aborted", packetId: stop.packetId, reason: "withdrawn", recordedAt: NOW },
    })).status).toBe("written");
    expect(await aborted.buyer.client.sendAbort(JOB_ID, "withdrawn")).toMatchObject({
      status: "rejected",
      reason: "withdrawn",
    });
  });

  test("holds a valid non-terminal peer turn colliding with an unsigned abort draft and retains it unsent after a wrong turn", async () => {
    let failSign = true;
    const opened = await talk();
    await opened.offered();
    const buyerSigner = opened.buyer.options.signChannelMessage;
    const buyerWithPausedAbort = createDurableRfqLifecycleClient({
      ...opened.buyer.options,
      signChannelMessage: async (draft, context) => {
        if (failSign && draft.message.type === "abort") throw new Error("signer paused");
        return buyerSigner(draft, context);
      },
    });
    // A thrown signer leaves the draft saved and the signature outcome unknown.
    const unknown = "indeterminate: RFQ channel signing outcome is unknown";
    expect(await answer(buyerWithPausedAbort.sendAbort(JOB_ID, "withdrawn"))).toBe(unknown);
    const drafted = await opened.buyer.record();
    expect(drafted.draft).toMatchObject({ type: "abort", sequence: 101 });

    // Valid counter(101) is held rather than breaking replay validation.
    const counter101 = packetOf(drafted.channelId, seller, "counter", 101, { amount: "9", repliesTo: 1 });
    expect((await buyerWithPausedAbort.receive(counter101)).status).toBe("indeterminate");
    expect(await opened.buyer.record()).toEqual(drafted);

    // Once the draft abort is signed and pending (unconfirmed), retrying counter(101) is a number_conflict.
    failSign = false;
    opened.fates.buyer.push("answer lost");
    expect((await buyerWithPausedAbort.resumeOutbox(JOB_ID)).status).toBe("indeterminate");
    expect(await answer(buyerWithPausedAbort.receive(counter101))).toBe("number_conflict");

    // The wrong counter ends the talk. The retained draft must not be sent.
    let failSign2 = true;
    const second = await talk();
    await second.offered();
    const secondSigner = second.buyer.options.signChannelMessage;
    const secondPaused = createDurableRfqLifecycleClient({
      ...second.buyer.options,
      signChannelMessage: async (draft, context) => {
        if (failSign2 && draft.message.type === "abort") throw new Error("signer paused");
        return secondSigner(draft, context);
      },
    });
    expect(await answer(secondPaused.sendAbort(JOB_ID, "withdrawn"))).toBe(unknown);
    const drafted2 = await second.buyer.record();
    expect(drafted2.draft).toMatchObject({ type: "abort", sequence: 101 });
    const wrong101 = packetOf(drafted2.channelId, seller, "counter", 101, { amount: "99", repliesTo: 1 });
    expect(await answer(secondPaused.receive(wrong101))).toBe("ready");
    const ended = await second.buyer.record();
    expect(ended.session.status).toBe("aborted");
    expect(ended.wrongMessage?.sequence).toBe(101);
    expect(ended.draft).toEqual(drafted2.draft);
    failSign2 = false;
    await secondPaused.resumeOutbox(JOB_ID);
    expect(await second.buyer.record()).toEqual(ended);
    expect(second.sent.buyer).toHaveLength(1);
  });

  test("rejects manual invalid-message abort while allowing automatic stop after a wrong peer turn", async () => {
    const opened = await talk();
    await opened.offered();
    expect(await opened.buyer.client.sendAbort(JOB_ID, "invalid-message")).toMatchObject({
      status: "rejected",
      reason: "RFQ invalid-message abort is reserved for invalid peer turns",
    });
    expect(await opened.buyer.client.respond(JOB_ID, () => ({ action: "abort", reason: "invalid-message" }))).toMatchObject({
      status: "rejected",
      reason: "RFQ invalid-message abort is reserved for invalid peer turns",
    });
    expect((await opened.buyer.record()).session.status).toBe("open");
    expect((await opened.buyer.record()).draft).toBeUndefined();

    // Automatic invalid-message stop after a wrong peer turn still works.
    const wrong = packetOf((await opened.buyer.record()).channelId, seller, "counter", 2, { amount: "99", repliesTo: 1 });
    expect(await answer(opened.buyer.client.receive(wrong))).toBe("ready");
    const ended = await opened.buyer.record();
    expect(ended.wrongMessage?.sequence).toBe(2);
    expect(ended.outbox.some(({ packet }) => packet.kind === "turn")).toBe(true);
    expect(ended.transcript.at(-1)?.sequence).toBe(102);
  });
});
