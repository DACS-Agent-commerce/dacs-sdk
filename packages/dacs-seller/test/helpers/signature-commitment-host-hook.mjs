// Module-customization hook behind signature-commitment-host.mjs: the host module is loaded with its agent, its purchase capacity
// and its HTTP handler each composed with the options signature-commitment-host.mjs answers at that moment. Unshipped, like the
// guard hook.
const HOST_MODULE = '/src/host.mjs';
// Each composition call of startSellerHost, which must appear exactly once in the host module.
const COMPOSITIONS = ['createSellerAgent({ ', 'createPurchaseCapacity({ ', 'createSellerHttpHandler(agent, { '];
let optionsUrl = null;

/** Receives the options module's URL from `register(..., { data })`. */
export async function initialize(data) {
  optionsUrl = data.optionsUrl;
}

/** Serves the host module with each composition call spreading `signatureCommitmentOptions()` first; any other module unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith(HOST_MODULE)) return loaded;
  let source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  for (const call of COMPOSITIONS) {
    if (source.split(call).length !== 2) throw new Error(`TEST the host module no longer composes ${call.slice(0, call.indexOf('('))} exactly once`);
    source = source.replace(call, `${call}...signatureCommitmentOptions(), `);
  }
  return { ...loaded, source: `${source}\nimport { signatureCommitmentOptions } from ${JSON.stringify(optionsUrl)};\n` };
}
