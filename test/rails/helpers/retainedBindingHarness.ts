import { expect, vi } from "vitest";

import {
  createIdempotencyStore,
  createInMemorySettlementLog,
  settlementKey,
  type SettlementLog,
} from "../../../src/rails/idempotency.js";
import {
  createPayDemRail,
  payDemSettle,
  type PayDemPreparedTransfer,
  type PayDemRail,
  type PayDemSettlementReconcile,
  type PayDemSettlementRecoveryContext,
} from "../../../src/rails/payDem.js";
import type { SettleRequest } from "../../../src/rails/settlementTypes.js";
import { createTestEd25519Signer } from "../../helpers/ed25519-test-signer.js";
import { nodeBroadcastAnswer } from "../../helpers/node-transaction-answer.mjs";
import { nativeSendEdits, type NativeSendEdit } from "../../support/payDemEdits.js";

// A pay-dem payment over the real rail, bridge and settlement store, with only
// the Demos node simulated. The journal, the settlement log and the node
// survive a restart; everything else is rebuilt. A test file that imports this
// module mocks the Demos SDK with `MockDemos` and calls `resetRetainedHarness`
// before each test and `restoreRetainedHarness` after it.

const SIGNER = createTestEd25519Signer();
export const PAYER = SIGNER.address;
export const PAYEE = `0x${"cd".repeat(32)}`;
export const NONCE = 7;
export const BLOCK = 42;
export const AMOUNT_OS = "1000000000";
export const LEASE_MS = 30_000;
export const CRASH_AT = 1_000;
// Short observation bounds for rows that end when the node never proves execution.
export const SHORT_READS = { inclusionTimeoutMs: 40, transactionRecordTimeoutMs: 40, inclusionPollIntervalMs: 5 };

export interface NodeRecord { status: "pending" | "confirmed" | "failed"; transaction: Record<string, unknown>; blockNumber: number }

/** The mocked Demos SDK functions the rail calls; `MockDemos` exposes them. */
export const demosSdk = {
  broadcast: vi.fn(),
  confirm: vi.fn(),
  connect: vi.fn(),
  connectWallet: vi.fn(),
  getNetworkInfo: vi.fn(),
  getTxByHash: vi.fn(),
  nodeCall: vi.fn(),
  transfer: vi.fn(),
  waitForNonce: vi.fn(),
};

let walletAddress = PAYER;

/** The Demos SDK client the rail builds, answering from `demosSdk` and the harness's wallet address. */
export class MockDemos {
  _doPost = vi.fn();
  readonly tx = { confirm: demosSdk.confirm };
  readonly broadcast = demosSdk.broadcast;
  readonly connect = demosSdk.connect;
  readonly connectWallet = demosSdk.connectWallet;
  readonly getNetworkInfo = demosSdk.getNetworkInfo;
  readonly getTxByHash = demosSdk.getTxByHash;
  readonly nodeCall = (message: string, args?: Record<string, unknown>) =>
    message === "getNetworkInfo" ? demosSdk.getNetworkInfo() : demosSdk.nodeCall(message, args);
  readonly transfer = demosSdk.transfer;
  readonly waitForNonce = demosSdk.waitForNonce;

  getAddress(): string {
    return walletAddress;
  }
}

export let node: Map<string, NodeRecord>;
export let journal: PayDemPreparedTransfer[];
export let log: SettlementLog;
export let signed: number;
export let broadcastCalls: number;
// The fee the confirmation declares; when set, the confirmation also carries
// the send's edits, so the rail reports a confirmed debit and declared fee.
let confirmedFee: Record<string, string> | undefined;
// Changes the balance edits the node's record of a send shows.
let editRecord: (edits: NativeSendEdit[]) => NativeSendEdit[];
// Numbers each test's node address; `resetRetainedHarness` moves it on.
export let rpcCounter = 0;

/** Sets the fee the confirmation declares; `undefined` confirms the signed body unchanged. */
export const setConfirmedFee = (fee: Record<string, string> | undefined) => { confirmedFee = fee; };
/** Sets the change applied to the balance edits of every node record of a send. */
export const setEditRecord = (edit: (edits: NativeSendEdit[]) => NativeSendEdit[]) => { editRecord = edit; };
/** Sets the address the Demos wallet reports as its own. */
export const setWalletAddress = (address: string) => { walletAddress = address; };

/** The transaction hash the stand-in wallet gives its `ordinal`-th signed send. */
export const hashOf = (ordinal: number) => ordinal.toString(16).padStart(2, "0").repeat(32);
const sendEdits = (content: Record<string, unknown>) =>
  nativeSendEdits({ payer: String(content.from), payee: String(content.to), amount: String(content.amount) });

/** Starts a test with an empty node, journal and log, and the stand-in's default answers. */
export function resetRetainedHarness() {
  vi.clearAllMocks();
  node = new Map();
  journal = [];
  log = createInMemorySettlementLog();
  signed = 0;
  broadcastCalls = 0;
  confirmedFee = undefined;
  editRecord = (edits) => edits;
  walletAddress = PAYER;
  rpcCounter += 1;

  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { params: [{ data: { hash: string } }] };
    return new Response(JSON.stringify({ result: 200, response: await demosSdk.getTxByHash(body.params[0].data.hash) }));
  }));
  demosSdk.connect.mockResolvedValue(undefined);
  demosSdk.connectWallet.mockResolvedValue(undefined);
  demosSdk.getNetworkInfo.mockResolvedValue({
    forks: {
      osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
      signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
    },
    chainId: 1,
  });
  demosSdk.waitForNonce.mockResolvedValue(undefined);
  demosSdk.transfer.mockImplementation(async (to: string, amountOs: bigint) => {
    signed += 1;
    const hash = hashOf(signed);
    const content = {
      nonce: NONCE + signed - 1, type: "native", from: PAYER, to, amount: amountOs.toString(),
      data: ["native", { nativeOperation: "send", args: [to, amountOs.toString()] }],
    };
    return {
      hash,
      content: { ...content, gcr_edits: sendEdits(content) },
      signature: SIGNER.signHash(hash),
    };
  });
  demosSdk.confirm.mockImplementation(async (input: { hash: string; content: Record<string, unknown> }) => {
    const { gcr_edits: signedEdits, ...content } = input.content;
    void signedEdits;
    return { response: { data: { transaction: { hash: input.hash, content: confirmedFee === undefined ? content : {
      ...content, transaction_fee: confirmedFee, gcr_edits: sendEdits(content),
    } } } } };
  });
  demosSdk.broadcast.mockImplementation(async (validity: {
    response: { data: { transaction: { hash: string; content: Record<string, unknown> } } };
  }) => {
    broadcastCalls += 1;
    const { transaction } = validity.response.data;
    node.set(transaction.hash, { status: "confirmed", transaction, blockNumber: BLOCK });
    return nodeBroadcastAnswer(transaction.hash);
  });
  demosSdk.nodeCall.mockImplementation(async (_message: string, args: { hash: string }) => {
    const record = node.get(args.hash);
    return record?.status === "confirmed"
      ? { state: "included", blockNumber: record.blockNumber }
      : { state: "not_found" };
  });
  demosSdk.getTxByHash.mockImplementation(async (hash: string) => {
    const record = node.get(hash);
    if (record === undefined) return null;
    const content = record.transaction.content as Record<string, unknown>;
    return {
      ...record.transaction,
      content: { ...content, nonce: String(content.nonce), gcr_edits: editRecord(sendEdits(content)) },
      status: record.status,
      blockNumber: record.blockNumber,
    };
  });
}

/** Removes the `fetch` stub `resetRetainedHarness` installs. */
export function restoreRetainedHarness() {
  vi.unstubAllGlobals();
}

export const requestFor = (jobId: string): SettleRequest => ({
  rail: "pay-dem", phase: "pay-dem", phaseIndex: 0, jobId, amount: "1", asset: "DEM",
  payee: `did:demos:agent:${PAYEE.slice(2)}`, expectedPayee: PAYEE,
});
export const keyOf = (request: SettleRequest) => settlementKey(request.rail, request.jobId, request.phaseIndex ?? 0);
export const auditOf = (request: SettleRequest, ok = true): SettleRequest => ({
  ...request, recoveryOnly: true,
  priorAttempts: [{ txHash: journal[0]?.txHash ?? "", chainId: "demos", ok }],
});
/** Adds the confirmed debit and declared fee a caller's journal may keep with the first saved transfer. */
export const journalConfirmedFees = () => {
  journal[0] = { ...journal[0]!, confirmedTotalDebitOs: "2000000000", confirmedRecordFeeOs: "2000000000" };
};
export const journalFor = async (key: string) => journal.filter((prepared) => prepared.recovery?.settlementKey === key);
export type ReadPreparedTransfers = (key: string) => Promise<readonly PayDemPreparedTransfer[]>;

/** The documented recipe's reconciler: it reads the same journal and node the bridge reads. */
export const reconcileFromJournalAndNode = async (context: Readonly<PayDemSettlementRecoveryContext>) => {
  if (context.txHash === undefined) throw new Error("no transaction hash to reconcile");
  const prepared = journal.find((entry) =>
    entry.recovery?.settlementKey === context.settlementKey && entry.txHash === context.txHash);
  if (prepared === undefined) throw new Error(`no journal entry for ${context.txHash}`);
  const record = node.get(prepared.txHash);
  if (record === undefined) return null;
  if (record.status !== "confirmed") throw new Error(`transfer is still ${record.status} at the node`);
  const content = record.transaction.content as { nonce: number; from: string; to: string; amount: string };
  if (content.nonce !== prepared.nonce) throw new Error("node record carries another nonce");
  return {
    ok: true as const, txHash: prepared.txHash, payer: content.from, payee: content.to,
    chainId: "demos", amountOs: content.amount, blockNumber: BLOCK, txRefKind: "demos",
    finality: { model: "bft-final" as const }, execution: "executed" as const,
  };
};

/**
 * A reconciler that reads neither the journal nor the node and reports the
 * unaltered payment as executed, so only the bridge's own reads can refuse it.
 */
export const reconcileWithoutReading = vi.fn(async (context: Readonly<PayDemSettlementRecoveryContext>) => ({
  ok: true as const, txHash: context.txHash ?? "", payer: PAYER, payee: PAYEE, chainId: "demos",
  amountOs: AMOUNT_OS, blockNumber: BLOCK, txRefKind: "demos",
  finality: { model: "bft-final" as const }, execution: "executed" as const,
}));

export interface RailOptions {
  timing?: Partial<typeof SHORT_READS> & { nonceVisibilityTimeoutMs?: number };
  network?: string;
  maxTotalDebitOs?: bigint;
  journaled?: boolean;
}

/** Builds the real pay-dem rail over the simulated node, journalling into `journal` unless `journaled` is false. */
export async function buildRail(options: RailOptions = {}) {
  return createPayDemRail({
    rpc: `https://retained-binding-${rpcCounter}.test`,
    secret: "test-secret",
    ...options.timing,
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.maxTotalDebitOs === undefined ? {} : { maxTotalDebitOs: options.maxTotalDebitOs }),
    ...(options.journaled === false ? {} : {
      journalPreparedTransfer: async (prepared: Readonly<PayDemPreparedTransfer>) => { journal.push(prepared); },
    }),
  });
}

export interface AuditOptions {
  rail?: PayDemRail;
  reconcile?: PayDemSettlementReconcile;
  readPreparedTransfers?: ReadPreparedTransfers | null;
  timing?: Partial<typeof SHORT_READS>;
  restartNumber?: number;
  network?: string;
  allowUnjournaled?: boolean;
}

/** A restarted process: a new rail, store and bridge over the surviving log, journal and node. */
export async function restartedBridge(options: AuditOptions = {}) {
  const rail = options.rail ?? await buildRail({ timing: options.timing });
  const claimIntent = vi.spyOn(log, "claimIntent");
  const putOutcome = vi.spyOn(log, "putOutcome");
  const store = createIdempotencyStore(log, {
    now: () => CRASH_AT + (options.restartNumber ?? 1) * 2 * LEASE_MS, leaseDurationMs: LEASE_MS,
  });
  const once = vi.spyOn(store, "once");
  const readPreparedTransfers = options.readPreparedTransfers === undefined
    ? vi.fn(journalFor)
    : options.readPreparedTransfers;
  const bridge = payDemSettle(rail, options.network === undefined ? {} : { network: options.network }, {
    store,
    reconcile: options.reconcile ?? reconcileFromJournalAndNode,
    ...(readPreparedTransfers === null ? {} : { readPreparedTransfers }),
    ...(options.allowUnjournaled === true ? { allowUnjournaled: true } : {}),
  });
  const effects = () => ({
    claims: claimIntent.mock.calls.length, outcomes: putOutcome.mock.calls.length,
    onces: once.mock.calls.length, signed, broadcastCalls,
  });
  return { bridge, effects, readPreparedTransfers };
}

export const NO_NEW_EFFECTS = { claims: 0, outcomes: 0, onces: 0, signed: 1, broadcastCalls: 1 };

/** Pay once through the real rail; the process dies before the outcome is recorded. */
export async function payAndLoseOutcome(request: SettleRequest, railOptions: RailOptions = {}) {
  const rail = await buildRail(railOptions);
  const store = createIdempotencyStore({
    ...log, putOutcome: async () => { throw new Error("process died before the outcome was recorded"); },
  }, { now: () => CRASH_AT, leaseDurationMs: LEASE_MS });
  await expect(payDemSettle(rail, {}, { store, reconcile: reconcileFromJournalAndNode, readPreparedTransfers: journalFor })(request))
    .rejects.toThrow(/process died/);
  expect(journal).toHaveLength(1);
  demosSdk.getTxByHash.mockClear();
  demosSdk.nodeCall.mockClear();
}

export const expectPublicSuccess = (result: Awaited<ReturnType<ReturnType<typeof payDemSettle>>>) => {
  expect(result).toMatchObject({ ok: true, txHash: journal[0]?.txHash, blockNumber: BLOCK, payee: PAYEE });
  expect(result).not.toHaveProperty("execution");
  expect(result).not.toHaveProperty("amountOs");
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.finality)).toBe(true);
};

/** The status index reports every stored record as included, failed ones too, as the node does. */
export const statusIncluded = () => {
  demosSdk.nodeCall.mockImplementation(async (_message: string, args: { hash: string }) =>
    ({ state: "included", blockNumber: node.get(args.hash)?.blockNumber ?? BLOCK }));
};

// The confirmation declares network + rpc fees of 2 DEM; the node's edits
// remove the amount and a 1 DEM gas burn unless a test changes the burn.
export const DECLARED_FEE = { network_fee: "1000000000", rpc_fee: "1000000000", additional_fee: "0" };
export const withoutPayerDebit = (edits: NativeSendEdit[]) => edits.filter((edit) => edit.operation !== "remove");
export const NO_PAYER_DEBIT = "the confirmed record's balance edits do not show the payer's debit";

/** The node records every later send as failed while its status index reports it included. */
export const recordFailedSends = () => {
  demosSdk.broadcast.mockImplementation(async (validity: {
    response: { data: { transaction: { hash: string; content: Record<string, unknown> } } };
  }) => {
    broadcastCalls += 1;
    const { transaction } = validity.response.data;
    node.set(transaction.hash, { status: "failed", transaction, blockNumber: BLOCK });
    return nodeBroadcastAnswer(transaction.hash);
  });
  statusIncluded();
};

/** Reads the outcome the settlement log holds for a 1 DEM request, or null when it holds none. */
export const outcomeOf = (request: SettleRequest) =>
  createIdempotencyStore(log, { now: () => CRASH_AT, leaseDurationMs: LEASE_MS }).readOutcome!(keyOf(request), {
    bindingVersion: "1", railId: "pay-dem", jobId: request.jobId, phaseIndex: 0, phase: "pay-dem",
    amount: AMOUNT_OS, agreementAsset: "DEM", settlementAsset: "DEM", payer: PAYER.slice(2), payee: PAYEE.slice(2),
    network: "demos", finality: { model: "bft-final" },
  });
