// A resolve hook for a program that runs the client as installed in an app outside the checkout. It gives the installed endpoint-proof
// module the test's discovery stand-in, and gives the installed protocol entry three test seams from the program's global: the
// native payment and payment-evidence configs, and a seller HTTPS client whose connector answers from the program's `state.fetch`.
// It never replaces discovery, proof acquisition, the commitment receipt reader or the buyer chain readback, and it records the
// URL resolution gives for every other module, so the program can show which copy of each module it loaded. Self-contained: it
// loads no client source. Not shipped.
import { resolveDiscoveryConnector } from './discovery-connector-loader.mjs';

const PROTOCOL_ENTRY = '/@kynesyslabs/dacs-client/src/dacs/protocol-purchases.mjs';
const SEAMS = Symbol.for('TEST-installed-flow');
const CONNECTOR_RIG = new URL('./seller-https-rig.mjs', import.meta.url).href;
// A seam answers from the program's global when it is used, and a stand-in the program has not set yet fails loudly.
const standIn = (member) => `(() => {
  const value = globalThis[Symbol.for('TEST-installed-flow')][${JSON.stringify(member)}];
  if (value === undefined) throw new Error('TEST-installed-flow-unset');
  return value;
})()`;
const SEAM_MODULES = {
  'native-agreement-payment-consumer': (actual) => `export * from ${actual}; export const nativeAgreementPaymentConfig = () => ${standIn('pay')};`,
  'native-payment-evidence-consumer': (actual) => `export * from ${actual}; export const nativePaymentEvidenceConfig = () => ${standIn('evidence')};`,
  'seller-http': (actual) => `export * from ${actual};
    import { createSellerHttpsClient as actual } from ${actual};
    import { connectorFromFetch } from ${JSON.stringify(CONNECTOR_RIG)};
    const fetchOfState = (...args) => {
      const fetch = ${standIn('state')}.fetch;
      if (typeof fetch !== 'function') throw new Error('TEST-fetch-unset');
      return fetch(...args);
    };
    export const createSellerHttpsClient = (options) => actual({ ...options, connector: connectorFromFetch(fetchOfState) });`,
};

/** Every `file:` URL resolution gave a module after this hook, in order. */
export const resolvedUrls = [];
/** The URL the installed protocol entry's seller connector import resolved to; undefined until it is imported. */
export let sellerConnectorUrl;

/**
 * The hook: the discovery stand-in first, then the protocol entry's three seams, then the next hook, whose `file:` answer is
 * recorded. The seams answer from the program's global `Symbol.for('TEST-installed-flow')`, `{ state: { fetch }, pay, evidence }`:
 * resolving one throws `TEST-installed-flow-unset` while the global is missing, and using one throws the same while its member is.
 */
export function resolve(specifier, context, next) {
  const discovery = resolveDiscoveryConnector(specifier, context);
  if (discovery) return discovery;
  const fromEntry = context.parentURL?.endsWith(PROTOCOL_ENTRY) === true;
  const seam = fromEntry ? Object.keys(SEAM_MODULES).find((name) => specifier.endsWith(`/${name}.mjs`)) : undefined;
  if (seam !== undefined) {
    if (globalThis[SEAMS] === undefined) throw new Error('TEST-installed-flow-unset');
    const actual = JSON.stringify(next(specifier, context).url);
    return { url: `data:text/javascript,${encodeURIComponent(SEAM_MODULES[seam](actual))}`, shortCircuit: true };
  }
  const resolved = next(specifier, context);
  if (resolved.url.startsWith('file:')) {
    resolvedUrls.push(resolved.url);
    if (fromEntry && specifier.endsWith('/seller-https-connector.mjs')) sellerConnectorUrl = resolved.url;
  }
  return resolved;
}
