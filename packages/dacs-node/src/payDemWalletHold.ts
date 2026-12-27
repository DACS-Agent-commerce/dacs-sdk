import {
  payDemUnbegunHoldEnd,
  payDemUnbegunHoldEvidenceHash,
  type WalletSpendAuthorityV1,
  type WalletSpendPermitV1,
  type WalletSpendReservationClaimV1,
  type WalletSpendReservationV1,
} from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import { type PayDemAuthorityStop, PayDemListingRefusal, unsignedHoldEvidence } from "./payDemListingRefusal.js";
import {
  payDemDeadlinePassed,
  rememberPayDemDeadlinePassed,
  type PayDemDeadlineOrderV1,
} from "./payDemOrderDeadline.js";
import type { DacsNodeSqliteDatabase } from "./sqlite.js";
import { DacsWalletSpendRemoteError, DACS_WALLET_SPEND_UPDATE_REQUIRED } from "./walletSpendRemote.js";

/** The order's deadline passed, nothing of its payment was sent, and the wallet can hold nothing for it any more. */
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

/** The permit of a hold taken before the payment is claimed; any other answer decides the purchase. */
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
 * is stored or signed, and again for a stored payment whose worker stopped before it claimed the payment.
 * It is ended without a payment only as never begun, and only the wallet authority
 * decides that: it refuses while the lease runs, once the payment began, and when a record cannot be read.
 */
export function createPayDemWalletHolds(
  database: DacsNodeSqliteDatabase,
  authority: Readonly<Pick<WalletSpendAuthorityV1, "reserve" | "reconcile" | "requireDemPreparation">>,
) {
  /** Permits on their way from the step before the payment's claim to the step that signs it. */
  const carried = new Map<string, WalletSpendPermitV1>();

  /**
   * Takes the hold of an order of which nothing was signed, from a wallet that can record how far its signing
   * gets. A hold left by a worker that stopped is ended as never begun and taken again under a new number; if
   * that is refused, the answer is that hold.
   */
  async function take(
    reservation: Readonly<WalletSpendReservationV1>,
  ): Promise<WalletSpendReservationClaimV1> {
    await authority.requireDemPreparation?.();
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
   * Ends the order at the wallet for good once its deadline has passed, also when it never took a hold.
   * `ended` means that the authority has stored that end. `kept` means that it refused or did not answer: a
   * hold may stand, so the order may not be called unpaid. `not-held` answers only for a payment that had
   * taken a hold: the wallet has no record of it, which proves nothing.
   */
  async function endAtDeadline(
    order: Readonly<PayDemHoldOrderV1>,
    { tookHold }: Readonly<{ tookHold: boolean }> = { tookHold: false },
  ): Promise<"not-due" | "ended" | "not-held" | "kept"> {
    if (!payDemDeadlinePassed(database, order.deadline)) return "not-due";
    try {
      const answer = await authority.reconcile(order.reservation, {
        ...neverBegun(order.reservation, "unpaid"), ...(tookHold ? { requiresHold: true as const } : {}),
      });
      if (answer === "released" || answer === "existing") return "ended";
      return answer === "not-held" && tookHold ? answer : "kept";
    } catch {
      return "kept";
    }
  }

  return Object.freeze({
    endAtDeadline,

    /** Holds the wallet for a payment that no worker has claimed, or throws what the purchase does instead. */
    async holdBeforeClaim(
      order: Readonly<PayDemHoldOrderV1>,
      fence: Readonly<{ assertCurrent(): Promise<void> }>,
      stop?: PayDemAuthorityStop,
    ): Promise<void> {
      let end: Awaited<ReturnType<typeof endAtDeadline>>;
      try {
        if (stop && !(stop instanceof PayDemListingRefusal)) rememberPayDemDeadlinePassed(database, order.deadline);
        end = await endAtDeadline(order);
      } catch {
        throw new DacsLiveEffectInputControlError("pending-retry", "pay-dem-order-deadline-unavailable");
      }
      if (end === "ended") throw new DacsLiveEffectInputControlError("operator-action", PAY_DEM_DEADLINE_PASSED_UNPAID);
      if (end !== "not-due") throw new DacsLiveEffectInputControlError("indeterminate", WALLET_HOLD_UNRESOLVED);
      if (stop instanceof PayDemListingRefusal) {
        if (stop.status !== "operator-action") throw stop;
        const { reservation, deadline } = order;
        const unresolved = new DacsLiveEffectInputControlError("indeterminate", WALLET_HOLD_UNRESOLVED);
        try {
          await fence.assertCurrent();
          if (database.loadEffectInput("payment", deadline.effectId) !== undefined) throw unresolved;
          const answer = await authority.reconcile(reservation, {
            disposition: "not-invoked", requiresHold: true,
            evidenceHash: unsignedHoldEvidence(reservation.reservationId),
          });
          // A missing hold permits only the Listing refusal. Nothing is declared unpaid.
          if (answer !== "not-held" && answer !== "released" && answer !== "existing") throw unresolved;
        } catch {
          throw unresolved;
        }
        throw stop;
      }
      await fence.assertCurrent();
      let claim: WalletSpendReservationClaimV1;
      try {
        claim = await take(order.reservation);
      } catch (error) {
        if (error instanceof DacsWalletSpendRemoteError && error.reasonCode === DACS_WALLET_SPEND_UPDATE_REQUIRED) {
          throw new DacsLiveEffectInputControlError("operator-action", DACS_WALLET_SPEND_UPDATE_REQUIRED);
        }
        throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-authority-unavailable");
      }
      carried.set(order.reservation.reservationId, requirePermit(claim, order.reservation));
    },

    /** Hands over the permit taken before the payment was claimed, once. */
    carriedPermit(reservationId: string): WalletSpendPermitV1 | undefined {
      const permit = carried.get(reservationId);
      carried.delete(reservationId);
      return permit;
    },
  });
}
