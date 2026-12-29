import { retainedFixedPriceDeadline } from "./fixedPriceAgreementPublication.js";
import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import type { DacsNodeSqliteDatabase } from "./sqlite.js";

/** The parts of one order's payment that its deadline is read and remembered by. */
export interface PayDemDeadlineOrderV1 {
  effectId: string;
  bindingHash: string;
  jobId: string;
  agreementHash: string;
}

/**
 * The payment authority of an order is valid in every respect except that the order's deadline has passed.
 * It carries that authority, so that a wallet hold the order still has can be found and ended.
 */
export class DacsPayDemDeadlinePassedError extends DacsLiveEffectInputControlError {
  constructor(readonly authority: unknown) {
    super("operator-action", "pay-dem-payment-authority-invalid");
  }
}

const markerIdentity = (effectId: string): string => `pay-dem-deadline-passed:${effectId}`;

/** Remembers for good that this order's deadline has passed, whatever the clock says later. */
export function rememberPayDemDeadlinePassed(
  database: Readonly<Pick<DacsNodeSqliteDatabase, "reserveIdentity">>,
  order: Readonly<PayDemDeadlineOrderV1>,
): void {
  database.reserveIdentity({
    kind: "payment-effect",
    identity: markerIdentity(order.effectId),
    bindingHash: order.bindingHash,
    jobId: order.jobId,
  });
}

/**
 * Whether the deadline both parties signed for this order has passed on the buyer database's clock. Once
 * seen as passed it stays passed, also when that clock is set back. An order whose retained Agreement
 * cannot be found is not past its deadline.
 */
export function payDemDeadlinePassed(
  database: Readonly<DacsNodeSqliteDatabase>,
  order: Readonly<PayDemDeadlineOrderV1>,
): boolean {
  if (database.loadReservation("payment-effect", markerIdentity(order.effectId)) !== undefined) return true;
  const deadline = retainedFixedPriceDeadline(database, order);
  if (deadline === undefined || database.readTime() <= deadline) return false;
  rememberPayDemDeadlinePassed(database, order);
  return true;
}
