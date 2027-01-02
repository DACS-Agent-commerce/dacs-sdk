import { BUYER_TALKS } from './negotiation-switch.mjs';
import { checkSelectedListing } from '../util/purchase-text.mjs';
import { createImmutableReadbacks } from '../util/immutable-readbacks.mjs';
// Independent listing verification: directory hint -> chain readback -> SDK reader.
// A listing is transactable only when every check passes; each check is
// reported explicitly so the model (and user) can see exactly what held.
import { canonicalize, contentHash, isSignedListing, validateListing, purchaseSupport, purchaseRailResolution, DEM_RAIL_RECORD, SDK_PROVENANCE } from './listing.mjs';
import { addressForClaim, normalizeDemosAddress } from '../signatures.mjs';
import { DIRECTORY_CONTRACT_CODES } from './directory.mjs';
import { checkCatalogObservation } from './listing-read-only.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { classifyPurchase, listingExplanation, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

export { checkCatalogObservation } from './listing-read-only.mjs';

// The purchase id alone does not distinguish an ordinary recheck from a two-sided one.
export function listingResultFields({ purchaseId, partyCheck }, anchored, listing, support, standard) {
  const checked = partyCheck === 'two-sided', show = !checked || anchored;
  return {
    ...(checked && purchaseId && { standardReaderReason: standard.reason }),
    validity: show ? listing.validity ?? null : null,
    price: show ? support.price : null,
    payee: show ? support.payee : null,
  };
}

// The address a node answer names, or null when there is none that can be read.
function readableOwner(owner) {
  try {
    return normalizeDemosAddress(owner);
  } catch {
    return null;
  }
}

export class NotConfiguredError extends Error {
  constructor(dependency) {
    super(`${dependency} is not configured on this server`);
    this.code = 'not_configured';
    this.dependency = dependency;
  }
}

// The purchase rail is for the selected chain only: the reader must be pinned to its genesis and the RPC must report that genesis now.
// Another network, an unpinned reader and a failed identity read all keep the held rail, so the Standard reader refuses as it did before.
async function readsApprovedChain(chain, chainIdentity) {
  if (chain.pinnedIdentity !== chainIdentity) return false;
  try {
    return (await chain.networkIdentity()).identity === chainIdentity;
  } catch {
    return false;
  }
}

// Only a selected, verified rig profile can supply this authority. Its loader
// checks the steward signature, the exact live v1 native rail and production=false.
function rigRailResolution({ railRecord: { rail } }) {
  const { railId, railVersion, phaseHandler, governance } = rail;
  return () => ({
    trustPhase: 'PA-1', trustPolicyAcceptsPA1: true,
    registry: { state: 'not-used', entries: [], definitions: [] },
    inCodeDefinitions: [{ railId, railVersion, phaseHandler, governanceAnchoring: governance.anchoring, signatureValid: true }],
  });
}

function displayTerms(listing, pin, fresh) {
  const verifiedListing = { disposition: 'verified', listing, pin };
  const selection = classifyPurchase(verifiedListing);
  const { kind } = listing.pricing;
  if (selection.ok === false) {
    const { code } = selection;
    if (kind === 'fixed' && code !== 'transcript') return {};
    return { pricing: { kind, code, sentence: listingExplanation(listing, code) } };
  }
  if (selection.kind !== 'rfq') return {};
  const { range, initiator, maxTurns, timeoutSec } = selection;
  const { amount, currency } = listing.pricing.bandCenter;
  const { deadlineSecAfterCommit, transcriptDisclosurePolicy = 'none' } = listing.terms;
  const { title, description } = listing.offering;
  return {
    pricing: {
      kind, bandCenter: { amount, currency }, range, initiator, maxTurns, timeoutSec,
      deadlineSecAfterCommit, transcriptDisclosurePolicy, sentence: 'A price talk is needed. No price is agreed.',
    },
    title, ...(description !== undefined && { description }), publicEndpoint: listing.seller.publicEndpoint,
    ...(fresh === true && { verifiedListing }),
  };
}

// cacheImmutable: within one purchase, a transactable Listing's chain bytes
// may be reused for a short TTL (createImmutableReadbacks), keyed by the
// purchase, the anchor locator and the content hash the chain bytes were
// verified to have. A changed directory detail is a different key; `fresh`
// (the authoritative handoff check) always re-reads the chain, and a fresh
// read that no longer verifies evicts the entry. Directory, revocation,
// validity and source admission are checked on every call.
export function createListingVerifier({ directory, chain, now = () => Date.now(), cacheImmutable = false, observeBinding = null }) {
  const immutable=createImmutableReadbacks();
  async function verify(query) {
    const { listingId, version, seller, purchaseId, fresh = false } = query, twoSided = query.partyCheck === 'two-sided';
    if (!directory) throw new NotConfiguredError('DACS directory (DACS_DIRECTORY_ORIGIN)');
    if (!chain) throw new NotConfiguredError('Demos chain RPC (DACS_CHAIN_RPC_URL)');
    const checkedAt = now();
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });

    const refusedAtDirectory = (disposition, check) => ({ listingId, version, seller, transactable: false, eligibility: 'not-transactable', disposition, standardReaderInput: null, checks: [check] });
    let summary;
    try {
      summary = await directory.findSummary({ listingId, version, seller, ...(twoSided && { twoSided }) });
    } catch (error) {
      if (!DIRECTORY_CONTRACT_CODES.includes(error?.code)) throw error;
      return refusedAtDirectory('directory-row-invalid', { name: 'directory-row-contract', ok: false, detail: `${error.code}: ${error.message}` });
    }
    if (!summary) {
      return refusedAtDirectory('not-found', { name: 'directory-summary', ok: false, detail: 'listing not in directory catalog' });
    }
    const shown = await directory.getListingDetail({ listingId, version, seller }), talked = BUYER_TALKS && shown?.pricing?.kind === 'negotiable';
    // A price talk answers with the copies it checked, also when the reader's objects change meanwhile.
    const detail = talked ? structuredClone(shown) : shown;
    checkSelectedListing(query, detail);
    const detailHash = contentHash(detail);
    add('directory-detail-hash-matches-summary', detailHash === summary.contentHash, detailHash === summary.contentHash ? undefined : 'directory detail differs from its own summary');
    add('directory-coordinates-match', detail.listingId === listingId && detail.listingVersion === version && detail.seller?.identity?.presentedBy === seller);

    const rig = activeRig();
    // Transactable implies contentHash(chain bytes) === detailHash, so the key
    // names the exact verified bytes at this locator within the active network.
    const cacheable=cacheImmutable&&Boolean(purchaseId);
    const cacheKey={purchaseId,locator:summary.anchor.locator,contentHash:detailHash,scope:{seller,listingId,version,networkProfile:rig?.hash??'tp1'}};
    let readback=cacheable&&!fresh?immutable.get(cacheKey):null;
    const reused=Boolean(readback);
    try {
      if(reused)await observeBinding?.();
      readback ??= await chain.readStorageProgram(summary.anchor.locator);
    } catch (error) {
      readback = { status: 'unavailable', reason: error.message };
    }
    if (talked && readback.status === 'found') readback = { status: 'found', data: structuredClone(readback.data), owner: readback.owner };
    const sellerAddress = addressForClaim(seller);
    const onChain = readback.status === 'found';
    add('chain-anchor-present', onChain, onChain ? undefined : `storage program ${readback.status}`);
    if (onChain) checkSelectedListing(query, readback.data);
    const readbackMatches = onChain && canonicalize(readback.data) === canonicalize(detail);
    add('chain-readback-equals-directory-detail', readbackMatches);
    const ownerMatches = onChain && readback.owner === sellerAddress;
    const ownerRead = onChain && readableOwner(readback.owner) !== null;
    add('chain-anchor-owner-is-seller', ownerMatches, ownerMatches || !onChain ? undefined : ownerRead ? 'anchor owner differs from the seller key' : 'the node named no anchor owner');

    // Take the anchor verdict before adding the catalog and standard reader checks.
    const anchored = checks.every((c) => c.ok);
    const listing = onChain ? readback.data : detail;
    const { observedAt, fresh: catalogFresh } = checkCatalogObservation(summary.catalogObservedAt, checkedAt);
    add('catalog-observation-fresh', catalogFresh, catalogFresh ? undefined : 'catalog observation older than 24h, in the future or missing; revocation absence cannot be established');
    const surfaces = [{ kind: 'catalog', status: summary.status, readStatus: 'ok', ...(observedAt !== undefined ? { catalogObservedAt: observedAt } : {}), ...(summary.revocation ? { binding: summary.revocation } : {}) }];
    const loadRailResolution = rig
      ? (await readsApprovedChain(chain, rig.chain.genesisHash) ? rigRailResolution(rig) : undefined)
      : (await readsApprovedChain(chain, TP1_APPROVED_IDENTITY_RECORD.chainIdentity) ? purchaseRailResolution(DEM_RAIL_RECORD) : undefined);
    const standard = await validateListing(listing, {
      now: () => checkedAt,
      revocationSurfaces: surfaces,
      readMarker: async (anchor) => {
        if (anchor?.kind !== 'storage-program') return null;
        const marker = await chain.readStorageProgram(anchor.locator);
        return marker.status === 'found' ? marker.data : null;
      },
      loadRailResolution,
    });
    add('standard-reader-verified', standard.disposition === 'verified', `${standard.disposition} at step ${standard.step}: ${standard.reason}`);
    const verified = checks.every((c) => c.ok);
    const support = purchaseSupport(listing);
    const range = BUYER_TALKS && listing.pricing?.kind === 'negotiable';
    const rfqPipeline = BUYER_TALKS && Array.isArray(listing.pipeline) && listing.pipeline.some((step) => step?.kind === 'negotiate-rfq');
    const shapeFailure = anchored && catalogFresh && ['schema-invalid', 'pipeline-invalid'].includes(standard.reason);
    const pairFailure = shapeFailure && support.reasons.some(reason =>
      reason === 'A fixed price cannot have a price talk.' || reason === 'A price range needs one RFQ step first.');
    const showReason = !BUYER_TALKS || verified || pairFailure || (!range && listing.pipeline?.[0]?.kind !== 'negotiate-rfq');
    add('v0.1-purchase-support', support.supported, !support.supported && showReason ? support.reasons.join('; ') : undefined);

    const transactable = verified && support.supported;
    const { verifiedListing, ...display } = BUYER_TALKS && verified && !transactable
      ? displayTerms(standard.listing, { listingId, version, contentHash: detailHash }, fresh) : {};
    if(cacheable&&!reused) {
      if(transactable) immutable.put(cacheKey,readback);
      else if(readback.status!=='unavailable') immutable.delete(cacheKey);
    }
    // Application eligibility is separate from the SDK reader's disposition:
    // the reader can return `verified` for the bytes it was given while the
    // chain or ownership checks still fail. Neither weakens the other.
    const eligibility = transactable ? 'transactable' : 'not-transactable';
    const standardReaderInput = onChain ? 'chain-readback' : 'directory-detail-unanchored';
    const result = {
      listingId,
      version,
      seller,
      contentHash: onChain ? contentHash(readback.data) : detailHash,
      anchor: summary.anchor,
      disposition: standard.disposition,
      eligibility,
      standardReaderInput,
      revocation: standard.revocation ?? null,
      transactable,
      // True once the node returned a whole listing with its owner. Without that, nothing here shows that the listing changed.
      chainAnswered: ownerRead && isSignedListing(readback.data, { twoSided }),
      checks,
      ...listingResultFields(query, anchored, listing, support, standard),
      // A price range has no price. Its payee is shown only once the whole Listing is verified.
      ...((range || rfqPipeline) && { validity: anchored ? listing.validity ?? null : null, price: null, payee: (range ? verified : anchored) ? support.payee : null }),
      ...(range ? {} : { listing: transactable ? listing : undefined }),
      ...display,
      evidence: {
        directoryOrigin: directory.origin,
        directoryMode: rig ? 'rig-directory-read' : directory.evidenceMode,
        chainRpcOrigin: chain.rpcOrigin,
        chainNetwork: rig ? 'rig' : chain.network,
        chainMode: rig ? 'rig-chain-read' : chain.evidenceMode,
        ...(rig && { networkProfile: rig.stamp }),
        checkedAt: new Date(checkedAt).toISOString(),
        sdk: SDK_PROVENANCE,
        note: 'Directory results are discovery hints; transactable requires the storage-program readback, seller ownership and the SDK reader to agree.',
      },
    };
    // The RFQ reader needs direct access, but public copies and JSON must omit the proof.
    if (verifiedListing) Object.defineProperty(result, 'verifiedListing', { value: verifiedListing });
    return result;
  }
  return { verify };
}
