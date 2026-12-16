// The ordinary wire fixture isolates the seller client boundary while retaining the real request and dispatch stores.
import { resolveDiscoveryConnector } from './discovery-connector-loader.mjs';
const source = name => new URL('../../src/dacs/' + name + '.mjs', import.meta.url).href;
const parent = source('protocol-purchases') + '?retained-route';
const state = "globalThis[Symbol.for('TEST-stored-request-flows')]";
const fake = text => ({ url: 'data:text/javascript,' + encodeURIComponent(text), shortCircuit: true });
export function resolve(specifier, context, next) {
  const discovery = resolveDiscoveryConnector(specifier, context);
  if (discovery) return discovery;
  if (context.parentURL !== parent) return next(specifier, context);
  // Its own copy of the discovery read, so a copy another test file loaded earlier never keeps the real connector.
  if (specifier.endsWith('/endpoint-proof.mjs')) return next(source('endpoint-proof') + '?retained-route', context);
  for (const [name, replacement] of [
    ['purchase-protocol', `export const exchangeAgreement = input => ${state}.exchange(input);`],
    ['buyer-chain-readback', `import { createBuyerChainReadback as actual } from ${JSON.stringify(source('buyer-chain-readback'))};
      export const createBuyerChainReadback = (options) => {
        if (${state}.chain) return ${state}.chain;
        const real = actual(options);
        return Object.freeze({ ...real, readCommitment: (...args) => (${state}.readCommitment ?? real.readCommitment)(...args) });
      };`],
    ['native-agreement-payment-consumer', `export const nativeAgreementPaymentConfig = () => ${state}.payment;`],
    ['native-payment-evidence-consumer', `export const nativePaymentEvidenceConfig = () => ${state}.evidence;`],
    ['seller-http', `import { createSellerHttpsClient as actual } from ${JSON.stringify(source('seller-http'))};
      import { connectorFromFetch } from ${JSON.stringify(new URL('./seller-https-rig.mjs', import.meta.url).href)};
      export const createSellerHttpsClient = options => {
        const authentication = ${state}.authentication ? ${state}.authentication(options.authentication) : options.authentication;
        const client = actual({ ...options, authentication, connector: ${state}.connector ?? connectorFromFetch(${state}.fetch), ...(${state}.clock ? { clock: ${state}.clock } : {}) });
        if (client.commitOnSignature) {
          const send = client.commitOnSignature;
          client.commitOnSignature = (...args) => (${state}.signature = send(...args));
        }
        return client;
      };`],
  ]) if (specifier.endsWith('/' + name + '.mjs')) return fake(`export * from ${JSON.stringify(source(name))}; ${replacement}`);
  return next(specifier, context);
}

/** Supplies the ordinary wire client at this fixture's protocol boundary. */
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (url !== parent) return loaded;
  let text = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  const start = text.indexOf('  function sellerFor(holder) {'), end = text.indexOf('  // fresh: skip', start);
  if (start < 0 || end < 0) throw new Error('the route fixture cannot locate the seller client boundary');
  text = text.slice(0, start) + `  function sellerFor(holder) {
    const fixture = globalThis[Symbol.for('TEST-stored-request-flows')], readbackReplay = fixture.readbackReplay;
    const operation = holder.get();
    // Seller requests are authenticated only through the declared seller transport; without one nothing can be sent.
    if (!assertSellerDeclaration(operation)) throw new OperationError('seller_agent_unavailable', 'this purchase declares no seller transport to authenticate seller requests; nothing was sent to the seller');
    if (isDelegated(operation)) return delegatedCommands(holder);
    // The seller is reached only at the endpoint of the verified chain Listing this purchase retained.
    const url = operation.state.protocol.listing?.seller?.publicEndpoint;
    if (!url) throw new OperationError('seller_agent_unavailable', 'no seller agent endpoint is known for this seller; nothing was signed or paid');
    // A committed request takes and releases its fence before any receipt source read; a boundary that cannot hold one signs none.
    if (operation.state.protocol.commitment && typeof sellerTransport.effectBoundary.holdFence !== 'function') throw new TypeError('effect_boundary_hold_required');
    // A new purchase's routes are signed with its discovery proof session. A committed purchase's routes, and its stage routes once it
    // committed, are signed with a session acquired for each request call.
    const committedRoute = (path) => !NEW_PURCHASE_PATHS.has(path) || Boolean(holder.get().state.protocol.commitment);
    const proofForRoute = async (path, { signal, expired, request } = {}) => {
      const current = holder.get();
      const session = committedRoute(path) ? await obtainEndpointProof({ listing: proofScope(current), binding: admission.binding, local: admission.currentLocal(), now, readListingEligibility, request }) : await proofSessionFor(current, { signal, expired });
      return { endpointProof: session.proof, session };
    };
    const requestRecords = createSellerRequestRecords({ db, ops, transaction, holder, now, hostStop, readbackReplay });
    // Before a plan exists only the challenge and context routes can be signed: their Agreement hash is their scope's.
    const p = operation.state.protocol, agreement = p.agreement?.artifact ?? p.planned?.draft;
    const sessionSigner = fixture.sessionSigner;
    const authentication = createSellerWireAuthentication({ admission, effectBoundary: sellerTransport.effectBoundary, sessionSigner, delegation: p.sessionDelegation,
      seller: operation.terms.seller.claim, publicEndpoint: url, proofForRoute, committedRoute, now, evidence: async () => undefined,
      assertNotStopped: requestRecords.assertNotStopped,
      job: { jobId: operation.terms.protocol.jobId, listingPin: listingPinFor(operation), profile: operation.terms.protocol.wireProfile,
        ...(agreement ? { agreementHash: p.agreement?.hash ?? p.planned.plan.agreementHash, deadline: agreement.terms.deadline } : {}) } });
    // A retained route's pass over \`preview\`: the capability the stored row grants, and a fresh preview right before the key call.
    const retainedRequest = (path, body, preview) => ({
      decide: async ({ binding, endpoint }) => {
        const row = holder.get();
        return retainedSellerContinuation({ operation: row, path, text: preview.text, endpoint, binding, demDeliveryContext,
          readHistory: async () => readSellerWireDispatch({ operation: row, path, storedRequest: row.state.protocol.sellerRequests?.[path] }),
          savedResultValid: async () => Boolean((await revalidateProposalResult({ row, storedProposalText: storedProposalTextOf(row) })).result) });
      },
      authorizeCurrent: () => {
        const current = requestRecords.preview(path, body);
        if (current.revision !== preview.revision || current.text !== preview.text) throw new StaleProtocolCheck(holder.get());
      },
    });
    const client = createSellerHttpsClient({ publicEndpoint: url, connector: sellerConnector, commitOnSignature, requestRecords, authentication, timeoutMs: sellerRequestTimeoutMs, explicitResume: explicitResumeTaker(), retainedRequest });
    if (client.origin !== operation.terms.protocol.sellerAgent) throw new OperationError('seller_agent_changed', 'the seller agent endpoint changed since this purchase was prepared; nothing was signed or paid');
    return client;
  }
` + text.slice(end);
  const auth = new URL('./retained-route-authentication.mjs', import.meta.url).href;
  return { ...loaded, source: `import { createSellerWireAuthentication } from ${JSON.stringify(auth)};
import { createSellerHttpsClient } from './seller-http.mjs';
import { retainedSellerContinuation } from './retained-seller-continuation.mjs';
const NEW_PURCHASE_PATHS = new Set([DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context, DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]);
` + text };
}
