import { payDemUnbegunHoldEnd } from "@kynesyslabs/dacs";
import { sha256Hex } from "@kynesyslabs/dacs/canonical";

import { DacsLiveEffectInputControlError } from "./liveEffects.js";
import { DacsPayDemDeadlinePassedError } from "./payDemOrderDeadline.js";

/** Identifies the hold to reconcile without granting permission to pay. */
export class PayDemListingRefusal extends DacsLiveEffectInputControlError {
  constructor(readonly authority: unknown, refusal: DacsLiveEffectInputControlError) {
    super(refusal.status, refusal.reasonCode, refusal.retryAt);
  }
}

/** The wallet must confirm unsigned preparation in the transaction that ends this hold. */
export function unsignedHoldEvidence(reservationId: string): string {
  return sha256Hex(`dacs-pay-dem-unsigned-hold:v1:${reservationId}`);
}

export function isUnpaidClaim(reservationId: string, evidenceHash: string): boolean {
  return evidenceHash === unsignedHoldEvidence(reservationId) ||
    payDemUnbegunHoldEnd(reservationId, evidenceHash) === "unpaid";
}

export type PayDemAuthorityStop = DacsPayDemDeadlinePassedError | PayDemListingRefusal;

export function isPayDemAuthorityStop(error: unknown): error is PayDemAuthorityStop {
  return error instanceof DacsPayDemDeadlinePassedError || error instanceof PayDemListingRefusal;
}
