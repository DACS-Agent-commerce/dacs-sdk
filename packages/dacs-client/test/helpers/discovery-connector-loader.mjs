// Gives the endpoint-proof module the seller HTTPS connector of a test: a stand-in seller that answers discovery reads
// (answerDiscovery), or else the real connector, whose DNS and request dependencies a test may point at its loopback seller
// through DISCOVERY_REACH; every connector check runs as shipped. It matches the module by its path in the package, so it
// also serves a packed copy installed outside the checkout. Self-contained: it loads no client source.
import * as wire from '@kynesyslabs/dacs/wire';

/** The global a test sets to the `{resolveHost, request}` the discovery read's real connector uses. */
export const DISCOVERY_REACH = Symbol.for('TEST-discovery-reach');
const DISCOVERY_STAND_IN = Symbol.for('TEST-discovery-stand-in');
const DISCOVERY_LIFETIME_MS = 600_000;

/** The endpoint-proof module's connector import, served as the test's connector; null for any other import. */
export function resolveDiscoveryConnector(specifier, context) {
  if (!context.parentURL?.split('?')[0].endsWith('/src/dacs/endpoint-proof.mjs') || !specifier.endsWith('/seller-https-connector.mjs')) return null;
  const actual = JSON.stringify(new URL(specifier, context.parentURL).href);
  const text = `export * from ${actual};
    import { createSellerHttpsConnector as actual } from ${actual};
    export const createSellerHttpsConnector = () => globalThis[Symbol.for('TEST-discovery-stand-in')] ?? actual(globalThis[Symbol.for('TEST-discovery-reach')]);`;
  return { url: `data:text/javascript,${encodeURIComponent(text)}`, shortCircuit: true };
}

export const resolve = (specifier, context, next) => resolveDiscoveryConnector(specifier, context) ?? next(specifier, context);

/**
 * Makes `fetchImpl(url, {method, headers})` answer every discovery read for the rest of test `t`, as a running seller host would.
 * Each read closes its connection, so no idle socket it leaves is reused by the test's later requests to the same host.
 * Returns `seen`, whose `reads` are the requests received.
 */
export function forwardDiscovery(t, fetchImpl) {
  const seen = { reads: [] };
  globalThis[DISCOVERY_STAND_IN] = Object.freeze({
    async send(request) {
      seen.reads.push(request);
      const response = await fetchImpl(`${request.origin}${request.path}`, { method: request.method, headers: { ...request.headers, connection: 'close' } });
      return { status: response.status, headers: Object.fromEntries(response.headers), body: new Uint8Array(await response.arrayBuffer()) };
    },
  });
  t.after(() => { delete globalThis[DISCOVERY_STAND_IN]; });
  return seen;
}

/**
 * Makes `signer` (`{ claim, sign }`) the seller that answers every discovery read for the rest of test `t`. Each GET is answered
 * `200 application/json` with a document signed when it is read: for `listingPin` at `publicEndpoint`, issued at `now()`, announcing
 * `ready()`, under `binding` and the actor connection `local`. `gate(request)`, when given, is awaited before the answer is signed,
 * so a test can hold a read. Returns `seen`, whose `reads` are the requests received.
 */
export function answerDiscovery(t, { binding, local, signer, listingPin, publicEndpoint, now, ready = () => true, gate = async () => {} }) {
  const seen = { reads: [] };
  globalThis[DISCOVERY_STAND_IN] = Object.freeze({
    async send(request) {
      seen.reads.push(request);
      await gate(request);
      const issuedAt = now();
      const body = await wire.signDiscoveryDocument({ format: wire.DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller: signer.claim, publicEndpoint,
        transport: [wire.DACS_SELLER_HTTP_V1], listings: [listingPin], capabilities: wire.TP1_CAPABILITIES, ready: ready(), issuedAt, expiresAt: issuedAt + DISCOVERY_LIFETIME_MS },
      signer, binding, { ...local });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: new Uint8Array(body) };
    },
  });
  t.after(() => { delete globalThis[DISCOVERY_STAND_IN]; });
  return seen;
}
