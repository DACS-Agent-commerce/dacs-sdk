import {
  payDemUnbegunHoldEnd,
  payDemUnbegunHoldEvidenceHash,
  type WalletSpendAuthorityV1,
  type WalletSpendPermitV1,
  type WalletSpendReservationClaimV1,
  type WalletSpendReservationV1,
} from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import {
  payDemDeadlinePassed,
  rememberPayDemDeadlinePassed,
  type PayDemDeadlineOrderV1,
} from "./payDemOrderDeadline.js";
import type { DacsNodeSqliteDatabase } from "./sqlite.js";

/** The order's deadline passed, nothing of its payment was sent, and the wallet holds nothing for it. */
export const PAY_DEM_DEADLINE_PASSED_UNPAID = "pay-dem-deadline-passed-unpaid";
/** The wallet has a hold of this order that cannot be used or ended now. */
export const WALLET_HOLD_UNRESOLVED = "wallet-spend-reconciliation-required";

/** One order as its wallet hold and its deadline know it. */
export interface PayDemHoldOrderV1 {
  reservation: Readonly<WalletSpendReservationV1>;
  deadline: Readonly<PayDemDeadlineOrderV1>;
}

const neverBegun = (reservation: Readonly<WalletSpendReservationV1>, end: "retake" | "unpaid") => ({
  disposition: "not-invoked" as const,
  evidenceHash: payDemUnbegunHoldEvidenceHash(reservation.reservationId, end),
});

/** The permit of a hold taken before the payment is stored; any other answer decides the purchase. */
function requirePermit(
  claim: WalletSpendReservationClaimV1,
  { reservationId }: Readonly<WalletSpendReservationV1>,
): WalletSpendPermitV1 {
  switch (claim.status) {
    case "reserved":
      return claim.permit;
    case "denied": {
      const passes = claim.reason === "balance-unavailable" || claim.reason === "concurrency-limit";
      throw new DacsLiveEffectInputControlError(
        passes ? "pending-retry" : "operator-action", `wallet-spend-${claim.reason}`);
    }
    case "held":
    case "settled": {
      // A hold that was never begun is taken again once its lease has ended; any other may have paid.
      const unbegun = claim.status === "held" && claim.stage === "reserved";
      throw new DacsLiveEffectInputControlError(unbegun ? "pending-retry" : "indeterminate", WALLET_HOLD_UNRESOLVED);
    }
    default: {
      const unpaid = claim.status === "released" &&
        payDemUnbegunHoldEnd(reservationId, claim.evidenceHash) === "unpaid";
      throw new DacsLiveEffectInputControlError(
        "operator-action", unpaid ? PAY_DEM_DEADLINE_PASSED_UNPAID : `wallet-spend-${claim.status}`);
    }
  }
}

/**
 * The wallet holds of payments signed by the SDK's own rail. A hold is taken before anything of the payment
 * is stored or signed. It is ended without a payment only as never begun, and only the wallet authority
 * decides that: it refuses while the lease runs, once the payment began, and when a record cannot be read.
 */
export function createPayDemWalletHolds(
  database: DacsNodeSqliteDatabase,
  authority: Readonly<Pick<WalletSpendAuthorityV1, "reserve" | "reconcile">>,
) {
  /** Permits on their way from the step that stores the payment to the step that signs it. */
  const carried = new Map<string, WalletSpendPermitV1>();

  /**
   * Takes the hold of an order of which nothing was signed. A hold left by a worker that stopped is ended
   * as never begun and taken again under a new number; if that is refused, the answer is that hold.
   */
  async function take(
    reservation: Readonly<WalletSpendReservationV1>,
  ): Promise<WalletSpendReservationClaimV1> {
    const claim = await authority.reserve(reservation);
    if (claim.status !== "held" || claim.stage !== "reserved") return claim;
    try {
      const answer = await authority.reconcile(reservation, neverBegun(reservation, "retake"));
      if (answer !== "released" && answer !== "existing") return claim;
    } catch {
      return claim;
    }
    return authority.reserve(reservation);
  }

  /**
   * Ends the hold for good once the order's deadline has passed. `kept` means that the authority refused or
   * did not answer: the hold may stand, so the order may not be called unpaid.
   */
  async function endAtDeadline(
    order: Readonly<PayDemHoldOrderV1>,
  ): Promise<"not-due" | "ended" | "not-held" | "kept"> {
    if (!payDemDeadlinePassed(database, order.deadline)) return "not-due";
    try {
      const answer = await authority.reconcile(order.reservation, neverBegun(order.reservation, "unpaid"));
      if (answer === "not-held") return answer;
      return answer === "released" || answer === "existing" ? "ended" : "kept";
    } catch {
      return "kept";
    }
  }

  return Object.freeze({
    take,
    endAtDeadline,

    /** Holds the wallet for a payment that is not stored yet, or throws what the purchase does instead. */
    async holdBeforeStoring(
      order: Readonly<PayDemHoldOrderV1>,
      fence: Readonly<{ assertCurrent(): Promise<void> }>,
      deadlineSeen: boolean,
    ): Promise<void> {
      let end: Awaited<ReturnType<typeof endAtDeadline>>;
      try {
        if (deadlineSeen) rememberPayDemDeadlinePassed(database, order.deadline);
        end = await endAtDeadline(order);
      } catch {
        throw new DacsLiveEffectInputControlError("pending-retry", "pay-dem-order-deadline-unavailable");
      }
      if (end === "kept") throw new DacsLiveEffectInputControlError("indeterminate", WALLET_HOLD_UNRESOLVED);
      if (end !== "not-due") {
        throw new DacsLiveEffectInputControlError("operator-action", PAY_DEM_DEADLINE_PASSED_UNPAID);
      }
      await fence.assertCurrent();
      let claim: WalletSpendReservationClaimV1;
      try {
        claim = await take(order.reservation);
      } catch {
        throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-authority-unavailable");
      }
      carried.set(order.reservation.reservationId, requirePermit(claim, order.reservation));
    },

    /** Hands over the permit taken before the payment was stored, once. */
    carriedPermit(reservationId: string): WalletSpendPermitV1 | undefined {
      const permit = carried.get(reservationId);
      carried.delete(reservationId);
      return permit;
    },
  });
}
