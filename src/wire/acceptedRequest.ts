/** How a seller continues, on its own, an effect request it already accepted: one more attempt of the same operation in the wire journal. */
import { canonicalize } from "../canonical/jcs.js";
import { sha256Hex } from "../canonical/hash.js";
import { reserveEffectRequest, wireRequestHash, type WireRequestPayload } from "./envelope.js";
import { wireOperationBinding } from "./operation.js";
import { inspectWireOperation, journalStore, journalTime, lapsedAttempts, MAX_EFFECT_ATTEMPTS, type WireEffect, type WireRequestJournal } from "./journal.js";
import { fail, isUint } from "./validate.js";

const OWN_ATTEMPT_DOMAIN = "dacs-seller-own-attempt:v1:";
/** The accepted request as the seller's own attempt number `attempt` carries it: only the nonce differs, derived from both. */
function ownAttemptRequest(accepted: WireRequestPayload, attempt: number): WireRequestPayload {
  const nonce = Buffer.from(sha256Hex(OWN_ATTEMPT_DOMAIN + canonicalize({ requestHash: wireRequestHash(accepted), attempt })), "hex").toString("base64url");
  return Object.freeze({ ...accepted, nonce });
}

/** What the seller continues an accepted request with: the request its own attempt runs under, and that attempt's reservation. */
export interface AcceptedRequestResume { readonly request: WireRequestPayload; readonly reserve: () => WireEffect }

/**
 * Lets a seller continue an effect request it already accepted, with nobody asking. `accepted` is the payload of the signed request the
 * seller kept. The journal decides whether it was accepted: its latest attempt of the operation must be this request's, or the seller's own
 * attempt for it, under the same binding, and must have ended with no outcome or have run out its lease at `now`. Else, and once half of
 * MAX_EFFECT_ATTEMPTS ran out their lease, it answers null. For an accepted payment, the seller can continue after a further lease
 * interval of quiet. Ordinary requests retain their own limit. It reads no request age: that was checked when
 * the request was accepted. Reading reserves nothing. `reserve()` takes the next attempt as any later request would, once per attempt, and
 * throws `seller_effect_pending` (503), having recorded nothing, when another one came first or the lease still runs by the journal's clock. The effect it returns grants a recovery, never a first run.
 */
export function resumeAcceptedRequest(journal: WireRequestJournal, accepted: WireRequestPayload, now: number): AcceptedRequestResume | null {
  const latest = () => {
    const view = inspectWireOperation(journal, accepted);
    return view.state === "pending" || view.state === "ended" ? view : null;
  };
  const view = latest();
  if (view === null || !isUint(now) || view.binding !== wireOperationBinding(accepted) || (view.state === "pending" && now < view.leaseUntil)) return null;
  if (![accepted, ownAttemptRequest(accepted, view.attempt)].some((request) => wireRequestHash(request) === view.requestHash)) return null;
  if (lapsedAttempts(journal, accepted, now) >= MAX_EFFECT_ATTEMPTS / 2) return null;
  const request = ownAttemptRequest(accepted, view.attempt + 1);
  const reserve = () => {
    const current = latest();
    if (current?.attempt !== view.attempt || (current.state === "pending" && journalTime(journal) < current.leaseUntil)) fail("seller_effect_pending", 503);
    if (lapsedAttempts(journal, accepted, journalTime(journal)) >= MAX_EFFECT_ATTEMPTS / 2) fail("seller_effect_pending", 503);
    return reserveEffectRequest(request, journalStore(journal), view.attempt);
  };
  return Object.freeze({ request, reserve });
}
