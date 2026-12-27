import { dirname } from "node:path";
import { types as nodeTypes } from "node:util";

import {
  createPayDemRail,
  PayDemIncludedNonceVisibilityError,
  payDemConfirmedTotalDebitOs,
  type PayDemPreparedTransfer,
  type PayDemRailConfig,
} from "../../src/rails/payDem.js";
import {
  executeFundedRun,
  openFundedRun,
  readFundedRunCheckpoint,
  recordFundedRunCheckpoint,
  recordFundedRunOutcome,
  type ArmedFundedRun,
} from "./funded-run-marker.js";

const INTEGER_RE = /^[1-9][0-9]{0,31}$/;
const ADDRESS_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const TX_HASH_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const PREPARED_CHECKPOINT = "pay-dem-prepared";
const FUNDED_INCLUSION_TIMEOUT_MS = 180_000;

/** Create the funded live rail with a longer inclusion budget; propagate SDK validation errors. */
export function createPayDemFundedRail(config: Omit<PayDemRailConfig, "inclusionTimeoutMs">) {
  return createPayDemRail({ ...config, inclusionTimeoutMs: FUNDED_INCLUSION_TIMEOUT_MS });
}

export interface PayDemFundedRunIntent {
  directory: string;
  runId: string;
  payer: string;
  payee: string;
  amountOs: string;
  maxTotalDebitOs: string;
  network: "demos";
}

export type PayDemFundedRunOutcome =
  | { status: "included"; txHash: string; blockNumber: number }
  | {
      status: "unresolved";
      reason: "inclusion-not-observed";
      txHash?: string;
    };

export interface PayDemFundedPreparedTransfer {
  txHash: string;
  nonce: number;
  payer: string;
  payee: string;
  amountOs: string;
  denomination: "os" | "dem";
  maxTotalDebitOs: string;
  confirmedTotalDebitOs?: string;
  confirmedRecordFeeOs?: string;
  network: "demos";
}

/** Reads the node's transaction record (`getTxByHash`) for a hash. */
export type PayDemNodeRecordReader = (txHash: string) => Promise<unknown>;

export type PayDemPreparedTransferJournal = (
  prepared: Readonly<PayDemPreparedTransfer>,
) => Promise<void>;

function snapshotDataRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      nodeTypes.isProxy(value)) return undefined;
  try {
    if (Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) {
      return undefined;
    }
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable || !("value" in descriptor) ||
          descriptor.value === undefined) return undefined;
      Object.defineProperty(snapshot, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key));
}

function canonicalAddress(value: unknown, code: string): string {
  if (typeof value !== "string") throw new Error(`pay-dem-live:${code}-invalid`);
  const match = value.match(ADDRESS_RE);
  if (!match) throw new Error(`pay-dem-live:${code}-invalid`);
  return match[1]!.toLowerCase();
}

function canonicalTxHash(value: unknown, code = "outcome"): string {
  if (typeof value !== "string") {
    throw new Error(`pay-dem-live:${code}-tx-hash-invalid`);
  }
  const match = value.match(TX_HASH_RE);
  if (!match) throw new Error(`pay-dem-live:${code}-tx-hash-invalid`);
  return match[1]!.toLowerCase();
}

function captureIntent(value: unknown): PayDemFundedRunIntent {
  const snapshot = snapshotDataRecord(value);
  if (!snapshot || !exactKeys(snapshot, [
    "directory",
    "runId",
    "payer",
    "payee",
    "amountOs",
    "maxTotalDebitOs",
    "network",
  ]) || typeof snapshot.directory !== "string" ||
      typeof snapshot.runId !== "string" || snapshot.network !== "demos" ||
      typeof snapshot.amountOs !== "string" || !INTEGER_RE.test(snapshot.amountOs) ||
      typeof snapshot.maxTotalDebitOs !== "string" ||
      !INTEGER_RE.test(snapshot.maxTotalDebitOs)) {
    throw new Error("pay-dem-live:funded-intent-invalid");
  }
  if (BigInt(snapshot.maxTotalDebitOs) < BigInt(snapshot.amountOs)) {
    throw new Error("pay-dem-live:max-total-debit-below-amount");
  }
  return {
    directory: snapshot.directory,
    runId: snapshot.runId,
    payer: canonicalAddress(snapshot.payer, "marker-payer"),
    payee: canonicalAddress(snapshot.payee, "marker-payee"),
    amountOs: snapshot.amountOs,
    maxTotalDebitOs: snapshot.maxTotalDebitOs,
    network: "demos",
  };
}

function capturePreparedTransfer(
  value: unknown,
  intent: Readonly<Pick<
    PayDemFundedRunIntent,
    "payer" | "payee" | "amountOs" | "maxTotalDebitOs" | "network"
  >>,
): PayDemFundedPreparedTransfer {
  const snapshot = snapshotDataRecord(value);
  if (!snapshot || !exactKeys(snapshot, [
    "txHash",
    "nonce",
    "payer",
    "payee",
    "amountOs",
    "denomination",
    "maxTotalDebitOs",
    "network",
  ], ["confirmedTotalDebitOs", "confirmedRecordFeeOs"]) || !Number.isSafeInteger(snapshot.nonce) || (snapshot.nonce as number) < 0 ||
      Object.is(snapshot.nonce, -0) || typeof snapshot.amountOs !== "string" ||
      !INTEGER_RE.test(snapshot.amountOs) ||
      typeof snapshot.maxTotalDebitOs !== "string" ||
      !INTEGER_RE.test(snapshot.maxTotalDebitOs) ||
      (snapshot.confirmedTotalDebitOs !== undefined &&
        (typeof snapshot.confirmedTotalDebitOs !== "string" ||
          !/^[1-9][0-9]*$/.test(snapshot.confirmedTotalDebitOs) ||
          BigInt(snapshot.confirmedTotalDebitOs) < BigInt(snapshot.amountOs) ||
          BigInt(snapshot.confirmedTotalDebitOs) > BigInt(snapshot.maxTotalDebitOs))) ||
      (snapshot.confirmedRecordFeeOs !== undefined &&
        (snapshot.confirmedTotalDebitOs === undefined ||
          typeof snapshot.confirmedRecordFeeOs !== "string" ||
          !/^(?:0|[1-9][0-9]*)$/.test(snapshot.confirmedRecordFeeOs))) ||
      (snapshot.denomination !== "os" && snapshot.denomination !== "dem") ||
      snapshot.network !== "demos") {
    throw new Error("pay-dem-live:prepared-transfer-invalid");
  }
  const prepared = {
    txHash: canonicalTxHash(snapshot.txHash, "prepared"),
    nonce: snapshot.nonce as number,
    payer: canonicalAddress(snapshot.payer, "prepared-payer"),
    payee: canonicalAddress(snapshot.payee, "prepared-payee"),
    amountOs: snapshot.amountOs,
    denomination: snapshot.denomination as "os" | "dem",
    maxTotalDebitOs: snapshot.maxTotalDebitOs,
    ...(snapshot.confirmedTotalDebitOs === undefined
      ? {} : { confirmedTotalDebitOs: snapshot.confirmedTotalDebitOs }),
    ...(snapshot.confirmedRecordFeeOs === undefined
      ? {} : { confirmedRecordFeeOs: snapshot.confirmedRecordFeeOs }),
    network: "demos" as const,
  };
  if (
    prepared.payer !== intent.payer ||
    prepared.payee !== intent.payee ||
    prepared.amountOs !== intent.amountOs ||
    prepared.maxTotalDebitOs !== intent.maxTotalDebitOs ||
    prepared.network !== intent.network
  ) {
    throw new Error("pay-dem-live:prepared-transfer-intent-mismatch");
  }
  return prepared;
}

function captureOutcome(value: unknown): PayDemFundedRunOutcome {
  const snapshot = snapshotDataRecord(value);
  if (!snapshot || typeof snapshot.status !== "string") {
    throw new Error("pay-dem-live:outcome-invalid");
  }
  if (snapshot.status === "included" &&
      exactKeys(snapshot, ["status", "txHash", "blockNumber"]) &&
      Number.isSafeInteger(snapshot.blockNumber) &&
      (snapshot.blockNumber as number) >= 0) {
    return {
      status: "included",
      txHash: canonicalTxHash(snapshot.txHash),
      blockNumber: snapshot.blockNumber as number,
    };
  }
  if (snapshot.status === "unresolved" &&
      exactKeys(snapshot, ["status", "reason"], ["txHash"]) &&
      snapshot.reason === "inclusion-not-observed") {
    return {
      status: "unresolved",
      reason: "inclusion-not-observed",
      ...(Object.hasOwn(snapshot, "txHash")
        ? { txHash: canonicalTxHash(snapshot.txHash) }
        : {}),
    };
  }
  throw new Error("pay-dem-live:outcome-invalid");
}

/** Arm the shared durable guard with a pay-DEM-specific, validated public intent. */
export async function executePayDemFundedRun<T>(
  input: Readonly<PayDemFundedRunIntent>,
  operation: (
    marker: Readonly<ArmedFundedRun>,
    journalPreparedTransfer: PayDemPreparedTransferJournal,
  ) => Promise<T>,
  readNodeRecord?: PayDemNodeRecordReader,
): Promise<Readonly<{ marker: Readonly<ArmedFundedRun>; result: T }>> {
  const captured = captureIntent(input);
  return executeFundedRun({
    directory: captured.directory,
    operation: "pay-dem-funded-e2e",
    runId: captured.runId,
    details: {
      amountOs: captured.amountOs,
      maxTotalDebitOs: captured.maxTotalDebitOs,
      network: captured.network,
      payer: captured.payer,
      payee: captured.payee,
    },
  }, async (marker) => {
    const journalPreparedTransfer: PayDemPreparedTransferJournal = async (value) => {
      const prepared = capturePreparedTransfer(value, captured);
      await recordFundedRunCheckpoint(marker, {
        name: PREPARED_CHECKPOINT,
        details: { ...prepared },
      });
    };
    try {
      return await operation(marker, journalPreparedTransfer);
    } catch (error) {
      if (error instanceof PayDemIncludedNonceVisibilityError) {
        // Without a block number or a node reader the debit cannot be read,
        // so the transfer is kept as unresolved rather than recorded included.
        if (error.blockNumber === undefined || readNodeRecord === undefined) {
          await recordPayDemFundedRunOutcome(marker, {
            status: "unresolved",
            reason: "inclusion-not-observed",
            txHash: error.txHash,
          });
        } else {
          await recordPayDemFundedRunOutcome(marker, {
            status: "included",
            txHash: error.txHash,
            blockNumber: error.blockNumber,
          }, readNodeRecord);
        }
      }
      throw error;
    }
  });
}

/**
 * Validate pay-DEM reconciliation facts before recording the generic outcome.
 * `included` is recorded only after the node's own transaction record, read
 * through `readNodeRecord`, shows the payer's debit for the journalled
 * transfer, within its authorised maximum.
 */
export async function recordPayDemFundedRunOutcome(
  marker: Readonly<ArmedFundedRun>,
  outcome: Readonly<Extract<PayDemFundedRunOutcome, { status: "unresolved" }>>,
): Promise<void>;
export async function recordPayDemFundedRunOutcome(
  marker: Readonly<ArmedFundedRun>,
  outcome: Readonly<PayDemFundedRunOutcome>,
  readNodeRecord: PayDemNodeRecordReader,
): Promise<void>;
export async function recordPayDemFundedRunOutcome(
  marker: Readonly<ArmedFundedRun>,
  outcome: Readonly<PayDemFundedRunOutcome>,
  readNodeRecord?: PayDemNodeRecordReader,
): Promise<void> {
  const captured = captureOutcome(outcome);
  if (captured.status === "included") {
    if (readNodeRecord === undefined) throw new Error("pay-dem-live:included-node-reader-missing");
    const prepared = await readPayDemFundedPreparedTransfer(marker);
    if (prepared.txHash !== captured.txHash) {
      throw new Error("pay-dem-live:included-tx-hash-mismatch");
    }
    const debitOs = payDemConfirmedTotalDebitOs(await readNodeRecord(captured.txHash), {
      txHash: captured.txHash,
      nonce: prepared.nonce,
      blockNumber: captured.blockNumber,
      payer: prepared.payer,
      payee: prepared.payee,
      amountOs: prepared.amountOs,
    });
    if (debitOs === null || BigInt(debitOs) > BigInt(prepared.maxTotalDebitOs)) {
      throw new Error("pay-dem-live:included-node-debit-missing");
    }
  }
  await recordFundedRunOutcome(marker, {
    status: captured.status,
    details: captured.status === "included"
      ? { txHash: captured.txHash, blockNumber: captured.blockNumber }
      : {
          reason: captured.reason,
          ...(captured.txHash === undefined ? {} : { txHash: captured.txHash }),
        },
  });
}

/**
 * Recover the immutable pre-broadcast identity for read-only chain
 * reconciliation. This is deliberately not a resubmission primitive: a crash
 * after the checkpoint cannot distinguish "before broadcast call" from
 * "broadcast accepted, response lost", so callers must only observe `txHash`
 * and must never submit a newly signed or reconstructed transfer under this
 * wallet/run id.
 */
export async function readPayDemFundedPreparedTransfer(
  marker: Readonly<ArmedFundedRun>,
): Promise<Readonly<PayDemFundedPreparedTransfer>> {
  const recovered = await readFundedRunCheckpoint(marker, PREPARED_CHECKPOINT);
  if (recovered.intent.operation !== "pay-dem-funded-e2e") {
    throw new Error("pay-dem-live:prepared-transfer-intent-mismatch");
  }
  const intent = captureIntent({
    directory: dirname(marker.markerPath),
    runId: recovered.intent.runId,
    ...recovered.intent.details,
  });
  return Object.freeze(capturePreparedTransfer(recovered.details, intent));
}

/**
 * Reopen a prior funded attempt from public operator input after process loss.
 * This returns observation coordinates only; it never authorises settlement or
 * reconstructs the signed transaction.
 */
export async function reopenPayDemFundedRun(
  input: Readonly<PayDemFundedRunIntent>,
): Promise<Readonly<{
  marker: Readonly<ArmedFundedRun>;
  prepared: Readonly<PayDemFundedPreparedTransfer>;
}>> {
  const captured = captureIntent(input);
  const marker = await openFundedRun({
    directory: captured.directory,
    operation: "pay-dem-funded-e2e",
    runId: captured.runId,
    details: {
      amountOs: captured.amountOs,
      maxTotalDebitOs: captured.maxTotalDebitOs,
      network: captured.network,
      payer: captured.payer,
      payee: captured.payee,
    },
  });
  const prepared = await readPayDemFundedPreparedTransfer(marker);
  return Object.freeze({ marker, prepared });
}
