import { types as nodeTypes } from "node:util";

import { hasDefinitiveDemosFailure } from "../agent/settlementFailure.js";
import { createPayDemExecutionAuthority } from "./payDemExecutionAuthority.js";
import type {
  DemosFailedRecordProof,
  SettleRequest,
  SettleResult,
  SettlementRecoveryAttempt,
} from "./settlementTypes.js";
import { baseUnits } from "../canonical/index.js";
import {
  snapshotCanonicalJsonRead,
  snapshotWireJsonRead,
} from "../canonical/snapshot.js";
import { DacsError } from "../errors.js";
import { decodeDemosCommittedInclusion, readableDemosFailure } from "../internal/demosTransactionStatus.js";
import {
  assertDemosSignedTransactionMatchesNetwork,
  readActiveDemosNetworkInfo,
} from "../crypto/demosTransactionSignature.js";
import {
  assertPresentOsTextFields,
} from "../internal/osDenomination.js";
import { createDemosClient, watchTransactionPosts } from "./demosClient.js";
import {
  confirmedEditDebitOs,
  confirmedWireAmountOs,
  normalizedDemosAccount,
} from "./demosTransferDebit.js";
import { DEMOS_TRANSACTION_RECORD_MAX_BYTES, readDemosTransactionRecord } from "./demosRpc.js";
import { demosAddressFromClaim, normalizeDemosNativeAddress } from "./demosAddress.js";
export { demosAddressFromClaim, normalizeDemosNativeAddress } from "./demosAddress.js";
import {
  settlementKey,
  type SettlementBinding,
  type SettlementEffectFence,
  type SettlementIdempotencyStore,
  type SettlementReconcile,
} from "./idempotency.js";

/** §9.5.9: the native asset this rail settles. */
export const DEM_CURRENCY = "DEM";
/** §9.5.9: 1 DEM = 10^9 OS base units. The chain moves integer OS. */
export const DEM_DECIMALS = 9;

// Only this module owns the authority used by its factory and record reads.
const executionAuthority = createPayDemExecutionAuthority();
/**
 * SDK-built rails: whether each was built with a prepared-transfer journal.
 * `payDemSettle` refuses one built without it unless the caller opts out.
 */
const railJournals = new WeakMap<object, boolean>();
/** Payments `payDemSettle` started for a caller that passed `allowUnjournaled: true`. */
const unjournaledPayments = new WeakSet<object>();

type RailExecutionRead =
  | Readonly<{ state: "executed"; blockNumber: number; totalDebitOs: bigint }>
  | Readonly<{ state: "failed"; reason: string; recorded: boolean }>
  | Readonly<{ state: "unproven"; reason: string }>;
type RailTransfer = Parameters<RailExecutionReader>[1];
type RailExecutionReader = (
  txHash: string,
  transfer: Readonly<{ payer: string; payee: string; amountOs: bigint; nonce: number; postFork: boolean }>,
) => Promise<RailExecutionRead>;
/**
 * SDK-built rails: each one's own read of the node's status index and
 * transaction record. `payDemSettle` confirms a retained success with it.
 */
const railExecutionReaders = new WeakMap<object, RailExecutionReader>();

// Executed nonce whose account read had not caught up when its payment
// returned, per RPC URL and payer. Shared by every rail in the process so the
// next transfer from that payer, from any rail, waits for the read first.
const unreadExecutedNonces = new Map<string, number>();
// Payers, per RPC URL, with a payment in progress. Demos signs with the
// node's nonce read, so a second payment started meanwhile could sign the
// same nonce; it is refused before signing instead.
const payersInPayment = new Set<string>();
// The last transfer the node was given per RPC URL and payer, until the node's
// record shows what became of it. The payer signs nothing new before that.
const unprovenTransfers = new Map<string, Readonly<{ txHash: string; transfer: RailTransfer }>>();

function nothingSignedRefusal(reason: string, options: { cause?: unknown } = {}): DacsError {
  return new DacsError(
    `pay-dem: ${reason}; nothing was signed or broadcast; a direct caller of the rail may retry; ` +
      "through the settlement store or the buyer track the job is held or ambiguous, " +
      "so check it and use a new job id",
    { category: "transient", ...options },
  );
}

const DEMOS_TX_HASH_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const DEFAULT_INCLUSION_TIMEOUT_MS = 60_000;
const DEFAULT_INCLUSION_POLL_INTERVAL_MS = 500;
const DEFAULT_STATUS_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_NONCE_VISIBILITY_TIMEOUT_MS = 60_000;
const DEFAULT_TRANSACTION_RECORD_TIMEOUT_MS = 30_000;
const DACS_DEMOS_INCLUDED_STATE = "included";
const DEMOS_EXECUTED_RECORD_STATUS = "confirmed";
const DEMOS_FAILED_RECORD_STATUS = "failed";
const MAX_RETAINED_PAY_DEM_AUDITS = 1024;
// Most entries read from recovery history or from the prepared-transfer journal.
const MAX_RETAINED_PAY_DEM_ATTEMPTS = 256;

type AnyMethod = (...args: never[]) => unknown;

function stableDataProperty(
  source: unknown,
  key: string,
  label: string,
): { found: boolean; value?: unknown } {
  if (
    (typeof source !== "object" && typeof source !== "function") ||
    source === null ||
    nodeTypes.isProxy(source)
  ) {
    throw new DacsError(`${label} must be stable data`);
  }
  let cursor: object | null = source;
  while (cursor !== null) {
    if (nodeTypes.isProxy(cursor)) {
      throw new DacsError(`${label} must be stable data`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) {
      if (!("value" in descriptor)) {
        throw new DacsError(`${label} must be stable data`);
      }
      return { found: true, value: descriptor.value };
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return { found: false };
}

function stableMethod<T extends AnyMethod>(
  source: unknown,
  key: string,
  label: string,
): T {
  if (
    (typeof source !== "object" && typeof source !== "function") ||
    source === null ||
    nodeTypes.isProxy(source)
  ) {
    throw new DacsError(`${label} must be a stable method`);
  }
  let cursor: object | null = source;
  while (cursor !== null) {
    if (nodeTypes.isProxy(cursor)) {
      throw new DacsError(`${label} must be a stable method`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) {
      if (
        !("value" in descriptor) ||
        typeof descriptor.value !== "function" ||
        nodeTypes.isProxy(descriptor.value)
      ) {
        throw new DacsError(`${label} must be a stable method`);
      }
      // Never consult a caller-controlled own `.bind` property on the
      // capability. Capture the exact function while preserving class/private
      // receivers through the intrinsic Function.prototype operation.
      return Function.prototype.bind.call(descriptor.value, source) as T;
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  throw new DacsError(`${label} must be a stable method`);
}

function requiredStableString(source: unknown, key: string, label: string): string {
  const property = stableDataProperty(source, key, label);
  if (
    !property.found ||
    typeof property.value !== "string" ||
    property.value.length === 0 ||
    property.value.trim() !== property.value
  ) {
    throw new DacsError(`${label} must be a non-empty stable string`);
  }
  return property.value;
}

function optionalStableString(
  source: unknown,
  key: string,
  label: string,
): string | undefined {
  const property = stableDataProperty(source, key, label);
  if (!property.found || property.value === undefined) return undefined;
  if (
    typeof property.value !== "string" ||
    property.value.length === 0 ||
    property.value.trim() !== property.value
  ) {
    throw new DacsError(`${label} must be a non-empty stable string`);
  }
  return property.value;
}

function optionalPositiveInteger(
  source: unknown,
  key: string,
  label: string,
  fallback: number,
): number {
  const property = stableDataProperty(source, key, label);
  if (!property.found || property.value === undefined) return fallback;
  if (!Number.isSafeInteger(property.value) || (property.value as number) <= 0) {
    throw new DacsError(`${label} must be a positive safe integer`);
  }
  return property.value as number;
}

/** @internal Lower-case 64 hex of a Demos transaction hash with or without `0x`; null for anything else. */
export function canonicalDemosTxHash(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() !== value) return null;
  return value.match(DEMOS_TX_HASH_RE)?.[1]?.toLowerCase() ?? null;
}

/**
 * pay-dem settlement rail — native DEM transfer (DACS-4 §9.5.9, SR-4).
 *
 * The plain native path: the buyer submits a `demos.transfer` of the agreed DEM
 * amount straight to the seller's address; the buyer-signed runtime agreement +
 * the on-chain transfer are the settlement inputs (no HTTP 402 flow — that's the separate,
 * experimental pay-d402). This is the live-settleable native rail: for Demos,
 * BFT *inclusion IS finality*, so the evidence carries `settlementFinality.model:
 * "bft-final"` and a `demos` txRef (hash + block height).
 *
 * INCLUSION-GATED (§9.5.9): `bft-final` is emitted ONLY on the exact terminal
 * Demos `included` state AND the finality-witness block height. Broadcast
 * *acceptance* (the node took the tx for submission) is NOT finality: a
 * merely-accepted tx can still be rejected in consensus, dropped, or never
 * included, so minting evidence on acceptance would attest an unobserved payment.
 * A transfer that doesn't reach observed inclusion settles `ok: false` and no
 * finality is stamped — evidence is never minted for a payment we didn't see land.
 *
 * EXECUTION-GATED: inclusion alone is not execution. A node can include a
 * transaction and record it `failed` (for example a stale nonce). After the
 * status index reports `included`, the rail reads the node's transaction record
 * for the signed hash and reports success only for a `confirmed` record at the
 * same block whose body is exactly the prepared transfer (hash, payer, payee,
 * nonce, amount). A `failed` record settles `ok: false`; a record the bounded
 * read cannot establish stays indeterminate (`ok: false` with the hash retained,
 * so the settlement intent stays held). Neither ever causes another broadcast.
 *
 * One payment per payer at a time: Demos signs with the node's account nonce
 * read, so within a process a payment from a payer and RPC URL that starts
 * while another is in progress is refused with a transient error before
 * signing; nothing is signed or broadcast.
 *
 * Amount units (§9.5.9 step 2): the agreement's DACS `Price.amount` is a canonical
 * DECIMAL DEM string; the chain moves integer OS base units (1 DEM = 10^9 OS). The
 * `payDemSettle` seam is the converter — it asserts the currency is DEM and turns
 * decimal DEM → OS. `payDemSettleCore` then works purely in integer OS base units
 * (never floats). The core accepts only the SDK factory's private native
 * capability; createPayDemRail is the thin demosdk wiring
 * (transfer → write-ahead journal → confirm → one broadcast, with finality
 * independently observed by the canonical signed hash).
 */

export interface PayDemSettleParams {
  /**
   * Recipient Demos address (payee): 64 hex digits, with or without `0x`, any
   * case. It is sent to the native client as lowercase `0x`-prefixed hex.
   */
  recipient: string;
  /** Amount in integer OS base units (string). */
  amount: string;
  /** Network label recorded on the evidence (default "demos"). */
  network?: string;
  /**
   * Exact per-payment ceiling in OS for the transfer amount plus confirmed
   * Demos fees. Live coordinators bind this value to the retained purchase
   * authority so one long-lived rail can safely serve differently capped
   * orders. A rail-level ceiling, when configured, remains an additional
   * upper bound.
   */
  maxTotalDebitOs?: string;
  /**
   * Optional PC-7 recovery identity supplied by the settle bridge. When
   * present it is persisted with the prepared transaction before confirmation so
   * a durable journal can bind the signed hash to the exact rail/session/phase
   * idempotency key instead of relying on transaction identity alone.
   */
  recovery?: Readonly<PayDemSettlementRecoveryContext>;
  /**
   * Durable per-attempt journal, called once after signing and before the node
   * gets the transfer; see {@link PayDemRailConfig.journalPreparedTransfer}.
   */
  journalPreparedTransfer?: (
    transfer: Readonly<PayDemPreparedTransfer>,
  ) => Promise<void>;
  /**
   * Generation fence asserted after the confirmation and immediately before the
   * broadcast. The node already has the signed transfer then, so a rejection
   * stops the broadcast but does not prove that the transfer will not execute.
   */
  assertCurrentBeforeBroadcast?: () => Promise<void>;
}

export interface PayDemSettlementRecoveryContext {
  /** Exact authenticated rail selected for this payment phase (SB-1). */
  railId: string;
  /** Exact committed session identifier (PC-7 / SB-1). */
  jobId: string;
  /** Exact repeated-phase discriminator (PC-2 / SB-1). */
  phaseIndex: number;
  /** Canonical `(railId, jobId, phaseIndex)` idempotency key. */
  settlementKey: string;
  /** Exact chain/network label the returned settlement must carry. */
  network: string;
  /** Canonical native Demos payer address. */
  payer: string;
  /** Canonical native Demos payee address. */
  payee: string;
  /** Exact positive integer OS amount submitted by this payment phase. */
  amountOs: string;
  /**
   * Retained transaction identity for a read-only session audit. When present,
   * reconciliation must load the original prepared-transfer journal, check its
   * signed nonce and this exact hash/tuple, and throw if that journal is missing
   * or conflicting. Absence never authorizes preparing or submitting a transfer.
   * Before returning a success for it, the bridge also checks the journal
   * entry and reads the node record itself. Fresh settlement contexts omit
   * this field.
   */
  txHash?: string;
}

/**
 * Authoritative pay-DEM reconciliation observation. `amountOs` is repeated in
 * the observation so the SDK can compare the chain reader's answer with the
 * exact PC-7 recovery request before a generic idempotency store persists it.
 */
export interface PayDemReconciledSettlement extends SettleResult {
  amountOs: string;
  /**
   * The reconciler's statement that the node's transaction record for
   * `txHash` is `confirmed` at `blockNumber` and binds the payer, payee and
   * amount. A status-index `included` alone is not execution: the SDK
   * refuses a reconciliation without this, as {@link payDemSettleCore} refuses
   * a transfer result without {@link DemosTransferResult.execution}. It is not
   * persisted with the settlement.
   */
  execution: "executed";
}

/**
 * Reconcile one exact pay-DEM payment tuple. `null` is a positive proof that no
 * transfer for this tuple landed, but cannot by itself revoke an earlier process
 * or signed transaction. Native DEM therefore remains fail-closed after absence
 * unless a higher-level adapter supplies a separately fenced replay primitive.
 * Return a settlement only after reading the node's transaction record for the
 * hash and finding it `confirmed` at the inclusion block for this payer, payee
 * and amount, and set `execution: "executed"`. A node reports `included` in its
 * status index for a transaction whose record `failed`, so inclusion
 * alone must not be returned as a settlement. A bound `failed` record may
 * return `PayDemReconciledFailure` with a permanent class and exact failure
 * proof. Indeterminate or non-final observations must throw.
 */
export interface PayDemReconciledFailure extends SettleResult {
  ok: false;
  amountOs: string;
  errorClass: "permanent";
  failureProof: DemosFailedRecordProof;
}

export type PayDemSettlementReconcile = (
  context: Readonly<PayDemSettlementRecoveryContext>,
) => Promise<PayDemReconciledSettlement | PayDemReconciledFailure | null>;

/** The result of submitting a native transfer and independently observing finality. */
export interface DemosTransferResult {
  ok: boolean;
  hash: string;
  /**
   * The terminal transaction state the client observed. DACS-4 §9.5.9 permits
   * `bft-final` only for the exact Demos `included` state; every other token
   * (`confirmed`, `finalized`, `failed`, `timeout`, `indeterminate`, a
   * nonterminal poll, …) fails closed. A client reports `included` with
   * `ok: true` only after the node's transaction record shows the prepared
   * transfer executed.
   */
  state?: string;
  /**
   * `"executed"` when the client read the node's transaction record for the
   * signed hash and it shows the prepared transfer executed at `blockNumber`.
   * Inclusion alone is not execution: {@link payDemSettleCore} reports
   * success only when this is present, so a client that observed only the
   * status index fails closed.
   */
  execution?: "executed";
  /** Bound terminal failed record; a status-index failure alone cannot issue it. */
  failureProof?: DemosFailedRecordProof;
  /** The block height the tx landed at — the §9.5.9 finality witness. */
  blockNumber?: number;
  /** Transfer amount plus the fee the chain debits, as the node's record of the execution shows it, in integer OS. */
  totalDebitOs?: string;
  /**
   * The confirmation's fee in integer OS: `gas_operation.fees`, or
   * `transaction_fee` only when `gas_operation` is null/undefined.
   * Malformed present gas-operation data is refused. Sent only with `totalDebitOs`.
   */
  recordFeeOs?: string;
  message?: string;
}

/**
 * DACS-4 §9.5.9 procedure step 5 and Finality define `included` as the sole
 * terminal Demos state that authorizes `bft-final`. The set-shaped export is
 * retained for API compatibility; normative settlement acceptance below uses an
 * exact token comparison and cannot be widened by mutating the exported set.
 */
export const TERMINAL_INCLUDED = new Set([DACS_DEMOS_INCLUDED_STATE]);

/** Factory-internal native-transfer seam, exported for type compatibility; custom clients are refused. */
export interface DemosNativeClient {
  /** The payer's Demos address. */
  address: string;
  /**
   * Sign, confirm, and broadcast a native DEM transfer; resolve its receipt.
   * Resolve `ok: true, state: "included", execution: "executed"` only when the
   * node's transaction record for the signed hash shows the exact prepared
   * transfer executed; inclusion alone is not success.
   */
  transfer(args: {
    /** Lowercase `0x`-prefixed 32-byte hex address. */
    to: string;
    amountOs: bigint;
    maxTotalDebitOs?: bigint;
    recovery?: Readonly<PayDemSettlementRecoveryContext>;
    journalPreparedTransfer?: (
      transfer: Readonly<PayDemPreparedTransfer>,
    ) => Promise<void>;
    assertCurrentBeforeBroadcast?: () => Promise<void>;
    effectFence?: Readonly<SettlementEffectFence>;
  }): Promise<DemosTransferResult>;
}

function captureSettlementEffectFence(
  value: unknown,
): Readonly<SettlementEffectFence> | undefined {
  if (value === undefined) return undefined;
  const owner = requiredStableString(value, "owner", "pay-dem effect fence owner");
  const settlementKey = requiredStableString(
    value,
    "settlementKey",
    "pay-dem effect fence settlementKey",
  );
  const bindingHash = requiredStableString(
    value,
    "bindingHash",
    "pay-dem effect fence bindingHash",
  );
  const generationProperty = stableDataProperty(
    value,
    "generation",
    "pay-dem effect fence generation",
  );
  if (!generationProperty.found ||
      !Number.isSafeInteger(generationProperty.value) ||
      (generationProperty.value as number) < 0) {
    throw new DacsError(
      "pay-dem effect fence generation must be a non-negative safe integer",
    );
  }
  const effectIdentity = optionalStableString(
    value,
    "effectIdentity",
    "pay-dem effect fence effectIdentity",
  );
  const assertCurrent = stableMethod<() => Promise<void>>(
    value,
    "assertCurrent",
    "pay-dem effect fence assertion",
  );
  return Object.freeze({
    owner,
    generation: generationProperty.value as number,
    settlementKey,
    bindingHash,
    ...(effectIdentity === undefined ? {} : { effectIdentity }),
    assertCurrent,
  });
}

function captureRecoveryContext(
  value: unknown,
): Readonly<PayDemSettlementRecoveryContext> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      nodeTypes.isProxy(value)) {
    throw new DacsError("pay-dem recovery context must be stable data");
  }
  const railId = requiredStableString(value, "railId", "pay-dem recovery railId");
  const jobId = requiredStableString(value, "jobId", "pay-dem recovery jobId");
  const phaseIndexProperty = stableDataProperty(
    value,
    "phaseIndex",
    "pay-dem recovery phaseIndex",
  );
  if (!phaseIndexProperty.found ||
      !Number.isSafeInteger(phaseIndexProperty.value) ||
      (phaseIndexProperty.value as number) < 0) {
    throw new DacsError(
      "pay-dem recovery phaseIndex must be a non-negative safe integer",
    );
  }
  const phaseIndex = phaseIndexProperty.value as number;
  const key = requiredStableString(
    value,
    "settlementKey",
    "pay-dem recovery settlementKey",
  );
  if (key !== settlementKey(railId, jobId, phaseIndex)) {
    throw new DacsError(
      "pay-dem recovery settlementKey does not match railId, jobId, and phaseIndex",
    );
  }
  const network = requiredStableString(
    value,
    "network",
    "pay-dem recovery network",
  );
  const payerValue = requiredStableString(
    value,
    "payer",
    "pay-dem recovery payer",
  );
  const payeeValue = requiredStableString(
    value,
    "payee",
    "pay-dem recovery payee",
  );
  const payer = normalizeDemosNativeAddress(payerValue);
  const payee = normalizeDemosNativeAddress(payeeValue);
  if (payer === null || payer !== payerValue) {
    throw new DacsError(
      "pay-dem recovery payer must be a canonical native Demos address",
    );
  }
  if (payee === null || payee !== payeeValue) {
    throw new DacsError(
      "pay-dem recovery payee must be a canonical native Demos address",
    );
  }
  const amountOs = requiredStableString(
    value,
    "amountOs",
    "pay-dem recovery amountOs",
  );
  if (!/^[1-9][0-9]*$/.test(amountOs)) {
    throw new DacsError(
      "pay-dem recovery amountOs must be a canonical positive OS integer",
    );
  }
  return Object.freeze({
    railId,
    jobId,
    phaseIndex,
    settlementKey: key,
    network,
    payer,
    payee,
    amountOs,
  });
}

/** @internal Factory implementation; caller-supplied clients cannot carry SDK authority. */
export function payDemSettleCore(
  params: PayDemSettleParams,
  client: DemosNativeClient,
  effectFence?: Readonly<SettlementEffectFence>,
): Promise<PayDemRailResult>;
export function payDemSettleCore(
  params: PayDemSettleParams,
  client: DemosNativeClient,
  defaultNetwork?: string,
  effectFence?: Readonly<SettlementEffectFence>,
): Promise<PayDemRailResult>;
export async function payDemSettleCore(
  params: PayDemSettleParams,
  client: DemosNativeClient,
  defaultNetworkOrFence: string | Readonly<SettlementEffectFence> = "demos",
  effectFenceOverride?: Readonly<SettlementEffectFence>,
): Promise<PayDemRailResult> {
  // Capture all caller-controlled values and the effect method before the first
  // await. A mutable parameter/client object must not be able to change the
  // transfer destination and then make the returned evidence attest a different
  // payer or payee.
  const recipient = normalizeDemosNativeAddress(requiredStableString(
    params,
    "recipient",
    "pay-dem recipient",
  ));
  if (recipient === null) {
    throw new DacsError(
      "pay-dem recipient must be a 32-byte hex native Demos address",
    );
  }
  const amount = requiredStableString(params, "amount", "pay-dem amount");
  const defaultNetwork = typeof defaultNetworkOrFence === "string"
    ? defaultNetworkOrFence
    : "demos";
  if (typeof defaultNetworkOrFence !== "string" &&
      effectFenceOverride !== undefined) {
    throw new DacsError(
      "pay-dem effect fence cannot be supplied in both argument positions",
    );
  }
  const effectFence = captureSettlementEffectFence(
    typeof defaultNetworkOrFence === "string"
      ? effectFenceOverride
      : defaultNetworkOrFence,
  );
  if (typeof defaultNetwork !== "string" || defaultNetwork.length === 0 ||
      defaultNetwork.trim() !== defaultNetwork || defaultNetwork.includes("\0")) {
    throw new DacsError("pay-dem default network must be stable text");
  }
  const network = optionalStableString(params, "network", "pay-dem network") ??
    defaultNetwork;
  const recoveryProperty = stableDataProperty(
    params,
    "recovery",
    "pay-dem recovery context",
  );
  const recovery = captureRecoveryContext(
    recoveryProperty.found ? recoveryProperty.value : undefined,
  );
  const journalProperty = stableDataProperty(
    params,
    "journalPreparedTransfer",
    "pay-dem per-settlement prepared-transfer journal",
  );
  const journalPreparedTransfer = !journalProperty.found ||
      journalProperty.value === undefined
    ? undefined
    : stableMethod<NonNullable<PayDemSettleParams["journalPreparedTransfer"]>>(
        params,
        "journalPreparedTransfer",
        "pay-dem per-settlement prepared-transfer journal",
      );
  const fenceProperty = stableDataProperty(
    params,
    "assertCurrentBeforeBroadcast",
    "pay-dem pre-broadcast fence",
  );
  const assertCurrentBeforeBroadcast = !fenceProperty.found ||
      fenceProperty.value === undefined
    ? undefined
    : stableMethod<NonNullable<PayDemSettleParams["assertCurrentBeforeBroadcast"]>>(
        params,
        "assertCurrentBeforeBroadcast",
        "pay-dem pre-broadcast fence",
      );
  const payer = requiredStableString(client, "address", "pay-dem payer");
  const transfer = stableMethod<DemosNativeClient["transfer"]>(
    client,
    "transfer",
    "pay-dem transfer",
  );

  // Canonical decimal OS text only. BigInt() alone would also accept hex,
  // binary and octal prefixes, a sign and leading zeros.
  if (!/^(?:0|[1-9][0-9]*)$/.test(amount)) {
    throw new DacsError(`pay-dem: invalid OS base-unit amount ${amount}`);
  }
  const amountOs = BigInt(amount);
  if (amountOs <= 0n) {
    throw new DacsError(`pay-dem: amount must be > 0 (got ${amount})`);
  }
  const maxTotalDebitProperty = stableDataProperty(
    params,
    "maxTotalDebitOs",
    "pay-dem maximum total debit",
  );
  let maxTotalDebitOs: bigint | undefined;
  if (maxTotalDebitProperty.found && maxTotalDebitProperty.value !== undefined) {
    if (typeof maxTotalDebitProperty.value !== "string" ||
        !/^[1-9][0-9]*$/.test(maxTotalDebitProperty.value)) {
      throw new DacsError("pay-dem maximum total debit must be positive integer OS text");
    }
    maxTotalDebitOs = BigInt(maxTotalDebitProperty.value);
    if (maxTotalDebitOs < amountOs) {
      throw new DacsError("pay-dem maximum total debit cannot be less than the amount");
    }
  }

  if (recovery !== undefined) {
    const canonicalPayer = normalizeDemosNativeAddress(payer);
    const chainId = network ?? "demos";
    if (
      canonicalPayer === null ||
      recovery.payer !== canonicalPayer ||
      recovery.payee !== recipient ||
      recovery.network !== chainId ||
      recovery.amountOs !== amountOs.toString()
    ) {
      throw new DacsError(
        "pay-dem recovery context does not bind the exact payer, payee, network, and OS amount",
      );
    }
  }

  executionAuthority.assertCapability(client);
  await effectFence?.assertCurrent();
  const response = await transfer({
    to: `0x${recipient}`,
    amountOs,
    ...(maxTotalDebitOs === undefined ? {} : { maxTotalDebitOs }),
    ...(recovery === undefined ? {} : { recovery }),
    ...(journalPreparedTransfer === undefined ? {} : { journalPreparedTransfer }),
    ...(assertCurrentBeforeBroadcast === undefined
      ? {}
      : { assertCurrentBeforeBroadcast }),
    ...(effectFence === undefined ? {} : { effectFence }),
  });
  const okProperty = stableDataProperty(response, "ok", "pay-dem transfer result ok");
  const hashProperty = stableDataProperty(
    response,
    "hash",
    "pay-dem transfer result hash",
  );
  const stateProperty = stableDataProperty(
    response,
    "state",
    "pay-dem transfer result state",
  );
  const blockProperty = stableDataProperty(
    response,
    "blockNumber",
    "pay-dem transfer result blockNumber",
  );
  const executionProperty = stableDataProperty(
    response,
    "execution",
    "pay-dem transfer result execution",
  );
  const totalDebitProperty = stableDataProperty(
    response,
    "totalDebitOs",
    "pay-dem transfer result totalDebitOs",
  );
  const recordFeeProperty = stableDataProperty(
    response,
    "recordFeeOs",
    "pay-dem transfer result recordFeeOs",
  );
  const messageProperty = stableDataProperty(
    response,
    "message",
    "pay-dem transfer result message",
  );
  const failureProperty = stableDataProperty(response, "failureProof", "pay-dem failure proof");
  const failureProof = failureProperty.value === undefined ? undefined :
    snapshotCanonicalJsonRead(failureProperty.value, "pay-dem failure proof");
  const txHash = hashProperty.found
    ? canonicalDemosTxHash(hashProperty.value)
    : null;
  if (txHash === null) {
    // A returned transfer result is already past the rail's submission seam.
    // Missing or malformed identity can never be treated as a clean no-submit
    // result: throw so the write-ahead intent remains held for reconciliation.
    throw new DacsError("pay-dem transfer result hash must be a 32-byte hex value");
  }
  const state = typeof stateProperty.value === "string"
    ? stateProperty.value
    : undefined;
  const blockNumber = blockProperty.value;
  const chainId = network ?? "demos";
  const totalDebitOs = totalDebitProperty.value === undefined
    ? undefined
    : typeof totalDebitProperty.value === "string" &&
        /^[1-9][0-9]*$/.test(totalDebitProperty.value)
      ? BigInt(totalDebitProperty.value)
      : null;
  if (totalDebitOs === null ||
      (totalDebitOs !== undefined && totalDebitOs < amountOs) ||
      (totalDebitOs !== undefined && maxTotalDebitOs !== undefined &&
        totalDebitOs > maxTotalDebitOs)) {
    throw new DacsError("pay-dem transfer result has invalid total debit accounting");
  }
  // The record's declared fee travels with the real debit, never alone. The
  // debit can travel alone when no confirmation was read before the broadcast.
  const recordFeeOs = recordFeeProperty.value;
  if ((recordFeeOs !== undefined && totalDebitOs === undefined) ||
      (recordFeeOs !== undefined &&
        (typeof recordFeeOs !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(recordFeeOs)))) {
    throw new DacsError("pay-dem transfer result has invalid record fee accounting");
  }

  // Observed inclusion (§9.5.9): a verifiable tx id AND the exact terminal
  // `included` state AND the finality-witness block height. Broadcast acceptance
  // or an unregistered status alias is NOT finality — without these three, we do
  // not stamp bft-final, because the tx may never have landed. Inclusion is not
  // execution either: the client must also attest that the node's
  // transaction record shows the transfer executed.
  const observedFinal =
    okProperty.value === true &&
    txHash.length > 0 &&
    state === DACS_DEMOS_INCLUDED_STATE &&
    executionProperty.value === "executed" &&
    Number.isSafeInteger(blockNumber) &&
    (blockNumber as number) >= 0;

  if (observedFinal && !executionAuthority.hasVerdict(response)) {
    throw new DacsError("pay-dem execution requires an SDK-owned record verdict");
  }
  if (!observedFinal) {
    const failed = {
      ok: false, txHash, chainId, payer, payee: recipient,
      errorClass: "permanent" as const, failureProof,
      blockNumber, txRefKind: "demos",
    };
    if (okProperty.value === false && state === "failed" &&
        executionAuthority.hasVerdict(response) &&
        hasDefinitiveDemosFailure(failed, amount, chainId)) {
      Object.freeze(failureProof);
      return executionAuthority.attest(failed as PayDemRailResult);
    }
    return {
      ok: false,
      txHash,
      chainId,
      payer,
      payee: recipient,
      // No finality / blockNumber: inclusion was not observed, so no bft-final
      // evidence is minted for a possibly-unincluded payment.
      ...(typeof messageProperty.value === "string" ? { message: messageProperty.value } : {}),
    };
  }

  return executionAuthority.attest<PayDemRailResult>({
    ok: true,
    execution: "executed",
    txHash,
    chainId,
    payer,
    payee: recipient,
    // The confirmed execution is BFT-final at this inclusion block on Demos.
    finality: Object.freeze({ model: "bft-final" }),
    blockNumber: blockNumber as number,
    txRefKind: "demos",
    // networkFeeOs is what the chain debits beyond the amount; recordFeeOs is
    // the fee the confirmation declares, which can differ.
    ...(totalDebitOs === undefined ? {} : { networkFeeOs: (totalDebitOs - amountOs).toString() }),
    ...(typeof recordFeeOs === "string" ? { recordFeeOs } : {}),
    ...(typeof messageProperty.value === "string" ? { message: messageProperty.value } : {}),
  });
}

export interface PayDemRailConfig {
  /** Demos node RPC URL. */
  rpc: string;
  /** Buyer wallet secret — mnemonic or private key — used to sign the transfer. */
  secret: string;
  /** Network label recorded on the evidence (default "demos"). */
  network?: string;
  /**
   * Optional per-settlement ceiling, in OS, for transfer amount plus the
   * transaction fees returned by the Demos confirmation response. When set,
   * malformed/missing fee data and a debit above the ceiling fail before
   * broadcast. The confirmation already gave the node the signed transfer, so
   * such a payment is not resent and stays unresolved until its hash is found.
   * This is a safety limit, not a balance estimate or an idempotency boundary.
   */
  maxTotalDebitOs?: bigint;
  /**
   * Durable write-ahead hook invoked once per payment, after the transfer is
   * signed and its hash, nonce, body and denomination are checked, and before
   * the confirmation, the first call that gives the node the signed transfer.
   * A rejection means the node got nothing. Once it resolves, the transfer may
   * have been sent: keep its amount reserved until the hash is found as executed.
   * The confirmed fee is not known yet, so `confirmedTotalDebitOs` and
   * `confirmedRecordFeeOs` are absent. `payDemSettle` refuses a rail built
   * without it unless the caller passes `allowUnjournaled: true`; `rail.settle`
   * needs it here or in its own parameters and refuses to sign without one.
   */
  journalPreparedTransfer?: (
    transfer: Readonly<PayDemPreparedTransfer>,
  ) => Promise<void>;
  /** Overall hash-first inclusion observation budget (default 60 seconds). */
  inclusionTimeoutMs?: number;
  /** Delay between independent transaction-status observations (default 500 ms). */
  inclusionPollIntervalMs?: number;
  /** Bound for each possibly non-cooperative status RPC (default 5 seconds). */
  statusRequestTimeoutMs?: number;
  /**
   * Bound for the payer's account-nonce read to reach the executed nonce
   * (default 60 seconds), both after inclusion and, when that read had not
   * caught up, before signing the payer's next transfer. If it is still behind
   * then, the transfer is refused with a transient error before signing and
   * nothing is signed or broadcast. A direct caller of the rail may retry. A
   * caller going through the settlement store or the buyer track sees the job
   * as held or ambiguous and must use a new job id after checking it.
   */
  nonceVisibilityTimeoutMs?: number;
  /**
   * Overall budget for reading the node's transaction record after inclusion
   * (default 30 seconds). Each read is also bounded by `statusRequestTimeoutMs`.
   * When execution is not established within it, the settlement is
   * indeterminate and never resubmitted. The read-only HTTP reader caps each
   * reply at 64 KiB before decoding and aborts at the smaller request timeout
   * or remaining observation budget. Decoded records also have depth, node
   * and collection limits. Unavailable or malformed records are polled at
   * `inclusionPollIntervalMs`; a stalled read ends observation immediately.
   */
  transactionRecordTimeoutMs?: number;
}

/** Immutable public recovery facts persisted before the node gets a pay-DEM transfer. */
export interface PayDemPreparedTransfer {
  txHash: string;
  nonce: number;
  payer: string;
  payee: string;
  amountOs: string;
  /**
   * Wire denomination authenticated before confirmation for exact restart
   * reconciliation. SDK rails always write it, and `payDemSettle` refuses to
   * confirm a retained success from an entry without it.
   */
  denomination?: "os" | "dem";
  network: string;
  maxTotalDebitOs?: string;
  /**
   * Transfer amount plus the fee the chain debits (the payer's balance removals
   * in the confirmed execution edits), when the journal's owner knows it. SDK
   * rails journal before the confirmation that shows it, so they leave it out;
   * recovery reads the debit from the executed transaction.
   */
  confirmedTotalDebitOs?: string;
  /** The fee the confirmed record declares (`transaction_fee`), retained with it; not what the chain debits. */
  confirmedRecordFeeOs?: string;
  /** Exact PC-7 session/phase identity when invoked through payDemSettle. */
  recovery?: Readonly<PayDemSettlementRecoveryContext>;
}

/** Fresh native-rail outcome. Success attests a bound, confirmed record. */
export type PayDemRailResult = SettleResult & (
  | {
    ok: true;
    execution: "executed";
    /**
     * Set when the debit the node record shows differs from the one confirmed
     * before the broadcast (both figures are named; the settled fee is the
     * node's), or when the payer's account nonce read timed out or was rejected
     * before it reached the executed nonce. The payment is still final.
     */
    message?: string;
  }
  | {
    ok: false;
    execution?: never;
    /**
     * Why execution was not established, when known: for example a node debit
     * above the authorised maximum, naming the executed, maximum and confirmed figures.
     */
    message?: string;
  }
);

export interface PayDemRail {
  /** The buyer's Demos address. */
  readonly address: string;
  /**
   * Only rails returned by createPayDemRail are accepted by payDemSettle.
   * Settle one payment. Success requires reading the transaction record and
   * verifying literal `confirmed` status, hash, nonce, inclusion block, payer,
   * payee and amount, and the payer's debit in its balance edits, then
   * returning `execution: "executed"`. Status-index
   * inclusion alone must return a not-ok outcome retaining the signed hash.
   */
  settle(
    params: PayDemSettleParams,
    effectFence?: Readonly<SettlementEffectFence>,
  ): Promise<PayDemRailResult>;
}

/**
 * Compatibility signal for integrations that separately wait for the payer's
 * account projection after finality. It is deliberately permanent: the payment
 * is already final and only idempotent SettlementEvidence catch-up may retry
 * (DACS-4 §9.5.1 PC-7). `createPayDemRail` now returns the successful payment
 * result in this case instead of throwing this signal.
 */
export class PayDemIncludedNonceVisibilityError extends DacsError {
  readonly txHash: string;
  readonly blockNumber?: number;
  readonly nonce: number;

  constructor(input: {
    txHash: string;
    blockNumber?: number;
    nonce: number;
    cause?: unknown;
  }) {
    super(
      `pay-dem: transfer ${input.txHash} was included, but account nonce ${input.nonce} ` +
        "did not become readable; payment is final and only evidence catch-up may be retried",
      { cause: input.cause },
    );
    this.name = "PayDemIncludedNonceVisibilityError";
    this.txHash = input.txHash;
    if (typeof input.blockNumber === "number" &&
        Number.isSafeInteger(input.blockNumber) && input.blockNumber >= 0) {
      this.blockNumber = input.blockNumber;
    }
    this.nonce = input.nonce;
  }
}

const OS_PER_DEM = 1_000_000_000n;

function confirmedFeeComponentOs(value: unknown, postFork: boolean): bigint | null {
  if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  if (!postFork && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    // Pre-denomination-fork fee numbers are DEM. Post-fork fee numbers are
    // ambiguous (the transaction query surface has projected other numeric
    // fields in OS), so a capped write accepts only the normative decimal-
    // string OS form after the fork.
    return BigInt(value) * OS_PER_DEM;
  }
  return null;
}

function confirmedTransactionFeeOs(value: unknown, postFork: boolean): bigint | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const fee = value as Record<string, unknown>;
  const network = confirmedFeeComponentOs(fee.network_fee, postFork);
  const rpc = confirmedFeeComponentOs(fee.rpc_fee, postFork);
  const additional = confirmedFeeComponentOs(fee.additional_fee, postFork);
  if (network === null || rpc === null || additional === null) return null;
  return network + rpc + additional;
}

function confirmedProjectedBodyAmountOs(
  value: unknown,
  postFork: boolean,
): bigint | null {
  if (
    postFork &&
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  ) {
    // After the denomination fork the transaction-query projection has been
    // observed returning `content.amount` as a numeric OS value, while the
    // signed payload retains the canonical decimal-string OS amount. Accept
    // that projection only for this outer confirmed field; the payload below
    // must still retain and independently bind the canonical string amount.
    return BigInt(value);
  }
  return confirmedWireAmountOs(value, postFork);
}

function confirmedValidityFeeOs(value: unknown, postFork: boolean): bigint | null {
  const data = (
    value as {
      response?: {
        data?: {
          gas_operation?: unknown;
          transaction?: { content?: Record<string, unknown> };
        };
      };
    }
  )?.response?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  let fees: unknown;
  if (data.gas_operation == null) {
    fees = data.transaction?.content?.transaction_fee;
  } else {
    if (typeof data.gas_operation !== "object" || Array.isArray(data.gas_operation)) {
      return null;
    }
    const gasOperation = data.gas_operation as Record<string, unknown>;
    if (!Object.hasOwn(gasOperation, "fees") || gasOperation.fees == null) return null;
    fees = gasOperation.fees;
  }

  // demosdk's programmatic runner defines `gas_operation.fees` as the
  // authoritative post-fork fee view when present, falling back to the fee
  // carried on the confirmed transaction for nodes that return no gas
  // operation. Do not fall back when an authoritative fee object is present
  // but malformed: that would let a bad response bypass the spend ceiling.
  return confirmedTransactionFeeOs(fees, postFork);
}

function confirmedNonce(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
      ? value
      : null;
  }
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    return null;
  }
  try {
    const parsed = BigInt(value);
    return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : null;
  } catch {
    return null;
  }
}

type BoundedPromiseResult<T> =
  | Readonly<{ status: "fulfilled"; value: T }>
  | Readonly<{ status: "rejected"; reason: unknown }>
  | Readonly<{ status: "timeout" }>;

/**
 * Bound a promise even when the underlying dependency ignores cancellation.
 * Both fulfilment and rejection handlers remain attached after a timeout, so a
 * late transport result cannot become an unhandled rejection. This deliberately
 * does not retry or duplicate the underlying operation.
 */
function boundedPromise<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<BoundedPromiseResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: BoundedPromiseResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
    operation.then(
      (value) => finish({ status: "fulfilled", value }),
      (reason: unknown) => finish({ status: "rejected", reason }),
    );
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ObservedDemosTerminal =
  | Readonly<{ state: "included"; blockNumber: number }>
  | Readonly<{ state: "failed"; blockNumber?: number }>
  | Readonly<{ state: "timeout" }>;

async function observeDemosTerminalByHash(
  txHash: string,
  nodeCall: (message: string, args: Record<string, unknown>) => Promise<unknown>,
  options: Readonly<{
    inclusionTimeoutMs: number;
    inclusionPollIntervalMs: number;
    statusRequestTimeoutMs: number;
  }>,
): Promise<ObservedDemosTerminal> {
  const deadline = performance.now() + options.inclusionTimeoutMs;
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { state: "timeout" };

    const request = Promise.resolve().then(() =>
      nodeCall("getTransactionStatus", { hash: txHash }));
    const result = await boundedPromise(
      request,
      Math.max(1, Math.min(options.statusRequestTimeoutMs, remaining)),
    );
    // Do not stack another status request on top of a transport that ignored
    // its bound. One unresolved RPC is already enough to make finality
    // indeterminate; additional reads would only accumulate live sockets.
    if (result.status === "timeout") return { state: "timeout" };
    if (result.status === "fulfilled") {
      let status: unknown;
      try {
        status = snapshotCanonicalJsonRead(
          result.value,
          "pay-dem independent transaction status",
        );
      } catch {
        status = undefined;
      }
      if (status !== null && typeof status === "object" && !Array.isArray(status)) {
        const record = status as Record<string, unknown>;
        if (record.state === "included") {
          // Without a readable, recorded result this only waits: the next read decides.
          const inclusion = decodeDemosCommittedInclusion(record);
          if (inclusion?.state === "committed") {
            return { state: "included", blockNumber: inclusion.blockNumber };
          }
        } else if (readableDemosFailure(record)) {
          return typeof record.blockNumber === "number"
            ? { state: "failed", blockNumber: record.blockNumber }
            : { state: "failed" };
        }
      }
    }

    const afterRead = deadline - performance.now();
    if (afterRead <= 0) return { state: "timeout" };
    await wait(Math.min(options.inclusionPollIntervalMs, afterRead));
  }
}

type TransactionIdentityBinding =
  | Readonly<{ status: "bound"; transaction: Record<string, unknown> }>
  | Readonly<{ status: "no-body" }>
  | Readonly<{ status: "hash-mismatch" }>
  | Readonly<{ status: "nonce-mismatch" }>;

/**
 * Bind a node-supplied transaction body to the signed transfer's hash and
 * nonce. Shared by the pre-broadcast confirmation and the post-inclusion
 * transaction record, so both are held to the same signed identity.
 */
function transactionIdentityBinding(
  transaction: unknown,
  input: Readonly<{ signedHash: string; signedNonce: number }>,
): TransactionIdentityBinding {
  if (transaction === null || typeof transaction !== "object" ||
      Array.isArray(transaction)) {
    return { status: "no-body" };
  }
  const candidate = transaction as Record<string, unknown>;
  const candidateHash = canonicalDemosTxHash(candidate.hash);
  if (candidateHash === null || candidateHash !== input.signedHash) {
    return { status: "hash-mismatch" };
  }
  const content = candidate.content;
  if (content === null || typeof content !== "object" || Array.isArray(content) ||
      confirmedNonce((content as Record<string, unknown>).nonce) !== input.signedNonce) {
    return { status: "nonce-mismatch" };
  }
  return { status: "bound", transaction: candidate };
}

function confirmedTransactionBinding(
  value: unknown,
  input: Readonly<{ signedHash: string; signedNonce: number }>,
): Record<string, unknown> {
  const data = (
    value as {
      response?: {
        data?: {
          transaction?: unknown;
        };
      };
    }
  )?.response?.data;
  const binding = transactionIdentityBinding(data?.transaction, input);
  if (binding.status === "no-body") {
    throw new DacsError(
      "pay-dem: confirmation has no stable transaction body; refusing broadcast",
    );
  }
  if (binding.status === "hash-mismatch") {
    throw new DacsError(
      "pay-dem: confirmed transaction hash does not match the signed transfer; refusing broadcast",
    );
  }
  if (binding.status === "nonce-mismatch") {
    throw new DacsError(
      "pay-dem: confirmed transaction nonce does not match the signed transfer; refusing broadcast",
    );
  }
  return binding.transaction;
}

/** Every present one of `from` and `from_ed25519_address` names `payer`, and at least one is present. */
function bodyNamesPayer(body: Record<string, unknown>, payer: string): boolean {
  const expectedPayer = normalizedDemosAccount(payer);
  const payerFields = [body.from, body.from_ed25519_address]
    .filter((field) => field != null);
  return expectedPayer !== null && payerFields.length > 0 &&
    payerFields.every((field) => normalizedDemosAccount(field) === expectedPayer);
}

/** The payment a native send body must carry. */
type NativeTransferBinding = Readonly<{
  payer: string;
  payee: string;
  amountOs: bigint;
  nonce: number;
  postFork: boolean;
}>;

function nativeTransferBodyMatches(
  transaction: Record<string, unknown>,
  input: NativeTransferBinding,
  source: "signed" | "confirmed",
): boolean {
  const content = transaction.content;
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    return false;
  }
  const body = content as Record<string, unknown>;
  if (
    body.type !== "native" ||
    body.custom_charges != null ||
    confirmedNonce(body.nonce) !== input.nonce
  ) {
    return false;
  }

  const expectedPayee = normalizedDemosAccount(input.payee);
  if (expectedPayee === null) return false;
  if (
    !bodyNamesPayer(body, input.payer) ||
    normalizedDemosAccount(body.to) !== expectedPayee ||
    (
      source === "confirmed"
        ? confirmedProjectedBodyAmountOs(body.amount, input.postFork)
        : confirmedWireAmountOs(body.amount, input.postFork)
    ) !== input.amountOs
  ) {
    return false;
  }

  const transactionData = body.data;
  if (
    !Array.isArray(transactionData) ||
    transactionData.length !== 2 ||
    transactionData[0] !== "native" ||
    transactionData[1] === null ||
    typeof transactionData[1] !== "object" ||
    Array.isArray(transactionData[1])
  ) {
    return false;
  }
  const native = transactionData[1] as Record<string, unknown>;
  const args = native.args;
  return native.nativeOperation === "send" &&
    Array.isArray(args) &&
    args.length === 2 &&
    normalizedDemosAccount(args[0]) === expectedPayee &&
    confirmedWireAmountOs(args[1], input.postFork) === input.amountOs;
}

/**
 * Payer's real total debit (amount plus the fee the chain removed) of a confirmed native send
 * record, in OS, as a decimal string. The unit comes from the native payload's own encoding: a
 * string payload is post-fork OS and a number payload is pre-fork DEM. Pure: no I/O.
 * @returns null unless the record is `confirmed`, within the observation limits, and binds exactly
 *   this hash, nonce, block, payer, payee and amount, with one removal and one credit of the amount.
 */
export function payDemConfirmedTotalDebitOs(record: unknown, expected: Readonly<{
  txHash: string; nonce: number; blockNumber: number; payer: string; payee: string; amountOs: string;
}>): string | null {
  if (!transactionRecordWithinLimits(record) || !/^(?:0|[1-9][0-9]*)$/.test(expected.amountOs)) return null;
  let snapshot: unknown;
  try {
    snapshot = snapshotCanonicalJsonRead(record, "pay-dem confirmed record");
  } catch {
    return null;
  }
  const identity = transactionIdentityBinding(snapshot, {
    signedHash: expected.txHash,
    signedNonce: expected.nonce,
  });
  if (identity.status !== "bound") return null;
  const transaction = identity.transaction;
  const payload = (transaction.content as { data?: [unknown, { args?: unknown[] }?] }).data?.[1]?.args?.[1];
  if (transaction.status !== DEMOS_EXECUTED_RECORD_STATUS ||
      confirmedNonce(transaction.blockNumber) !== expected.blockNumber ||
      (typeof payload !== "string" && typeof payload !== "number")) return null;
  const binding = {
    payer: expected.payer,
    payee: expected.payee,
    amountOs: BigInt(expected.amountOs),
    nonce: expected.nonce,
    postFork: typeof payload === "string",
  };
  if (!nativeTransferBodyMatches(transaction, binding, "confirmed")) return null;
  return confirmedEditDebitOs(transaction, binding)?.toString() ?? null;
}

/**
 * Every account through which a confirmed body can credit someone: its `to`, a native send's recipient
 * and each execution edit's account (removals included). Null when a native recipient or an edit
 * account cannot be read.
 */
function namedRecipients(body: Record<string, unknown>): string[] | null {
  const edits = body.gcr_edits;
  if (!Array.isArray(edits)) return null;
  const accounts: unknown[] = edits.map((edit: unknown) =>
    (edit !== null && typeof edit === "object" ? (edit as Record<string, unknown>).account : null));
  if (body.type === "native") {
    accounts.push((body.data as [unknown, { args?: unknown[] }?] | undefined)?.[1]?.args?.[0]);
  }
  const recipients = accounts.map(normalizedDemosAccount).filter((account) => account !== null);
  if (recipients.length !== accounts.length) return null;
  const to = normalizedDemosAccount(body.to);
  return to === null ? recipients : [...recipients, to];
}

/**
 * Classifies the confirmed transaction `txHash` that took `nonce` for `payer`. Pure: no I/O.
 * @returns "pays-payee" when it credits `payee` in any way (its `to`, a native send's recipient or
 *   an execution edit's account), "other" when it does not, and null unless the record is
 *   `confirmed`, within the observation limits, binds exactly this hash, nonce, block and payer, and
 *   every native recipient and edit account in it can be read.
 */
export function payDemConfirmedNonceSlot(record: unknown, expected: Readonly<{
  txHash: string; nonce: number; blockNumber: number; payer: string; payee: string;
}>): "pays-payee" | "other" | null {
  const payee = normalizedDemosAccount(expected.payee);
  if (payee === null || !transactionRecordWithinLimits(record)) return null;
  let snapshot: unknown;
  try {
    snapshot = snapshotCanonicalJsonRead(record, "pay-dem nonce slot record");
  } catch {
    return null;
  }
  const identity = transactionIdentityBinding(snapshot, {
    signedHash: expected.txHash,
    signedNonce: expected.nonce,
  });
  if (identity.status !== "bound" || identity.transaction.status !== DEMOS_EXECUTED_RECORD_STATUS ||
      confirmedNonce(identity.transaction.blockNumber) !== expected.blockNumber) return null;
  const body = identity.transaction.content as Record<string, unknown>;
  if (!bodyNamesPayer(body, expected.payer)) return null;
  const recipients = namedRecipients(body);
  if (recipients === null) return null;
  return recipients.includes(payee) ? "pays-payee" : "other";
}

/** The confirmed transfer's real total debit and the fee the confirmation declares, both in OS. */
interface ConfirmedDebit {
  /** Amount plus what the chain debits as fee: the payer's balance removals. */
  totalDebitOs: bigint;
  /**
   * Network + rpc + additional fee from `gas_operation.fees`, or from
   * `transaction_fee` only when `gas_operation` is null/undefined.
   * Malformed present gas-operation data is refused.
   */
  recordFeeOs: bigint;
}

/** Names the debit confirmed before the broadcast, when one was. */
function confirmedDebitClause(confirmedTotalDebitOs: bigint | string | undefined): string {
  return confirmedTotalDebitOs === undefined
    ? ""
    : `; the debit confirmed before the broadcast was ${confirmedTotalDebitOs} OS`;
}

/** Names the executed debit, the authorised maximum and the confirmed debit. */
function debitAboveMaximum(
  executedDebitOs: bigint,
  maxTotalDebitOs: bigint | string,
  confirmedTotalDebitOs: bigint | string | undefined,
): string {
  return `the executed debit ${executedDebitOs} OS exceeds the authorised maximum ${maxTotalDebitOs} OS` +
    confirmedDebitClause(confirmedTotalDebitOs);
}

function confirmedDebitFromValidity(
  value: unknown,
  input: NativeTransferBinding,
): ConfirmedDebit | null {
  const data = (
    value as {
      response?: {
        data?: {
          custom_charges?: unknown;
          transaction?: { content?: Record<string, unknown> };
        };
      };
    }
  )?.response?.data;
  const transaction = data?.transaction;
  if (
    !transaction ||
    data?.custom_charges != null ||
    !nativeTransferBodyMatches(
      transaction as Record<string, unknown>,
      input,
      "confirmed",
    )
  ) return null;

  const recordFeeOs = confirmedValidityFeeOs(value, input.postFork);
  const totalDebitOs = confirmedEditDebitOs(transaction as Record<string, unknown>, input);
  return recordFeeOs === null || totalDebitOs === null
    ? null
    : { totalDebitOs, recordFeeOs };
}

const unboundTransferBodies = (): DacsError => new DacsError(
  "pay-dem: signed and confirmed transaction bodies do not bind the requested native transfer; refusing broadcast",
);

/**
 * The debit of a confirmation that returns exactly the signed transfer, or null
 * when no ceiling is set and the fee data is unusable.
 * @throws DacsError for another hash, nonce or body, custom charges, or a debit
 *   that is unknown or above `maxTotalDebitOs`.
 */
function checkedConfirmation(
  validity: unknown,
  signed: NativeTransferBinding & Readonly<{ signedHash: string }>,
  maxTotalDebitOs: bigint | undefined,
): ConfirmedDebit | null {
  const transaction = confirmedTransactionBinding(validity, {
    signedHash: signed.signedHash,
    signedNonce: signed.nonce,
  });
  const data = (validity as { response?: { data?: { custom_charges?: unknown } } }).response?.data;
  if (data?.custom_charges != null || !nativeTransferBodyMatches(transaction, signed, "confirmed")) {
    throw unboundTransferBodies();
  }
  const confirmedDebitOs = confirmedDebitFromValidity(validity, signed);
  if (maxTotalDebitOs === undefined) return confirmedDebitOs;
  if (confirmedDebitOs === null) {
    throw new DacsError(
      "pay-dem: confirmed transaction has no unambiguous bound OS debit; refusing broadcast under maxTotalDebitOs",
    );
  }
  if (confirmedDebitOs.totalDebitOs > maxTotalDebitOs) {
    throw new DacsError(
      "pay-dem: confirmed transaction exceeds maxTotalDebitOs; refusing broadcast",
    );
  }
  return confirmedDebitOs;
}

type ObservedDemosExecution =
  | Readonly<{ state: "executed"; totalDebitOs: bigint }>
  | Readonly<{ state: "failed" }>
  | Readonly<{ state: "indeterminate"; reason: string; cause?: unknown }>;

const TRANSACTION_RECORD_LIMITS = Object.freeze({
  maxBytes: DEMOS_TRANSACTION_RECORD_MAX_BYTES,
  maxCollectionLength: 256,
  maxDepth: 16,
  maxNodes: 2048,
});

// Bound work before the generic snapshot validates, clones and canonicalizes.
// Transport implementations must also cap bytes before decoding their reply.
function transactionRecordWithinLimits(root: unknown): boolean {
  let bytes = 0;
  let nodes = 0;
  const visit = (value: unknown, depth: number): boolean => {
    nodes += 1;
    if (depth > TRANSACTION_RECORD_LIMITS.maxDepth ||
        nodes > TRANSACTION_RECORD_LIMITS.maxNodes) return false;
    if (typeof value === "string") {
      if (value.length > TRANSACTION_RECORD_LIMITS.maxBytes) return false;
      bytes += Buffer.byteLength(JSON.stringify(value));
    } else if (value === null || typeof value !== "object") {
      bytes += 32;
    } else {
      if (nodeTypes.isProxy(value)) return false;
      const array = Array.isArray(value);
      if (array && value.length > TRANSACTION_RECORD_LIMITS.maxCollectionLength) return false;
      const keys = Reflect.ownKeys(value);
      if (keys.length > TRANSACTION_RECORD_LIMITS.maxCollectionLength + (array ? 1 : 0)) return false;
      bytes += keys.length + 2;
      for (const key of keys) {
        if (array && key === "length") continue;
        if (typeof key !== "string" || key.length > TRANSACTION_RECORD_LIMITS.maxBytes) return false;
        bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
        if (bytes > TRANSACTION_RECORD_LIMITS.maxBytes) return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) return false;
      }
    }
    return bytes <= TRANSACTION_RECORD_LIMITS.maxBytes;
  };
  return visit(root, 0);
}

/**
 * Establish whether an included transaction executed. The status index
 * can report `included` for a transaction the node recorded as `failed`, so read
 * the node's transaction record for the retained signed hash. Only a
 * `confirmed` record at the observed inclusion block whose body is exactly the
 * prepared transfer, and whose balance edits (`content.gcr_edits`) show the
 * payer's debit, is execution; that debit is returned as `totalDebitOs`. The
 * record's declared fee is not read. Such a record without the payer's debit is
 * indeterminate at once. A `failed` record bound the same way is not settled.
 * A record that is missing, pending, unreadable or malformed, or that
 * carries another hash, is polled again within the budget; a stalled read, or
 * a confirmed or failed record for the signed hash whose nonce, block or body
 * does not bind the prepared transfer, is indeterminate at once. Like the
 * status poll, this never retries or duplicates the broadcast.
 *
 * Node semantics this relies on, verified against kynesyslabs/node
 * `stabilisation@61b8e75aa8db5e408c49e1c3a89db4d673f45578` (what node2 reports
 * at `GET /version`) and `stabilisation@52e2e569`:
 * - `getTransactionStatus` reports `included` for every stored row, failed ones
 *   included, and never produces `failed`; later nodes answer `failed` with the
 *   block for a failed row, and both are read here (`src/libs/blockchain/chainTypes.ts`
 *   `TxStatus`, `chainTransactions.ts` `getTransactionStatus`);
 * - the record `status` is `confirmed`, `failed` or `pending`
 *   (`src/utilities/constants.ts` `TRANSACTION_STATUS`);
 * - `content.nonce` is a pg `bigint` column, so it is served as a decimal
 *   string (`src/model/entities/Transactions.ts`);
 * - `content.amount` is served as a number up to `Number.MAX_SAFE_INTEGER` and
 *   as a decimal string above it (`src/libs/blockchain/transaction.ts`
 *   `fromEntityToWireNumber`); both forms are accepted;
 * - not-found is `{result: 400, response: "error"}` at 61b8e75 and
 *   `{result: 404, response: null}` at 52e2e569; both are polled.
 * The default branch (`testnet`) has no `getTransactionStatus`. The recorded
 * node2 records in `test/fixtures/demos-node2-records.json` pin this shape;
 * see `docs/pay-dem-execution.md`.
 *
 * @internal Exported for tests; terminal failed-record proof is issued only
 * after these binding checks. Not re-exported from the rails
 * index or the package root.
 * The injected reader must enforce a response-byte ceiling before decoding
 * and cancel its transport at the request deadline; this observer bounds the
 * decoded record and total observation work independently.
 */
export async function observeDemosExecutionByHash(
  txHash: string,
  getTxByHash: (hash: string) => Promise<unknown>,
  expected: Readonly<{
    blockNumber: number;
    transfer: Readonly<{
      payer: string;
      payee: string;
      amountOs: bigint;
      nonce: number;
      postFork: boolean;
    }>;
  }>,
  options: Readonly<{
    transactionRecordTimeoutMs: number;
    inclusionPollIntervalMs: number;
    statusRequestTimeoutMs: number;
  }>,
): Promise<ObservedDemosExecution> {
  const deadline = performance.now() + options.transactionRecordTimeoutMs;
  let pending = "transaction record was not observed";
  let readFailure: { cause: unknown } | undefined;
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { state: "indeterminate", reason: pending, ...readFailure };

    const request = Promise.resolve().then(() => getTxByHash(txHash));
    const result = await boundedPromise(
      request,
      Math.max(1, Math.min(options.statusRequestTimeoutMs, remaining)),
    );
    // As with the status poll, never stack reads on a transport that ignored
    // its bound.
    if (result.status === "timeout") {
      return { state: "indeterminate", reason: "transaction record read timed out" };
    }
    if (result.status === "rejected") {
      pending = "transaction record read failed";
      readFailure = { cause: result.reason };
    } else {
      readFailure = undefined;
      if (!transactionRecordWithinLimits(result.value)) {
        return { state: "indeterminate", reason: "transaction record exceeds observation limits" };
      }
      let snapshot: unknown;
      try {
        snapshot = snapshotCanonicalJsonRead(
          result.value,
          "pay-dem transaction record",
        );
      } catch {
        snapshot = undefined;
      }
      const identity = transactionIdentityBinding(snapshot, {
        signedHash: txHash,
        signedNonce: expected.transfer.nonce,
      });
      const record = snapshot as Record<string, unknown>;
      if (identity.status === "no-body" || identity.status === "hash-mismatch") {
        pending = "transaction record is missing or malformed";
      } else if (record.status === DEMOS_FAILED_RECORD_STATUS ||
          record.status === DEMOS_EXECUTED_RECORD_STATUS) {
        // A terminal status says something about this transfer only when the
        // record binds it, whether the status is `failed` or `confirmed`.
        if (identity.status !== "bound") {
          return {
            state: "indeterminate",
            reason: "transaction record does not bind the signed nonce",
          };
        }
        if (confirmedNonce(record.blockNumber) !== expected.blockNumber) {
          return {
            state: "indeterminate",
            reason: "transaction record block does not match the observed inclusion",
          };
        }
        if (!nativeTransferBodyMatches(
          identity.transaction,
          expected.transfer,
          "confirmed",
        )) {
          return {
            state: "indeterminate",
            reason: "transaction record does not match the prepared transfer",
          };
        }
        if (performance.now() >= deadline) {
          return { state: "indeterminate", reason: "transaction record observation timed out" };
        }
        if (record.status === DEMOS_FAILED_RECORD_STATUS) return { state: "failed" };
        const totalDebitOs = confirmedEditDebitOs(identity.transaction, expected.transfer);
        return totalDebitOs === null
          ? { state: "indeterminate", reason: "the confirmed record's balance edits do not show the payer's debit" }
          : { state: "executed", totalDebitOs };
      } else {
        pending = "transaction record has no terminal execution status";
      }
    }

    const afterRead = deadline - performance.now();
    if (afterRead <= 0) return { state: "indeterminate", reason: pending, ...readFailure };
    await wait(Math.min(options.inclusionPollIntervalMs, afterRead));
  }
}

/**
 * Construct a pay-dem rail from a Demos RPC + wallet secret. Lazily imports
 * demosdk so the SDK core stays importable without the chain deps installed.
 * Submits via sign → durable preparation journal → confirm → one broadcast,
 * while independently observing inclusion and then execution (the node's
 * transaction record) by the signed hash.
 *
 * The low-level rail signs a fresh transaction on every call. The exported
 * settle bridge, {@link payDemSettle}, therefore wraps it in the shared
 * session/phase-keyed settlement idempotency store.
 */
export async function createPayDemRail(config: PayDemRailConfig): Promise<PayDemRail> {
  const rpc = requiredStableString(config, "rpc", "pay-dem rail rpc");
  const secret = requiredStableString(config, "secret", "pay-dem rail secret");
  const network = optionalStableString(config, "network", "pay-dem rail network");
  const maxTotalDebitProperty = stableDataProperty(
    config,
    "maxTotalDebitOs",
    "pay-dem rail maxTotalDebitOs",
  );
  const configuredMaxTotalDebitOs = maxTotalDebitProperty.found
    ? maxTotalDebitProperty.value
    : undefined;
  if (configuredMaxTotalDebitOs !== undefined &&
      (typeof configuredMaxTotalDebitOs !== "bigint" || configuredMaxTotalDebitOs <= 0n)) {
    throw new DacsError("pay-dem rail maxTotalDebitOs must be positive");
  }
  const journalProperty = stableDataProperty(
    config,
    "journalPreparedTransfer",
    "pay-dem prepared-transfer journal",
  );
  const journalPreparedTransfer = !journalProperty.found ||
      journalProperty.value === undefined
    ? undefined
    : stableMethod<(
        transfer: Readonly<PayDemPreparedTransfer>,
      ) => Promise<void>>(
        config,
        "journalPreparedTransfer",
        "pay-dem prepared-transfer journal",
      );
  const inclusionTimeoutMs = optionalPositiveInteger(
    config,
    "inclusionTimeoutMs",
    "pay-dem inclusionTimeoutMs",
    DEFAULT_INCLUSION_TIMEOUT_MS,
  );
  const inclusionPollIntervalMs = optionalPositiveInteger(
    config,
    "inclusionPollIntervalMs",
    "pay-dem inclusionPollIntervalMs",
    DEFAULT_INCLUSION_POLL_INTERVAL_MS,
  );
  const statusRequestTimeoutMs = optionalPositiveInteger(
    config,
    "statusRequestTimeoutMs",
    "pay-dem statusRequestTimeoutMs",
    DEFAULT_STATUS_REQUEST_TIMEOUT_MS,
  );
  const nonceVisibilityTimeoutMs = optionalPositiveInteger(
    config,
    "nonceVisibilityTimeoutMs",
    "pay-dem nonceVisibilityTimeoutMs",
    DEFAULT_NONCE_VISIBILITY_TIMEOUT_MS,
  );
  const transactionRecordTimeoutMs = optionalPositiveInteger(
    config,
    "transactionRecordTimeoutMs",
    "pay-dem transactionRecordTimeoutMs",
    DEFAULT_TRANSACTION_RECORD_TIMEOUT_MS,
  );

  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const demos = createDemosClient(Demos);
  // Capture the complete Demos authority before its first asynchronous call.
  // This supports ordinary class instances while rejecting accessors/proxies
  // that could swap the signer, confirmer, broadcaster, or nonce authority at
  // an await boundary.
  const connect = stableMethod<(rpcUrl: string) => Promise<unknown>>(
    demos,
    "connect",
    "pay-dem Demos.connect",
  );
  const connectWallet = stableMethod<(walletSecret: string) => Promise<unknown>>(
    demos,
    "connectWallet",
    "pay-dem Demos.connectWallet",
  );
  const getAddress = stableMethod<() => string>(
    demos,
    "getAddress",
    "pay-dem Demos.getAddress",
  );
  const transfer = stableMethod<(
    to: string,
    amountOs: bigint,
  ) => Promise<unknown>>(
    demos,
    "transfer",
    "pay-dem Demos.transfer",
  );
  const broadcast = stableMethod<(validity: unknown) => Promise<unknown>>(
    demos,
    "broadcast",
    "pay-dem Demos.broadcast",
  );
  const nodeCall = stableMethod<(
    message: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>>(
    demos,
    "nodeCall",
    "pay-dem Demos.nodeCall",
  );
  const fetchRecord = stableMethod<typeof fetch>(globalThis, "fetch", "pay-dem record fetch");
  const waitForNonce = stableMethod<(
    address: string,
    nonce: number,
  ) => Promise<unknown>>(
    demos,
    "waitForNonce",
    "pay-dem Demos.waitForNonce",
  );
  const txProperty = stableDataProperty(demos, "tx", "pay-dem Demos.tx");
  const confirm = stableMethod<(
    signed: unknown,
    client: unknown,
  ) => Promise<unknown>>(
    txProperty.value,
    "confirm",
    "pay-dem Demos.tx.confirm",
  );

  await connect(rpc);
  await connectWallet(secret);
  const address = getAddress();
  if (
    typeof address !== "string" ||
    address.length === 0 ||
    address.trim() !== address ||
    normalizedDemosAccount(address) === null
  ) {
    throw new DacsError("pay-dem wallet returned an invalid payer address");
  }
  const unreadNonceKey = JSON.stringify([rpc, normalizedDemosAccount(address)]);
  const terminalTiming = { inclusionTimeoutMs, inclusionPollIntervalMs, statusRequestTimeoutMs };
  const observeExecution = (
    txHash: string,
    blockNumber: number,
    transfer: RailTransfer,
  ) => {
    const recordDeadline = performance.now() + transactionRecordTimeoutMs;
    return observeDemosExecutionByHash(
      txHash,
      (hash) => readDemosTransactionRecord(rpc, hash,
        Math.max(1, Math.min(statusRequestTimeoutMs, recordDeadline - performance.now())), fetchRecord),
      { blockNumber, transfer },
      { transactionRecordTimeoutMs, inclusionPollIntervalMs, statusRequestTimeoutMs },
    );
  };
  // Reads a transaction this rail may have sent in an earlier process, the
  // same way a transfer reads its own after the broadcast. It sends nothing.
  const readExecution: RailExecutionReader = async (txHash, transfer) => {
    const terminal = await observeDemosTerminalByHash(txHash, nodeCall, terminalTiming);
    if (terminal.state === "timeout") {
      return { state: "unproven", reason: "inclusion was not observed before the timeout" };
    }
    const unrecorded = { state: "failed", reason: "the status index reports the transaction failed", recorded: false } as const;
    if (terminal.blockNumber === undefined) return unrecorded;
    const execution = await observeExecution(txHash, terminal.blockNumber, transfer);
    // A failed status counts as recorded only when the record binds this transfer and says failed too.
    if (terminal.state === "failed" && execution.state !== "failed") return unrecorded;
    if (execution.state === "executed") {
      return { state: "executed", blockNumber: terminal.blockNumber, totalDebitOs: execution.totalDebitOs };
    }
    return execution.state === "failed"
      ? { state: "failed", reason: "the transaction record reports it failed", recorded: true }
      : { state: "unproven", reason: execution.reason };
  };

  // An answer that was lost says nothing about the transfer, so only the node's
  // own record of it, executed or failed, lets this payer sign again.
  const settleUnprovenTransfer = async (): Promise<void> => {
    const earlier = unprovenTransfers.get(unreadNonceKey);
    if (earlier === undefined) return;
    let read: RailExecutionRead;
    try {
      read = await readExecution(earlier.txHash, earlier.transfer);
    } catch (error) {
      throw nothingSignedRefusal(
        `the result of the earlier transfer ${earlier.txHash} from this payer could not be read`, { cause: error });
    }
    if (read.state === "unproven" || (read.state === "failed" && !read.recorded)) {
      throw nothingSignedRefusal(
        `the result of the earlier transfer ${earlier.txHash} from this payer is not known: ${read.reason}`);
    }
    if (read.state === "executed") {
      const { nonce } = earlier.transfer;
      unreadExecutedNonces.set(unreadNonceKey, Math.max(unreadExecutedNonces.get(unreadNonceKey) ?? nonce, nonce));
    }
    unprovenTransfers.delete(unreadNonceKey);
  };

  const client: DemosNativeClient = {
    address,
    transfer: async ({
      to,
      amountOs,
      maxTotalDebitOs: invocationMaxTotalDebitOs,
      recovery,
      journalPreparedTransfer: invocationJournal,
      assertCurrentBeforeBroadcast,
      effectFence,
    }): Promise<DemosTransferResult> => {
      if (configuredMaxTotalDebitOs !== undefined &&
          invocationMaxTotalDebitOs !== undefined &&
          invocationMaxTotalDebitOs > configuredMaxTotalDebitOs) {
        throw new DacsError(
          "pay-dem per-payment maximum total debit exceeds the rail ceiling",
        );
      }
      const effectiveMaxTotalDebitOs = invocationMaxTotalDebitOs ??
        configuredMaxTotalDebitOs;
      await settleUnprovenTransfer();
      // Demos signs with the node's account nonce read. If that read has not
      // yet reached the last executed nonce, signing now would reuse it.
      const unreadNonce = unreadExecutedNonces.get(unreadNonceKey);
      if (unreadNonce !== undefined) {
        const caughtUp = await boundedPromise(
          Promise.resolve().then(() => waitForNonce(address, unreadNonce)),
          nonceVisibilityTimeoutMs,
        );
        if (caughtUp.status !== "fulfilled") {
          throw nothingSignedRefusal(
            `the node's nonce read is behind the last signed nonce ${unreadNonce}`,
            caughtUp.status === "rejected" ? { cause: caughtUp.reason } : {},
          );
        }
      }
      const readActiveOsDenomination = (stage: "before-sign" | "signed-unsaved" = "before-sign") =>
        readActiveDemosNetworkInfo(async (message, args) => {
          const reply = await boundedPromise(
            Promise.resolve().then(() => nodeCall(message, args)),
            statusRequestTimeoutMs,
          );
          if (reply.status === "timeout") {
            throw new Error("timed out reading getNetworkInfo");
          }
          if (reply.status === "rejected") throw reply.reason;
          return reply.value;
        }, {
          snapshot: (value) =>
            snapshotCanonicalJsonRead(value, "pay-dem network information"),
          stage,
        });
      await readActiveOsDenomination();
      // The transaction is already signed. Demos nodes compare GCR edits via
      // order-sensitive JSON bytes, so JCS key sorting here would invalidate
      // an otherwise valid signature/confirmation payload.
      const signed = snapshotWireJsonRead(
        await transfer(to, amountOs),
        "pay-dem signed transfer",
      ) as unknown;
      const signedHashValue = requiredStableString(
        signed,
        "hash",
        "pay-dem signed transfer hash",
      );
      const signedHash = canonicalDemosTxHash(signedHashValue);
      if (signedHash === null) {
        throw new DacsError(
          "pay-dem: signed transfer hash must be a 32-byte hex value; refusing confirmation and broadcast",
        );
      }
      const signedContent = stableDataProperty(
        signed,
        "content",
        "pay-dem signed transfer content",
      ).value;
      const signedNonceValue = stableDataProperty(
        signedContent,
        "nonce",
        "pay-dem signed transfer nonce",
      ).value;
      if (
        !Number.isSafeInteger(signedNonceValue) ||
        (signedNonceValue as number) < 0
      ) {
        throw new DacsError(
          "pay-dem: signed transfer has no valid transaction nonce",
        );
      }
      const signedNonce = signedNonceValue as number;
      const afterSignNetwork = await readActiveOsDenomination("signed-unsaved");
      assertPresentOsTextFields(signedContent);
      assertDemosSignedTransactionMatchesNetwork(
        afterSignNetwork,
        `0x${normalizedDemosAccount(address)!}`,
        signedHash,
        (signed as Record<string, unknown>).signature,
      );
      const transferBinding = {
        payer: address,
        payee: to,
        amountOs,
        nonce: signedNonce,
        postFork: true,
      } as const;
      if (!nativeTransferBodyMatches(signed as Record<string, unknown>, transferBinding, "signed")) {
        throw unboundTransferBodies();
      }
      // The execution edits are signed with the transfer, so a debit over the
      // ceiling can be refused while the node has nothing yet.
      const signedDebitOs = confirmedEditDebitOs(signed as Record<string, unknown>, transferBinding);
      if (effectiveMaxTotalDebitOs !== undefined &&
          (signedDebitOs === null || signedDebitOs > effectiveMaxTotalDebitOs)) {
        throw new DacsError(signedDebitOs === null
          ? "pay-dem: signed transaction shows no readable debit to check against maxTotalDebitOs; " +
            "refusing confirmation and broadcast"
          : "pay-dem: signed transaction exceeds maxTotalDebitOs; refusing confirmation and broadcast");
      }
      // Confirmation must return this hash and nonce, so this one identity is
      // authoritative throughout journalling, confirmation, broadcast, finality
      // observation, recovery and evidence.
      const txHash = signedHash;
      const canonicalPayer = normalizedDemosAccount(address)!;
      const canonicalPayee = normalizedDemosAccount(to)!;
      const prepared = Object.freeze({
        txHash,
        nonce: signedNonce,
        payer: canonicalPayer,
        payee: canonicalPayee,
        amountOs: amountOs.toString(),
        denomination: "os",
        // The recovery context carries this payment's own label, which
        // payDemSettleCore has already bound to the call.
        network: recovery?.network ?? network ?? "demos",
        ...(effectiveMaxTotalDebitOs === undefined
          ? {}
          : { maxTotalDebitOs: effectiveMaxTotalDebitOs.toString() }),
        ...(recovery === undefined ? {} : { recovery }),
      }) satisfies Readonly<PayDemPreparedTransfer>;

      // `confirm` posts the whole signed transfer, so the journal durably
      // records it first and the settlement generation is checked beside the
      // call. A journal failure gives the node nothing.
      const preparedJournal = invocationJournal ?? journalPreparedTransfer;
      if (preparedJournal) await preparedJournal(prepared);
      await effectFence?.assertCurrent();
      let validity: unknown;
      let confirmedDebitOs: ConfirmedDebit | null;
      unprovenTransfers.set(unreadNonceKey, Object.freeze({ txHash, transfer: transferBinding }));
      const neverSent = watchTransactionPosts(demos);
      try {
        // Confirmation returns the exact validity envelope consumed by
        // broadcast. Own it without changing its byte-significant wire order.
        validity = snapshotWireJsonRead(await confirm(signed, demos), "pay-dem confirmation");
        confirmedDebitOs = checkedConfirmation(
          validity,
          { ...transferBinding, signedHash },
          effectiveMaxTotalDebitOs,
        );
      } catch (error) {
        // The save names this transfer and no broadcast has begun, so a confirmation
        // that never connected leaves its signed bytes in this process alone.
        if (preparedJournal && neverSent()) {
          unprovenTransfers.delete(unreadNonceKey);
          throw new DacsError(
            `pay-dem: transfer ${txHash} (nonce ${signedNonce}) was not sent: the connection to the node was ` +
              "not made. This payment stays held and is not signed again; the payer's other payments can go on",
            { cause: error },
          );
        }
        throw new DacsError(
          `pay-dem: transfer ${txHash} (nonce ${signedNonce}) may have been sent, but was not broadcast: ` +
            `${error instanceof Error ? error.message : String(error)}; ` +
            "look it up by that hash and do not pay again",
          { cause: error },
        );
      }
      if (assertCurrentBeforeBroadcast) await assertCurrentBeforeBroadcast();

      // Start exactly one submission. Do not await the HTTP response: the pinned
      // demosdk's 120-second per-attempt timeout cannot establish whether a
      // transaction landed. The attached handlers absorb a
      // late fulfilment/rejection; inclusion is established independently below
      // from the pre-journaled signed hash, and ambiguity never authorises a
      // second submission.
      await effectFence?.assertCurrent();
      const broadcastAttempt = Promise.resolve().then(() => broadcast(validity));
      void broadcastAttempt.then(
        () => undefined,
        () => undefined,
      );

      const terminal = await observeDemosTerminalByHash(txHash, nodeCall, terminalTiming);
      if (terminal.state === "timeout") {
        return {
          ok: false,
          state: "timeout",
          hash: txHash,
          message: "pay-dem inclusion was not observed before the hash-first timeout",
        };
      }
      if (terminal.blockNumber === undefined) return { ok: false, state: "failed", hash: txHash };

      // `included` is not execution: the node can include the signed
      // transaction and record it failed. Require the transaction record to
      // show this exact prepared transfer executed before reporting success.
      const execution = await observeExecution(txHash, terminal.blockNumber, transferBinding);
      // A failed status is never overridden: without a record of this transfer
      // that says failed too, the payer stays held.
      if (terminal.state === "failed" && execution.state !== "failed") {
        return { ok: false, state: "failed", hash: txHash, blockNumber: terminal.blockNumber };
      }
      if (execution.state !== "indeterminate") unprovenTransfers.delete(unreadNonceKey);
      if (execution.state === "failed") {
        return executionAuthority.attest<DemosTransferResult>({
          ok: false,
          state: "failed",
          hash: txHash,
          blockNumber: terminal.blockNumber,
          failureProof: Object.freeze({
            kind: "demos-failed-record",
            txHash, nonce: signedNonce, blockNumber: terminal.blockNumber,
            payer: normalizeDemosNativeAddress(address)!,
            payee: normalizeDemosNativeAddress(to)!, amountOs: amountOs.toString(),
          }),
          message: "pay-dem transaction was included but its record reports it failed",
        });
      }
      if (execution.state === "indeterminate") {
        return {
          ok: false,
          state: "indeterminate",
          hash: txHash,
          message: `pay-dem execution was not established: ${execution.reason}`,
        };
      }

      // Inclusion can precede the account read reflecting the consumed nonce.
      // Bound even a non-cooperative projection read. DACS-4 §9.5.1 PC-7 makes
      // the executed payment final regardless: a lag may delay only idempotent
      // evidence-anchor bookkeeping and can never authorise resubmission.
      // An unread nonce is kept so the next transfer waits for it before signing.
      // Only a read that reaches the highest kept nonce clears it.
      const nonceRead = await boundedPromise(
        Promise.resolve().then(() => waitForNonce(address, signedNonce)),
        nonceVisibilityTimeoutMs,
      );
      const keptNonce = unreadExecutedNonces.get(unreadNonceKey);
      if (nonceRead.status !== "fulfilled") {
        unreadExecutedNonces.set(unreadNonceKey, Math.max(keptNonce ?? signedNonce, signedNonce));
      } else if (keptNonce !== undefined && keptNonce <= signedNonce) {
        unreadExecutedNonces.delete(unreadNonceKey);
      }

      // The node record is what executed. A debit above the authorised
      // maximum is reported and left unresolved; it is never resent.
      const executedDebitOs = execution.totalDebitOs;
      const confirmedTotalDebitOs = confirmedDebitOs?.totalDebitOs;
      if (effectiveMaxTotalDebitOs !== undefined && executedDebitOs > effectiveMaxTotalDebitOs) {
        return {
          ok: false,
          state: "indeterminate",
          hash: txHash,
          message: "pay-dem execution was not established: " +
            debitAboveMaximum(executedDebitOs, effectiveMaxTotalDebitOs, confirmedTotalDebitOs),
        };
      }
      const messages = [
        ...(confirmedTotalDebitOs === undefined || confirmedTotalDebitOs === executedDebitOs
          ? []
          : [`pay-dem: settled with the executed debit ${executedDebitOs} OS${confirmedDebitClause(confirmedTotalDebitOs)}`]),
        ...(nonceRead.status === "fulfilled"
          ? []
          : [nonceRead.status === "timeout"
            ? `pay-dem: account nonce read did not reach ${signedNonce} before nonceVisibilityTimeoutMs; payment is final`
            : `pay-dem: account nonce read for ${signedNonce} was rejected; payment is final`]),
      ];

      return executionAuthority.attest<DemosTransferResult>({
        ok: true,
        state: "included",
        execution: "executed",
        hash: txHash,
        blockNumber: terminal.blockNumber,
        totalDebitOs: executedDebitOs.toString(),
        ...(confirmedDebitOs === null ? {} : { recordFeeOs: confirmedDebitOs.recordFeeOs.toString() }),
        ...(messages.length === 0 ? {} : { message: messages.join("; ") }),
      });
    },
  };

  executionAuthority.register(client);
  const rail: PayDemRail = {
    address: client.address,
    settle: async (params, effectFence) => {
      const invocationJournal = stableDataProperty(
        params,
        "journalPreparedTransfer",
        "pay-dem per-settlement prepared-transfer journal",
      );
      if (journalPreparedTransfer !== undefined && invocationJournal.found &&
          invocationJournal.value !== undefined) {
        throw new DacsError(
          "pay-dem cannot combine configured and per-settlement prepared-transfer journals",
        );
      }
      if (journalPreparedTransfer === undefined && invocationJournal.value === undefined &&
          !unjournaledPayments.has(params)) {
        throw new DacsError(
          "pay-dem: no journalPreparedTransfer would save this payment before the node gets it; " +
            "pass one to createPayDemRail or to settle; nothing was signed",
          { code: "settlement.unjournaled_rail" },
        );
      }
      if (payersInPayment.has(unreadNonceKey)) {
        throw nothingSignedRefusal("another payment from this payer is still in progress");
      }
      payersInPayment.add(unreadNonceKey);
      try {
        return await payDemSettleCore(
          params,
          client,
          network ?? "demos",
          effectFence,
        );
      } finally {
        payersInPayment.delete(unreadNonceKey);
      }
    },
  };
  railJournals.set(rail, journalPreparedTransfer !== undefined);
  railExecutionReaders.set(rail, readExecution);
  return executionAuthority.register(rail);
}

const PAY_DEM_RESULT_KEYS = new Set([
  "ok",
  "txHash",
  "chainId",
  "payer",
  "payee",
  "finality",
  "blockNumber",
  "txRefKind",
  "networkFeeOs",
  "recordFeeOs",
  "errorClass",
  "failureProof",
]);

function sameRecoveryContext(
  left: Readonly<PayDemSettlementRecoveryContext>,
  right: Readonly<PayDemSettlementRecoveryContext>,
): boolean {
  return left.railId === right.railId &&
    left.jobId === right.jobId &&
    left.phaseIndex === right.phaseIndex &&
    left.settlementKey === right.settlementKey &&
    left.network === right.network &&
    left.payer === right.payer &&
    left.payee === right.payee &&
    left.amountOs === right.amountOs;
}

function samePayDemResult(left: SettleResult, right: SettleResult): boolean {
  return left.ok === right.ok &&
    left.errorClass === right.errorClass &&
    JSON.stringify(left.failureProof) === JSON.stringify(right.failureProof) &&
    left.txHash === right.txHash &&
    left.chainId === right.chainId &&
    left.payer === right.payer &&
    left.payee === right.payee &&
    left.finality?.model === right.finality?.model &&
    left.finality?.finalityBlocks === right.finality?.finalityBlocks &&
    left.blockNumber === right.blockNumber &&
    left.txRefKind === right.txRefKind &&
    left.networkFeeOs === right.networkFeeOs &&
    left.recordFeeOs === right.recordFeeOs;
}

function capturePayDemResult(
  value: unknown,
  context: Readonly<PayDemSettlementRecoveryContext>,
  label: string,
): SettleResult {
  let snapshot: unknown;
  try {
    snapshot = snapshotCanonicalJsonRead(value, label);
  } catch (cause) {
    throw new DacsError(`${label} must be stable canonical settlement data`, {
      cause,
    });
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new DacsError(`${label} must be a settlement result object`);
  }
  const result = snapshot as Record<string, unknown>;
  if (
    Object.keys(result).some((key) => !PAY_DEM_RESULT_KEYS.has(key)) ||
    typeof result.ok !== "boolean" ||
    typeof result.txHash !== "string" ||
    typeof result.chainId !== "string" ||
    typeof result.payer !== "string" ||
    typeof result.payee !== "string"
  ) {
    throw new DacsError(`${label} has a malformed pay-dem settlement shape`);
  }

  const txHash = result.txHash.length === 0
    ? ""
    : canonicalDemosTxHash(result.txHash);
  if (txHash === null) {
    throw new DacsError(`${label} has a malformed Demos transaction hash`);
  }
  const payer =
    demosAddressFromClaim(result.payer) ??
    normalizeDemosNativeAddress(result.payer);
  const payee =
    demosAddressFromClaim(result.payee) ??
    normalizeDemosNativeAddress(result.payee);
  if (
    result.chainId !== context.network ||
    payer !== context.payer ||
    payee !== context.payee
  ) {
    throw new DacsError(
      `${label} does not bind the exact pay-dem network, payer, and payee`,
    );
  }

  if ((result.errorClass !== undefined || result.failureProof !== undefined) &&
      !hasDefinitiveDemosFailure(result as unknown as SettleResult, context.amountOs, context.network)) {
    throw new DacsError(`${label} has an invalid terminal-failure proof`);
  }
  const blockNumber = result.blockNumber;
  if (
    blockNumber !== undefined &&
    (!Number.isSafeInteger(blockNumber) || (blockNumber as number) < 0)
  ) {
    throw new DacsError(`${label} has an invalid Demos block number`);
  }
  if (result.txRefKind !== undefined && result.txRefKind !== "demos") {
    throw new DacsError(`${label} has a non-Demos transaction reference`);
  }
  const networkFeeOs = result.networkFeeOs;
  if (networkFeeOs !== undefined &&
      (typeof networkFeeOs !== "string" ||
        !/^(?:0|[1-9][0-9]*)$/.test(networkFeeOs))) {
    throw new DacsError(`${label} has invalid Demos network-fee accounting`);
  }
  const recordFeeOs = result.recordFeeOs;
  if (recordFeeOs !== undefined &&
      (networkFeeOs === undefined || typeof recordFeeOs !== "string" ||
        !/^(?:0|[1-9][0-9]*)$/.test(recordFeeOs))) {
    throw new DacsError(`${label} has invalid Demos record-fee accounting`);
  }

  if (result.ok) {
    if (
      txHash.length === 0 ||
      blockNumber === undefined ||
      result.txRefKind !== "demos" ||
      result.finality === null ||
      typeof result.finality !== "object" ||
      Array.isArray(result.finality)
    ) {
      throw new DacsError(
        `${label} success lacks canonical tx identity, block evidence, or bft-final finality`,
      );
    }
    const finality = result.finality as Record<string, unknown>;
    if (
      Object.keys(finality).length !== 1 ||
      finality.model !== "bft-final"
    ) {
      throw new DacsError(
        `${label} success must carry exact Demos bft-final finality`,
      );
    }
  } else if (result.finality !== undefined) {
    throw new DacsError(`${label} failure must not claim settlement finality`);
  }

  return {
    ok: result.ok,
    // The proof is a flat record. A frozen copy can be both kept and returned.
    ...(result.errorClass === "permanent" ? { errorClass: "permanent" as const,
      failureProof: Object.freeze({ ...(result.failureProof as DemosFailedRecordProof) }) } : {}),
    txHash,
    chainId: context.network,
    payer: context.payer,
    payee: context.payee,
    ...(result.finality === undefined
      ? {}
      : { finality: { model: "bft-final" as const } }),
    ...(blockNumber === undefined ? {} : { blockNumber: blockNumber as number }),
    ...(result.txRefKind === undefined ? {} : { txRefKind: "demos" }),
    ...(networkFeeOs === undefined ? {} : { networkFeeOs }),
    ...(recordFeeOs === undefined ? {} : { recordFeeOs }),
  };
}

function capturePayDemReconciliation(
  value: unknown,
  context: Readonly<PayDemSettlementRecoveryContext>,
): SettleResult {
  const snapshot = snapshotCanonicalJsonRead(
    value,
    "pay-dem reconciliation result",
  );
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new DacsError("pay-dem reconciliation must return a settlement object or null");
  }
  const record = snapshot as Record<string, unknown>;
  if (
    typeof record.amountOs !== "string" ||
    record.amountOs !== context.amountOs
  ) {
    throw new DacsError(
      "pay-dem reconciliation does not bind the exact requested OS amount",
    );
  }
  const settlement = { ...record };
  delete settlement.amountOs;
  delete settlement.execution;
  const captured = capturePayDemResult(
    settlement,
    context,
    "pay-dem reconciliation result",
  );
  if (!captured.ok && !hasDefinitiveDemosFailure(captured, context.amountOs, context.network)) {
    throw new DacsError(
      "pay-dem reconciliation is indeterminate; a definitive finalized result is required",
    );
  }
  // Inclusion is not execution: a reconciler written when `included`
  // alone meant success must not turn an included-but-failed transfer into a
  // settlement on recovery.
  if (!captured.ok && record.execution !== undefined) {
    throw new DacsError("pay-dem permanent failure must not attest successful execution");
  }
  if (captured.ok && record.execution !== "executed") {
    throw new DacsError(
      "pay-dem reconciliation does not attest that the transaction record shows the transfer executed; refusing reuse or rebroadcast",
    );
  }
  return captured;
}

function captureFreshPayDemResult(
  value: unknown,
  context: Readonly<PayDemSettlementRecoveryContext>,
): SettleResult {
  const snapshot = snapshotCanonicalJsonRead(value, "fresh pay-dem settlement");
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new DacsError("fresh pay-dem settlement must be a settlement result object");
  }
  // The rail's diagnostic message describes this invocation and is not stored.
  const { execution, message: _message, ...settlement } = snapshot as Record<string, unknown>;
  const captured = capturePayDemResult(settlement, context, "fresh pay-dem settlement");
  if (captured.ok && execution !== "executed") {
    throw new DacsError("fresh pay-dem settlement does not attest executed transaction record; refusing success or rebroadcast");
  }
  if (!captured.ok && execution !== undefined) {
    throw new DacsError("failed pay-dem settlement must not attest successful execution");
  }
  if ((captured.ok || captured.errorClass === "permanent") &&
      !executionAuthority.hasVerdict(value)) {
    throw new DacsError("fresh pay-dem settlement requires an SDK-owned record verdict");
  }
  // The attestation authenticates this invocation, not a durable cache entry.
  return captured;
}

/**
 * A native transfer cannot supersede another retained transaction. Returns the
 * one retained hash, and whether any history entry records a success for it.
 */
function retainedPayDemHash(
  req: SettleRequest,
  network: string,
): { txHash: string; claimedSuccess: boolean } | undefined {
  const prior = stableDataProperty(req, "priorAttempts", "pay-dem recovery history");
  if (!prior.found || prior.value === undefined) return undefined;
  if (!Array.isArray(prior.value) || nodeTypes.isProxy(prior.value) ||
      prior.value.length === 0 || prior.value.length > MAX_RETAINED_PAY_DEM_ATTEMPTS) {
    throw new DacsError("pay-dem recovery history must contain 1–256 transaction attempts");
  }
  // Refuse oversized or exotic members before cloning/canonicalizing any payload.
  for (let index = 0; index < prior.value.length; index += 1) {
    const attempt = stableDataProperty(prior.value, String(index), "pay-dem recovery attempt").value;
    if (attempt === null || typeof attempt !== "object" || nodeTypes.isProxy(attempt) ||
        Array.isArray(attempt) || Reflect.ownKeys(attempt).length !== 3) {
      throw new DacsError("pay-dem recovery history has a malformed attempt");
    }
    const descriptors = Object.getOwnPropertyDescriptors(attempt);
    const hash = descriptors.txHash;
    const chain = descriptors.chainId;
    const ok = descriptors.ok;
    if (!hash || !chain || !ok || !hash.enumerable || !chain.enumerable || !ok.enumerable ||
        !("value" in hash) || !("value" in chain) || !("value" in ok) ||
        typeof hash.value !== "string" || (hash.value.length !== 64 && hash.value.length !== 66) ||
        chain.value !== network || typeof ok.value !== "boolean") {
      throw new DacsError("pay-dem recovery history has an invalid transaction identity or network");
    }
  }
  const attempts = snapshotCanonicalJsonRead(prior.value, "pay-dem recovery history");
  let retained: string | undefined;
  let claimedSuccess = false;
  for (const attempt of attempts as unknown[]) {
    if (attempt === null || typeof attempt !== "object" || Array.isArray(attempt)) {
      throw new DacsError("pay-dem recovery history has a malformed attempt");
    }
    const record = attempt as Record<string, unknown>;
    const hash = canonicalDemosTxHash(record.txHash);
    if (Object.keys(record).length !== 3 || hash === null ||
        record.chainId !== network || typeof record.ok !== "boolean") {
      throw new DacsError("pay-dem recovery history has an invalid transaction identity or network");
    }
    if (retained !== undefined && retained !== hash) {
      throw new DacsError("pay-dem recovery history contains conflicting native transactions; refusing reuse or rebroadcast");
    }
    retained = hash;
    claimedSuccess ||= record.ok === true;
  }
  return retained === undefined ? undefined : { txHash: retained, claimedSuccess };
}

/** Canonical decimal OS text: no sign, prefix, whitespace or leading zero. */
function isOsText(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value);
}

const PREPARED_TRANSFER_KEYS = new Set([
  "txHash", "nonce", "payer", "payee", "amountOs", "denomination", "network",
  "maxTotalDebitOs", "confirmedTotalDebitOs", "confirmedRecordFeeOs", "recovery",
]);
const RECOVERY_CONTEXT_KEYS = [
  "railId", "jobId", "phaseIndex", "settlementKey", "network", "payer", "payee", "amountOs",
] as const;

/**
 * The one prepared-transfer record for `txHash` in a journal read, checked
 * against this job's recovery context. Throws a `DacsError` when the read is
 * malformed, holds no or conflicting records, or the record names other terms.
 */
function retainedPreparedTransfer(
  reply: unknown,
  txHash: string,
  context: Readonly<PayDemSettlementRecoveryContext>,
): PayDemPreparedTransfer {
  if (!Array.isArray(reply) || nodeTypes.isProxy(reply) || reply.length > MAX_RETAINED_PAY_DEM_ATTEMPTS) {
    throw new DacsError(
      `pay-dem prepared-transfer read must be an array of at most ${MAX_RETAINED_PAY_DEM_ATTEMPTS} entries`,
    );
  }
  // After the snapshot every value is plain JSON.
  const entries = snapshotCanonicalJsonRead(reply, "pay-dem prepared-transfer read") as unknown[];
  let found: Record<string, unknown> | undefined;
  for (const value of entries) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new DacsError("pay-dem prepared-transfer read has an entry that is not an object");
    }
    const entry = value as Record<string, unknown>;
    if (canonicalDemosTxHash(entry.txHash) !== txHash) continue;
    if (found !== undefined && JSON.stringify(found) !== JSON.stringify(entry)) {
      throw new DacsError("pay-dem journal has conflicting prepared-transfer records for the retained transaction");
    }
    found = entry;
  }
  if (found === undefined) {
    throw new DacsError("pay-dem journal has no prepared-transfer record for the retained transaction");
  }
  if (Object.keys(found).some((key) => !PREPARED_TRANSFER_KEYS.has(key))) {
    throw new DacsError("pay-dem prepared-transfer record has unknown fields");
  }
  const nonce = found.nonce;
  if (typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new DacsError("pay-dem prepared-transfer record has no valid nonce");
  }
  if (found.denomination !== "os" && found.denomination !== "dem") {
    throw new DacsError("pay-dem prepared-transfer record has no valid denomination");
  }
  if (typeof found.amountOs !== "string" || !/^[1-9][0-9]*$/.test(found.amountOs) ||
      found.amountOs !== context.amountOs ||
      normalizedDemosAccount(found.payer) !== normalizedDemosAccount(context.payer) ||
      normalizedDemosAccount(found.payee) !== normalizedDemosAccount(context.payee)) {
    throw new DacsError("pay-dem prepared-transfer record does not bind the requested payer, payee and amount");
  }
  const { maxTotalDebitOs, confirmedTotalDebitOs, confirmedRecordFeeOs } = found;
  if ((maxTotalDebitOs !== undefined && !isOsText(maxTotalDebitOs)) ||
      (confirmedRecordFeeOs !== undefined && (!isOsText(confirmedRecordFeeOs) || confirmedTotalDebitOs === undefined)) ||
      (confirmedTotalDebitOs !== undefined &&
        (!isOsText(confirmedTotalDebitOs) || BigInt(confirmedTotalDebitOs) < BigInt(context.amountOs)))) {
    throw new DacsError("pay-dem: the journalled prepared transfer carries a malformed debit or fee field");
  }
  const recovery = found.recovery as Readonly<PayDemSettlementRecoveryContext> | undefined;
  if (recovery === null || typeof recovery !== "object" ||
      Object.keys(recovery).length !== RECOVERY_CONTEXT_KEYS.length ||
      !RECOVERY_CONTEXT_KEYS.every((key) => Object.hasOwn(recovery, key)) ||
      !sameRecoveryContext(recovery, context)) {
    throw new DacsError("pay-dem prepared-transfer record does not bind this job's recovery context");
  }
  return found as unknown as PayDemPreparedTransfer;
}

/** The node's debit for a retained success, and the declared fee when its journal entry names one. */
interface RetainedDebit {
  totalDebitOs: bigint;
  recordFeeOs?: bigint;
}

/**
 * Withholds a retained success unless this job's prepared-transfer record and
 * a node read made by the SDK's own rail confirm it at the reconciled block,
 * with the payer's debit in the record's balance edits. The read uses the
 * journal's nonce, payer, payee, amount and denomination, never the
 * reconciler's reply. The node's debit is accepted up to the journalled
 * `maxTotalDebitOs`; above it the payment stays unresolved. Returns the node's
 * debit and the declared fee the journal entry names, if any. Throws a `DacsError` at the first check that fails (a rejected
 * journal read propagates unchanged); writes nothing.
 */
async function bindRetainedSuccess(
  captured: SettleResult,
  context: Readonly<PayDemSettlementRecoveryContext>,
  readPreparedTransfers: ((settlementKey: string) => Promise<readonly PayDemPreparedTransfer[]>) | undefined,
  readExecution: RailExecutionReader | undefined,
): Promise<RetainedDebit> {
  if (readPreparedTransfers === undefined) {
    throw new DacsError("pay-dem retained success cannot be confirmed without a prepared-transfer reader");
  }
  if (readExecution === undefined) {
    throw new DacsError("pay-dem retained success cannot be confirmed without a node-record reader on the rail");
  }
  const prepared = retainedPreparedTransfer(
    await readPreparedTransfers(context.settlementKey),
    captured.txHash,
    context,
  );
  const execution = await readExecution(captured.txHash, {
    payer: prepared.payer,
    payee: prepared.payee,
    amountOs: BigInt(prepared.amountOs),
    nonce: prepared.nonce,
    postFork: prepared.denomination === "os",
  });
  if (execution.state !== "executed") {
    throw new DacsError(execution.state === "failed"
      ? `pay-dem: the node record for the retained transaction is failed, but reconciliation reported success (${execution.reason})`
      : `pay-dem retained success is not confirmed by the node: ${execution.reason}`);
  }
  if (execution.blockNumber !== captured.blockNumber) {
    throw new DacsError("pay-dem: the node record block differs from the reconciled block");
  }
  if (prepared.maxTotalDebitOs !== undefined && execution.totalDebitOs > BigInt(prepared.maxTotalDebitOs)) {
    throw new DacsError(`pay-dem: ${debitAboveMaximum(execution.totalDebitOs, prepared.maxTotalDebitOs,
      prepared.confirmedTotalDebitOs)}; the payment stays unresolved`);
  }
  return {
    totalDebitOs: execution.totalDebitOs,
    ...(prepared.confirmedRecordFeeOs === undefined ? {} : { recordFeeOs: BigInt(prepared.confirmedRecordFeeOs) }),
  };
}

/**
 * A retained success with its fees taken from what the SDK read:
 * `networkFeeOs` is the node's debit minus the amount, and `recordFeeOs` is
 * the declared fee the journal entry names, or absent when it names none.
 * Throws a `DacsError` when the result reports a different figure.
 */
function rebuildRetainedFees(captured: SettleResult, bound: RetainedDebit, amountOs: string): SettleResult {
  const networkFeeOs = (bound.totalDebitOs - BigInt(amountOs)).toString();
  if (captured.networkFeeOs !== undefined && captured.networkFeeOs !== networkFeeOs) {
    throw new DacsError("pay-dem: the reported fee differs from the debit the node record shows");
  }
  const recordFeeOs = bound.recordFeeOs?.toString();
  if (recordFeeOs !== undefined && captured.recordFeeOs !== undefined && captured.recordFeeOs !== recordFeeOs) {
    throw new DacsError("pay-dem: the reported declared fee differs from the one journalled with the prepared transfer");
  }
  const rebuilt: SettleResult = { ...captured, networkFeeOs };
  if (recordFeeOs === undefined) delete rebuilt.recordFeeOs;
  else rebuilt.recordFeeOs = recordFeeOs;
  return rebuilt;
}

function publicPayDemResult(result: SettleResult, payee: string): SettleResult {
  return Object.freeze({
    ...result,
    payee,
    ...(result.finality === undefined
      ? {}
      : { finality: Object.freeze({ ...result.finality }) }),
  });
}

/**
 * Refuse a pay-dem route that has no `journalPreparedTransfer` unless the
 * caller passed `allowUnjournaled: true`. Throws a `DacsError` coded
 * `settlement.unjournaled_rail`; returns when the opt-out is exactly `true`.
 */
export function requireUnjournaledOptOut(allowUnjournaled: boolean | undefined): void {
  if (allowUnjournaled !== true) {
    throw new DacsError(
      "pay-dem settlement requires a rail built with journalPreparedTransfer; " +
        "pass allowUnjournaled: true only to accept that a crash after the broadcast, before the settlement outcome is recorded, leaves no recorded transaction hash to recover from",
      { code: "settlement.unjournaled_rail" },
    );
  }
}

/**
 * Bridge an SDK factory PayDemRail to a settle function `(request) => result`.
 * Custom rails are refused before a submission claim or native effect.
 *
 * DESTINATION (legacy safety guard, not PB-2 conformance): the transfer
 * destination is derived from the request's `req.payee` — the seller primary
 * claim carried from the Listing into the buyer-signed legacy Agreement — never
 * from separate config. A Demos primary claim intrinsically resolves to the
 * address, so the runtime request cannot redirect payment to an unrelated key.
 * `cfg.recipient` is therefore an optional CROSS-CHECK: if it disagrees with the
 * agreement's payee the settle ABORTS **before** any transfer, rather than paying
 * a third address while returning evidence for the session price.
 *
 * This is a guard on the current §9.5.1-legacy `AgreementDocument` path — NOT
 * PB-1..PB-3 conformance, which apply to a `PayeeBoundAgreementDocument` whose
 * destination is selected from a signed `terms.payoutBindings`. A payee-bound
 * agreement is not paid through this bridge: the fixed-price pay-dem buyer
 * payment in `@kynesyslabs/dacs-node` (`createDacsFixedPricePayDemBuyerPaymentV1`)
 * selects its destination from `terms.payoutBindings`, and that package's
 * pay-dem payment code, not this bridge, calls the rail's `settle`. Here
 * `req.payee` is the listing seller carried
 * through the fixed-price agreement.
 *
 * SAFE BY DEFAULT: settlement is submitted at most once per
 * `(railId, jobId, phaseIndex)`. The caller must supply a durable store; add a
 * reconcile capability for restart/crash recovery. A request carrying
 * priorAttempts is a read-only audit: it never claims a submit generation,
 * even if the rail store lost its record. It returns a success only when the
 * job's prepared-transfer record, read through `opts.readPreparedTransfers`,
 * and the rail's own read of the node's transaction record agree with the
 * reconciled success. When history records a success and reconciliation
 * reports a permanent failure, it throws and the payment stays unresolved.
 * A repeat of a success this bridge returned before, a durable success it
 * re-authenticates after a restart, and a success the store reconciles for an
 * expired unfinished intent get the same two reads before they are returned;
 * without `opts.readPreparedTransfers` they are withheld.
 *
 * The rail must be built with `journalPreparedTransfer`, so a crash after the
 * broadcast leaves the signed hash to recover from. A rail without one is
 * refused here, before any claim or transfer, with a `DacsError` coded
 * `settlement.unjournaled_rail`, unless `opts.allowUnjournaled` is `true`.
 * The journal makes recovery possible; it does not stop a plain retry from
 * paying again after the settlement store is lost or not shared. Recover from
 * the journal first (see {@link withRecoveredAttempts}).
 *
 * The seam is also the DEM converter (§9.5.9 step 2): the agreement's
 * `Price.amount` is a canonical DECIMAL DEM string (e.g. "5" or "5.1"), but the
 * chain moves integer OS base units (1 DEM = 10^9 OS). This asserts the currency
 * is DEM and converts decimal → OS before handing off to the rail — WITHOUT this,
 * "5" DEM would be submitted as 5 OS (a billionth of the agreed amount).
 */
export function payDemSettle(
  rail: PayDemRail,
  cfg: {
    recipient?: string;
    network?: string;
    /** Exact registry descriptor id when dispatched through settleFromRail. */
    railId?: string;
    /** Exact payment invocation selected from the committed pipeline. */
    phaseIndex?: number;
  } = {},
  opts: {
    store: SettlementIdempotencyStore;
    reconcile?: PayDemSettlementReconcile;
    /**
     * Accept a rail built without `journalPreparedTransfer`. Without a journal,
     * a crash after the broadcast, before the settlement outcome is recorded,
     * leaves no recorded transaction hash to recover from.
     */
    allowUnjournaled?: boolean;
    /**
     * Returns the entries the rail's `journalPreparedTransfer` stored for a
     * settlement key. A request carrying `priorAttempts`, a repeat of a success
     * this bridge remembers, a durable success the bridge re-authenticates
     * after a restart, and the store's reconcile of an expired unfinished
     * intent each get a success only when one entry for the hash binds this job
     * and the rail's own node read confirms it with the payer's debit; without
     * this reader every such success is withheld. A fresh payment does not
     * need it.
     */
    readPreparedTransfers?: (settlementKey: string) => Promise<readonly PayDemPreparedTransfer[]>;
  },
): (req: SettleRequest) => Promise<SettleResult> {
  if (opts === undefined) {
    throw new DacsError("pay-dem settlement requires a caller-supplied durable store");
  }
  const storeProperty = stableDataProperty(
    opts,
    "store",
    "pay-dem settlement store",
  );
  if (!storeProperty.found || storeProperty.value === undefined) {
    throw new DacsError("pay-dem settlement requires a caller-supplied durable store");
  }
  // A rail the factory did not build is not in `railJournals`; the execution
  // authority refuses it before any claim or transfer.
  const unjournaled = railJournals.get(rail) === false;
  if (unjournaled) requireUnjournaledOptOut(opts.allowUnjournaled);
  const store = storeProperty.value as SettlementIdempotencyStore;
  const storeOnce = stableMethod<SettlementIdempotencyStore["once"]>(
    store,
    "once",
    "pay-dem settlement store once",
  );
  const readOutcomeProperty = stableDataProperty(store, "readOutcome", "pay-dem settlement store readOutcome");
  const storeReadOutcome = !readOutcomeProperty.found || readOutcomeProperty.value === undefined
    ? undefined
    : stableMethod<NonNullable<SettlementIdempotencyStore["readOutcome"]>>(
        store, "readOutcome", "pay-dem settlement store readOutcome",
      );
  const recoverProperty = stableDataProperty(store, "recover", "pay-dem settlement store recover");
  const storeRecover = !recoverProperty.found || recoverProperty.value === undefined
    ? undefined
    : stableMethod<NonNullable<SettlementIdempotencyStore["recover"]>>(
        store, "recover", "pay-dem settlement store recover",
      );
  const configuredRecipient = optionalStableString(
    cfg,
    "recipient",
    "pay-dem configured recipient",
  );
  const network = optionalStableString(
    cfg,
    "network",
    "pay-dem configured network",
  ) ?? "demos";
  const configuredRailId = optionalStableString(
    cfg,
    "railId",
    "pay-dem configured railId",
  );
  const configuredPhaseProperty = stableDataProperty(
    cfg,
    "phaseIndex",
    "pay-dem configured phaseIndex",
  );
  let configuredPhaseIndex: number | undefined;
  if (configuredPhaseProperty.found && configuredPhaseProperty.value !== undefined) {
    if (
      typeof configuredPhaseProperty.value !== "number" ||
      !Number.isSafeInteger(configuredPhaseProperty.value) ||
      configuredPhaseProperty.value < 0
    ) {
      throw new DacsError(
        "pay-dem configured phaseIndex must be a non-negative safe integer",
      );
    }
    configuredPhaseIndex = configuredPhaseProperty.value;
  }
  const railAddress = requiredStableString(
    rail,
    "address",
    "pay-dem rail payer address",
  );
  const payerAddress =
    demosAddressFromClaim(railAddress) ??
    normalizeDemosNativeAddress(railAddress);
  if (payerAddress === null) {
    throw new DacsError("pay-dem rail returned an invalid native payer address");
  }
  const railSettle = stableMethod<PayDemRail["settle"]>(
    rail,
    "settle",
    "pay-dem rail settle",
  );
  const reconcileProperty = stableDataProperty(
    opts,
    "reconcile",
    "pay-dem reconciliation",
  );
  const reconcile = !reconcileProperty.found || reconcileProperty.value === undefined
    ? undefined
    : stableMethod<PayDemSettlementReconcile>(
        opts,
        "reconcile",
        "pay-dem reconciliation",
      );
  const preparedReaderProperty = stableDataProperty(opts, "readPreparedTransfers", "pay-dem prepared-transfer reader");
  const readPreparedTransfers = !preparedReaderProperty.found || preparedReaderProperty.value === undefined
    ? undefined
    : stableMethod<(settlementKey: string) => Promise<readonly PayDemPreparedTransfer[]>>(
        opts, "readPreparedTransfers", "pay-dem prepared-transfer reader",
      );
  const readExecution = railExecutionReaders.get(rail);
  // A retained success is bound to the job's prepared-transfer record and the
  // rail's own node read, and its fees are taken from them. A failure is not.
  const authenticateRetained = async (
    result: SettleResult,
    context: Readonly<PayDemSettlementRecoveryContext>,
  ): Promise<SettleResult> => result.ok
    ? rebuildRetainedFees(
      result,
      await bindRetainedSuccess(result, context, readPreparedTransfers, readExecution),
      context.amountOs,
    )
    : result;
  // An in-memory authority cache distinguishes a result produced or
  // reconciled by this exact bridge from a result returned immediately by an
  // injected durable store. After restart the cache is empty, so a cached
  // outcome is independently reconciled against the full amount/address tuple
  // before reuse. This prevents a `(railId, jobId, phaseIndex)` collision from
  // inheriting a result for different committed terms.
  const authenticatedResults = new Map<
    string,
    Readonly<{
      context: Readonly<PayDemSettlementRecoveryContext>;
      result: SettleResult;
    }>
  >();
  // Once an identity has been retained for audit, omitting history on a later
  // call to this bridge cannot turn the same key back into a fresh payment.
  // `claimedSuccess` records that history once claimed a success for the key;
  // it is never lowered.
  const retainedAudits = new Map<string, Readonly<{
    context: Readonly<PayDemSettlementRecoveryContext>;
    txHash: string;
    claimedSuccess: boolean;
  }>>();
  // Keep a slow submit/reconcile from being overtaken by another call for the
  // same effect. Different settlement keys remain independent.
  const operations = new Map<string, Promise<SettleResult>>();
  const bridge = async (req: SettleRequest): Promise<SettleResult> => {
    const {
      amount,
      asset,
      expectedPayee,
      jobId,
      payee,
      phase,
      rail: railId,
    } = req;
    if (phase !== "pay-dem") {
      throw new DacsError(
        `pay-dem executor requires phase "pay-dem", got "${phase}"`,
      );
    }
    if (configuredRailId !== undefined && railId !== configuredRailId) {
      throw new DacsError(
        `pay-dem request rail "${railId}" does not match authenticated descriptor "${configuredRailId}"`,
      );
    }
    if (req.phaseIndex === undefined) {
      throw new DacsError(
        "pay-dem request must carry the exact phaseIndex required by PC-2 and SB-1",
      );
    }
    const phaseIndex = req.phaseIndex;
    if (
      configuredPhaseIndex !== undefined &&
      phaseIndex !== configuredPhaseIndex
    ) {
      throw new DacsError(
        `pay-dem request phaseIndex ${phaseIndex} does not match configured phaseIndex ${configuredPhaseIndex}`,
      );
    }
    if (asset !== DEM_CURRENCY) {
      throw new DacsError(
        `pay-dem settles ${DEM_CURRENCY} only, got asset "${asset}" (§9.5.9)`,
      );
    }
    // Destination guard: resolve the address from the agreement's payee claim.
    const payeeAddress = demosAddressFromClaim(payee);
    if (!payeeAddress) {
      throw new DacsError(
        `pay-dem: payee "${payee}" does not intrinsically resolve to a Demos ` +
          `address; refusing to transfer`,
      );
    }
    const expectedPayeeAddress =
      demosAddressFromClaim(expectedPayee) ??
      normalizeDemosNativeAddress(expectedPayee);
    if (expectedPayeeAddress !== payeeAddress) {
      throw new DacsError(
        `pay-dem destination mismatch: request binds ${expectedPayee}, agreement claim resolves to ${payeeAddress}`,
      );
    }
    // A configured recipient may only CONFIRM the agreement's payee, never replace it.
    if (configuredRecipient) {
      const configured =
        demosAddressFromClaim(configuredRecipient) ??
        normalizeDemosNativeAddress(configuredRecipient);
      if (!configured) {
        throw new DacsError(
          "pay-dem: configured recipient is not a Demos claim or native address (PB-2)",
        );
      }
      if (configured !== payeeAddress) {
        throw new DacsError(
          `pay-dem destination mismatch: configured recipient "${configuredRecipient}" is not the ` +
            `agreement payee "${payee}"; refusing to transfer`,
        );
      }
    }
    // Decimal DEM → integer OS base units (string/integer math, no float).
    // baseUnits also rejects sub-OS precision (> 9 fractional digits).
    const amountOs = baseUnits(amount, DEM_DECIMALS);
    if (amountOs === "0") {
      throw new DacsError(`pay-dem: amount must be > 0 (got ${amount})`);
    }
    const key = settlementKey(railId, jobId, phaseIndex);
    const context = Object.freeze({
      railId,
      jobId,
      phaseIndex,
      settlementKey: key,
      network,
      payer: payerAddress,
      payee: payeeAddress,
      amountOs,
    }) satisfies Readonly<PayDemSettlementRecoveryContext>;
    const supplied = retainedPayDemHash(req, network);
    const suppliedTxHash = supplied?.txHash;
    const binding = Object.freeze({
      bindingVersion: "1",
      railId,
      jobId,
      phaseIndex,
      phase,
      amount: amountOs,
      agreementAsset: asset,
      settlementAsset: DEM_CURRENCY,
      payer: payerAddress,
      payee: payeeAddress,
      network,
      finality: Object.freeze({ model: "bft-final" }),
    }) satisfies Readonly<SettlementBinding>;
    const previous = operations.get(key);
    const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
      executionAuthority.assertCapability(rail);
      const priorAuthenticated = authenticatedResults.get(key);
      if (
        priorAuthenticated !== undefined &&
        !sameRecoveryContext(priorAuthenticated.context, context) &&
        priorAuthenticated.result.txHash.length > 0
      ) {
        throw new DacsError(
          "pay-dem retained intent/outcome belongs to different payment terms; refusing reconciliation or rebroadcast",
        );
      }
      const retainedAudit = retainedAudits.get(key);
      if (retainedAudit !== undefined &&
          (!sameRecoveryContext(retainedAudit.context, context) ||
            (suppliedTxHash !== undefined && suppliedTxHash !== retainedAudit.txHash))) {
        throw new DacsError("pay-dem retained audit belongs to different payment terms or transaction; refusing reuse or rebroadcast");
      }
      if (retainedAudit === undefined && priorAuthenticated === undefined &&
          retainedAudits.size >= MAX_RETAINED_PAY_DEM_AUDITS) {
        throw new DacsError("pay-dem retained audit capacity exhausted; refusing new keys or rebroadcast");
      }
      const retainedTxHash = suppliedTxHash ?? retainedAudit?.txHash;
      if (retainedTxHash !== undefined) {
        const claimedSuccess = supplied?.claimedSuccess === true || retainedAudit?.claimedSuccess === true;
        // Independent session/rail snapshots must agree on the effect identity.
        // Never let history B discard an authenticated or durably recorded A.
        const assertHash = (result: SettleResult) => {
          if (result.txHash.length > 0 && result.txHash !== retainedTxHash) {
            retainedAudits.set(key, { context, txHash: result.txHash, claimedSuccess: claimedSuccess || result.ok });
            throw new DacsError("pay-dem retained transaction conflicts with the rail outcome; refusing reuse or rebroadcast");
          }
        };
        if (priorAuthenticated !== undefined) assertHash(priorAuthenticated.result);
        // Remember the identity before awaiting the store: uncertainty must not
        // restore submit authority when a subsequent call omits its history.
        retainedAudits.set(key, { context, txHash: retainedTxHash, claimedSuccess });
        if (storeReadOutcome === undefined) {
          throw new DacsError("pay-dem retained recovery requires read-only outcome lookup; refusing reuse or rebroadcast");
        }
        const readOutcome = async () => {
          const raw = await storeReadOutcome(key, binding);
          if (raw === null) return null;
          const outcome = capturePayDemResult(raw, context, "pay-dem read-only rail outcome");
          if (!outcome.ok && outcome.errorClass !== "permanent") {
            throw new DacsError("pay-dem read-only rail outcome is not definitive");
          }
          assertHash(outcome);
          return outcome;
        };
        const before = await readOutcome();
        if (reconcile === undefined) {
          throw new DacsError("pay-dem retained transaction requires read-only reconciliation; refusing reuse or rebroadcast");
        }
        const recovered = await reconcile(Object.freeze({ ...context, txHash: retainedTxHash }));
        if (recovered === null) {
          throw new DacsError("pay-dem retained transaction contradicts reconciliation proof of absence; refusing reuse or rebroadcast");
        }
        const captured = capturePayDemReconciliation(recovered, context);
        if (captured.txHash !== retainedTxHash) {
          throw new DacsError("pay-dem reconciliation does not match the retained transaction; refusing reuse or rebroadcast");
        }
        // A different store/bridge can finish while the chain read is pending.
        // Recheck without a lease or outcome write before returning any verdict.
        const after = await readOutcome();
        for (const existing of [priorAuthenticated?.result, before, after]) {
          if (existing === undefined || existing === null || existing.txHash.length === 0) continue;
          if (existing.blockNumber !== undefined && existing.blockNumber !== captured.blockNumber) {
            throw new DacsError("pay-dem retained transaction block conflicts with the rail outcome");
          }
          if ((existing.errorClass === "permanent" || captured.errorClass === "permanent") &&
              !samePayDemResult(existing, captured)) {
            throw new DacsError("pay-dem reconciliation contradicted a permanent failed-record outcome");
          }
        }
        // History alone cannot prove a success, but a failure reported against
        // it would let the caller pay again: leave the payment unresolved.
        if (claimedSuccess && captured.errorClass === "permanent") {
          throw new DacsError(
            "pay-dem retained history records a success but reconciliation reports a permanent failure; " +
              "the payment stays unresolved and must not be paid again",
          );
        }
        const authenticated = await authenticateRetained(captured, context);
        authenticatedResults.set(key, { context, result: authenticated });
        return publicPayDemResult(authenticated, expectedPayee);
      }
      const submit = async (effectFence?: Readonly<SettlementEffectFence>) => {
        const payment = { recipient: payeeAddress, amount: amountOs, network, recovery: context };
        if (unjournaled) unjournaledPayments.add(payment);
        const submitted = await railSettle(payment, effectFence);
        const captured = captureFreshPayDemResult(submitted, context);
        authenticatedResults.set(key, { context, result: captured });
        return captured;
      };
      // The store calls this for an expired intent whose outcome was never
      // written, and persists what it returns. A success is bound to the job's
      // prepared transfer and the node's debit first; a refused binding throws,
      // so the store persists nothing and the payment stays unresolved.
      const reconcileForStore: SettlementReconcile | undefined = reconcile === undefined
        ? undefined
        : async (reconcileKey) => {
            if (reconcileKey !== key) {
              throw new DacsError(
                "pay-dem idempotency store requested reconciliation under a different settlement key",
              );
            }
            const found = await reconcile(context);
            if (found === null) return null;
            const captured = await authenticateRetained(capturePayDemReconciliation(found, context), context);
            authenticatedResults.set(key, { context, result: captured });
            return captured;
          };
      // A recovery request never takes a fresh claim: with no retained hash it
      // settles only through the store's `recover`, never through `once`.
      const storeSettle = req.recoveryOnly === true ? storeRecover : storeOnce;
      if (storeSettle === undefined) {
        throw new DacsError("pay-dem recovery requires a store with recover(); refusing a fresh payment");
      }
      const result = await storeSettle(
        key,
        binding,
        submit,
        reconcileForStore,
      );
      let captured = capturePayDemResult(
        result,
        context,
        "cached or completed pay-dem settlement",
      );
      const known = authenticatedResults.get(key);
      if (
        known === undefined ||
        !sameRecoveryContext(known.context, context) ||
        !samePayDemResult(known.result, captured)
      ) {
        if (reconcile === undefined) {
          throw new DacsError(
            "pay-dem durable outcome cannot be authenticated after restart without reconciliation; refusing reuse or rebroadcast",
          );
        }
        const recovered = await reconcile(context);
        if (recovered === null) {
          throw new DacsError(
            "pay-dem durable outcome contradicts reconciliation proof of absence; refusing reuse or rebroadcast",
          );
        }
        const reconciled = capturePayDemReconciliation(recovered, context);
        if ((captured.errorClass === "permanent" || reconciled.errorClass === "permanent") &&
            !samePayDemResult(captured, reconciled)) {
          throw new DacsError("pay-dem reconciliation contradicted a permanent failed-record outcome");
        }
        if (
          reconciled.txHash !== captured.txHash ||
          reconciled.blockNumber !== captured.blockNumber
        ) {
          throw new DacsError(
            "pay-dem durable outcome does not match the authoritative reconciled transaction",
          );
        }
        captured = await authenticateRetained(reconciled, context);
        authenticatedResults.set(key, { context, result: captured });
      } else if (
        priorAuthenticated !== undefined &&
        captured.ok &&
        sameRecoveryContext(priorAuthenticated.context, context) &&
        samePayDemResult(priorAuthenticated.result, captured)
      ) {
        // A success remembered before this call is repeated only after the
        // checks a retained success gets. A payment this call made is not.
        captured = await authenticateRetained(captured, context);
        authenticatedResults.set(key, { context, result: captured });
      }
      // The low-level native rail reports the exact on-chain address. The public
      // settlement seam must return the request-bound identifier verbatim so the
      // orchestrator can check it without applying rail-specific normalization.
      // Verify the equivalence here before restoring that identifier.
      const resultPayeeAddress =
        demosAddressFromClaim(captured.payee) ??
        normalizeDemosNativeAddress(captured.payee);
      if (resultPayeeAddress !== payeeAddress) {
        throw new DacsError(
          `pay-dem settlement returned payee ${captured.payee}, expected Demos address ${payeeAddress}`,
        );
      }
      return publicPayDemResult(captured, expectedPayee);
    });
    operations.set(key, operation);
    try {
      return await operation;
    } finally {
      if (operations.get(key) === operation) operations.delete(key);
    }
  };
  return bridge;
}

/**
 * The resume seam for an operator who read a transaction hash from the
 * prepared-transfer journal. For a recovery request that carries no history it
 * calls `attempts` and forwards the request with what it returns; a request that
 * already carries history, or is not a recovery, is forwarded unchanged. The
 * wrapper only adds history: the bridge still decides whether the payment
 * landed, and still never pays on a recovery request.
 *
 * @returns A function with the same shape as `bridge`.
 * @throws Whatever `attempts` or `bridge` throws; nothing is caught.
 */
export function withRecoveredAttempts(
  bridge: (req: SettleRequest) => Promise<SettleResult>,
  attempts: (req: Readonly<SettleRequest>) => Promise<readonly SettlementRecoveryAttempt[]>,
): (req: SettleRequest) => Promise<SettleResult> {
  const recovering = async (req: SettleRequest): Promise<SettleResult> => {
    if (req.recoveryOnly !== true || (req.priorAttempts?.length ?? 0) > 0) return bridge(req);
    const found = await attempts(req);
    return bridge(found.length === 0 ? req : { ...req, priorAttempts: found });
  };
  return recovering;
}
