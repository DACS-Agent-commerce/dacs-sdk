// Strict readers of the node's answers about one transaction. This file imports nothing of Node.
import {
  decodeDemosCommittedInclusion,
  decodeDemosUnknownTransactionStatus,
  readableDemosFailure,
  readableDemosUnknown,
} from "../internal/demosTransactionStatus.js";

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
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * demosdk answers a node call that failed in transport with
 * `{result: 500, response: <error>}` instead of throwing. A record whose
 * `result` is a number other than 200 is read as that answer: it carries no
 * information about the write.
 */
export function isDemosTransportFailure(value: unknown): boolean {
  return isRecord(value) && typeof value.result === "number" && value.result !== 200;
}

/**
 * The node answers a failure of its own lookup with
 * `{result: 500, response: {error: "INTERNAL_ERROR"}}`, and demosdk passes back
 * only `response` for a node call. Like a transport failure, that answer
 * carries no information about the write. Other `error` answers (a bad hash,
 * an unknown message) say the request itself is wrong and stay unrecognised.
 */
function isDemosNodeReadError(value: unknown): boolean {
  return isRecord(value) && value.error === "INTERNAL_ERROR" && !("state" in value);
}

/** A `getTransactionStatus` answer, as demosdk returns it, read strictly. */
export type DemosStatusAnswer =
  | { state: "pending" | "unknown" | "unrecognised" | "transport-failure" | "awaiting-result" }
  | { state: "included"; blockNumber: number }
  | { state: "failed"; blockNumber: number | undefined };

/**
 * Read only known status shapes. An inclusion with an outstanding block
 * result waits for that result before consulting the transaction row.
 */
export function demosStatusAnswer(value: unknown): DemosStatusAnswer {
  if (decodeDemosUnknownTransactionStatus(value) !== null) {
    return { state: "unknown" };
  }
  if (isDemosTransportFailure(value) || isDemosNodeReadError(value)) {
    return { state: "transport-failure" };
  }
  if (!isRecord(value)) return { state: "unrecognised" };
  switch (value.state) {
    case "pending":
      return Object.keys(value).length === 1 && Object.hasOwn(value, "state")
        ? { state: "pending" } : { state: "unrecognised" };
    case "unknown":
      return readableDemosUnknown(value) ? { state: "unknown" } : { state: "unrecognised" };
    case "included": {
      const inclusion = decodeDemosCommittedInclusion(value);
      if (!inclusion) return { state: "unrecognised" };
      return inclusion.state === "committed"
        ? { state: "included", blockNumber: inclusion.blockNumber }
        : { state: "awaiting-result" };
    }
    case "failed":
      return readableDemosFailure(value)
        ? { state: "failed", blockNumber: demosNonNegativeInteger(value.blockNumber) }
        : { state: "unrecognised" };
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
  if (!isRecord(value) ||
      (value.status !== "confirmed" && value.status !== "failed")) {
    return { status: "unrecognised" };
  }
  return {
    status: value.status,
    row: value,
    blockNumber: demosNonNegativeInteger(value.blockNumber),
  };
}
