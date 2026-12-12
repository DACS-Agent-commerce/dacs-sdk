// Composition-only capability for the bounded source demo. It selects the
// existing cryptographically authenticated seller HTTP client; it does not
// weaken, replace or interpret that transport's request/response verdicts.
import { DACS_SELLER_HTTP_V1, DACS_SELLER_HTTP_DOMAINS } from '@kynesyslabs/dacs/wire';
import { authorityLabel } from './tp1-authority-token.mjs';
const capabilities = new WeakSet();
/** The signed seller HTTP transport declaration retained in purchase terms. */
export const SOURCE_DEMO_SELLER_TRANSPORT = DACS_SELLER_HTTP_V1;

const isFixtureLabel = value => typeof value === 'string' && value.startsWith('TEST-');

/**
 * Returns an opaque capability for the signed seller HTTP transport. It holds the expiry-policy and endpoint-proof resolvers, which are
 * required, and the client's effect boundary, through which every request signature passes. Two more resolvers are each optional:
 * `delegatedCommandsFor(operation)`, which returns `{ endpoint }` for a purchase whose commands go through a scoped seller capability,
 * and `sessionSignerFor(operation)`, which gives the client session key for the older signed path. For each purchase the transport uses
 * `delegatedCommandsFor` when it returns `{ endpoint }` and then never asks for a signer; for any other purchase it uses
 * `sessionSignerFor`. With neither supplied the transport is still built, but a purchase that has no delegated endpoint and no signer is
 * refused before anything is signed or sent. `authority` is a `TEST-` label or a token admitted for `binding`; the declaration holds its
 * label. Throws TypeError for a missing policy or endpoint-proof resolver, an optional resolver that is not a function, a missing effect
 * boundary or any other authority, OperationError(authority_unbound) for a `TP1-` label string or a token of another binding, and
 * OperationError(profile_not_admitted) for a token while purchases are held. Construction sends nothing.
 */
export function createSourceDemoSellerTransport({ authority, binding, sessionSignerFor, delegatedCommandsFor, sessionPolicyFor, endpointProofFor, effectBoundary }) {
  const label = authorityLabel(authority, binding, isFixtureLabel, 'source demo seller transport requires a TEST authority or an authority token');
  if (![sessionPolicyFor, endpointProofFor].every(member => typeof member === 'function')) throw new TypeError('seller transport requires policy and endpoint proof resolvers');
  if (![sessionSignerFor, delegatedCommandsFor].every(member => member === undefined || typeof member === 'function')) throw new TypeError('seller transport session signer and delegated command resolvers must be functions when given');
  if (typeof effectBoundary?.signerFor !== 'function') throw new TypeError('seller transport requires the client effect boundary');
  const declaration = Object.freeze({ profile: SOURCE_DEMO_SELLER_TRANSPORT, authority: label,
    request: DACS_SELLER_HTTP_DOMAINS.request, delegation: DACS_SELLER_HTTP_DOMAINS.delegation, response: DACS_SELLER_HTTP_DOMAINS.response, durability: 'seller-intent-journal' });
  const capability = Object.freeze({ declaration, sessionSignerFor, delegatedCommandsFor, sessionPolicyFor, endpointProofFor, effectBoundary });
  capabilities.add(capability);
  return capability;
}

export function sourceDemoSellerTransportConfig(value) {
  if (value == null) return null;
  if (!capabilities.has(value)) throw new TypeError('sellerTransport requires a constructed signed-peer capability');
  return value;
}
