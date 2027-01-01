// Feed a local buyer choice through the same composition as qualification.
// No request field or caller-provided capability selects the check.
const caller = new URL('../../scripts/qualification-client-driver.mjs', import.meta.url).href;
const composition = new URL('../../packages/dacs-client/src/host/two-sided-composition.mjs', import.meta.url).href;
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  return context.parentURL === caller && resolved.url === composition
    ? { url: new URL('./whole-purchase-proof.mjs', import.meta.url).href, shortCircuit: true }
    : resolved;
}
