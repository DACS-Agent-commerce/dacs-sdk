// Inputs for the isolated purchase child only. The seller's registry and both
// hosts' release records are still the ones supplied by owner-switch.
const seller = new URL('../../packages/dacs-seller/src/dacs/', import.meta.url).href;
const buyer = new URL('../../packages/dacs-client/src/dacs/', import.meta.url).href;
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  const from = context.parentURL;
  if ((from === buyer + 'two-sided-vet.mjs' && resolved.url === buyer + 'buyer-presentation.mjs') ||
      (specifier === '@kynesyslabs/dacs' && [seller + 'two-sided-host.mjs', seller + 'two-sided-vet-ports.mjs', seller + 'two-sided-parts.mjs'].includes(from))) {
    return { url: new URL('./dated-domain.mjs', import.meta.url).href, shortCircuit: true };
  }
  if (specifier === '@kynesyslabs/dacs' && from === buyer + 'two-sided-vet.mjs') {
    return { url: new URL('./dated-buyer.mjs', import.meta.url).href, shortCircuit: true };
  }
  return resolved;
}
