import { types as nodeTypes } from "node:util";

import { sha256Hex } from "../canonical/hash.js";
import { snapshotCanonicalJsonRead, snapshotWireJsonRead } from "../canonical/snapshot.js";
import { demosSignedBy, demosSignedMessage } from "../crypto/demosTransactionSignature.js";
import {
  decodeDemosCommittedInclusion,
  decodeDemosUnknownTransactionStatus,
  readableDemosUnknown,
  withoutDemosFailureText,
} from "../internal/demosTransactionStatus.js";
import { selectedRig } from "../internal/rig-context.js";
import { readBoundedDemosJson } from "../rails/demosRpc.js";
import { normalizeDemosNativeAddress } from "../rails/demosAddress.js";
import { confirmedEditDebitOs } from "../rails/demosTransferDebit.js";
import type { DemosTransferObservation } from "./paymentIntake.js";

const TX_HASH_RE = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const INTEGER_RE = /^(0|[1-9][0-9]*)$/;
const OS_PER_DEM = 1_000_000_000n;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const INCLUDED_STATE = "included";
// `getTransactionStatus` exposes the normative Demos inclusion state. The
// transaction projection returned by `getTxByHash` can label that same
// included transaction `confirmed` (and future clients may use `finalized`).
// These labels are accepted only while the independent status and confirmed
// block checks below establish inclusion; the body label is never sufficient.
const INCLUDED_TRANSACTION_BODY_STATES = new Set([
  "included",
  "confirmed",
  "finalized",
]);
const FAILED_STATES = new Set(["failed", "rejected"]);
const PENDING_STATES = new Set([
  "accepted",
  "broadcast",
  "pending",
  "processing",
  "queued",
]);
const NOT_FOUND_STATES = new Set(["not-found", "not_found", "unknown"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type AnyMethod = (...args: never[]) => unknown;

/**
 * Capture one method without invoking caller-owned getters or proxy traps.
 * Class instances are supported: the first data property on the prototype
 * chain is bound to the original receiver. The capture happens before any
 * asynchronous observation so one transfer can never mix RPC authorities.
 */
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
    throw new TypeError(`${label} must be a stable method`);
  }
  let cursor: object | null = source;
  while (cursor !== null) {
    if (nodeTypes.isProxy(cursor)) {
      throw new TypeError(`${label} must be a stable method`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) {
      if (
        !("value" in descriptor) ||
        typeof descriptor.value !== "function" ||
        nodeTypes.isProxy(descriptor.value)
      ) {
        throw new TypeError(`${label} must be a stable method`);
      }
      return descriptor.value.bind(source) as T;
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  throw new TypeError(`${label} must be a stable method`);
}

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
    throw new TypeError(`${label} must be stable data`);
  }
  let cursor: object | null = source;
  while (cursor !== null) {
    if (nodeTypes.isProxy(cursor)) {
      throw new TypeError(`${label} must be stable data`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) {
      if (!("value" in descriptor)) {
        throw new TypeError(`${label} must be stable data`);
      }
      return { found: true, value: descriptor.value };
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return { found: false };
}

function readableStatusEnvelope(value: unknown): value is { response: Record<string, unknown> } {
  return isRecord(value) && value.result === 200 && isRecord(value.response) &&
    (!Object.hasOwn(value, "extra") || value.extra === "" || value.extra === null) &&
    (!Object.hasOwn(value, "require_reply") || value.require_reply === false) &&
    Object.keys(value).every((key) => ["result", "response", "extra", "require_reply"].includes(key));
}

function unwrapNodeResponse(value: unknown):
  | { status: "ok"; value: unknown }
  | { status: "unavailable" } {
  if (!isRecord(value) ||
      !Object.prototype.hasOwnProperty.call(value, "response")) {
    return { status: "ok", value };
  }
  if (Object.prototype.hasOwnProperty.call(value, "result") &&
      value.result !== 200) {
    return { status: "unavailable" };
  }
  return { status: "ok", value: value.response };
}

function canonicalTxHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(TX_HASH_RE);
  return match ? match[1]!.toLowerCase() : null;
}

function safeUint(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
      !Object.is(value, -0)
    ? value
    : null;
}

function recordNonce(value: unknown): number | null {
  if (typeof value === "string" && INTEGER_RE.test(value)) {
    const parsed = Number(value);
    return safeUint(parsed);
  }
  return safeUint(value);
}

// The node projects counts to text, OS amounts to numbers and the edit hash to the
// transaction hash. A wallet can approve a sorted send before or after the
// reference block is attached. Only an exact digest decides.
const SEND_ORDER = ["type", "from", "to", "amount", "data", "nonce", "timestamp", "transaction_fee"];
const APPROVED_ORDER = [...SEND_ORDER].sort();
const APPROVED_WITH_REFERENCE = [...SEND_ORDER, "reference_block"].sort();
const projectedOs = (value: unknown) => safeUint(value) === null ? value : String(value);

function hasTransactionHash(content: Record<string, unknown>, hash: string, attrs: unknown): boolean {
  const matches = (value: unknown) => sha256Hex(JSON.stringify(value)) === hash;
  if (matches(content)) return true;

  const { transaction_fee: fee, gcr_edits: edits } = content;
  if (!isRecord(fee) || !Array.isArray(edits)) return false;
  const operation: unknown = Array.isArray(content.data) ? content.data[1] : null;
  const amount = isRecord(operation) && operation.nativeOperation === "send" && Array.isArray(operation.args)
    ? readNativeSendAmount(content.amount, operation.args[1])
    : null;
  const signed: Record<string, unknown> = {
    ...content,
    amount: amount?.status === "readable" ? amount.amountOs : projectedOs(content.amount),
    nonce: recordNonce(content.nonce) ?? content.nonce,
    timestamp: recordNonce(content.timestamp) ?? content.timestamp,
    transaction_fee: {
      ...fee,
      network_fee: projectedOs(fee.network_fee),
      rpc_fee: projectedOs(fee.rpc_fee),
      additional_fee: projectedOs(fee.additional_fee),
    },
    gcr_edits: edits.map((edit: unknown) =>
      isRecord(edit) && edit.txhash === hash ? { ...edit, txhash: "" } : edit),
  };
  const referenceBlock = isRecord(attrs) ? safeUint(attrs.reference_block) : null;
  const forms: Record<string, unknown>[] = referenceBlock !== null && !Object.hasOwn(signed, "reference_block")
    ? [signed, { ...signed, reference_block: referenceBlock }] : [signed];
  for (const form of forms) {
    for (const order of [SEND_ORDER, APPROVED_ORDER, APPROVED_WITH_REFERENCE]) {
      const keys = [...order, "from_ed25519_address", "gcr_edits"];
      if (Object.hasOwn(form, "reference_block") && !keys.includes("reference_block")) keys.push("reference_block");
      if (Object.keys(form).length !== keys.length || !keys.every((key) => Object.hasOwn(form, key))) continue;
      const candidate = Object.fromEntries(keys.map((key) => [key, form[key]]));
      if (matches(candidate)) return true;
      // A numeric send can identify the parties for review but cannot establish the amount.
      if (amount?.status === "unreadable" && safeUint(content.amount) !== null &&
          matches({ ...candidate, amount: content.amount })) return true;
    }
  }
  return false;
}

// Only the account owner's signature authenticates the debit. With another
// signing key, the owner's Ed25519 signature travels beside the primary one.
async function verifiedBody(
  hash: string,
  tx: unknown,
  blockNumber: number,
  readNetwork: (() => Promise<unknown>) | undefined,
): Promise<"verified" | "hash-only" | null> {
  try {
    const requested = canonicalTxHash(hash);
    if (!readNetwork || !requested || !isRecord(tx) || canonicalTxHash(tx.hash) !== requested ||
        safeUint(blockNumber) === null || safeUint(tx.blockNumber) !== blockNumber) return null;
    const { content, signature } = tx;
    if (!isRecord(content) || !isRecord(signature)) return null;
    const owner = typeof content.from_ed25519_address === "string"
      ? normalizeDemosNativeAddress(content.from_ed25519_address) : null;
    if (!owner || typeof content.from !== "string" || !content.from.trim() ||
        typeof signature.type !== "string" || !signature.type || typeof signature.data !== "string" || !signature.data ||
        !hasTransactionHash(content, requested, tx.attrs)) return null;
    const direct = normalizeDemosNativeAddress(content.from) === owner;
    if (direct !== (signature.type === "ed25519")) return null;
    const proof = direct ? signature : { type: "ed25519", data: tx.ed25519_signature };

    const rig = selectedRig();
    const info = snapshotCanonicalJsonRead(await readNetwork(), "pay-DEM signature domain");
    const network = unwrapNodeResponse(info);
    if (network.status !== "ok" || !isRecord(network.value) || Object.hasOwn(network.value, "error")) return null;
    rig?.assertNetwork(network.value);
    if (rig && blockNumber < rig.profile.signatureDomainActivationHeight) return null;
    const message = demosSignedMessage(network.value, requested, blockNumber);
    if (message === null) return null;
    if (demosSignedBy(`0x${owner}`, message, proof)) return "verified";
    // A hash-only proof in the activation window is evidence for manual review only.
    if (rig || message === requested || tx.status !== "confirmed") return null;
    const forks = network.value.forks;
    const domain = isRecord(forks) ? forks.signatureDomain : null;
    const activation = isRecord(domain) ? safeUint(domain.activationHeight) : null;
    if (activation === null || activation === 0 || blockNumber - activation > 50) return null;
    return demosSignedBy(`0x${owner}`, requested, proof) ? "hash-only" : null;
  } catch {
    return null;
  }
}

/** Whether `value` is an amount as a node writes it: a safe whole number, or a whole number as text. */
function isAmount(value: unknown): value is string | number {
  return typeof value === "string" ? INTEGER_RE.test(value) : safeUint(value) !== null;
}

/**
 * What the two amounts of one native send say together: the amount in OS, that
 * one of them cannot be read, or that they do not name one positive amount.
 */
export type NativeSendAmount =
  | { readonly status: "readable"; readonly amountOs: string }
  | { readonly status: "unreadable" }
  | { readonly status: "inconsistent" };

/**
 * Read the amount a native send moved, in OS, from its transaction record.
 *
 * `sendAmount` is the amount in the send itself (`content.data[1].args[1]`) and
 * decides. Only canonical decimal text is readable there, and it counts OS; a
 * number does not say its unit, so it is unreadable. `projectedAmount` is
 * `content.amount` and must name the same amount, as OS text, as an OS number
 * or as a whole number of DEM. A missing or malformed amount is unreadable.
 */
export function readNativeSendAmount(
  projectedAmount: unknown,
  sendAmount: unknown,
): NativeSendAmount {
  if (typeof sendAmount !== "string" || !isAmount(sendAmount) || !isAmount(projectedAmount)) {
    return { status: "unreadable" };
  }
  const agrees = typeof projectedAmount === "string"
    ? projectedAmount === sendAmount
    : String(projectedAmount) === sendAmount ||
      String(BigInt(projectedAmount) * OS_PER_DEM) === sendAmount;
  return agrees && sendAmount !== "0"
    ? { status: "readable", amountOs: sendAmount }
    : { status: "inconsistent" };
}

function blockTimestampToMilliseconds(value: unknown): number | null {
  const timestamp = safeUint(value);
  if (timestamp === null) return null;
  // Current Demos blocks use Unix seconds. Accept an already-millisecond
  // timestamp for forward compatibility, while keeping all DACS time values in
  // Unix milliseconds, matching DACS-4 §9.7 observedAt/finalityObservedAt.
  const milliseconds = timestamp < 1_000_000_000_000
    ? timestamp * 1_000
    : timestamp;
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

/**
 * Read-only Demos facts required by the DACS-4 §9.5.9 seller payment gate.
 * Implementations MUST return authenticated node responses or fail closed.
 */
export interface PayDemObservationClient {
  getTransactionStatus(txHash: string): Promise<unknown>;
  getTxByHash(txHash: string): Promise<unknown>;
  getBlockByNumber(blockNumber: number): Promise<unknown>;
  /** An included transaction needs the signature domain of its network. */
  getNetworkInfo?(): Promise<unknown>;
}

export interface PayDemSellerObserver {
  observeDemosTransfer(txHash: string): Promise<DemosTransferObservation>;
}

export interface PayDemSellerObserverConfig {
  /** Demos node RPC URL used for read-only settlement observation. */
  rpc: string;
  /** Request timeout in milliseconds (default 15 seconds). */
  timeoutMs?: number;
  /** Maximum decoded JSON response bytes (default 64 MiB). */
  maxResponseBytes?: number;
  /** Override fetch for tests or a caller-owned authenticated transport. */
  fetchImpl?: typeof fetch;
}

function invalid(reason: string, blockNumber?: number): DemosTransferObservation {
  return { status: "invalid", reason, ...(blockNumber === undefined ? {} : { blockNumber }) };
}

/** A fact the node left out, or gave in a form that cannot be read, says nothing about the transfer. */
function unreadable(fact: string): DemosTransferObservation {
  return { status: "unavailable", reason: `the node gives no readable ${fact} for the transfer` };
}

/** A body or block that does not show the inclusion the status reports yet says nothing against the transfer. */
function behindStatus(fact: string): DemosTransferObservation {
  return { status: "unavailable", reason: `the ${fact} does not show the reported inclusion yet` };
}

/** An answer about another transaction or block than the one asked for says nothing about the transfer. */
function otherAnswer(reason: string): DemosTransferObservation {
  return { status: "unavailable", reason };
}

/**
 * Resolve a native DEM transfer into the exact operational facts consumed by
 * the DACS-4 §9.5.9 seller intake gate.
 *
 * The transaction status, transaction body, and confirmed block must agree on
 * one hash and block height. The consensus block timestamp is authoritative;
 * the transaction's caller-selected timestamp is never used for deadlines.
 */
export async function observePayDemTransferCore(
  txHash: string,
  client: PayDemObservationClient,
): Promise<DemosTransferObservation> {
  const requestedHash = canonicalTxHash(txHash);
  if (!requestedHash) return invalid("transaction hash is not 32-byte hex");

  let getNetworkInfo: PayDemObservationClient["getNetworkInfo"];
  let getTransactionStatus: PayDemObservationClient["getTransactionStatus"];
  let getTxByHash: PayDemObservationClient["getTxByHash"];
  let getBlockByNumber: PayDemObservationClient["getBlockByNumber"];
  try {
    // Capture every authority method together, before the first await. Reading
    // methods after the status response would allow a mutable client to splice
    // a fabricated transaction/body view into an otherwise trusted status read.
    if (stableDataProperty(client, "getNetworkInfo", "pay-DEM observation getNetworkInfo").found) {
      getNetworkInfo = stableMethod<() => Promise<unknown>>(client, "getNetworkInfo", "pay-DEM observation getNetworkInfo");
    }
    getTransactionStatus = stableMethod(
      client,
      "getTransactionStatus",
      "pay-DEM observation getTransactionStatus",
    );
    getTxByHash = stableMethod(
      client,
      "getTxByHash",
      "pay-DEM observation getTxByHash",
    );
    getBlockByNumber = stableMethod(
      client,
      "getBlockByNumber",
      "pay-DEM observation getBlockByNumber",
    );
  } catch {
    return { status: "unavailable", reason: "transaction observation client is unstable" };
  }

  let statusValue: unknown;
  try {
    statusValue = snapshotCanonicalJsonRead(
      await getTransactionStatus(requestedHash),
      "pay-DEM transaction status",
    );
  } catch {
    return { status: "unavailable", reason: "transaction status read failed" };
  }
  if (decodeDemosUnknownTransactionStatus(statusValue) !== null) {
    return { status: "not-found", reason: "transaction state is unknown" };
  }
  const rig = selectedRig();
  if (rig && isRecord(statusValue) && Object.hasOwn(statusValue, "response") && !rig.validStatusReply(statusValue)) {
    return { status: "unavailable", reason: "transaction status envelope is malformed" };
  }
  const wrappedStatus = isRecord(statusValue) &&
    Object.prototype.hasOwnProperty.call(statusValue, "response");
  const statusResponse = unwrapNodeResponse(statusValue);
  if (statusResponse.status === "unavailable") {
    return { status: "unavailable", reason: "transaction status read failed" };
  }
  const status = statusResponse.value;
  if (!isRecord(status) || typeof status.state !== "string") {
    return { status: "unavailable", reason: "transaction status response is malformed" };
  }
  const state = status.state.toLowerCase();
  if (wrappedStatus && (NOT_FOUND_STATES.has(state) || !readableStatusEnvelope(statusValue))) {
    return { status: "unavailable", reason: "transaction status response is malformed" };
  }
  const reportedFailure = FAILED_STATES.has(state);
  if (NOT_FOUND_STATES.has(state)) {
    if (!readableDemosUnknown({ ...status, state: "unknown" })) return unreadable("transaction status");
    return { status: "not-found", reason: `transaction state is ${state}` };
  }
  if (PENDING_STATES.has(state)) {
    return { status: "pending", reason: `transaction state is ${state}` };
  }
  if (state !== INCLUDED_STATE && !reportedFailure) {
    return { status: "unavailable", reason: `unsupported transaction state ${state}` };
  }
  // Both outcomes need the same block height and commitment fields.
  const inclusionStatus = { ...withoutDemosFailureText(status), state: INCLUDED_STATE };
  const inclusion = decodeDemosCommittedInclusion(inclusionStatus);
  if (inclusion === null) {
    return { status: "unavailable", reason: "included transaction status cannot be read" };
  }
  if (inclusion.state === "pending") {
    return { status: "pending", reason: "the result of the including block is not recorded yet" };
  }
  const statusBlockNumber = inclusion.blockNumber;

  if (rig && !rig.committedInclusion(reportedFailure ? inclusionStatus : status, statusBlockNumber)) {
    return { status: "pending", reason: "transaction execution commitment is unverified" };
  }

  let transactionValue: unknown;
  let blockValue: unknown;
  try {
    const [rawTransaction, rawBlock] = await Promise.all([
      getTxByHash(requestedHash),
      getBlockByNumber(statusBlockNumber),
    ]);
    transactionValue = snapshotWireJsonRead(
      rawTransaction,
      "pay-DEM transaction body",
    );
    blockValue = snapshotCanonicalJsonRead(
      rawBlock,
      "pay-DEM inclusion block",
    );
  } catch {
    return { status: "unavailable", reason: "included transaction facts are unavailable" };
  }
  const transactionResponse = unwrapNodeResponse(transactionValue);
  const blockResponse = unwrapNodeResponse(blockValue);
  if (transactionResponse.status === "unavailable" ||
      blockResponse.status === "unavailable") {
    return { status: "unavailable", reason: "included transaction facts are unavailable" };
  }
  const transaction = transactionResponse.value;
  const block = blockResponse.value;
  if (transaction === null || transaction === undefined ||
      block === null || block === undefined) {
    return { status: "unavailable", reason: "included transaction facts are unavailable" };
  }
  if (!isRecord(transaction) || !isRecord(transaction.content)) {
    return unreadable("transaction body");
  }
  if (!isRecord(block) || !isRecord(block.content)) {
    return unreadable("inclusion block");
  }

  const transactionHash = canonicalTxHash(transaction.hash);
  if (transactionHash === null) return unreadable("transaction hash");
  if (transactionHash !== requestedHash) {
    return otherAnswer("transaction hash does not match the requested hash");
  }
  if (typeof transaction.status !== "string") return unreadable("transaction state");
  const bodyState = transaction.status.toLowerCase();
  const bodyFailed = FAILED_STATES.has(bodyState);
  if (!bodyFailed && (reportedFailure || !INCLUDED_TRANSACTION_BODY_STATES.has(bodyState))) return behindStatus("transaction body");
  const transactionBlockNumber = safeUint(transaction.blockNumber);
  if (transactionBlockNumber === null) return unreadable("transaction block number");
  if (transactionBlockNumber !== statusBlockNumber) {
    return otherAnswer("transaction and status block numbers do not match");
  }
  const blockNumber = safeUint(block.number);
  if (blockNumber === null || typeof block.status !== "string") return unreadable("inclusion block");
  if (blockNumber > statusBlockNumber) {
    return otherAnswer("block number does not match the requested block");
  }
  if (blockNumber < statusBlockNumber || block.status !== "confirmed") return behindStatus("inclusion block");
  if (!Array.isArray(block.content.ordered_transactions)) return unreadable("block transaction list");
  if (!block.content.ordered_transactions.some(
    (value) => canonicalTxHash(value) === requestedHash,
  )) {
    return behindStatus("block transaction list");
  }
  const proof = await verifiedBody(requestedHash, transaction, blockNumber, getNetworkInfo);
  if (proof === "hash-only") {
    const { content } = transaction;
    const send = Array.isArray(content.data) && content.data.length === 2 && content.data[0] === "native"
      ? content.data[1] : null;
    const payer = typeof content.from_ed25519_address === "string"
      ? normalizeDemosNativeAddress(content.from_ed25519_address) : null;
    const payee = typeof content.to === "string" ? normalizeDemosNativeAddress(content.to) : null;
    if (content.type !== "native" || !payer || !payee || !isRecord(send) || send.nativeOperation !== "send" ||
        !Array.isArray(send.args) || (send.args.length !== 1 && send.args.length !== 2) || typeof send.args[0] !== "string" ||
        normalizeDemosNativeAddress(send.args[0]) !== payee) return unreadable("signed transaction");
    return { status: "unavailable", code: "hash-only-signature", payer, payee,
      reason: "the payment signature covers only the hash after domain activation" };
  }
  if (!proof) {
    return unreadable("signed transaction");
  }
  // A failure needs the signed record in the confirmed block that lists it.
  if (bodyFailed) {
    if (reportedFailure) return { status: "failed", reason: `transaction state is ${state}` };
    return invalid("transaction body does not represent included finality");
  }

  const content = transaction.content;
  if (typeof content.type !== "string") return unreadable("transaction type");
  if (content.type !== "native") {
    return invalid("transaction is not a native DEM transfer", statusBlockNumber);
  }
  if (!Array.isArray(content.data) || content.data.length !== 2 ||
      content.data[0] !== "native" || !isRecord(content.data[1]) ||
      typeof content.data[1].nativeOperation !== "string") {
    return unreadable("native operation");
  }
  const native = content.data[1];
  if (native.nativeOperation !== "send") {
    return invalid("native transaction is not a send operation", statusBlockNumber);
  }
  // A send without its second argument states no amount, which the amount rule below answers.
  if (!Array.isArray(native.args) || (native.args.length !== 1 && native.args.length !== 2)) {
    return unreadable("native operation");
  }

  // Demos applies the account nonce, native debit and gas edits to the
  // ed25519 owner address. `content.from` is the active signing key and can
  // legitimately differ under alternate/dual-signing modes, so it never
  // stands in for the owner field. Without a readable owner the answer says
  // nothing about who paid, so the transfer stays unknown.
  const payer = typeof content.from_ed25519_address === "string"
    ? normalizeDemosNativeAddress(content.from_ed25519_address)
    : null;
  if (payer === null) {
    return unreadable("payer account");
  }
  const payee = typeof content.to === "string"
    ? normalizeDemosNativeAddress(content.to)
    : null;
  const payloadPayee = typeof native.args[0] === "string"
    ? normalizeDemosNativeAddress(native.args[0])
    : null;
  if (!payee || !payloadPayee) return unreadable("payee account");
  if (payloadPayee !== payee) {
    return invalid("native transfer parties are inconsistent", statusBlockNumber);
  }

  const amount = readNativeSendAmount(content.amount, native.args[1]);
  if (amount.status === "unreadable") {
    return {
      status: "unavailable",
      reason: "the node gives no readable amount for the transfer",
      code: "amount-unreadable",
      payer,
      payee,
    };
  }
  if (amount.status === "inconsistent") {
    return invalid("native transfer amounts are inconsistent", statusBlockNumber);
  }
  const includedAt = blockTimestampToMilliseconds(block.content.timestamp);
  if (includedAt === null) {
    return unreadable("block timestamp");
  }

  const nonce = recordNonce(content.nonce);
  if (transaction.status === "confirmed" && nonce === null) {
    return unreadable("signed nonce");
  }

  // Confirmation proves inclusion. Execution of a payment also needs its balance edits.
  // A transfer to the payer's own account pays nobody and only shows which transaction used the nonce.
  const totalDebitOs = transaction.status === "confirmed"
    ? confirmedEditDebitOs(transaction, {
      payer,
      payee,
      amountOs: BigInt(amount.amountOs),
      postFork: true,
    })
    : null;
  const executed = transaction.status === "confirmed" && nonce !== null &&
    (totalDebitOs !== null || payer === payee);
  return {
    status: "included",
    ...(executed ? { execution: "executed" as const, nonce } : {}),
    ...(totalDebitOs === null ? {} : { totalDebitOs: totalDebitOs.toString() }),
    txHash: requestedHash,
    payer,
    payee,
    amountOs: amount.amountOs,
    blockNumber: statusBlockNumber,
    includedAt,
  };
}

function validTimeout(value: number | undefined): number {
  if (value === undefined) return 15_000;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("pay-DEM observer timeoutMs must be a positive integer");
  }
  return value;
}

function validMaxResponseBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(
      "pay-DEM observer maxResponseBytes must be a positive integer",
    );
  }
  return value;
}

/**
 * Create the standard read-only Demos RPC observer used by seller payment
 * intake. This validates one node's mutually-consistent confirmed-block view;
 * it is not an independent validator-quorum proof verifier.
 */
export function createPayDemSellerObserver(
  config: PayDemSellerObserverConfig,
): PayDemSellerObserver {
  const rpcProperty = stableDataProperty(
    config,
    "rpc",
    "pay-DEM seller observer rpc",
  );
  const timeoutProperty = stableDataProperty(
    config,
    "timeoutMs",
    "pay-DEM seller observer timeoutMs",
  );
  const maxResponseBytesProperty = stableDataProperty(
    config,
    "maxResponseBytes",
    "pay-DEM seller observer maxResponseBytes",
  );
  const fetchProperty = stableDataProperty(
    config,
    "fetchImpl",
    "pay-DEM seller observer fetchImpl",
  );
  const rpc = rpcProperty.value;
  if (!rpcProperty.found || !rpc || typeof rpc !== "string") {
    throw new TypeError("pay-DEM seller observer requires an RPC URL");
  }
  const timeoutMs = validTimeout(
    timeoutProperty.found ? timeoutProperty.value as number | undefined : undefined,
  );
  const maxResponseBytes = validMaxResponseBytes(
    maxResponseBytesProperty.found
      ? maxResponseBytesProperty.value as number | undefined
      : undefined,
  );
  const fetchImpl = fetchProperty.found && fetchProperty.value !== undefined
    ? fetchProperty.value
    : fetch;
  if (typeof fetchImpl !== "function" || nodeTypes.isProxy(fetchImpl)) {
    throw new TypeError("pay-DEM seller observer fetchImpl must be a stable function");
  }

  const nodeCall = async (message: string, data: Record<string, unknown>) => {
    const listed = selectedRig()?.profile.rpcOrigins;
    if (listed && !listed.some((origin) => rpc === origin || rpc === `${origin}/`)) {
      throw new Error("pay-DEM seller observer rpc is not an RPC origin of the selected profile");
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Demos RPC ${message} timed out`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(rpc, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              method: "nodeCall",
              params: [{ message, data }],
            }),
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`Demos RPC returned HTTP ${response.status}`);
          }
          const payload = await readBoundedDemosJson(
            response,
            maxResponseBytes,
            controller.signal,
          );
          if (message === "getTransactionStatus") {
            if (decodeDemosUnknownTransactionStatus(payload) !== null) {
              return { state: "unknown" };
            }
            if (!readableStatusEnvelope(payload) ||
                typeof payload.response.state !== "string" || NOT_FOUND_STATES.has(payload.response.state.toLowerCase())) {
              throw new Error("Demos RPC returned a malformed response");
            }
          }
          if (!isRecord(payload) || payload.result !== 200 ||
              !Object.prototype.hasOwnProperty.call(payload, "response")) {
            throw new Error("Demos RPC returned a malformed response");
          }
          return payload.response;
        })(),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer!);
      // Also cancel an oversized, malformed, or otherwise abandoned body.
      controller.abort();
    }
  };

  const client: PayDemObservationClient = {
    getNetworkInfo: () => nodeCall("getNetworkInfo", {}),
    getTransactionStatus: (hash) =>
      nodeCall("getTransactionStatus", { hash }),
    getTxByHash: (hash) => nodeCall("getTxByHash", { hash }),
    getBlockByNumber: (blockNumber) =>
      nodeCall("getBlockByNumber", { blockNumber }),
  };

  return {
    observeDemosTransfer: (hash) => observePayDemTransferCore(hash, client),
  };
}
