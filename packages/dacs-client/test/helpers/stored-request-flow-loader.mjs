// Replace unrelated coordinator/source boundaries only for the isolated protocol entry. The seller client
// reaches the flow's `connector` when one is set, and otherwise a stand-in that answers from the flow's `fetch`;
// a flow's `clock`, when set, times its retries, and its `authentication(auth)`, when set, returns the authentication the client
// uses in place of the service's own. Its buyer chain readback is the real one over the configured source
// unless the flow sets `chain`; only its `readCommitment` answers from the flow's `readCommitment` when that is set.
// A delegated purchase's seller command client is the command-client stand-in over the flow's `answer(route, payload)` when one
// is set, and the actual client otherwise.
// The real protocol entry keeps every module except its seller connector, and only for a service built inside withSeller;
// a test that sets the seller-client tap global is handed each real seller client that entry builds.
import { resolveDiscoveryConnector } from './discovery-connector-loader.mjs';
const source = name => new URL('../../src/dacs/' + name + '.mjs', import.meta.url).href;
const parent = source('protocol-purchases') + '?stored-flow';
const state = "globalThis[Symbol.for('TEST-stored-request-flows')]";
const fake = text => ({ url: 'data:text/javascript,' + encodeURIComponent(text), shortCircuit: true });
export function resolve(specifier, context, next) {
  // The discovery read reaches a test's stand-in seller (discovery-connector-loader.mjs).
  const discovery = resolveDiscoveryConnector(specifier, context);
  if (discovery) return discovery;
  // The public protocol service builds its seller connector once, when it is constructed: one built inside withSeller answers from that seller.
  if (context.parentURL === source('protocol-purchases') && specifier.endsWith('/seller-https-connector.mjs')) return fake(`export * from ${JSON.stringify(source('seller-https-connector'))};
    import { createSellerHttpsConnector as actual } from ${JSON.stringify(source('seller-https-connector'))};
    import { connectorFromFetch } from ${JSON.stringify(new URL('./seller-https-rig.mjs', import.meta.url).href)};
    export const createSellerHttpsConnector = (...args) => { const seller = globalThis[Symbol.for('TEST-seller-stand-in')]; return typeof seller?.send === 'function' ? seller : seller ? connectorFromFetch(seller) : actual(...args); };`);
  if (context.parentURL === source('protocol-purchases') && specifier.endsWith('/seller-http.mjs')) return fake(`export * from ${JSON.stringify(source('seller-http'))};
    import { createSellerHttpsClient as actual } from ${JSON.stringify(source('seller-http'))};
    export const createSellerHttpsClient = (options) => { const client = actual(options); const tap = globalThis[Symbol.for('TEST-seller-client-tap')]; return tap ? tap(client) : client; };`);
  if (context.parentURL !== parent) return next(specifier, context);
  // Its own copy of the discovery read, so a copy another test file loaded earlier never keeps the real connector.
  if (specifier.endsWith('/endpoint-proof.mjs')) return next(source('endpoint-proof') + '?stored-flow', context);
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
    ['seller-session-command-client', `import { createSellerSessionCommandClient as actual } from ${JSON.stringify(source('seller-session-command-client'))};
      import { commandClientStandIn } from ${JSON.stringify(new URL('./command-client-stand-in.mjs', import.meta.url).href)};
      export const createSellerSessionCommandClient = (...args) => ${state}.answer ? commandClientStandIn({ answer: ${state}.answer }) : actual(...args);`],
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
