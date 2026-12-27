/**
 * The fixed evidence that ends a DEM wallet hold whose payment was never begun. It says why the hold ends,
 * so a hold that was ended for any other reason can never look like one of these.
 */
import { sha256Hex } from "../canonical/index.js";

const ENDS = ["retake", "unpaid"] as const;

/**
 * Evidence for ending an unbegun DEM hold: `retake` lets the same reservation take a new hold afterwards,
 * `unpaid` ends the reservation for good.
 */
export function payDemUnbegunHoldEvidenceHash(reservationId: string, end: "retake" | "unpaid"): string {
  return sha256Hex(`dacs-pay-dem-unbegun-hold:v1:${end}:${reservationId}`);
}

/** Why an evidence hash ends this reservation's unbegun hold, or null when it is any other evidence. */
export function payDemUnbegunHoldEnd(reservationId: string, evidenceHash: string): "retake" | "unpaid" | null {
  return ENDS.find((end) => payDemUnbegunHoldEvidenceHash(reservationId, end) === evidenceHash) ?? null;
}

/** The wallet also accepts an unpaid claim that requires proof that signing never started. */
export function unbegunDemHoldEnd(
  reservation: Readonly<{ phase: string; reservationId: string }>,
  evidenceHash: string,
): "unsigned" | "retake" | "unpaid" | null {
  if (reservation.phase !== "pay-dem") return null;
  if (evidenceHash === sha256Hex(`dacs-pay-dem-unsigned-hold:v1:${reservation.reservationId}`)) return "unsigned";
  return payDemUnbegunHoldEnd(reservation.reservationId, evidenceHash);
}
