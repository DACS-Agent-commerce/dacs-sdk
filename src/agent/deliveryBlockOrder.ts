import { isAnchorReceipt } from "../artifacts/validators.js";
import { isRecord } from "../internal/isRecord.js";

/**
 * True when a payment may count for this commitment. Two chains share no clock, so an EVM payment is tied to its order by
 * the established session binding, not by time. A DEM payment is on the commitment's own chain and keeps the comparison.
 *
 * Known limit: without an established binding (also on a receipt saved without the field) time is the only lower bound.
 */
export function paymentTimeIsInOrder(
  kind: "evm" | "demos",
  binding: "established" | "not-established" | undefined,
  paymentTime: number,
  committedAt: number,
): boolean {
  return (kind === "evm" && binding === "established") || paymentTime >= committedAt;
}

/** The chain facts of a verified payment that order its delivery. */
interface PaidPurchase {
  commitment: { finalizedAt: number };
  settlementIdentity:
    | { kind: "demos"; blockNumber: number; includedAt: number }
    | { kind: "evm" };
  evidenceInput: { observedAt: number };
}

/** The saved session, whose commitment step holds the commitment's receipt. */
interface SavedSession {
  phaseResults: readonly { step: { kind: string }; contextDelta: Record<string, unknown> }[];
}

/** Where a transaction is on its chain. `number` is absent when the record that names it has none. */
interface BlockPlace {
  number?: number;
  timestamp: number;
}

/** The numbers are the order. Block times decide only when one of the two has no number. */
const isBefore = (left: BlockPlace, right: BlockPlace): boolean =>
  left.number !== undefined && right.number !== undefined
    ? left.number < right.number
    : left.timestamp < right.timestamp;

const COMMITMENT_STEP = "commit-payee-bound-agreement";
const HEIGHT_RE = /^(?:0|[1-9][0-9]*)$/;

function commitmentBlock(purchase: PaidPurchase, session: SavedSession): BlockPlace {
  const timestamp = purchase.commitment.finalizedAt;
  // Only this step's receipt was compared with the verified commitment. The same field in another step proves nothing.
  const step = session.phaseResults.find((phase) => phase.step.kind === COMMITMENT_STEP);
  const output = step?.contextDelta[COMMITMENT_STEP];
  if (!isRecord(output) || !isAnchorReceipt(output.anchorReceipt)) return { timestamp };
  const height = output.anchorReceipt.blockRef?.height;
  const number = height !== undefined && HEIGHT_RE.test(height) ? Number(height) : undefined;
  return number !== undefined && Number.isSafeInteger(number) ? { number, timestamp } : { timestamp };
}

/**
 * True when the receipt of the second read names the block number, block time and content hash of the first read.
 * A first read without a block number is not compared here: it keeps the check against the seller's clock. One without a
 * content hash was saved before the hash was passed on; its number and time are compared.
 */
export function deliveryReadsAgree(
  first: { blockNumber?: number; observedAt: number; contentHash?: string },
  receipt: unknown,
): boolean {
  if (first.blockNumber === undefined) return true;
  if (!isAnchorReceipt(receipt)) return false;
  const { blockRef, contentHash } = receipt;
  return blockRef?.height !== undefined && HEIGHT_RE.test(blockRef.height) &&
    Number(blockRef.height) === first.blockNumber && blockRef.timestamp === first.observedAt &&
    (first.contentHash === undefined || contentHash === first.contentHash);
}

/**
 * True when the delivery's block proves no delivery before the commitment or the payment.
 * Only chain values are compared; no clock of this computer decides.
 *
 * A payment on the delivery's own chain must not be in a later block. When the payment is on another chain, the delivery
 * must be in a block after the commitment's: the seller sends only after it has verified the payment, and only the
 * transaction it saved is read back.
 *
 * Known limit: a commitment saved without a block number leaves only the block times.
 */
export function deliveryBlockIsInOrder(
  delivery: { blockNumber: number; observedAt: number },
  purchase: PaidPurchase,
  session: SavedSession,
): boolean {
  const { settlementIdentity: payment, evidenceInput } = purchase;
  const block: BlockPlace = { number: delivery.blockNumber, timestamp: delivery.observedAt };
  const commitment = commitmentBlock(purchase, session);
  if (payment.kind === "evm" && commitment.number !== undefined) {
    return delivery.blockNumber > commitment.number;
  }
  const paid: BlockPlace = payment.kind === "demos"
    ? { number: payment.blockNumber, timestamp: payment.includedAt }
    : { timestamp: evidenceInput.observedAt };
  return !isBefore(block, commitment) && !isBefore(block, paid);
}
