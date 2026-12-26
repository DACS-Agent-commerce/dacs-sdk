// The seller side of the completed buyer world's context step: it builds the seller context and both Vet records from the buyer
// bundle that the buyer's own verified context request carries, and from nothing else. Nothing exists before such a request, and
// the placeholder buyer of its admission fixture holds no key.
import { canonicalize, contentHash, identityBundleHash, isIdentityBundle, sha256Hex } from '@kynesyslabs/dacs';
import { createDemDeliveryContext } from '../../packages/dacs-seller/src/dacs/dem-delivery-context-consumer.mjs';
import { isCanonicalEd25519Signature } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { verifyComponent } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { agreementInput } from '../../packages/dacs-seller/src/dacs/purchase-protocol.mjs';
import { SELLER_REQUIREMENT } from '../../packages/dacs-seller/src/devnet-demo/agreement-context.mjs';
import { KIT_TP1_VET_MODE } from '../../packages/dacs-seller/test/helpers/seller-vet-mode.mjs';
import { createSessionAdmissionFixture } from '../../packages/dacs-seller/test/helpers/session-admission-fixture.mjs';

/** The answer the Base fixture gives for a job it has no context for. */
export const HELD_CONTEXT = Object.freeze({ disposition: 'indeterminate', reason: 'TEST context unavailable' });
const PRESENTATION_DOMAIN = 'dacs-bundle-presentation:v1:';
const VET_WRITES = 2;

// The route's own presentation check, repeated here because the route keeps it private.
function bundleAuthentic(bundle) {
  try {
    if (!isIdentityBundle(bundle) || bundle.claims.length !== 1 || bundle.claims[0].ref !== bundle.presentedBy) return false;
    const proof = bundle.presentation?.kind === 'per-claim' && bundle.presentation.signatures.find((entry) => entry.ref === bundle.presentedBy);
    return Boolean(proof && isCanonicalEd25519Signature(proof.signature) && verifyComponent({ signedBytes: Buffer.from(`${PRESENTATION_DOMAIN}${identityBundleHash(bundle)}`, 'utf8'),
      signature: { algorithm: 'ed25519', signer: bundle.presentedBy, value: proof.signature } }));
  } catch { return false; }
}

/**
 * Builds the producer for `seller` (`{ claim, signBytes }`, the host's one seller) on the clock `now`. Returns `{ capability,
 * sessionAdmission, resolveBuyer, resolveSeller, recoverBuyer, resumableBuyer, bindRetainedScope, useListing(listing), retained(),
 * forgetVetRecord(ref), close() }`: `capability` is a constructed orchestrator-mode context over the five callbacks, `sessionAdmission`
 * serves only the Vet records the producer made, and `retained()` lists them. After `close()` every member except `retained` and
 * `close` throws `TypeError('the seller context producer is closed')`.
 */
export function sellerContextProducer({ now, seller }) {
  const fixture = createSessionAdmissionFixture({ seller: { claim: seller.claim, sign: seller.signBytes },
    buyer: { claim: '', sign() { throw new Error('the seller side holds no buyer key'); } }, now });
  const entries = new Map(), forgotten = new Set();
  let listing = null, closed = false;
  const assertOpen = () => { if (closed) throw new TypeError('the seller context producer is closed'); };
  const opened = (call) => (...args) => { assertOpen(); return call(...args); };
  const resolveVetRecord = async ({ ref }) => {
    assertOpen();
    if (forgotten.has(ref.contentHash)) throw new Error('no Vet record at this reference');
    return fixture.sessionAdmission.resolveVetRecord({ ref });
  };
  const sessionAdmission = Object.freeze({ ...Object.fromEntries(Object.entries(fixture.sessionAdmission).map(([name, call]) => [name, opened(call)])), resolveVetRecord });
  const recordsOf = (jobId) => fixture.retain().records.filter(([, record]) => record.jobId === jobId);

  async function resolveBuyer({ scope, buyerIdentityBundle: bundle }, { writable }) {
    assertOpen();
    if (writable() !== true || listing === null || !bundleAuthentic(bundle) || bundle.presentedBy !== scope.buyer) return structuredClone(HELD_CONTEXT);
    const { jobId } = scope;
    const buyerRef = await fixture.vetRecord(jobId, bundle.presentedBy, bundle, { requirement: listing.buyerRequirement });
    const sellerRef = await fixture.vetRecord(jobId, seller.claim, listing.seller.identity, { requirement: SELLER_REQUIREMENT, verifier: { claim: seller.claim, sign: seller.signBytes } });
    const base = agreementInput({ jobId, listing, buyerBundle: bundle, generatedAt: scope.generatedAt });
    const input = { ...base, buyer: { ...base.buyer, vetRecordRef: buyerRef }, seller: { ...base.seller, identityBundle: listing.seller.identity, vetRecordRef: sellerRef } };
    const vetRequirements = [['buyer', bundle.presentedBy, listing.buyerRequirement], ['seller', seller.claim, SELLER_REQUIREMENT]]
      .map(([role, evaluatedParty, requirement]) => ({ vetRecordRef: input[role].vetRecordRef, evaluatedParty, verifier: seller.claim, requirement, freshness: [], dealSpecific: [] }));
    entries.set(jobId, { buyer: bundle.presentedBy, scope: structuredClone(scope), bundleHash: identityBundleHash(bundle), input, vetRequirements });
    return { disposition: 'present', value: { scope: structuredClone(scope), input: structuredClone(input) } };
  }

  async function resolveSeller({ jobId, buyerIdentityBundle, generatedAt }) {
    assertOpen();
    const entry = entries.get(jobId);
    if (!entry || identityBundleHash(buyerIdentityBundle) !== entry.bundleHash || buyerIdentityBundle.presentedBy !== entry.buyer || generatedAt !== entry.input.generatedAt) {
      return structuredClone(HELD_CONTEXT);
    }
    return { disposition: 'present', value: structuredClone({ input: entry.input, vetRequirements: entry.vetRequirements }) };
  }

  // A retained Vet record still reads back unchanged for its reference, verifier and requirement.
  async function readsBack(requirement) {
    const record = await sessionAdmission.resolveVetRecord({ ref: requirement.vetRecordRef });
    return contentHash(record) === requirement.vetRecordRef.contentHash && record.signature?.signer === requirement.verifier
      && record.requirementHash === sha256Hex(canonicalize(requirement.requirement));
  }

  async function recoverBuyer(body) {
    assertOpen();
    try {
      const entry = entries.get(body.scope?.jobId);
      if (!entry || identityBundleHash(body.buyerIdentityBundle) !== entry.bundleHash || body.buyerIdentityBundle.presentedBy !== entry.buyer
        || canonicalize(body.scope) !== canonicalize(entry.scope)) return null;
      for (const requirement of entry.vetRequirements) if (!await readsBack(requirement)) return null;
      return { disposition: 'present', value: { scope: structuredClone(entry.scope), input: structuredClone(entry.input) } };
    } catch { return null; }
  }

  function resumableBuyer(body) {
    assertOpen();
    const jobId = body.scope?.jobId;
    if (entries.has(jobId)) return null;
    const writes = VET_WRITES - recordsOf(jobId).length;
    return writes >= 1 && writes <= VET_WRITES ? { writes } : null;
  }

  const bindRetainedScope = () => { assertOpen(); return { sellerBundlePresentedBy: seller.claim }; };
  const capability = createDemDeliveryContext({ authority: 'TEST-admission', vetMode: KIT_TP1_VET_MODE, resolveBuyer, resolveSeller, recoverBuyer, resumableBuyer, bindRetainedScope });
  return Object.freeze({ capability, sessionAdmission, resolveBuyer, resolveSeller, recoverBuyer, resumableBuyer, bindRetainedScope,
    useListing: opened((value) => { listing = structuredClone(value); }),
    retained: () => fixture.retain(),
    forgetVetRecord: opened((ref) => { forgotten.add(ref.contentHash); }),
    close: () => { closed = true; } });
}
