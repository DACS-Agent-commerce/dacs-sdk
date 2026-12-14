// Unshipped test loader: imported with --import, it registers a load hook that puts the chain identity named by
// DACS_DOCTOR_REFUSED_CHAIN on the wire's refused list, so bindTp1Profile refuses that record as tp1_identity_refused.
// The packed CLI never loads it.
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

const EMPTY_REFUSED_LIST = 'TP1_REFUSED_CHAIN_IDENTITIES = Object.freeze([])';
let refusedChain;

/** Hook setup: keeps the chain identity to refuse. */
export function initialize({ chainIdentity }) {
  refusedChain = chainIdentity;
}

/** The load hook: rewrites the wire's approval module only. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith('/dist/wire/approval.js')) return loaded;
  const source = String(loaded.source);
  if (!source.includes(EMPTY_REFUSED_LIST)) throw new Error('TEST the refused list is not where the loader expects it');
  return { ...loaded, source: source.replace(EMPTY_REFUSED_LIST, `TP1_REFUSED_CHAIN_IDENTITIES = Object.freeze([${JSON.stringify(refusedChain)}])`) };
}

if (isMainThread) register(import.meta.url, import.meta.url, { data: { chainIdentity: process.env.DACS_DOCTOR_REFUSED_CHAIN } });
