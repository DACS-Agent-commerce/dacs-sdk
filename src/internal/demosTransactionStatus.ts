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
