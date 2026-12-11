// Module-customization hook behind signature-commitment-host.mjs: the host module is loaded with its one early commitment setting
// taken from the options signature-commitment-host.mjs answers at that moment, in place of the factory result's member. Unshipped,
// like the guard hook.
const HOST_MODULE = '/src/host.mjs';
// Where startSellerHost reads the setting it gives its agent, purchase capacity and HTTP handler; it must appear exactly once.
const SETTING_READ = 'admitCommitOnSignature(capabilities.commitOnSignature)';
let optionsUrl = null;

/** Receives the options module's URL from `register(..., { data })`. */
export async function initialize(data) {
  optionsUrl = data.optionsUrl;
}

/** Serves the host module with its setting read from `signatureCommitmentOptions()` first; any other module unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith(HOST_MODULE)) return loaded;
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  if (source.split(SETTING_READ).length !== 2) throw new Error('TEST the host module no longer reads its early commitment setting exactly once');
  const hooked = source.replace(SETTING_READ, 'admitCommitOnSignature(signatureCommitmentOptions().commitOnSignature ?? capabilities.commitOnSignature)');
  return { ...loaded, source: `${hooked}\nimport { signatureCommitmentOptions } from ${JSON.stringify(optionsUrl)};\n` };
}
