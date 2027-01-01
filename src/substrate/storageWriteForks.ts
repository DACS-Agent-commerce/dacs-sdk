import { isNonNegativeBlockNumber } from "../internal/demosTransactionStatus.js";
import { isRecord } from "../internal/isRecord.js";

export const REFERENCE_BLOCK_ROOM_FORK = "referenceBlockRoom10";
const REFERENCE_BLOCK_ROOM_PREFIX = "referenceBlockRoom";

export const hasUnexpectedReferenceBlockRoomFork = (forks: Record<string, unknown>): string | null => {
  for (const name of Object.keys(forks)) {
    if (name.startsWith(REFERENCE_BLOCK_ROOM_PREFIX) && name !== REFERENCE_BLOCK_ROOM_FORK) {
      return name;
    }
  }
  return null;
};

/** Whether `forks` reports the fork `name` as active at block `blockNumber`. */
export const reportsForkAt = (forks: Record<string, unknown>, name: string, blockNumber: number): boolean => {
  const fork = Object.hasOwn(forks, name) ? forks[name] : null;
  return isRecord(fork) &&
    fork.activated === true &&
    isNonNegativeBlockNumber(fork.activationHeight) &&
    blockNumber >= fork.activationHeight;
};

/** The two fork facts saved with the end of a write. */
export interface ClosingForks { readonly l2psSettlement: number; readonly referenceBlockRoom10: boolean }

/**
 * The only place of this rule: a signed write counts from its signed height where l2psSettlement was active from block 0 or before that
 * height. l2psGate alone is not enough. Null when a fact is missing, unreadable, or differs from the `saved` ones.
 */
export function closingForks(info: unknown, signedHeight: number, saved?: unknown): ClosingForks | null {
  const forks = isRecord(info) && isRecord(info.forks) ? info.forks : {};
  const settlement = forks.l2psSettlement, room = forks[REFERENCE_BLOCK_ROOM_FORK];
  if (!isRecord(settlement) || settlement.activated !== true || !isNonNegativeBlockNumber(settlement.activationHeight)
    || (settlement.activationHeight !== 0 && !(settlement.activationHeight < signedHeight)) || !isRecord(room) || typeof room.activated !== "boolean") return null;
  const facts = { l2psSettlement: settlement.activationHeight, referenceBlockRoom10: room.activated };
  return saved === undefined || (isRecord(saved) && saved.l2psSettlement === facts.l2psSettlement && saved.referenceBlockRoom10 === facts.referenceBlockRoom10) ? facts : null;
}
