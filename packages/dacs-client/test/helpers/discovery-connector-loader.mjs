// Gives the endpoint-proof module a seller HTTPS connector that reaches a test's loopback seller. Only the
// connector's DNS and request dependencies change, read from DISCOVERY_REACH; every connector check runs as shipped.
const source = (name) => new URL(`../../src/dacs/${name}.mjs`, import.meta.url).href;

/** The global a test sets to the `{resolveHost, request}` the discovery read's connector uses. */
export const DISCOVERY_REACH = Symbol.for('TEST-discovery-reach');

export function resolve(specifier, context, next) {
  if (context.parentURL !== source('endpoint-proof') || !specifier.endsWith('/seller-https-connector.mjs')) return next(specifier, context);
  const actual = JSON.stringify(source('seller-https-connector'));
  const text = `export * from ${actual};
    import { createSellerHttpsConnector as actual } from ${actual};
    export const createSellerHttpsConnector = () => actual(globalThis[Symbol.for('TEST-discovery-reach')]);`;
  return { url: `data:text/javascript,${encodeURIComponent(text)}`, shortCircuit: true };
}
