// Observe only the host's route and the counterparty reservation factory.
// Re-exports from the observer itself always resolve to the original modules.
const seller = new URL('../../packages/dacs-seller/src/', import.meta.url).href;
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  if ((context.parentURL === seller + 'host.mjs' && resolved.url === seller + 'dacs/seller-context-route.mjs')
    || (context.parentURL === seller + 'dacs/two-sided-parts.mjs' && resolved.url === seller + 'dacs/unpaid-reservation.mjs')) {
    return { url: new URL('./whole-purchase-compensation.mjs', import.meta.url).href, shortCircuit: true };
  }
  return resolved;
}
