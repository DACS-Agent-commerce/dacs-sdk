// Module-customization hook behind test-loader.mjs. It serves the client's admission-state module from its own source with
// the one constant set to 'testnet-tp1', whether the checkout declares it 'held' or 'testnet-tp1', so the real admission
// wrapper and the original actions run admitted in the harness process. It lives outside every package.
export const HELD_DECLARATION = "export const PURCHASE_ADMISSION = 'held';";
export const ADMITTED_DECLARATION = "export const PURCHASE_ADMISSION = 'testnet-tp1';";
const SHIPPED_DECLARATION = /^export const PURCHASE_ADMISSION = '(?:held|testnet-tp1)';$/gm;
let admissionStateUrl;

/** Receives the URL of the one admission-state module this hook serves. */
export async function initialize({ url }) {
  admissionStateUrl = url;
}

/** Returns `source` with its one held or admitted declaration replaced by the admitted one. Throws unless exactly one of them is there. */
export function admitPurchases(source, url) {
  const declarations = source.match(SHIPPED_DECLARATION) ?? [];
  if (declarations.length !== 1) throw new Error(`the harness loader cannot find the one hold declaration in ${url}`);
  return source.replace(declarations[0], ADMITTED_DECLARATION);
}

/** Serves the admitted copy of the admission-state module; every other module loads unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  return url === admissionStateUrl ? { ...loaded, source: admitPurchases(String(loaded.source), url) } : loaded;
}
