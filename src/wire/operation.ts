// The identity of a wire operation and the binding it is first reserved under.
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import type { WireRequestPayload } from "./envelope.js";

/**
 * The effect's identity is its job's and route's only: {seller, jobId, path}.
 * A request with a fresh nonce, other incidental body fields, or another
 * Agreement hash, buyer or tuple for the same job and route is the same
 * operation. The journal records the binding the operation was first reserved
 * under ({profile, buyer, agreementHash}) and refuses any other one
 * (`peer_operation_mismatch`); the same binding gets the recorded outcome,
 * never a second effect (journal.ts).
 *
 * Once the operation has completed, a later request under the same binding
 * whose body passes the host's body checks gets the recorded outcome, not a
 * new attempt; a body they refuse is refused before the journal is consulted.
 * The recorded outcome goes only to a request authenticated under that
 * binding. Its signature is verified, and its buyer and Agreement hash are
 * checked against the host's retained Agreement, before it is reserved. A
 * handler's own refusal of a body that differs from earlier work (a seller
 * refusing a different proposal for a job) applies only before the operation
 * completes.
 */
export function wireOperationId(request: Pick<WireRequestPayload, "seller" | "jobId" | "path">): string {
  const { seller, jobId, path } = request;
  return sha256Hex(canonicalize({ seller, jobId, path }));
}

/** The binding an operation is first reserved under (sha256 of the canonical profile, buyer and Agreement hash): compare it with inspectWireOperation's `binding`. */
export function wireOperationBinding(request: Pick<WireRequestPayload, "profile" | "buyer" | "agreementHash">): string {
  const { profile, buyer, agreementHash } = request;
  return sha256Hex(canonicalize({ profile, buyer, agreementHash }));
}
