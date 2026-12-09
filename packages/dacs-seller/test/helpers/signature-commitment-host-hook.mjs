// Module-customization hook behind signature-commitment-host.mjs: the host module is loaded with its agent, its purchase capacity,
// its HTTP handler, its delegated effect rows and its delegated session routes each composed with the options
// signature-commitment-options.mjs answers at that moment. Unshipped, like the guard hook.
const HOST_MODULE = '/src/host.mjs';
// Each composition call of startSellerHost, which must appear exactly once in the host module.
const COMPOSITIONS = ['createSellerAgent({ ', 'createPurchaseCapacity({ ', 'createSellerHttpHandler(agent, { ', 'createEffectCommandRows({ ', 'createDelegatedSessionRoutes({ '];
let optionsUrl = null;

/** Receives the options module's URL from `register(..., { data })`. */
export async function initialize(data) {
  optionsUrl = data.optionsUrl;
}

/**
 * The host module `source` with each composition call spreading `signatureCommitmentOptions()` first, imported from `url`. Throws a
 * `TEST` error when a composition call does not appear exactly once.
 */
export function withSignatureCommitmentOptions(source, url) {
  let composed = source;
  for (const call of COMPOSITIONS) {
    if (composed.split(call).length !== 2) throw new Error(`TEST the host module no longer composes ${call.slice(0, call.indexOf('('))} exactly once`);
    composed = composed.replace(call, `${call}...signatureCommitmentOptions(), `);
  }
  return `${composed}\nimport { signatureCommitmentOptions } from ${JSON.stringify(url)};\n`;
}

/** Serves the host module composed by `withSignatureCommitmentOptions`; any other module unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith(HOST_MODULE)) return loaded;
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  return { ...loaded, source: withSignatureCommitmentOptions(source, optionsUrl) };
}
