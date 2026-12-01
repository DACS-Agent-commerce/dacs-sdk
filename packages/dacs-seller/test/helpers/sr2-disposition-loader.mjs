// Test-only substitution of the payment consumer's SR-2 adapter. Other imports
// keep the real module. An unset stub falls through to the real factory.
const actual = JSON.stringify(new URL('../../src/dacs/demos-sr2-adapter.mjs', import.meta.url).href + '?actual');
const fake = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });

export async function resolve(specifier, context, next) {
  if (specifier.endsWith('/demos-sr2-adapter.mjs') && context.parentURL?.endsWith('/native-payment-evidence-consumer.mjs')) {
    return fake(`export * from ${actual}; import { createDemosSr2Adapter as realCreate } from ${actual}; const key = Symbol.for('dacs.f08f09.sellerAdapter'); export const createDemosSr2Adapter = (...args) => { const stub = globalThis[key]; return typeof stub === 'function' ? stub(...args) : realCreate(...args); };`);
  }
  return next(specifier, context);
}
