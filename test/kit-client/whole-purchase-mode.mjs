// The kit has no runtime mode option at this revision. Select the requested
// build constant only, before either the factory or the host imports it.
let host, listing;
const declaration = 'export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;';

// `only` switches one of the two constants, for the test of the start that refuses this.
let only;
export function initialize(data) {
  const root = data?.sellerRoot ?? new URL('../../packages/dacs-seller/', import.meta.url);
  host = new URL('src/host.mjs', root).href;
  listing = new URL('src/dacs/listing.mjs', root).href;
  only = data?.only;
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if ((only === 'host' && url === listing) || (only === 'listing' && url === host)) return loaded;
  if (url === listing) {
    const source = String(loaded.source);
    const mode = 'const LISTING_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;';
    if (source.split(mode).length !== 2) throw new Error('expected one Listing mode declaration');
    return { ...loaded, source: source.replace(mode, mode.replace('tp1G3Orchestrator', 'counterparty')) };
  }
  if (url !== host) return loaded;
  const source = String(loaded.source);
  if (source.split(declaration).length !== 2) throw new Error('expected one kit mode declaration');
  return { ...loaded, source: source.replace(declaration, 'export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.counterparty;') };
}
