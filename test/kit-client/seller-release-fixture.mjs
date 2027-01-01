// Populate the build's otherwise empty release table only in a simulated network process.
import { earlyRelease } from './early-chain.mjs';
import { PROVEN_NETWORK_RELEASE } from './proven-chain.mjs';

let records, recipes, profile, approved;
export async function initialize({ omit, early, declareProfile = false, sameRecipes, change }) {
  if (declareProfile) {
    // Only this simulated release declares the private profile. The product's own list stays empty.
    const { PHASE1_POLICY } = await import('../../dist/ingress/v1/profile/policy.js');
    const { TP1_APPROVED_IDENTITY_RECORD: { chainIdentity, pinVersion } } = await import('@kynesyslabs/dacs/wire');
    if (PHASE1_POLICY.declared.length !== 0) throw new Error('expected no declared profile in the product');
    const { modules, ...active } = PHASE1_POLICY.active;
    profile = { ...active, chainIdentity, pinVersion, modules };
  }
  let policies = [];
  const block = structuredClone(early ? earlyRelease() : PROVEN_NETWORK_RELEASE);
  if (omit === 'startBlock') { delete block.height; delete block.hash; }
  else if (omit === 'approvedPolicyDigest' || omit === 'finalResultFrom') delete block[omit];
  else if (omit === 'complete') {
    const { simulatedBuyerRecipes } = await import('../../packages/dacs-client/test/helpers/simulated-buyer-recipes.mjs');
    // Each call signs with a new key. A process started again gets the recipes of the release it was started with before.
    const { list, signerKey } = sameRecipes ?? await simulatedBuyerRecipes();
    recipes = { list, signerKey };
    // Only this complete simulated release approves a buyer policy. The product's own list stays empty.
    policies = await (await import('./whole-purchase-release.mjs')).simulatedPolicyDigests(block);
  } else if (omit) delete block.signing[omit];
  // The seller's own policy record, and for a complete release the buyer's too.
  approved = change === 'notApproved' ? [] : [...new Set([PROVEN_NETWORK_RELEASE.approvedPolicyDigest, ...policies])];
  if (change) (await import('./seller-release-changes.mjs')).releaseChanges[change]?.(block, recipes);
  records = [block];
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (profile && url.endsWith('/dist/ingress/v1/profile/policy.js')) {
    const source = String(loaded.source), off = 'declared: [],';
    if (source.split(off).length !== 2) throw new Error('expected the empty list of declared profiles');
    return { ...loaded, source: source.replace(off, 'declared: [' + JSON.stringify(profile) + '],') };
  }
  if (url.endsWith('/dist/ingress/v1/contract/compatibility.js')) {
    const source = String(loaded.source), none = 'APPROVED_POLICY_DIGESTS = Object.freeze([]);';
    if (source.split(none).length !== 2) throw new Error('expected the empty list of approved policy digests');
    return { ...loaded, source: source.replace(none, 'APPROVED_POLICY_DIGESTS = Object.freeze(' + JSON.stringify(approved) + ');') };
  }
  if (!url.endsWith('/dist/substrate/evidence/releaseBlocks.js')) return loaded;
  const source = String(loaded.source);
  const empty = 'export const RELEASE_BLOCKS = deepFreeze([]);';
  if (source.split(empty).length !== 2) throw new Error('expected the empty SDK release table');
  // Typed public keys cannot be deep-frozen. Both simulated hosts use this one signed release.
  const table = 'deepFreeze(' + JSON.stringify(records) + ')';
  const value = recipes ? `Object.freeze([Object.freeze({ ...${table}[0], recipes: {
    list: ${JSON.stringify(recipes.list)}, signerKey: { signer: ${JSON.stringify(recipes.signerKey.signer)},
    publicKey: Uint8Array.from(${JSON.stringify([...recipes.signerKey.publicKey])}) } } })])` : table;
  return { ...loaded, source: source.replace(empty, 'export const RELEASE_BLOCKS = ' + value + ';') };
}
