// Module-customization hook behind anchor-run-create-spy.mjs: the artifact anchor module is loaded with its assembly wrapped, so
// every anchor it assembles runs its wallet CREATEs through the spy's recording runCreate. Unshipped, like the guard hook.
const ANCHOR_MODULE = '/src/devnet-demo/artifact-anchor.mjs';
const ASSEMBLY = 'function assembleArtifactAnchor(';
let spyUrl = null;

/** Receives the spy module's URL from `register(..., { data })`. */
export async function initialize(data) {
  spyUrl = data.spyUrl;
}

/** Serves the anchor module with its assembly taking the spy's wrapper of the runCreate it is given; any other module unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith(ANCHOR_MODULE)) return loaded;
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
  if (!source.includes(ASSEMBLY)) throw new Error('TEST the anchor module no longer assembles its anchors in assembleArtifactAnchor');
  const wrapped = source.replace(ASSEMBLY, 'function assembleArtifactAnchor(options,ports){return assembleSpiedAnchor({...options,runCreate:observeRunCreate(options.runCreate)},ports);}\n'
    + 'function assembleSpiedAnchor(');
  return { ...loaded, source: `${wrapped}\nimport { observeRunCreate } from ${JSON.stringify(spyUrl)};\n` };
}
