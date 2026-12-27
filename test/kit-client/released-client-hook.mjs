// Module-customization hook behind released-purchase-maker.mjs. The buyer side of the kit gets an unpacked released client: each module of
// packages/dacs-client/src keeps its address and is served from the release, and loads the released core and node packages. The seller side
// keeps this checkout's client, as modules of its own under the same addresses with `?checkout`. Third-party packages come from this checkout.
// It is registered before the kit's own loaders, so they serve the released sources as they serve the checkout's.
import { existsSync, readFileSync } from 'node:fs';

const CLIENT = new URL('../../packages/dacs-client/src/', import.meta.url).href, SELLER = new URL('../../packages/dacs-seller/', import.meta.url).href;
const BUYER_HELPERS = new URL('../../packages/dacs-client/test/', import.meta.url).href;
const SELLER_SIDE ='?checkout', OWN_PACKAGE = /^@kynesyslabs\/(dacs(?:-client|-node)?)(\/.+)?$/;
// A process loads the Demos SDK once, so both sides share the checkout's module that does.
const SHARED = `${CLIENT}wallet/node-demos-loading.mjs`;
let released;

/** Receives `{ dacs, 'dacs-client', 'dacs-node' }`: the URL of each unpacked package's directory, with its last slash. */
export async function initialize(packages) {
  released = packages;
}

const releasedFile = (url) => new URL(`src/${url.slice(CLIENT.length)}`, released['dacs-client']);

function exported(name, path = '') {
  const entry = JSON.parse(readFileSync(new URL('package.json', released[name]), 'utf8')).exports[`.${path}`];
  return new URL(typeof entry === 'string' ? entry : entry.import ?? entry.default, released[name]).href;
}

export async function resolve(specifier, context, next) {
  const parent = context.parentURL ?? '';
  if (parent === SHARED) return next(specifier, context);
  const inRelease = Object.values(released).some((directory) => parent.startsWith(directory));
  if (inRelease || (parent.startsWith(CLIENT) && !parent.endsWith(SELLER_SIDE))) {
    const [, name, path] = OWN_PACKAGE.exec(specifier) ?? [];
    if (name) return { url: exported(name, path), format: 'module', shortCircuit: true };
    if (!specifier.startsWith('.')) return next(specifier, { ...context, parentURL: import.meta.url });
    const url = new URL(specifier, parent);
    return existsSync(url) ? next(specifier, context) : { url: url.href, format: 'module', shortCircuit: true };
  }
  const [, name, path] = OWN_PACKAGE.exec(specifier) ?? [];
  if (name === 'dacs' && parent.startsWith(BUYER_HELPERS)) return { url: exported(name, path), format: 'module', shortCircuit: true };
  const found = await next(specifier, context), sellerSide = parent.startsWith(SELLER) || parent.endsWith(SELLER_SIDE);
  return sellerSide && found.url.startsWith(CLIENT) && found.url !== SHARED ? { ...found, url: found.url + SELLER_SIDE } : found;
}

export async function load(url, context, next) {
  if (!url.startsWith(CLIENT)) return next(url, context);
  // Only the kit's own helpers ask for a module that the released client does not have.
  const checkout = url === SHARED || url.endsWith(SELLER_SIDE) || !existsSync(releasedFile(url));
  return { format: 'module', source: readFileSync(checkout ? new URL(url) : releasedFile(url), 'utf8'), shortCircuit: true };
}
