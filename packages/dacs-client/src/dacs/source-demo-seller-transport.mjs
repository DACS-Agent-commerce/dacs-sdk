// Composition-only capability for delegated seller commands. It carries the
// command resolver, expiry policy, endpoint proof resolver and effect boundary.
// The seller holds the session key.
import { DACS_SELLER_HTTP_V1, DACS_SELLER_HTTP_DOMAINS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { authorityLabel } from './tp1-authority-token.mjs';
const capabilities = new WeakSet();
/** The signed seller HTTP transport declaration retained in purchase terms. */
export const SOURCE_DEMO_SELLER_TRANSPORT = DACS_SELLER_HTTP_V1;

const isFixtureLabel = value => typeof value === 'string' && value.startsWith('TEST-');

/**
 * Returns an opaque capability for delegated seller commands. The expiry policy,
 * endpoint proof resolver and effect boundary are required. The endpoint proof
 * resolver is accepted but not read for delegated purchases. An optional
 * `delegatedCommandsFor(operation)` returns `{ endpoint, approval }` with synchronous `readBeginState` and `read` methods on `approval`. A purchase with
 * no delegated endpoint refuses before a seller request is signed or sent.
 * `authority` is a `TEST-` label or a token admitted for `binding`.
 * Throws `session_signer_unsupported` if a session signer is supplied, before
 * checking any other option. Construction sends nothing.
 */
export function createSourceDemoSellerTransport({ authority, binding, sessionSignerFor, delegatedCommandsFor, sessionPolicyFor, endpointProofFor, effectBoundary }) {
  if (sessionSignerFor !== undefined) throw new OperationError('session_signer_unsupported', 'the seller owns delegated session keys; the buyer takes no session signer');
  const label = authorityLabel(authority, binding, isFixtureLabel, 'source demo seller transport requires a TEST authority or an authority token');
  if (![sessionPolicyFor, endpointProofFor].every(member => typeof member === 'function')) throw new TypeError('seller transport requires policy and endpoint proof resolvers');
  if (delegatedCommandsFor !== undefined && typeof delegatedCommandsFor !== 'function') throw new TypeError('seller transport delegated command resolver must be a function when given');
  if (typeof effectBoundary?.signerFor !== 'function') throw new TypeError('seller transport requires the client effect boundary');
  const declaration = Object.freeze({ profile: SOURCE_DEMO_SELLER_TRANSPORT, authority: label,
    request: DACS_SELLER_HTTP_DOMAINS.request, delegation: DACS_SELLER_HTTP_DOMAINS.delegation, response: DACS_SELLER_HTTP_DOMAINS.response, durability: 'seller-intent-journal' });
  const capability = Object.freeze({ declaration, delegatedCommandsFor, sessionPolicyFor, endpointProofFor, effectBoundary });
  capabilities.add(capability);
  return capability;
}

export function sourceDemoSellerTransportConfig(value) {
  if (value == null) return null;
  if (!capabilities.has(value)) throw new TypeError('sellerTransport requires a constructed signed-peer capability');
  return value;
}
