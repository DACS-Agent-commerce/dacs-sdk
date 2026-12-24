// The buyer host's enrollment source: the verified enrollment reader over the buyer host's own node connection label.
// The reader module loads the Node wallet's transport, so it is imported on first use and the package root stays free of it.
import { OperationError } from '../client-errors.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { BUYER_HOST_TRANSPORT_AUTHORITY } from './buyer-host-inputs.mjs';

/**
 * openBuyerEnrollment({endpoint, transportAuthority, claim, listingPin, trustedNode}) resolves the verified enrollment reader's frozen
 * {entriesFor(participantClaim, {sessionId, signal}), close()} for the seller `claim` and its full Listing pin, read from the node at the
 * https `endpoint` and checked against the operator's `trustedNode` pin. The caller closes it. It rejects OperationError(transport_mismatch)
 * for an endpoint that is not https or a label other than BUYER_HOST_TRANSPORT_AUTHORITY, and otherwise with the reader's own refusals
 * (enrollment_invalid for a missing or malformed pin, claim or Listing pin, enrollment_unverified for a pin of another chain), all before any read.
 */
export async function openBuyerEnrollment({ endpoint, transportAuthority, claim, listingPin, trustedNode } = {}) {
  const rig = activeRig();
  const admitted = rig ? rig.rpcOrigins.some((origin) => endpoint === `${origin}/`)
    : typeof endpoint === 'string' && endpoint.startsWith('https://');
  if (!admitted || transportAuthority !== BUYER_HOST_TRANSPORT_AUTHORITY) {
    throw new OperationError('transport_mismatch', rig ? 'the buyer enrollment reads a node the selected profile lists, with the buyer host label' : 'the buyer enrollment reads an https node with the buyer host label');
  }
  const { openVerifiedEnrollmentReader } = await import('./verified-enrollment-reader.mjs');
  return openVerifiedEnrollmentReader({ endpoint, transportAuthority, claim, listingPin, trustedNode });
}
