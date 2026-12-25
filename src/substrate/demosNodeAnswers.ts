// Strict readers of the node's answers about one transaction. This file imports nothing of Node.
import { decodeDemosUnknownTransactionStatus, isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";

export function demosNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Any object, a list too, which the shared `isRecord` leaves out. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * demosdk answers a node call that failed in transport with
 * `{result: 500, response: <error>}` instead of throwing. A record whose
 * `result` is a number other than 200 is read as that answer: it carries no
 * information about the write.
 */
export function isDemosTransportFailure(value: unknown): boolean {
  return isObject(value) && typeof value.result === "number" && value.result !== 200;
}

/**
 * The node answers a failure of its own lookup with
 * `{result: 500, response: {error: "INTERNAL_ERROR"}}`, and demosdk passes back
 * only `response` for a node call. Like a transport failure, that answer
 * carries no information about the write. Other `error` answers (a bad hash,
 * an unknown message) say the request itself is wrong and stay unrecognised.
 */
function isDemosNodeReadError(value: unknown): boolean {
  return isObject(value) && value.error === "INTERNAL_ERROR" && !("state" in value);
}

/** A `getTransactionStatus` answer, as demosdk returns it, read strictly. */
export type DemosStatusAnswer =
  | { state: "pending" | "unknown" | "unrecognised" | "transport-failure" }
  | { state: "included"; blockNumber: number }
  | { state: "failed"; blockNumber: number | undefined };

/**
 * The node answers `{state:"pending"}`, `{state:"unknown"}` (with optional
 * non-negative safe integer `checkedThroughBlock`, never seen),
 * `{state:"included", blockNumber}` or `{state:"failed", ...}`. The SDK's
 * transport-failure answer and the node's own read-error answer are
 * `transport-failure`; anything else is unrecognised.
 */
export function demosStatusAnswer(value: unknown): DemosStatusAnswer {
  if (decodeDemosUnknownTransactionStatus(value) !== null) {
    return { state: "unknown" };
  }
  if (isDemosTransportFailure(value) || isDemosNodeReadError(value)) {
    return { state: "transport-failure" };
  }
  if (!isObject(value)) return { state: "unrecognised" };
  const blockNumber = demosNonNegativeInteger(value.blockNumber);
  switch (value.state) {
    case "pending":
      return { state: "pending" };
    case "unknown": {
      if (Array.isArray(value)) return { state: "unrecognised" };
      const keys = Object.keys(value);
      const isPlain = keys.length === 1 && Object.hasOwn(value, "state");
      const isCheckedThrough =
        keys.length === 2 &&
        Object.hasOwn(value, "state") &&
        Object.hasOwn(value, "checkedThroughBlock") &&
        isNonNegativeBlockNumber(value.checkedThroughBlock);
      return isPlain || isCheckedThrough
        ? { state: "unknown" }
        : { state: "unrecognised" };
    }
    case "included":
      return blockNumber === undefined
        ? { state: "unrecognised" }
        : { state: "included", blockNumber };
    case "failed":
      return { state: "failed", blockNumber };
    default:
      return { state: "unrecognised" };
  }
}

/** A `getTxByHash` answer, as demosdk returns it, read strictly. */
export type DemosRowAnswer =
  | { status: "none" | "unrecognised" | "transport-failure" }
  | {
    status: "confirmed" | "failed";
    row: Record<string, unknown>;
    blockNumber: number | undefined;
  };

/**
 * `null` means the node has no row yet: a pending write and a never-seen hash
 * read the same, so it never proves absence. Only a row whose `status` is
 * `confirmed` or `failed` counts. The SDK's transport-failure answer is
 * `transport-failure` and is never read as a row; anything else is
 * unrecognised.
 */
export function demosRowAnswer(value: unknown): DemosRowAnswer {
  if (value === null) return { status: "none" };
  if (isDemosTransportFailure(value)) return { status: "transport-failure" };
  if (!isObject(value) ||
      (value.status !== "confirmed" && value.status !== "failed")) {
    return { status: "unrecognised" };
  }
  return {
    status: value.status,
    row: value,
    blockNumber: demosNonNegativeInteger(value.blockNumber),
  };
}
