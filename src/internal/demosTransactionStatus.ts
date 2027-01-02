import { isRecord } from "./isRecord.js";

/** Decoded `getTransactionStatus` envelope for a hash the node does not know. */
export interface DemosUnknownTransactionStatus {
  readonly known: false;
  /** Last block the node searched through, or `null` when the answer names none. */
  readonly checkedThroughBlock: number | null;
}

const hasOwnKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

/** True for a non-negative safe integer block height (excluding `-0`). */
export const isNonNegativeBlockNumber = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  !Object.is(value, -0);

/** An `included` transaction status, and whether the network's result for its block is recorded. */
export interface DemosCommittedInclusion {
  /** `pending` until the next block has recorded the result; ask again. */
  readonly state: "committed" | "pending";
  /** The block that includes the transaction. */
  readonly blockNumber: number;
}

/**
 * Strictly reads the `included` response of `getTransactionStatus`.
 *
 * A node that reports `resultCommittedInBlock` gives `null` there until the block
 * after the inclusion has recorded the network's result, and then exactly that
 * block's number, covered by `checkedThroughBlock`. A node that does not report
 * the field is taken at its inclusion: it answers with `state` and `blockNumber`,
 * or adds only `checkedThroughBlock`.
 *
 * Returns `null` for any other state, member, block number or field type: the answer
 * cannot be read, which is not a failed transaction.
 */
export function decodeDemosCommittedInclusion(status: unknown): DemosCommittedInclusion | null {
  if (!isRecord(status) || status.state !== "included") return null;
  const { blockNumber, checkedThroughBlock, resultCommittedInBlock } = status;
  if (!isNonNegativeBlockNumber(blockNumber)) return null;
  if (hasOwnKeys(status, ["state", "blockNumber"])) return { state: "committed", blockNumber };
  if (!isNonNegativeBlockNumber(checkedThroughBlock) || checkedThroughBlock < blockNumber) return null;
  if (hasOwnKeys(status, ["state", "blockNumber", "checkedThroughBlock"])) {
    return { state: "committed", blockNumber };
  }
  if (blockNumber === 0 ||
      !hasOwnKeys(status, ["state", "blockNumber", "checkedThroughBlock", "resultCommittedInBlock"])) {
    return null;
  }
  const committedIn = blockNumber + 1;
  if (resultCommittedInBlock === null && checkedThroughBlock < committedIn) return { state: "pending", blockNumber };
  return resultCommittedInBlock === committedIn && checkedThroughBlock >= committedIn
    ? { state: "committed", blockNumber }
    : null;
}

/**
 * The status without the `code` and `message` a node adds for a transaction that failed in its block.
 *
 * The full `failed` answer must name a positive block, its successor as the result block,
 * and a checked height covering that successor. Only then are the two text fields omitted.
 * A null result block leaves the answer unchanged for the caller to interpret.
 */
export function withoutDemosFailureText<T extends object>(status: T): T | Record<string, unknown> {
  if (!isRecord(status) || !Object.hasOwn(status, "code") || !Object.hasOwn(status, "message")) return status;
  const { code, message, ...rest } = status as Record<string, unknown>;
  return rest.state === "failed" && typeof code === "string" && typeof message === "string" &&
      hasOwnKeys(rest, ["state", "blockNumber", "checkedThroughBlock", "resultCommittedInBlock"]) &&
      decodeDemosCommittedInclusion({ ...rest, state: "included" })?.state === "committed"
    ? rest
    : status;
}

/** A failed result with block evidence follows the same commitment rules as inclusion. */
export function readableDemosFailure(status: Record<string, unknown>): boolean {
  return isRecord(status) && Object.hasOwn(status, "state") && status.state === "failed" &&
    (hasOwnKeys(status, ["state"]) ||
      decodeDemosCommittedInclusion({ ...withoutDemosFailureText(status), state: "included" })?.state === "committed");
}

/** The two shapes of a node's unwrapped unknown answer. */
export function readableDemosUnknown(status: Record<string, unknown>): boolean {
  return status.state === "unknown" && (hasOwnKeys(status, ["state"]) ||
    (hasOwnKeys(status, ["state", "checkedThroughBlock"]) && isNonNegativeBlockNumber(status.checkedThroughBlock)));
}

/**
 * Strictly decodes a `getTransactionStatus` RPC envelope reporting that a
 * transaction hash is unknown to the node.
 *
 * Accepts only the two wire shapes returned by Demos nodes:
 * - `{ result: 200, response: { state: "unknown" }, extra: "" | null }` with
 *   optional `require_reply: false`, returning `{ known: false, checkedThroughBlock: null }`.
 * - `{ result: 404, response: { state: "unknown", checkedThroughBlock: H }, extra: { reason: "not_found" }, require_reply: false }`
 *   where `H` is a non-negative safe integer, returning `{ known: false, checkedThroughBlock: H }`.
 *
 * Any other status code, member, reason, or field type returns `null`.
 */
export function decodeDemosUnknownTransactionStatus(
  envelope: unknown,
): DemosUnknownTransactionStatus | null {
  if (!isRecord(envelope) || !isRecord(envelope.response)) return null;
  const { result, response, extra } = envelope;

  if (result === 200) {
    if (extra !== "" && extra !== null) return null;
    const keysMatch = hasOwnKeys(envelope, ["result", "response", "extra"]) ||
      (hasOwnKeys(envelope, ["result", "response", "extra", "require_reply"]) &&
        envelope.require_reply === false);
    if (!keysMatch) return null;
    if (!hasOwnKeys(response, ["state"]) || response.state !== "unknown") {
      return null;
    }
    return { known: false, checkedThroughBlock: null };
  }

  if (result === 404) {
    if (!hasOwnKeys(envelope, ["result", "response", "extra", "require_reply"]) ||
        envelope.require_reply !== false) {
      return null;
    }
    if (!isRecord(extra) || !hasOwnKeys(extra, ["reason"]) || extra.reason !== "not_found") {
      return null;
    }
    if (!hasOwnKeys(response, ["state", "checkedThroughBlock"]) ||
        response.state !== "unknown" ||
        !isNonNegativeBlockNumber(response.checkedThroughBlock)) {
      return null;
    }
    return { known: false, checkedThroughBlock: response.checkedThroughBlock };
  }

  return null;
}

const hasOwnMembers = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Strictly matches the 4-field Demos JSON-RPC reply envelope `{ result, response, require_reply: false, extra }`. */
export function rpcEnvelope(
  answer: unknown,
  result: number,
  extra: ((value: unknown) => boolean) | string | number | boolean | null | undefined | Record<string, unknown>,
): answer is { result: number; response: unknown; require_reply: false; extra: unknown } {
  return hasOwnMembers(answer, ["result", "response", "require_reply", "extra"]) &&
    answer.result === result &&
    answer.require_reply === false &&
    (typeof extra === "function"
      ? (extra as (value: unknown) => boolean)(answer.extra)
      : answer.extra === extra);
}

/** Parses an account nonce as a non-negative safe integer from a number or canonical base-10 string; null otherwise. */
export function storageWriteAccountNonce(value: unknown): number | null {
  if (isNonNegativeBlockNumber(value)) return value;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Whether `status` (`getTransactionStatus`) and `transaction` (`getTxByHash`) prove the write is absent through at
 * least `throughBlock`. Accepts the legacy 400 `'error'` body and the 404 `not_found` body with `checkedThroughBlock >= throughBlock`.
 */
export function storageWriteAbsentThrough(
  status: unknown,
  transaction: unknown,
  throughBlock?: number,
): boolean {
  return absentThrough(status, transaction, throughBlock, true);
}

// Between closing and this proof another build may have executed the write beyond the
// scanned window. Both indexes must cover the opening head for a window proof.
export function absentThrough(status: unknown, transaction: unknown, throughBlock: number | undefined, allowHeightless: boolean): boolean {
  const unknown = decodeDemosUnknownTransactionStatus(status);
  if (unknown === null || (!allowHeightless && unknown.checkedThroughBlock === null)) return false;
  if (
    unknown.checkedThroughBlock !== null &&
    !(isNonNegativeBlockNumber(throughBlock) && unknown.checkedThroughBlock >= throughBlock)
  ) {
    return false;
  }
  const legacyNotFound = rpcEnvelope(transaction, 400, null) && transaction.response === "error";
  return (allowHeightless && legacyNotFound) || searchedNotFound(transaction, throughBlock);
}

function searchedNotFound(transaction: unknown, throughBlock: number | undefined): boolean {
  return isRecord(transaction) &&
    transaction.response === null &&
    rpcEnvelope(
      transaction,
      404,
      (extra: unknown) =>
        hasOwnMembers(extra, ["reason", "checkedThroughBlock"]) &&
        extra.reason === "not_found" &&
        isNonNegativeBlockNumber(extra.checkedThroughBlock) &&
        isNonNegativeBlockNumber(throughBlock) &&
        extra.checkedThroughBlock >= throughBlock,
    );
}

// Node rc.33 and rc.35, src/libs/blockchain/chainTypes.ts:41-54.
const dropReasons = new Set([
  "expired", "reference_block_expired", "evicted_fee", "evicted_sender_cap",
  "seat_refused", "nonce_stranded", "refused_for_block",
]);

/** One node's mempool observation. A caller acting on it must also check the hash lookup and its own window. */
export function isDemosDroppedThrough(answer: unknown, throughBlock: number): boolean {
  if (!rpcEnvelope(answer, 200, (extra: unknown) => extra === null || extra === "")) return false;
  if (hasOwnMembers(answer.response, ["state"]) && answer.response.state === "dropped") return true;
  if (!hasOwnMembers(answer.response, ["state", "reason", "droppedAtBlock", "droppedAt", "checkedThroughBlock"])) return false;
  const { state, reason, droppedAtBlock, droppedAt, checkedThroughBlock } = answer.response;
  return state === "dropped" && typeof reason === "string" && dropReasons.has(reason) &&
    isNonNegativeBlockNumber(droppedAtBlock) && isNonNegativeBlockNumber(checkedThroughBlock) &&
    typeof droppedAt === "number" && Number.isSafeInteger(droppedAt) && droppedAt > 0 &&
    isNonNegativeBlockNumber(throughBlock) && checkedThroughBlock >= throughBlock && checkedThroughBlock >= droppedAtBlock;
}

/** Paired replies for the same hash. A drop is a node-local observation, never a proof by itself. */
export function sellerWriteDroppedThrough(status: unknown, transaction: unknown, head: number): boolean {
  return isDemosDroppedThrough(status, head) && searchedNotFound(transaction, head);
}

// What the two replies about a write lack to show its absence through block `head`, for the reason of a held write.
export function absenceGap(status: unknown, transaction: unknown, head: number): string {
  const unknown = decodeDemosUnknownTransactionStatus(status);
  const extra = isRecord(transaction) && transaction.result === 404 && isRecord(transaction.extra) ? transaction.extra : null;
  const gap = (name: string, notFound: boolean, searched: unknown): string | null => {
    if (!notFound) return `its ${name} is not a clear not-found answer`;
    if (!isNonNegativeBlockNumber(searched)) return `its ${name} names no searched block`;
    return searched < head ? `its ${name} was searched only through block ${searched}, behind block ${head}` : null;
  };
  return [
    gap("status", unknown !== null, unknown?.checkedThroughBlock),
    gap("transaction", extra?.reason === "not_found", extra?.checkedThroughBlock),
  ].filter((part) => part !== null).join(", and ") || "its transaction answer has an unknown form";
}
