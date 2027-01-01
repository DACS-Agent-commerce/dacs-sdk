// Only registered in the two explicitly simulated purchase children. Supply
// inputs at module boundaries, without rewriting the code of either host.
const seller = new URL('../../packages/dacs-seller/src/', import.meta.url).href;
const evidence = new URL('../../dist/substrate/evidence/', import.meta.url).href;

export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  const from = context.parentURL;
  let fixture;
  if (from?.startsWith(seller + 'cli/') && resolved.url === seller + 'dacs/listing.mjs') {
    fixture = './whole-purchase-listing.mjs';
  } else if (from === evidence + 'recordReceipt.js' && resolved.url === evidence + 'stored.js') {
    fixture = './whole-purchase-evidence.mjs';
  }
  return fixture ? { url: new URL(fixture, import.meta.url).href, shortCircuit: true } : resolved;
}
