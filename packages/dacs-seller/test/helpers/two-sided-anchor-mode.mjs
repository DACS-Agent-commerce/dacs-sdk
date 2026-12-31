// Module hook of a test: the seller's wallet session opens its artifact anchor as a two-sided host does. Everything else stays ordinary, so
// no two-sided network release is needed. `node:module` register() loads it before the session; `modeImport` does so in a child process.
import { register } from 'node:module';

const SESSION = new URL('../../src/devnet-demo/seller-wallet-session.mjs', import.meta.url).href, ORDINARY = 'vetMode: KIT_TP1_VET_MODE, binding';

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== SESSION) return loaded;
  const source = String(loaded.source);
  if (source.split(ORDINARY).length !== 2) throw new Error('the wallet session opens its anchor in another way');
  return { ...loaded, source: source.replace(ORDINARY, "vetMode: 'counterparty', binding") };
}

export const openTwoSidedAnchors = () => register(import.meta.url);
/** The value of `--import` that opens them in a child process. */
export const modeImport = `data:text/javascript,${encodeURIComponent(`import { openTwoSidedAnchors } from '${import.meta.url}'; openTwoSidedAnchors();`)}`;
