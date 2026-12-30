// Only in the clock test process. The fixture checkpoint has no final-result policy.
import { PROVEN_NETWORK_RELEASE } from './proven-chain.mjs';

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith('/dist/substrate/evidence/releaseBlocks.js')) return loaded;
  const release = { ...PROVEN_NETWORK_RELEASE, finalResultFrom: 'not-active' };
  const source = String(loaded.source).replace('deepFreeze([])', 'deepFreeze(' + JSON.stringify([release]) + ')');
  return { ...loaded, source };
}
