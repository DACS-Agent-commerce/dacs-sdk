import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  PayDemSettlementReconcile,
  PayDemSettlementRecoveryContext,
} from "../../src/rails/payDem.js";
import type { SettleRequest, SettleResult } from "../../src/rails/settlementTypes.js";
import {
  AMOUNT_OS, BLOCK, DECLARED_FEE, PAYEE, PAYER,
  demosSdk, expectPublicSuccess, journal, log, outcomeOf, payAndLoseOutcome, recordFailedSends, requestFor,
  resetRetainedHarness, restartedBridge, restoreRetainedHarness, setConfirmedFee, setEditRecord, setWalletAddress,
  withoutPayerDebit,
} from "./helpers/retainedBindingHarness.js";

// A payment whose process stopped after its intent was written and before its
// outcome was: a later settlement finds the expired intent, and the store asks
// the bridge to reconcile it with no retained transaction hash. A success the
// reconciler reports is stored and returned only when the job's prepared
// transfer and the node record's debit confirm it; otherwise the payment stays
// unresolved and nothing is sent again.

vi.mock("@kynesyslabs/demosdk/websdk", async () => ({
  Demos: (await import("./helpers/retainedBindingHarness.js")).MockDemos,
}));

beforeEach(resetRetainedHarness);
afterEach(restoreRetainedHarness);

/**
 * A reconciler for a call with no retained hash: it finds the job's one
 * journal entry by settlement key and reads that transaction from the node.
 */
const reconcileByKey = vi.fn(async (context: Readonly<PayDemSettlementRecoveryContext>) => {
  const entries = journal.filter((entry) => entry.recovery?.settlementKey === context.settlementKey);
  if (entries.length !== 1) throw new Error(`expected one journal entry for ${context.settlementKey}, found ${entries.length}`);
  const prepared = entries[0]!;
  const record = await demosSdk.getTxByHash(prepared.txHash) as {
    status: string; blockNumber: number; content: { nonce: string; from: string; to: string; amount: string | number };
  } | null;
  if (record === null) return null;
  if (record.status !== "confirmed") throw new Error(`transfer is still ${record.status} at the node`);
  if (Number(record.content.nonce) !== prepared.nonce) throw new Error("node record carries another nonce");
  return {
    ok: true as const, txHash: prepared.txHash, payer: record.content.from, payee: record.content.to,
    chainId: "demos", amountOs: String(record.content.amount), blockNumber: record.blockNumber, txRefKind: "demos",
    finality: { model: "bft-final" as const }, execution: "executed" as const,
  };
});

/** `reconcileByKey` with its answer changed. */
const reconcileByKeyReporting = (change: Partial<SettleResult>) =>
  vi.fn<PayDemSettlementReconcile>(async (context) => {
    const found = await reconcileByKey(context);
    return found === null ? null : { ...found, ...change };
  });

const OPERATOR_ACTION = /authoritatively absent.*operator action required/;
const NO_READER = "pay-dem retained success cannot be confirmed without a prepared-transfer reader";
const NODE_DEBIT_FEE = "1000000000";

describe("the store's recovery of an expired pay-dem intent", () => {
  it("an expired payment intent is not settled by a reconciler whose success the node record does not show", async () => {
    const request = requestFor("expired-no-debit");
    await payAndLoseOutcome(request);
    setEditRecord(withoutPayerDebit);
    const first = await restartedBridge({ reconcile: reconcileByKey });

    await expect(first.bridge(request)).rejects.toThrow("the confirmed record's balance edits do not show the payer's debit");
    expect(reconcileByKey).toHaveBeenCalledTimes(1);
    expect(first.effects()).toMatchObject({ outcomes: 0, signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toBeNull();

    setEditRecord((edits) => edits);
    const second = await restartedBridge({ reconcile: reconcileByKey, restartNumber: 2 });
    const settled = await second.bridge(request);
    expectPublicSuccess(settled);
    expect(settled.networkFeeOs).toBe(NODE_DEBIT_FEE);
    expect(second.effects()).toMatchObject({ outcomes: 1, signed: 1, broadcastCalls: 1 });
    const persisted = await outcomeOf(request);
    expect(persisted).toMatchObject({ ok: true, txHash: journal[0]!.txHash, blockNumber: BLOCK, networkFeeOs: NODE_DEBIT_FEE });
    expect(persisted).not.toHaveProperty("recordFeeOs");
    expect(persisted).not.toHaveProperty("totalDebitOs");
  });

  it("an expired intent recovered on a bridge without the prepared-transfer reader is left unresolved", async () => {
    const request = requestFor("expired-no-reader");
    await payAndLoseOutcome(request);
    const { bridge, effects } = await restartedBridge({ reconcile: reconcileByKey, readPreparedTransfers: null });

    await expect(bridge(request)).rejects.toThrow(NO_READER);
    expect(reconcileByKey).toHaveBeenCalledTimes(1);
    expect(effects()).toMatchObject({ outcomes: 0, signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toBeNull();
  });

  it("a recovered success takes its fee from the node, not from the reconciler", async () => {
    setConfirmedFee(DECLARED_FEE);
    const request = requestFor("expired-fees");
    await payAndLoseOutcome(request);
    expect(journal[0]).not.toHaveProperty("confirmedRecordFeeOs");

    const misreporting = await restartedBridge({ reconcile: reconcileByKeyReporting({ networkFeeOs: "1" }) });
    await expect(misreporting.bridge(request)).rejects.toThrow("the reported fee differs from the debit the node record shows");
    expect(misreporting.effects()).toMatchObject({ outcomes: 0, signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toBeNull();

    const silent = await restartedBridge({ reconcile: reconcileByKey, restartNumber: 2 });
    await expect(silent.bridge(request)).resolves.toMatchObject({ ok: true, networkFeeOs: NODE_DEBIT_FEE });
    expect(silent.effects()).toMatchObject({ outcomes: 1, signed: 1, broadcastCalls: 1 });
    const persisted = await outcomeOf(request);
    expect(persisted).toMatchObject({ networkFeeOs: NODE_DEBIT_FEE });
    expect(persisted).not.toHaveProperty("recordFeeOs");
  });

  it("a checked recovered success whose outcome write fails is checked again on the next recovery and nothing is sent", async () => {
    const request = requestFor("expired-write-lost");
    await payAndLoseOutcome(request);
    const first = await restartedBridge({ reconcile: reconcileByKey });
    vi.mocked(log.putOutcome).mockRejectedValueOnce(new Error("process died before the recovered outcome was recorded"));

    await expect(first.bridge(request)).rejects.toThrow(/process died/);
    await expect(outcomeOf(request)).resolves.toBeNull();

    const second = await restartedBridge({ reconcile: reconcileByKey, restartNumber: 2 });
    expectPublicSuccess(await second.bridge(request));
    expect(second.readPreparedTransfers).toHaveBeenCalled();
    expect(second.effects()).toMatchObject({ signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toMatchObject({ ok: true, networkFeeOs: NODE_DEBIT_FEE });
  });

  it("absence and a permanent failure from the reconciler behave as before", async () => {
    recordFailedSends();
    const request = requestFor("expired-failed");
    await payAndLoseOutcome(request);
    const { txHash, nonce } = journal[0]!;

    const absent = await restartedBridge({ reconcile: vi.fn<PayDemSettlementReconcile>(async () => null) });
    await expect(absent.bridge(request)).rejects.toThrow(OPERATOR_ACTION);
    expect(absent.effects()).toMatchObject({ outcomes: 0, signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toBeNull();

    const failureProof = {
      kind: "demos-failed-record" as const, txHash, nonce, blockNumber: BLOCK,
      payer: PAYER.slice(2), payee: PAYEE.slice(2), amountOs: AMOUNT_OS,
    };
    const failed = await restartedBridge({
      reconcile: vi.fn<PayDemSettlementReconcile>(async () => ({
        ok: false as const, txHash, chainId: "demos", payer: PAYER.slice(2), payee: PAYEE.slice(2),
        errorClass: "permanent" as const, failureProof, blockNumber: BLOCK, txRefKind: "demos", amountOs: AMOUNT_OS,
      })),
      restartNumber: 2,
    });
    const expected = { ok: false, txHash, errorClass: "permanent", failureProof, blockNumber: BLOCK };
    await expect(failed.bridge(request)).resolves.toMatchObject(expected);
    expect(failed.readPreparedTransfers).not.toHaveBeenCalled();
    expect(failed.effects()).toMatchObject({ outcomes: 1, signed: 1, broadcastCalls: 1 });
    await expect(outcomeOf(request)).resolves.toMatchObject(expected);
  });
});

// The confirmed native send node2 served, as recorded (post-fork, numeric fees).
const node2 = JSON.parse(readFileSync(
  new URL("../fixtures/demos-node2-records.json", import.meta.url),
  "utf8",
)) as { getTxByHash: Record<string, { response: RecordedTransaction }> };
interface RecordedTransaction {
  hash: string;
  blockNumber: number;
  content: { from: string; to: string; data: unknown[] } & Record<string, unknown>;
  signature: { type: string; data: string };
}
const RECORDED_HASH = "330dcf1dac0839ebc138d5e2a0db6db7b9567d769c8d4bd987b0d72d7d905918";
const RECORDED_PAYER = "c0a58599ceaeba18f9c450133631cce4c45f4dc7a59c8026331504da3a913c2a";
const RECORDED_PAYEE = "706b89f5e2d56498a90bc3a209842b0bd0e22ce06bb4df7c27805e655614e5f1";
const RECORDED_NONCE = 28;
const RECORDED_BLOCK = 498_447;
const recorded = (): RecordedTransaction => structuredClone(node2.getTxByHash[RECORDED_HASH]!.response);

/** The Demos stand-in signs, confirms and reads back the recorded transfer. */
function answerWithRecordedTransfer() {
  setWalletAddress(`0x${RECORDED_PAYER}`);
  const { content, signature } = recorded();
  // The wallet signs the post-fork wire amount as an OS string; the node's
  // projection of the same send carries it as a number. The signature is the
  // recorded one, which the payer made over this hash.
  demosSdk.transfer.mockResolvedValue({
    hash: RECORDED_HASH,
    content: { type: "native", from: content.from, to: content.to, amount: "9500000000", nonce: RECORDED_NONCE, data: content.data },
    signature,
  });
  demosSdk.confirm.mockResolvedValue({ response: { data: { transaction: { hash: RECORDED_HASH, content } } } });
  demosSdk.nodeCall.mockResolvedValue({ state: "included", blockNumber: RECORDED_BLOCK });
  demosSdk.getTxByHash.mockImplementation(async (hash: string) => (hash === RECORDED_HASH ? recorded() : null));
}

describe("the store's recovery of an expired intent over a recorded node record", () => {
  it("the recorded node2 record settles an expired intent", async () => {
    answerWithRecordedTransfer();
    const request: SettleRequest = {
      rail: "pay-dem", phase: "pay-dem", phaseIndex: 0, jobId: "expired-node2", amount: "9.5", asset: "DEM",
      payee: `did:demos:agent:${RECORDED_PAYEE}`, expectedPayee: `0x${RECORDED_PAYEE}`,
    };
    await payAndLoseOutcome(request);
    expect(journal[0]).toMatchObject({ txHash: RECORDED_HASH, nonce: RECORDED_NONCE });

    const { bridge, effects } = await restartedBridge({ reconcile: reconcileByKey });
    await expect(bridge(request)).resolves.toMatchObject({
      ok: true, txHash: RECORDED_HASH, blockNumber: RECORDED_BLOCK, networkFeeOs: "1000000000",
    });
    expect(effects()).toMatchObject({ outcomes: 1 });
    const persisted = vi.mocked(log.putOutcome).mock.calls.map(([write]) => write.result);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ ok: true, blockNumber: RECORDED_BLOCK, networkFeeOs: "1000000000" });
  });
});
