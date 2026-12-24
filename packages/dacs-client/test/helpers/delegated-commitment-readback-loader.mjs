// Test-only substitution of the buyer's commitment readback: when a test arms one, the protocol's chain readback asks it
// instead of reading the chain, so a test can name the exact record and receipt the seller's commit answer points at.
const moduleAt = (name) => new URL('../../src/' + name, import.meta.url).href;
const fake = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
const readbackModule = moduleAt('dacs/buyer-chain-readback.mjs'), protocolModule = moduleAt('dacs/protocol-purchases.mjs');
export function resolve(specifier, context, next) {
  let imported = null;
  try { imported = new URL(specifier, context.parentURL).href; } catch { /* a bare or builtin specifier */ }
  if (imported === readbackModule && context.parentURL === protocolModule) {
    return fake(`export * from ${JSON.stringify(readbackModule + '?actual')};
      import { createBuyerChainReadback as actual } from ${JSON.stringify(readbackModule + '?actual')};
      export const createBuyerChainReadback = (options) => { const reader = actual(options);
        return { ...reader, readCommitment: (request) => { const armed = globalThis[Symbol.for('TEST-commitment-readback')];
          return armed ? armed(request) : reader.readCommitment(request); } }; };`);
  }
  return next(specifier, context);
}
