// The public protocol uses the test world's connector. The isolated flow entry may replace its
// coordinator exchange for wallet tests; its seller commands and verification stay real.
// Independent wallet unit tests use a separately scoped entry.
import { resolveWalletFlow } from './wallet-flow-loader.mjs';
import { resolveDiscoveryConnector } from './discovery-connector-loader.mjs';
const source = name => new URL('../../src/dacs/' + name + '.mjs', import.meta.url).href;
const parent = source('protocol-purchases') + '?stored-flow';
const state = "globalThis[Symbol.for('TEST-stored-request-flows')]";
const fake = text => ({ url: 'data:text/javascript,' + encodeURIComponent(text), shortCircuit: true });
export function resolve(specifier, context, next) {
  const wallet = resolveWalletFlow(specifier, context);
  if (wallet) return wallet;
  // The discovery read reaches a test's stand-in seller (discovery-connector-loader.mjs).
  const discovery = resolveDiscoveryConnector(specifier, context);
  if (discovery) return discovery;
  // The public protocol service builds its seller connector once, when it is constructed: one built inside withSeller answers from that seller.
  if ([source('protocol-purchases'), parent].includes(context.parentURL) && specifier.endsWith('/seller-https-connector.mjs')) return fake(`export * from ${JSON.stringify(source('seller-https-connector'))};
    import { createSellerHttpsConnector as actual } from ${JSON.stringify(source('seller-https-connector'))};
    import { connectorFromFetch } from ${JSON.stringify(new URL('./seller-https-rig.mjs', import.meta.url).href)};
    export const createSellerHttpsConnector = (...args) => { const seller = globalThis[Symbol.for('TEST-seller-stand-in')]; return typeof seller?.send === 'function' ? seller : seller ? connectorFromFetch(seller) : actual(...args); };`);
  if (context.parentURL === source('protocol-purchases') && specifier.endsWith('/seller-http.mjs')) return fake(`export * from ${JSON.stringify(source('seller-http'))};
    import { createSellerHttpsClient as actual } from ${JSON.stringify(source('seller-http'))};
    export const createSellerHttpsClient = (options) => { const client = actual(options); const tap = globalThis[Symbol.for('TEST-seller-client-tap')]; return tap ? tap(client) : client; };`);
  if (context.parentURL !== parent) return next(specifier, context);
  if (specifier.endsWith('/purchase-protocol.mjs')) return fake(`export * from ${JSON.stringify(source('purchase-protocol'))};
    import { exchangeAgreement as actual } from ${JSON.stringify(source('purchase-protocol'))};
    export const exchangeAgreement = input => (${state}.exchange ?? actual)(input);`);
  return next(specifier, context);
}
