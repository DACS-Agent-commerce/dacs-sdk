// Only this simulated release supplies the buyer's private host choices.
// The seller and buyer use the same test checkpoint, signing policy and clock bounds.
export const simulatedClockBounds = Object.freeze({ clockUncertaintyMs: 17, maxFutureSkewMs: 21 });

// The largest write the simulated network takes, in bytes.
const simulatedWriteLimit = 65_536;
const domain = { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 7776000,
  parameters: { verificationMethod: 'demos-gcr-domain' } };
export const withDomainProof = base => ({ ...base, required: [...base.required, domain] });

/** The digests of the policy records this simulated release approves: the usual one and the one that also demands a proven domain. */
export async function simulatedPolicyDigests({ signing: { shardSize, commitLock, widePoolFrom }, finalResultFrom }) {
  const { BASE_REQUIREMENT, canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { PHASE1_POLICY } = await import('../../dist/ingress/v1/profile/policy.js');
  return [BASE_REQUIREMENT, withDomainProof(BASE_REQUIREMENT)].map(sellerRequirement => sha256Hex(canonicalize({
    versions: PHASE1_POLICY.active, jobIds: 'JID-1', sellerRequirement, maxClockError: simulatedClockBounds.clockUncertaintyMs,
    maxFutureSkewMs: simulatedClockBounds.maxFutureSkewMs, signing: { shardSize, commitLock, widePoolFrom },
    maxEncodedWriteBytes: simulatedWriteLimit, finalResultFrom,
  })));
}

export async function simulatedBuyerRelease({ early, historyCase = false }) {
  const release = early ? (await import('./early-chain.mjs')).earlyRelease()
    : (await import('./proven-chain.mjs')).PROVEN_NETWORK_RELEASE;
  const { RELEASE_BLOCKS } = await import('@kynesyslabs/dacs/evidence');
  const recipes = RELEASE_BLOCKS.find(block => block.genesisHash === release.genesisHash)?.recipes;
  const { simulatedBuyerRecipes } = await import('../../packages/dacs-client/test/helpers/simulated-buyer-recipes.mjs');
  return {
    recipes: recipes ?? (historyCase ? await (await import('./whole-purchase-seller.mjs')).recipes() : await simulatedBuyerRecipes()), leaseMs: 60_000,
    evidenceChain: { genesisHash: release.genesisHash }, signing: release.signing,
    finalResultFrom: release.finalResultFrom, ...simulatedClockBounds,
    vetFeeCeilingOs: '18000000000', maxEncodedWriteBytes: simulatedWriteLimit,
  };
}
