// Module-customization hook behind test-loader.mjs. It serves the client's admission-state module from its own source with
// the one constant set to 'testnet-tp1', whether the checkout declares it 'held' or 'testnet-tp1', so the real admission
// wrapper and the original actions run admitted in the harness process. The delegated seller adapter is exposed to the same
// observation tap as the direct client. This hook lives outside every package.
export const HELD_DECLARATION = "export const PURCHASE_ADMISSION = 'held';";
export const ADMITTED_DECLARATION = "export const PURCHASE_ADMISSION = 'testnet-tp1';";
const SHIPPED_DECLARATION = /^export const PURCHASE_ADMISSION = '(?:held|testnet-tp1)';$/gm;
let admissionStateUrl;
const PROTOCOL_URL = new URL('../../packages/dacs-client/src/dacs/protocol-purchases.mjs', import.meta.url).href;
const DELEGATED_CLIENT = 'if (isDelegated(operation)) return delegatedCommands(holder, handoffs);';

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

/** Observes the delegated adapter through the same test tap as the direct client, without replacing any adapter method. */
export function tapDelegatedClient(source) {
  const declaration = source.includes(DELEGATED_CLIENT) ? DELEGATED_CLIENT : DELEGATED_CLIENT.replace(', handoffs', '');
  if (source.split(declaration).length !== 2) throw new Error('the harness loader cannot find the one delegated client return');
  return source.replace(declaration, `if (isDelegated(operation)) {
    const client = ${declaration.slice(declaration.indexOf('return ') + 7, -1)}, tap = globalThis[Symbol.for('TEST-seller-client-tap')];
    return tap ? tap(client) : client;
  }`);
}

/** Admits purchases and exposes the delegated adapter to the test tap; all product actions remain unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url === PROTOCOL_URL) return { ...loaded, source: tapDelegatedClient(String(loaded.source)) };
  return url === admissionStateUrl ? { ...loaded, source: admitPurchases(String(loaded.source), url) } : loaded;
}
