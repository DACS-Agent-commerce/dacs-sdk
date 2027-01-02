// One bounded JSON-RPC read over a node transport owner, for readers outside this package that need a node method the
// read-only authority capability does not send, and the check of the node's route. It reaches only the owner's own endpoint.
import { setTimeout as delay } from 'node:timers/promises';
import { PROOF_CONNECTION_CHANGED } from '@kynesyslabs/dacs/substrate';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { fetchBoundedJson } from '../util/http.mjs';
import { fail } from './approved-record-pins.mjs';

/** The node's own `getNetworkInfo` answer, for the route check of the owner whose `fetchImpl` is given. */
export async function readNetworkInfo(endpoint, fetchImpl, signal) {
  const reply = await fetchBoundedJson(endpoint, { method: 'POST', fetchImpl, signal,
    timeoutMs: AUTHORITY_READ_DEADLINE_MS, maxBytes: 1_000_000, expectedOrigin: new URL(endpoint).origin,
    body: { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] } });
  if (reply?.result !== 200) fail('deployment_unqualified');
  return reply.response;
}

/**
 * Checks the route of `owner` for the wallet gate. A node that is not the signed deployment is refused as such, also when that
 * answer arrives after the deadline, with the refusal that `refuseGate` makes. A changed connection says nothing about the node and keeps its name.
 */
export async function checkSignedRoute(owner, chainIdentity, signal, refuseGate) {
  for (let again = true; ; again = false) {
    try { return await owner.checkRoute({ chainIdentity, signal }); } catch (error) {
      // The gate asks this before the key and before the send. A failed or busy read says nothing about the node, so it is asked once more.
      if (again && !signal?.aborted && ['timeout', 'unavailable'].includes(error?.kind)) {
        await delay(50);
        continue;
      }
      throw error?.name === 'DacsError' && error.code === undefined && error.message !== PROOF_CONNECTION_CHANGED
        ? refuseGate('deployment_unqualified', 'the node does not match the signed deployment', error) : error;
    }
  }
}

/** Returns `response` unless it was redirected or answers for another address than `input`. */
export function sameAddress(input, response) {
  if (response.redirected || (response.url && new URL(response.url).href !== new URL(input).href)) {
    void response.body?.cancel().catch(() => {});
    fail('transport_mismatch');
  }
  return response;
}

/**
 * Posts `body` as JSON to the endpoint of `owner` (a `createNodeTransportOwner` owner) through the owner's own fetch, which
 * refuses other origins and redirects, and resolves the decoded reply. Options: `maxBytes` (the reply's byte limit before
 * decoding), `timeoutMs` and an optional caller `signal`. The reply passes raw JSON admission, which refuses duplicate member
 * names. Rejects with the bounded fetch's `OutboundError` (`kind` `timeout`, `invalid`, `not-found` or `unavailable`), the
 * caller's abort reason unchanged, the owner's `transport_closed` when called after it is closed, or TypeError for anything that
 * is not a transport owner.
 */
export async function fetchBoundedNodeJson(owner, body, { maxBytes, timeoutMs, signal } = {}) {
  if (typeof owner?.currentLocal !== 'function' || typeof owner.fetchImpl !== 'function') throw new TypeError('a node transport owner is required');
  const { endpoint } = owner.currentLocal();
  return fetchBoundedJson(endpoint, { method: 'POST', body, fetchImpl: (...args) => owner.fetchImpl(...args), timeoutMs, maxBytes, signal,
    expectedOrigin: new URL(endpoint).origin });
}
