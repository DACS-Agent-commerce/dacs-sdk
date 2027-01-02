import { isNonNegativeBlockNumber, storageWriteAccountNonce } from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";
import type { StorageWriteFatePins } from "./storageWriteFate.js";

export const HEX64 = /^[0-9a-f]{64}$/;

export interface UsedAccountNumberInput {
  readonly hash: string;
  readonly status: unknown;
  readonly body: unknown;
  readonly address: string;
  readonly nonce: number;
  readonly pins: StorageWriteFatePins;
}

const normalizeAccountAddress = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/^0x/i, "").toLowerCase();
  return HEX64.test(hex) ? `0x${hex}` : null;
};

export const sameAccount = (left: unknown, right: unknown): boolean => {
  const normalized = normalizeAccountAddress(left);
  return normalized !== null && normalized === normalizeAccountAddress(right);
};

// Whether `content` steps the account number of `address` by one: exactly one nonce edit, whatever case the node prints the account in.
function stepsAccountNumber(content: Record<string, unknown>, address: string): boolean {
  const steps = Array.isArray(content.gcr_edits)
    ? content.gcr_edits.filter((edit): edit is Record<string, unknown> => isRecord(edit) && edit.type === "nonce")
    : [];
  return steps.length === 1 &&
    steps[0]!.operation === "add" &&
    steps[0]!.amount === 1 &&
    steps[0]!.isRollback !== true &&
    sameAccount(steps[0]!.account, address);
}

/**
 * Whether the node's `status` and `body` of the transaction `hash` show that it was executed at the account number `nonce` of
 * `address` on the chain of `pins`. Its block must be checked with `includedInBlock`.
 */
export function usedAccountNumber({
  hash,
  status,
  body,
  address,
  nonce,
  pins,
}: UsedAccountNumberInput): boolean {
  if (!isRecord(status) || !isRecord(body) || !isRecord(body.content)) return false;
  const content = body.content;
  return status.state === "included" &&
    isNonNegativeBlockNumber(status.blockNumber) &&
    body.hash === hash &&
    body.status === "confirmed" &&
    body.blockNumber === status.blockNumber &&
    content.from === address &&
    content.from_ed25519_address === address &&
    stepsAccountNumber(content, address) &&
    storageWriteAccountNonce(content.nonce) === nonce &&
    (!Object.hasOwn(content, "network") || content.network === pins.network) &&
    (!Object.hasOwn(content, "chainIdentity") || content.chainIdentity === pins.chainIdentity);
}
