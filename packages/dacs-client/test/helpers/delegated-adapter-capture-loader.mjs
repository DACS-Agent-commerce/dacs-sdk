// Resolve hook behind delegated-adapter-capture.mjs: the Agreement exchange module gets a signatureCommitmentAnchor that first
// records the seller adapter it wraps, then wraps it as the shipped function does. Every other import is unchanged. Unshipped.
const anchorModule = new URL('../../src/dacs/commit-on-signature.mjs', import.meta.url).href;
const exchangeModule = new URL('../../src/dacs/purchase-protocol.mjs', import.meta.url).href;
const capturing = `
export * from ${JSON.stringify(anchorModule)};
import { signatureCommitmentAnchor as wrapped } from ${JSON.stringify(anchorModule)};
export const signatureCommitmentAnchor = (anchor, seller, enabled) => { globalThis[Symbol.for('TEST-delegated-adapters')]?.push(seller); return wrapped(anchor, seller, enabled); };`;

/** Serves the capturing module to the Agreement exchange module's import of commit-on-signature.mjs. */
export function resolve(specifier, context, next) {
  if (context.parentURL !== exchangeModule || !specifier.endsWith('/commit-on-signature.mjs')) return next(specifier, context);
  return { url: `data:text/javascript,${encodeURIComponent(capturing)}`, shortCircuit: true };
}
