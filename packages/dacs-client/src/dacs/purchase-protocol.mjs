import { types } from 'node:util';
import { admitWireArtifact, assertTp1Binding, purchaseDeal } from '@kynesyslabs/dacs/wire';
import { assertPurchaseActionsAdmitted } from './action-admission.mjs';
import { signatureCommitmentAnchor } from './commit-on-signature.mjs';
import { BUYER_TALKS } from './negotiation-switch.mjs';
// One fixed-price native-DEM DACS purchase between a buyer (this plugin, with
// the user's own wallet) and a seller agent acting as phase orchestrator.
//
// Every protocol artifact is built and checked by the pinned @kynesyslabs/dacs
// SDK (Standard pin d45c0a2): Agreement derivation, signing plan and the
// buyer-owned durable exchange (advanceFixedPriceAgreementDurable), the
// finality-commitment gate (commitFixedPriceAgreement, read/resume only on the
// buyer side), SettlementEvidence verification (verifySettlementEvidence) and
// DACS-5 two-sided bundle construction/validation (buildTwoSidedBundle,
// verifyBundleCopy, bundlesDiverge). This module supplies only adapters:
// wallet signatures, the seller transport and the SR-2 substrate.
//
// Known, explicit limits of this slice (also in each status this produces):
//  - SR-2 reads use an explicit source-pinned single-node observation.
//  - DACS-2 Vet is NOT performed: each AgreementParty.vetRecordRef is an
//    unresolved placeholder at the canonical composite address, except in the
//    opt-in offline wallet profile with an operator-configured context
//    provider, whose refs the plugin binds but does not itself verify.
//  - The DACS-5 copies are built and validated with the two-sided bundle
//    primitives; the strict ST-11 finalizers (finalizeCompletedSellerBundleCore
//    and the buyer counterparts) are not used because they require DACS-2
//    composite-record closure and the V2 fulfilment handoff.
import {
  advanceFixedPriceAgreementDurable,
  attestationBundleHash,
  baseUnits,
  commitRfqAgreement,
  validateRfqAgreementBinding,
  buildTwoSidedBundle,
  bundleAddress,
  bundlesDiverge,
  canonicalize,
  canonicalSellerSettlementId,
  commitFixedPriceAgreement,
  compositeVerificationAddress,
  contentHash,
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  createInMemoryFencedSessionStore,
  deriveFixedPriceAgreement,
  ed25519Verify,
  finalityCommitmentAddress,
  finalizeFixedPriceAgreementContributions,
  fixedPriceAgreementLogicalAddress,
  fixedPriceAgreementSignedBytes,
  identityBundleHash,
  isPayeeBoundAgreementDocument,
  isCanonicalJobId,
  isSettlementEvidence,
  paymentEvidenceAddress,
  publicKeyFromRaw,
  sha256Hex,
  verifyBundleCopy,
  verifySettlementEvidence,
  ARTIFACT_SEPARATORS,
} from '@kynesyslabs/dacs';
import { DEM_RAIL, DEM_DECIMALS, verifyComponent, utf8, deliverableAccessProblem, demPriceProblem, purchaseSupport } from './listing.mjs';
import { addressForClaim, claimForAddress } from '../signatures.mjs';
import { verifyFixtureReceipt, verifyFixtureRecord } from '../seams/seller-integration-not-wired.mjs';
import { canonicalSignature } from '../signatures.mjs';
import { cutText } from '../util/text.mjs';
import { artifactRef as fixtureRef, artifactTxRef as fixtureTxRef } from './artifact-reference.mjs';

export const PROTOCOL_PROFILE = 'dacs-chatgpt-plugin/fixed-price-pay-dem/v1';
export const ORCHESTRATION = 'seller-as-phase-orchestrator-v1';
// The DEM rail is the in-code PA-1 definition. The SDK seller intake requires
// a positive session rail-registry pin, so this slice pins version 1 for that
// in-code definition; no rail or recipe registry snapshot is authenticated.
export const RAIL_REGISTRY_VERSION = 1;
export const RECIPE_REGISTRY_VERSION = 0;
export const VET_NOT_PERFORMED = 'dacs-chatgpt-plugin/vet-not-performed/v1';
export const SUPPORTED_PIPELINE = Object.freeze(['negotiate-fixed-price', 'commit-payee-bound-agreement', 'pay-dem', 'deliver-storage-program']);
export const DEM_RAIL_DEFINITION = Object.freeze({
  railVersion: DEM_RAIL.railVersion,
  railId: DEM_RAIL.railId,
  availability: 'disabled',
  railType: 'demos-native',
  asset: Object.freeze({ kind: 'native-dem', symbol: 'DEM', decimals: DEM_DECIMALS }),
  network: Object.freeze({ kind: 'demos' }),
  phaseHandler: 'pay-dem',
  parameters: Object.freeze({}),
});

// Wording layers kept apart in every status (never merged into one "done").
export const PROTOCOL_LIMITS = Object.freeze({
  substrate: 'simulated-loopback-fixture',
  vet: 'not-performed',
  railRegistry: 'in-code-pa1-dem-rail; operational pin 1; no registry snapshot authenticated',
  bundleFinalization: 'two-sided-copies-validated; strict-ST-11-finalizer-not-used',
  finality: 'rail-model-bft-final-reported-by-one-node; not-independently-established',
  humanAcceptance: 'not-recorded',
});

// SDK address of the deliverable and of the delivery evidence. The pinned SDK
// derives `dacs4:deliverable:{jobId}` in its fulfilment core and
// `dacs4:evidence:{jobId}` in its session core; neither helper is exported.
const jobAddress = (kind, jobId) => {
  if (!isCanonicalJobId(jobId)) throw new TypeError('canonical JID-1 jobId required');
  return `dacs4:${kind}:${jobId}`;
};
export const deliverableAddress = (jobId) => jobAddress('deliverable', jobId);
export const deliveryEvidenceAddress = (jobId) => jobAddress('evidence', jobId);
export const NO_RECEIPT_NOTICE = 'Paid and delivered. The report was checked on chain. The seller says it writes no delivery receipt. This is not proven.';
// Session retirement and delegated approval still require delivered or delivery-ready with no delivery
// evidence pending or held (the profile publishes no delivery evidence).
// While evidence is pending, the seller may still have to be asked again.
export const deliveryEvidenceIsFinal = (protocol) => protocol?.stage === 'delivered' || (protocol?.stage === 'delivery-ready' && !protocol.delivery?.evidenceHold);

export const DELIVERY_STAGES = Object.freeze(['delivery-ready', 'delivered']);

const noReceipt = (d, ...publications) => d?.status === 'delivery-ready' && publications.includes(d.evidencePublication)
  && !Object.hasOwn(d, 'evidenceReceipt') && !Object.hasOwn(d, 'evidenceRef');
export const noEvidenceCreate = (creates, address) => creates === undefined || (creates !== null
  && typeof creates === 'object' && !Array.isArray(creates) && !Object.hasOwn(creates, address));
export const sellerDefersReceipt = (answer, address) => noReceipt(answer?.delivery, 'deferred-to-explicit-sdk-finaliser')
  && !Object.hasOwn(answer.delivery, 'evidenceHold') && noEvidenceCreate(answer.publicSignedCreates, address);
const storageRef = (ref, address, hash) => ref?.anchor?.kind === 'storage-program'
  && ref.anchor.locator === address && ref.contentHash === hash;
const receiptMatches = (receipt, address, hash, seller) => receipt?.logicalAddress === address
  && receipt.contentHash === hash && receipt.writer === seller;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
export const sameNativeReceipt = (left, right, skip = []) => object(left) && object(right) &&
  ['receiptVersion','substrate','finalityProfile','logicalAddress','nativeAddress','contentHash','writer','nonce','state','observationDisposition']
    .filter(key => !skip.includes(key)).every(key => same(left[key], right[key])) && same(left.transactionRef, right.transactionRef) && same(left.blockRef, right.blockRef);

export function checkedReceipt(pointer, receipt, address, hash, seller) {
  if (!receiptMatches(receipt, address, hash, seller) || Object.hasOwn(pointer, 'evidenceHold')) return false;
  if (pointer.status === 'delivery-ready') return noReceipt(pointer, 'deferred-to-explicit-sdk-finaliser', 'held-readback-only');
  if (pointer.status !== 'delivered') return false;
  // retainedSellerAnswer can reconstruct just the deliverable pointer after retirement.
  if (!Object.hasOwn(pointer, 'evidencePublication')) return !Object.hasOwn(pointer, 'evidenceRef') && !Object.hasOwn(pointer, 'evidenceReceipt');
  return pointer.evidencePublication === 'native-read-back'
    && storageRef(pointer.evidenceRef, address, hash) && sameNativeReceipt(pointer.evidenceReceipt, receipt);
}

function checkedEvidence(p, { jobId, seller }) {
  const d = p.delivery, hold = d.evidenceHold, address = deliveryEvidenceAddress(jobId);
  const answer = p.sellerAnswer, pointer = answer?.delivery, hash = d.evidenceHash;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || pointer?.evidenceHash !== hash
      || pointer.logicalAddress !== deliverableAddress(jobId) || pointer.contentHash !== d.payloadHash
      || typeof d.fulfilmentId !== 'string' || !d.fulfilmentId || pointer.fulfilmentId !== d.fulfilmentId) return false;
  if (p.stage === 'delivery-ready') {
    return noReceipt(d, 'pending-readback') && hold?.status === 'pending' && hold.sellerWritesNone === true
      && hold.logicalAddress === address && sellerDefersReceipt(answer, address) && noEvidenceCreate(p.chainReadback, address);
  }
  return !Object.hasOwn(d, 'evidenceHold') && d.evidencePublication === 'native-read-back'
    && storageRef(d.evidenceRef, address, hash) && checkedReceipt(pointer, d.evidenceReceipt, address, hash, seller);
}

// Only readDemDeliveryReady creates this record after authenticating the seller's CREATE.
// Recheck the retained report against the agreed job and the transfer before relying on it again.
export function deliveryIsFinal(p) {
  if (p?.listing?.pricing?.kind !== 'negotiable') return deliveryEvidenceIsFinal(p);
  const d = p.delivery;
  if (!DELIVERY_STAGES.includes(p?.stage) || p.chainReadbackHeld || d?.status !== p.stage || !d.report) return false;
  try {
    const { terms, hash } = p.agreement, { report, anchorReceipt, payloadHash } = d;
    const settlement = canonicalSellerSettlementId({ kind: 'demos', txHash: p.transfer.txHash });
    return Boolean(settlement && report.settlementId === settlement && report.agreementHash === hash
      && report.jobId === terms.jobId && report.producer === terms.seller && anchorReceipt.writer === terms.seller
      && anchorReceipt.logicalAddress === deliverableAddress(terms.jobId) && anchorReceipt.contentHash === payloadHash
      && storageRef(d.deliverableRef, anchorReceipt.logicalAddress, payloadHash) && contentHash(report) === payloadHash && checkedEvidence(p, terms)
      && p.paymentEvidence.txHash === p.transfer.txHash && p.paymentEvidence.blockNumber === p.transfer.blockNumber);
  } catch { return false; }
}

// Fixed-price commands trust their verified stages unchanged. Negotiated purchases also carry a separate order result.
export function purchaseDelivered(operation, order) {
  const p = operation?.state?.protocol, t = operation?.terms;
  if (operation?.status !== 'settled_verified' || !DELIVERY_STAGES.includes(p?.stage)) return false;
  if (t?.protocol?.substrate !== 'source-pinned-native-rfq' && p.listing?.pricing?.kind !== 'negotiable') return true;
  if (p.listing?.pricing?.kind !== 'negotiable' || order?.ok === false || p.chainReadbackHeld || !p.delivery?.report || !deliveryIsFinal(p)) return false;
  return !p.agreement || (p.agreement.hash === t?.agreementHash && p.agreement.terms?.jobId === t?.protocol?.jobId
    && p.agreement.terms?.seller === t?.seller?.claim);
}
export function deliveredWithoutReceipt(operation) {
  const p = operation?.state?.protocol;
  return p?.listing?.pricing?.kind === 'negotiable' && p.delivery?.evidenceHold?.sellerWritesNone === true
    && purchaseDelivered(operation);
}
export const deliveryNotice = operation => deliveredWithoutReceipt(operation) ? NO_RECEIPT_NOTICE : null;
export { finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, paymentEvidenceAddress, bundleAddress };

const DID_PREFIX = 'did:demos:agent:';

export function claimPublicKeyRaw(claim) {
  if (typeof claim !== 'string' || !claim.startsWith(DID_PREFIX)) return null;
  const raw = Buffer.from(claim.slice(DID_PREFIX.length), 'hex');
  return raw.length === 32 ? new Uint8Array(raw) : null;
}

const verifyClaim = (signer, bytes, value, algorithm = 'ed25519') => verifyComponent({ signedBytes: bytes, signature: { algorithm, signer, value } });

// SDK verifier callbacks: Agreement contributions, commitment signatures,
// SettlementEvidence and bundle copies are all did:demos:agent Ed25519.
export const contributionVerifier = ({ party, algorithm, value, signedBytes }) => (verifyClaim(party, signedBytes, value, algorithm) ? 'valid' : 'invalid');
export const commitmentVerifier = ({ signer, algorithm, value, signedBytes }) => (verifyClaim(signer, signedBytes, value, algorithm) ? 'valid' : 'invalid');
export const ed25519Deps = Object.freeze({
  resolvePublicKey: async (signer) => claimPublicKeyRaw(signer),
  verify: (bytes, signature, publicKey) => {
    try {
      return ed25519Verify(bytes, signature, publicKeyFromRaw(Buffer.from(publicKey)));
    } catch {
      return false;
    }
  },
});

export const plainJson = (value) => JSON.parse(JSON.stringify(value));

export function listingPin(listing) {
  return { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
}

function needsTermsCheck(listing, mode) {
  const pipeline = Array.isArray(listing?.pipeline) ? listing.pipeline : [];
  return mode === 'rfq' || (BUYER_TALKS && (listing?.pricing?.kind === 'negotiable' ||
      (listing?.pricing?.kind === 'fixed' && pipeline.some(step => step?.kind === 'negotiate-rfq'))));
}

// Exactly the four-step pipeline this slice implements, on the DEM rail.
export function protocolSupport(listing, mode) {
  const phases = { commit: 1, payment: 2, delivery: 3 };
  if (needsTermsCheck(listing, mode)) {
    const { supported, reasons } = purchaseSupport(listing, mode);
    return { supported, reasons, phases };
  }
  const kinds = Array.isArray(listing?.pipeline) ? listing.pipeline.map((p) => p?.kind) : [];
  const reasons = [];
  if (canonicalize(kinds) !== canonicalize(SUPPORTED_PIPELINE)) reasons.push(`pipeline is not ${SUPPORTED_PIPELINE.join(' -> ')}`);
  const pay = listing?.pipeline?.[2];
  if (pay?.kind === 'pay-dem' && pay.parameters?.rail !== DEM_RAIL.railId) reasons.push('pay-dem phase is not on demos-native:DEM');
  if (listing?.offering?.deliverable?.kind !== 'storage-program') reasons.push('deliverable is not a storage-program');
  const access = deliverableAccessProblem(listing);
  if (access) reasons.push(access);
  if (listing?.pricing?.kind !== 'fixed' || listing?.pricing?.price?.currency !== 'DEM') reasons.push('pricing is not fixed DEM');
  // The seller takes no session whose payment it could not verify (listing.mjs).
  const price = demPriceProblem(listing);
  if (price) reasons.push(price);
  return { supported: reasons.length === 0, reasons, phases };
}

// DACS-2 Vet is not performed in this slice. The reference names the
// canonical composite address; nothing is anchored there.
export function vetNotPerformedRef(jobId, party) {
  return {
    anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, party) },
    contentHash: sha256Hex(canonicalize({ marker: VET_NOT_PERFORMED, jobId, party })),
  };
}

// The one Agreement derivation both sides perform independently.
export function agreementInput({ jobId, listing, buyerBundle, generatedAt }) {
  assertPurchaseActionsAdmitted();
  const support = protocolSupport(listing);
  if (needsTermsCheck(listing) && !support.supported) throw new Error(`unsupported Listing: ${support.reasons.join('; ')}`);
  const sellerBundle = listing.seller.identity;
  return {
    jobId,
    verifiedListing: { disposition: 'verified', listing, pin: listingPin(listing) },
    buyer: { identityBundle: buyerBundle, vetRecordRef: vetNotPerformedRef(jobId, buyerBundle.presentedBy) },
    seller: { identityBundle: sellerBundle, vetRecordRef: vetNotPerformedRef(jobId, sellerBundle.presentedBy) },
    selectedRail: { railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion },
    payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: support.phases.payment, payeeAddress: addressForClaim(sellerBundle.presentedBy) }],
    generatedAt,
  };
}

// Buyer: the exact Agreement plan and the two wallet messages it needs (the
// Agreement signature and the SR-2 write authorization for its anchor).
export function planAgreement({ jobId, listing, buyerBundle, generatedAt }) {
  assertPurchaseActionsAdmitted();
  return planAgreementFromInput(agreementInput({ jobId, listing, buyerBundle, generatedAt }));
}

// The same SDK derivation and signing plan from a full derive input that an
// operator-configured context provider resolved; agreement-context-consumer.mjs
// has bound it to the purchase scope. Nothing here alters SDK output.
export function planAgreementFromInput(input) {
  assertPurchaseActionsAdmitted();
  const listing = input?.verifiedListing?.listing;
  if (needsTermsCheck(listing)) throw new Error(`unsupported Listing: ${protocolSupport(listing).reasons.join('; ')}`);
  const draft = deriveFixedPriceAgreement(input);
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const logicalAddress = fixedPriceAgreementLogicalAddress(input.jobId);
  return {
    draft,
    plan,
    agreementMessage: utf8(fixedPriceAgreementSignedBytes(plan)),
    anchorAddress: logicalAddress,
    anchorMessage: null,
  };
}

// What the Agreement fixes, for display and for the payment binding.
export function agreementTerms(agreement) {
  const buyer = agreement.parties.find((p) => p.role === 'buyer');
  const seller = agreement.parties.find((p) => p.role === 'seller');
  const payout = agreement.terms.payoutBindings[0];
  if (agreement.derivedFromPattern === 'rfq') {
    const { price, rail, payoutBindings } = agreement.terms, amountOs = baseUnits(price.amount, DEM_DECIMALS);
    if (canonicalize(rail) !== canonicalize(DEM_RAIL) ||
        canonicalize(payoutBindings) !== canonicalize([{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.primaryClaim) }]) ||
        canonicalize(price) !== canonicalize({ amount: price.amount, currency: 'DEM' }) ||
        !/^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/.test(price.amount) ||
        BigInt(amountOs) < 1n || BigInt(amountOs) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid RFQ payment terms');
  }
  return {
    jobId: agreement.jobId,
    listing: { ...agreement.listingRef },
    buyer: buyer.primaryClaim,
    seller: seller.primaryClaim,
    payee: payout.payeeAddress,
    paymentPhaseIndex: payout.phaseIndex,
    rail: payout.railId,
    price: { amount: agreement.terms.price.amount, currency: agreement.terms.price.currency, amountOs: baseUnits(agreement.terms.price.amount, DEM_DECIMALS) },
    deadline: agreement.terms.deadline,
  };
}

// Price, payee, Listing pin, rail and parties must be exactly the prepared terms.
export function boundTermsMismatch(operation, agreementLike) {
  const t = operation.terms;
  const payout = agreementLike.terms?.payoutBindings ?? [];
  const parties = agreementLike.parties ?? [];
  if (agreementLike.jobId !== t.protocol.jobId) return 'job';
  if (agreementLike.listingRef?.listingId !== t.listing.listingId || agreementLike.listingRef?.version !== t.listing.version || agreementLike.listingRef?.contentHash !== t.listing.contentHash) return 'listing';
  if (payout.length !== 1 || payout[0].payeeAddress !== t.seller.payee || payout[0].railId !== t.rail) return 'payee';
  if (agreementLike.derivedFromPattern === 'rfq' || Object.hasOwn(t, 'agreementHash')) {
    if (agreementLike.derivedFromPattern !== 'rfq' || !t.agreementHash) return 'agreement';
    try {
      const terms = agreementTerms(agreementLike);
      if (canonicalize(terms.price) !== canonicalize(t.price)) return 'price';
      if (terms.deadline !== t.deadline) return 'deadline';
      if (contentHash(agreementLike) !== t.agreementHash) return 'agreement';
    } catch {
      return 'agreement';
    }
  }
  let amountOs = null;
  try {
    amountOs = agreementLike.terms.price.currency === 'DEM' ? baseUnits(agreementLike.terms.price.amount, DEM_DECIMALS) : null;
  } catch {
    amountOs = null;
  }
  if (!t.price || amountOs !== t.price.amountOs) return 'price';
  if (parties.find((x) => x.role === 'seller')?.primaryClaim !== t.seller.claim || parties.find((x) => x.role === 'buyer')?.primaryClaim !== claimForAddress(operation.terms.buyer.wallet)) return 'parties';
  return null;
}

export function commitmentSession(agreement) {
  const party = (role) => {
    const p = agreement.parties.find((entry) => entry.role === role);
    return { primaryClaim: p.primaryClaim, bundleHash: p.bundleHash, vetRecordRef: structuredClone(p.vetRecordRef) };
  };
  const seller = party('seller');
  return { jobId: agreement.jobId, listingRef: { ...agreement.listingRef }, phaseKind: 'commit-payee-bound-agreement', orchestrator: seller.primaryClaim, buyer: party('buyer'), seller };
}

// SR-2 lookups in the SDK commitment-gate envelope.
export function commitmentReader(anchors, orchestrator) {
  return {
    resolve: async (logicalAddress) => {
      let record;
      try {
        record = await anchors.read(logicalAddress);
      } catch (error) {
        return { disposition: 'indeterminate', reason: `SR-2 read failed: ${error.message}` };
      }
      if (record.status === 'absent') return { disposition: 'absent' };
      return { disposition: 'present', anchored: { record: record.artifact, nativeAddress: record.receipt.nativeAddress, anchorTxRef: fixtureTxRef(record.receipt), anchorReceipt: record.receipt } };
    },
    verifyAnchorReceipt: (anchored) => verifyFixtureReceipt({ receipt: anchored.anchorReceipt, logicalAddress: anchored.anchorReceipt.logicalAddress, hash: contentHash(anchored.record), expectedWriter: orchestrator }),
  };
}

// ---------------------------------------------------------------------------
// DACS-3 Agreement exchange (buyer side, SDK durable coordinator).
// ---------------------------------------------------------------------------

// The buyer's signatures were produced by the wallet before this call. The
// coordinator's signer and reconciliation seams return that detached
// signature only for the exact planned bytes, so the SDK never holds a live
// buyer key. A fresh in-memory fenced store per call re-drives every step from
// authenticated transport/substrate state (idempotent).
// `retainTransportIdentity(identity)` receives the coordinator's exact
// six-member proposal identity before each proposal publish or Agreement state
// read that names it; it saves the identity with the purchase, and a throw or
// rejection refuses that call, which then sends nothing.
// `proposalResultGate` verifies and saves complete proposal answers before either anchor mode; saved results are revalidated.
export async function exchangeAgreement({ plan, draft, buyerClaim, buyerBundle, agreementSignature, seller, anchorAdapter, retainTransportIdentity, proposalResultGate, commitOnSignature = false, twoSided, workerId = 'plugin-buyer' }) {
  assertPurchaseActionsAdmitted();
  if (!anchorAdapter) throw new TypeError('native Agreement anchor adapter is required');
  if (typeof retainTransportIdentity !== 'function') throw new TypeError('the Agreement exchange needs retainTransportIdentity');
  if (!['verify', 'save', 'revalidate'].every((name) => typeof proposalResultGate?.[name] === 'function')) throw new TypeError('the Agreement exchange needs a proposal result gate');
  const signature = canonicalSignature(agreementSignature);
  const planned = Buffer.from(fixedPriceAgreementSignedBytes(plan));
  // A definite seller refusal (seller-http SellerRefusedError) is a rejection;
  // anything that did not answer is indeterminate.
  const indeterminate = (error) => ({ disposition: error?.name === 'SellerRefusedError' ? 'rejected' : 'indeterminate', reason: String(error?.message ?? error).slice(0, 200) });
  const walletSignature = (bytes, { party }) => {
    if (party !== buyerClaim || !planned.equals(Buffer.from(bytes))) throw new Error('the wallet signed only the planned Agreement bytes');
    return signature;
  };
  let completeAnswer = null, stateContribution = null, renewalError = null;
  const keepRenewal = (error) => { if (error?.code === 'approval_renewal_required') { renewalError = error; throw error; } };
  const anchorRefusal = async (anchorInput) => {
    const saved = await proposalResultGate.revalidate({ anchorInput });
    if (saved.result) return null;
    const verified = await proposalResultGate.verify({ answer: completeAnswer, stateContribution, anchorInput });
    return verified.refusal ?? (await proposalResultGate.save({ result: verified.result })).refusal ?? null;
  };
  const gated = (work) => async (input, fence) => {
    const reason = await anchorRefusal(input);
    return reason === null ? work(input, fence) : { disposition: 'indeterminate', reason: cutText(reason, 200) };
  };
  const signatureAnchor = signatureCommitmentAnchor(anchorAdapter, seller, commitOnSignature, twoSided);
  const progress = await advanceFixedPriceAgreementDurable(
    { draft, buyer: { party: buyerClaim, algorithm: 'ed25519', sign: walletSignature } },
    {
      store: createInMemoryFencedSessionStore(),
      workerId,
      leaseTtlMs: 60_000,
      reconcileBuyerSignature: ({ planHash, party }) =>
        planHash === plan.planHash && party === buyerClaim ? { disposition: 'present', value: signature } : { disposition: 'rejected', reason: 'no wallet signature for this plan' },
      verifyContribution: contributionVerifier,
      transport: {
        publishProposal: async (proposal, identity) => {
          await retainTransportIdentity(identity);
          try {
            const answer = await seller.propose({ proposal, transportIdentity: identity, buyerIdentityBundle: buyerBundle });
            if (answer.disposition === 'complete') completeAnswer = answer;
            return answer.disposition === 'complete' ? { disposition: 'submitted' } : { disposition: answer.disposition === 'rejected' ? 'rejected' : 'indeterminate', reason: answer.reason ?? 'seller did not accept the proposal' };
          } catch (error) {
            keepRenewal(error);
            return indeterminate(error);
          }
        },
        reconcileProposalPublication: async (identity) => {
          await retainTransportIdentity(identity);
          try {
            const state = await seller.agreementState(identity);
            return state.proposal ? { disposition: 'present', value: state.proposal } : { disposition: 'absent', reason: 'seller holds no proposal' };
          } catch (error) {
            keepRenewal(error);
            // The wire host signs absence as 404, after checking the request.
            // Only proposal reconciliation uses it as permission to publish.
            if (error?.name === 'SellerRefusedError' && error.code === 'peer_unknown_job' && error.status === 404) {
              return { disposition: 'absent', reason: 'seller holds no proposal' };
            }
            return indeterminate(error);
          }
        },
        resolveSellerContributions: async (identity) => {
          await retainTransportIdentity(identity);
          try {
            const state = await seller.agreementState(identity);
            if (state.contribution) stateContribution = state.contribution;
            return state.contribution ? { disposition: 'present', value: [state.contribution] } : { disposition: 'absent', reason: 'seller has not contributed' };
          } catch (error) {
            keepRenewal(error);
            return indeterminate(error);
          }
        },
      },
      anchor: { ...signatureAnchor, anchorAgreement: gated(signatureAnchor.anchorAgreement), reconcileAgreementAnchor: gated(signatureAnchor.reconcileAgreementAnchor) },
    },
  );
  if (renewalError) throw renewalError;
  return progress;
}

const proposalAnswerHash = (contribution) => sha256Hex(canonicalize({ disposition: 'complete', contribution }));
async function finalizedResult({ plan, buyerSignature, result, anchorInput }) {
  const party = plan.requiredSigners.find((entry) => entry.role === 'buyer')?.party;
  let agreement;
  try {
    const buyer = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party, algorithm: 'ed25519', sign: () => canonicalSignature(buyerSignature) });
    agreement = await finalizeFixedPriceAgreementContributions(plan, [buyer, result.sellerContribution], contributionVerifier);
  } catch (error) {
    return { refusal: `the proposal result does not finalize the planned Agreement: ${cutText(String(error?.message ?? error), 160)}` };
  }
  const otherArtifact = anchorInput?.artifact !== undefined && canonicalize(anchorInput.artifact) !== canonicalize(agreement);
  if (contentHash(agreement) !== plan.agreementHash || (anchorInput && anchorInput.agreementHash !== plan.agreementHash) || otherArtifact) return { refusal: 'the finalized Agreement differs from the plan or the anchor input' };
  return { result };
}

/**
 * Verifies the complete proposal answer `answer` (exactly `{disposition, contribution}`) for the stored proposal bytes, as
 * `finalizedResult` does. Given `stateContribution` (the seller's state read, null for none yet), the answer's contribution must
 * be that one; a stored proposal sent again before the coordinator runs has no state read and passes neither it nor `anchorInput`.
 * Resolves `{result: {acceptedRequestHash, answerBodyHash, sellerContribution}}` or `{refusal}`; no wallet is asked.
 */
export async function verifyProposalResult({ plan, buyerSignature, storedProposalText, answer, stateContribution, anchorInput }) {
  const otherState = stateContribution !== undefined && canonicalize(stateContribution) !== canonicalize(answer?.contribution ?? null);
  if (typeof storedProposalText !== 'string' || !answer || typeof answer !== 'object' || Object.keys(answer).sort().join() !== 'contribution,disposition'
    || answer.disposition !== 'complete' || otherState) return { refusal: 'the proposal answer is not the seller\'s complete contribution for the stored proposal' };
  return finalizedResult({ plan, buyerSignature, anchorInput,
    result: { acceptedRequestHash: sha256Hex(storedProposalText), answerBodyHash: proposalAnswerHash(answer.contribution), sellerContribution: answer.contribution } });
}

/** Revalidates a saved result's request and answer hashes and both signatures against the plan and optional anchor input. */
export async function revalidateProposalResult({ row, storedProposalText, anchorInput }) {
  const p = row.state.protocol, result = p.proposalResult;
  if (!result) return { refusal: 'no proposal result is saved' };
  if (!p.planned?.plan || typeof storedProposalText !== 'string' || result.acceptedRequestHash !== sha256Hex(storedProposalText)
    || result.answerBodyHash !== proposalAnswerHash(result.sellerContribution)) return { refusal: 'the saved proposal result does not match the stored proposal' };
  return finalizedResult({ plan: p.planned.plan, buyerSignature: p.signatures?.agreement, result, anchorInput });
}

// ---------------------------------------------------------------------------
// DACS-3 commitment: independent buyer readback (never from the seller).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// DACS-4 evidence (buyer verification of the seller-published records).
// ---------------------------------------------------------------------------

// A fresh plain object per call: the SDK refuses frozen (read-only) context.
const demRailContext = () => ({
  railId: DEM_RAIL.railId,
  railType: 'demos-native',
  asset: 'DEM',
  assetSpec: { kind: 'native-dem' },
  network: 'demos',
  networkSpec: { kind: 'demos' },
  handler: 'pay-dem',
});

// Payment SettlementEvidence at the SB-1/PC-2 address, signed by the
// orchestrator (seller), for exactly the transaction and block the buyer
// itself observed and exactly the Agreement amount.
export async function verifyPaymentEvidence({ agreement, record, observed }) {
  const terms = agreementTerms(agreement);
  const address = paymentEvidenceAddress(agreement.jobId, terms.rail, terms.paymentPhaseIndex);
  const reasons = [];
  if (!record || record.status !== 'present') return { status: 'absent', address };
  if (verifyFixtureRecord(record, { logicalAddress: address, expectedWriter: terms.seller }) !== 'valid') reasons.push('evidence anchor receipt does not verify for the seller at the SB-1 address');
  const evidence = record.artifact;
  if (!isSettlementEvidence(evidence) || evidence.phase !== 'pay-dem' || evidence.outcome !== 'success') reasons.push('record is not pay-dem success SettlementEvidence');
  else {
    const tx = evidence.paymentTxRefs?.[0];
    if (evidence.jobId !== agreement.jobId) reasons.push('evidence names another job');
    if (evidence.paymentTxRefs.length !== 1 || tx?.kind !== 'demos') reasons.push('evidence does not name exactly one Demos transaction');
    if (tx?.txHash?.toLowerCase() !== observed.txHash.toLowerCase()) reasons.push('evidence transaction is not the buyer-observed transfer');
    if (tx?.blockNumber !== observed.blockNumber) reasons.push('evidence block differs from the buyer-observed block');
    if (evidence.paymentAmount?.amount !== terms.price.amount || evidence.paymentAmount?.currency !== 'DEM') reasons.push('evidence amount differs from the Agreement price');
    if (evidence.settlementFinality?.model !== 'bft-final') reasons.push('evidence finality model is not the pay-dem bft-final rail model');
    if (evidence.signature?.signer !== terms.seller) reasons.push('evidence is not signed by the seller (phase orchestrator)');
    const sdk = await verifySettlementEvidence(evidence, {
      orchestrator: terms.seller,
      agreement: { amount: terms.price.amount, currency: terms.price.currency },
      rail: demRailContext(),
      attestationRef: fixtureRef(address, contentHash(evidence)),
      result: { ok: true, txRefs: [{ kind: 'demos', txHash: observed.txHash, blockNumber: observed.blockNumber }] },
      paymentAddress: { railId: terms.rail, phaseIndex: terms.paymentPhaseIndex },
    }, ed25519Deps);
    if (sdk.decision !== 'pass') reasons.push(`SDK verifySettlementEvidence: ${sdk.decision} (${sdk.reasons.join('; ').slice(0, 200)})`);
  }
  if (reasons.length) return { status: 'rejected', address, reasons };
  return { status: 'verified', address, ref: fixtureRef(address, contentHash(evidence)), evidenceHash: contentHash(evidence), observedAt: evidence.observedAt, model: evidence.settlementFinality.model };
}

// Delivery: the anchored deliverable, and delivery SettlementEvidence that
// commits to its exact JCS bytes at the canonical deliverable address.
export async function verifyDelivery({ agreement, deliverable, evidenceRecord, payment }) {
  const terms = agreementTerms(agreement);
  const reasons = [];
  const dAddress = deliverableAddress(agreement.jobId);
  const eAddress = deliveryEvidenceAddress(agreement.jobId);
  if (!deliverable || deliverable.status !== 'present' || !evidenceRecord || evidenceRecord.status !== 'present') return { status: 'absent' };
  if (verifyFixtureRecord(deliverable, { logicalAddress: dAddress, expectedWriter: terms.seller }) !== 'valid') reasons.push('deliverable anchor receipt does not verify for the seller');
  if (verifyFixtureRecord(evidenceRecord, { logicalAddress: eAddress, expectedWriter: terms.seller }) !== 'valid') reasons.push('delivery evidence anchor receipt does not verify for the seller');
  const evidence = evidenceRecord.artifact;
  const payloadHash = sha256Hex(canonicalize(deliverable.artifact));
  if (!isSettlementEvidence(evidence) || evidence.phase !== 'deliver-storage-program' || evidence.outcome !== 'success') reasons.push('record is not deliver-storage-program success evidence');
  else {
    if (evidence.jobId !== agreement.jobId) reasons.push('delivery evidence names another job');
    if (evidence.deliverableContentHash !== payloadHash) reasons.push('delivery evidence does not commit to the anchored deliverable bytes');
    if (evidence.deliverableAnchor?.locator !== dAddress) reasons.push('delivery evidence points at another deliverable address');
    if (deliverable.artifact?.jobId !== agreement.jobId || deliverable.artifact?.agreementHash !== contentHash(agreement)) reasons.push('deliverable is not bound to this Agreement');
    if (agreement.derivedFromPattern === 'rfq') {
      const report = deliverable.artifact;
      const observed = payment?.observed;
      const settlementId = observed && canonicalSellerSettlementId({ kind: 'demos', txHash: observed.txHash });
      if (!settlementId || report?.settlementId !== settlementId || canonicalize(report.listing ?? null) !== canonicalize(terms.listing) ||
          (await verifyPaymentEvidence({ agreement, record: payment.record, observed })).status !== 'verified') {
        reasons.push('delivery report does not match the verified payment and Listing');
      }
    }
    const sdk = await verifySettlementEvidence(evidence, {
      orchestrator: terms.seller,
      agreement: { amount: terms.price.amount, currency: terms.price.currency },
      attestationRef: fixtureRef(eAddress, contentHash(evidence)),
      result: { ok: true },
      expectedAnchorLocator: dAddress,
    }, ed25519Deps);
    if (sdk.decision !== 'pass') reasons.push(`SDK verifySettlementEvidence: ${sdk.decision} (${sdk.reasons.join('; ').slice(0, 200)})`);
  }
  if (reasons.length) return { status: 'rejected', reasons };
  return { status: 'verified', deliverableRef: fixtureRef(dAddress, contentHash(deliverable.artifact)), evidenceRef: fixtureRef(eAddress, contentHash(evidence)), payloadHash, deliveredAt: evidence.observedAt, report: deliverable.artifact };
}

// Read back an existing commitment under the same lock as the local deal.
// The host must enforce its admission deadline on both the record and receipt reads.
export async function readRfqCommitment(host, jobId, agreementHash, purpose) {
  if (arguments.length !== 4 || !['commit', 'pay', 'deliver'].includes(purpose)) return { ok: false, code: 'invalid' };
  const hooks = ['withJob', 'read', 'authorized', 'clock', 'resolve', 'swap', 'readCommitment', 'readCommitmentReceipt'];
  if (!host?.binding || hooks.some(name => typeof host[name] !== 'function')) return { ok: false, code: 'runtime' };
  let job;
  const accepts = row => row.role === 'buyer' && row.authority?.verifiedListing?.listing?.pricing?.kind === 'negotiable';
  const gate = {
    authorized: host.authorized.bind(host), clock: host.clock.bind(host), resolve: host.resolve.bind(host),
    swap: host.swap.bind(host), talkAllowed: typeof host.talkAllowed === 'function' ? host.talkAllowed.bind(host) : undefined,
    async read(id) {
      job = await host.read(id);
      if (!job || !accepts(job)) return;
      return { ...job, readingRequest: job.commitmentRequestedAt };
    },
  };
  gate.withJob = (id, run) => host.withJob(id, async () => {
    const result = await run();
    if (job && !accepts(job)) return { ok: false, code: 'invalid' };
    if (!result.ok) return result;
    const { agreement, rfqSession, output, contextDelta, phaseSummary } = result.value;
    if (!rfqSession) return { ok: false, code: 'invalid' };
    const phase = { agreementHash, turnCount: rfqSession.turnCount };
    const summary = { index: 0, kind: 'negotiate-rfq', outcome: 'ok' };
    if (canonicalize(output) !== canonicalize(phase) || canonicalize(contextDelta) !== canonicalize({ 'negotiate-rfq': phase }) ||
        canonicalize(phaseSummary) !== canonicalize([summary])) return { ok: false, code: 'agreement' };
    try {
      const terms = agreementTerms(agreement);
      const session = commitmentSession(agreement);
      const snapshot = job;
      const commitment = await resumeRfq(host, snapshot, session, agreement, rfqSession);
      if (!commitment) return { ok: false, code: 'commitment' };
      const current = await run();
      if (!current.ok) return current;
      if (job.role !== snapshot.role || job.operationId !== snapshot.operationId ||
          job.lifecycle.revision !== snapshot.lifecycle.revision || job.talk.revision !== snapshot.talk.revision ||
          canonicalize(job.commitment ?? null) !== canonicalize(snapshot.commitment ?? null) ||
          canonicalize(current.value.agreement) !== canonicalize(agreement)) return { ok: false, code: 'changed' };
      return { ok: true, value: { terms, session, commitment, output: phase, contextDelta: { ...phase }, phaseSummary: summary } };
    } catch (cause) {
      return Object.defineProperty({ ok: false, code: 'commitment' }, 'cause', { value: cause });
    }
  });
  return purchaseDeal(gate, jobId, agreementHash, purpose);
}

async function resumeRfq(host, job, session, agreement, rfqSession) {
  const { binding, readCommitmentReceipt } = host;
  await assertTp1Binding(binding, binding.local);
  const chainIdentity = binding.profile.chainIdentity;
  if (types.isProxy(readCommitmentReceipt) || Object.getOwnPropertyDescriptor(readCommitmentReceipt, 'chainIdentity')?.value !== chainIdentity ||
      (job.commitment && job.commitment.chain !== chainIdentity)) return;
  const { verifiedListing } = job.authority;
  const { listing, pin } = verifiedListing;
  if (!verifyComponent({ signedBytes: Buffer.from('dacs-listing:v1:' + pin.contentHash), signature: listing.signature })) return;
  const read = structuredClone(admitWireArtifact(await host.readCommitment(finalityCommitmentAddress(job.jobId))));
  const { record, nativeAddress, anchorTxRef, anchorReceipt } = read;
  const anchored = { record, nativeAddress, anchorTxRef, anchorReceipt };
  if (job.commitment) {
    const saved = job.commitment.anchorReceipt;
    if (!saved || saved.contentHash !== anchorReceipt.contentHash || saved.nativeAddress !== nativeAddress ||
        canonicalize(saved.transactionRef) !== canonicalize(anchorReceipt.transactionRef) ||
        canonicalize(saved.blockRef) !== canonicalize(anchorReceipt.blockRef)) return;
  }
  if (record.createdAt < agreement.generatedAt || anchorReceipt.substrate !== 'demos' || anchorReceipt.writer !== session.orchestrator ||
      anchorReceipt.transactionRef.kind !== 'demos-storage-program' || anchorTxRef.kind !== 'storage-program' ||
      anchorTxRef.address !== nativeAddress || anchorTxRef.writeTxHash !== anchorReceipt.transactionRef.value) return;
  const refuse = () => { throw new Error('Commitment read only'); };
  const finalized = await commitRfqAgreement({
    agreement, verifiedListing, session, rfqSession, createdAt: record.createdAt,
    commitmentSigner: { algorithm: 'ed25519', signer: session.orchestrator, sign: refuse },
  }, {
    resolve: async () => ({ disposition: 'present', anchored }),
    verifyAnchorReceipt: value => readCommitmentReceipt(value, { chainIdentity, substrate: 'demos' }),
    submit: refuse,
  }, commitmentVerifier);
  if (!finalized.resumed || finalized.committedAt > agreement.terms.deadline) return;
  const expected = Object.hasOwn(read, 'resumed') && typeof read.resumed === 'boolean' ? { ...finalized, resumed: read.resumed } : anchored;
  if (canonicalize(expected) !== canonicalize(read)) return;
  validateRfqAgreementBinding({ agreement, verifiedListing, committedAt: finalized.committedAt });
  return finalized;
}

// ---------------------------------------------------------------------------
// DACS-5 completed two-sided bundle.
// ---------------------------------------------------------------------------

// The session facts both parties derive independently from their own
// verified records; the seller proposes only `finalisedAt`.
export function bundleSession({ agreement, agreementRef, commitmentRef, payment, delivery, observed, finalisedAt }) {
  if (agreement.derivedFromPattern === 'rfq') throw new Error('RFQ has no portable Agreement reference');
  const terms = agreementTerms(agreement);
  const party = (role) => agreement.parties.find((p) => p.role === role);
  const buyer = party('buyer');
  const seller = party('seller');
  return {
    jobId: agreement.jobId,
    outcome: 'completed',
    listingRef: { ...agreement.listingRef },
    agreementRef: structuredClone(agreementRef),
    phaseSummary: [
      { index: 0, kind: 'negotiate-fixed-price', outcome: 'ok' },
      { index: 1, kind: 'commit-payee-bound-agreement', outcome: 'ok', attestationRef: structuredClone(commitmentRef) },
      { index: terms.paymentPhaseIndex, kind: 'pay-dem', outcome: 'ok', txRefs: [{ kind: 'demos', txHash: observed.txHash, blockNumber: observed.blockNumber }], attestationRef: structuredClone(payment) },
      { index: 3, kind: 'deliver-storage-program', outcome: 'ok', attestationRef: structuredClone(delivery) },
    ],
    vetRecords: [structuredClone(buyer.vetRecordRef), structuredClone(seller.vetRecordRef)],
    settlementEvidence: [structuredClone(payment), structuredClone(delivery)],
    recipeRegistryVersion: RECIPE_REGISTRY_VERSION,
    railRegistryVersion: RAIL_REGISTRY_VERSION,
    finalisedAt,
    buyer: { primaryClaim: buyer.primaryClaim, bundleHash: buyer.bundleHash },
    seller: { primaryClaim: seller.primaryClaim, bundleHash: seller.bundleHash },
  };
}

// The exact bytes the SDK bundle builder signs for each party, with the
// unsigned copies (signatures stripped) the parties anchor.
export async function bundleSigningPlan(session) {
  assertPurchaseActionsAdmitted();
  let payload = null;
  const capture = (bytes) => {
    payload ??= Buffer.from(bytes);
    if (!payload.equals(Buffer.from(bytes))) throw new Error('bundle copies sign different bytes');
    return new Uint8Array(64);
  };
  const copies = await buildTwoSidedBundle({ ...session, buyer: { ...session.buyer, signer: capture }, seller: { ...session.seller, signer: capture } });
  const hash = attestationBundleHash(copies.buyerCopy);
  if (attestationBundleHash(copies.sellerCopy) !== hash) throw new Error('bundle copies have different signed scopes');
  const message = utf8(payload);
  if (!Buffer.from(message, 'utf8').equals(payload)) throw new Error('bundle signing bytes are not a wallet-signable UTF-8 message');
  return { bundleHash: hash, message, payload };
}

// Both copies carrying both detached signatures, checked by the SDK copy
// validator (signer set, address role) and the divergence predicate.
export async function assembleBundleCopies(session, signatures) {
  assertPurchaseActionsAdmitted();
  const detached = (value) => () => new Uint8Array(Buffer.from(canonicalSignature(value), 'base64url'));
  const copies = await buildTwoSidedBundle({
    ...session,
    buyer: { ...session.buyer, signer: detached(signatures.buyer) },
    seller: { ...session.seller, signer: detached(signatures.seller) },
  });
  const buyerCheck = await verifyBundleCopy(copies.buyerCopy, 'buyer', ed25519Deps);
  const sellerCheck = await verifyBundleCopy(copies.sellerCopy, 'seller', ed25519Deps);
  const problems = [];
  if (!buyerCheck.valid || !buyerCheck.fullySigned) problems.push(`buyer copy: ${buyerCheck.valid ? 'not fully signed' : buyerCheck.reason}`);
  if (!sellerCheck.valid || !sellerCheck.fullySigned) problems.push(`seller copy: ${sellerCheck.valid ? 'not fully signed' : sellerCheck.reason}`);
  if (bundlesDiverge(copies.buyerCopy, copies.sellerCopy)) problems.push('copies diverge');
  return { copies, problems };
}

// A counterparty copy read back from its role address: anchored by that
// role, SDK-valid for that role, the same signed scope, and not divergent.
export async function verifyAnchoredCopy({ record, role, jobId, writer, expectedHash, ownCopy }) {
  const address = bundleAddress(jobId, role);
  const reasons = [];
  if (!record || record.status !== 'present') return { status: 'absent', address };
  if (verifyFixtureRecord(record, { logicalAddress: address, expectedWriter: writer }) !== 'valid') reasons.push(`${role} copy anchor receipt does not verify for the ${role}`);
  const copy = record.artifact;
  const check = await verifyBundleCopy(copy, role, ed25519Deps);
  if (!check.valid || !check.fullySigned) reasons.push(`${role} copy is not a fully signed valid copy: ${check.valid ? 'missing signature' : check.reason}`);
  if (attestationBundleHash(copy) !== expectedHash) reasons.push(`${role} copy signs a different bundle`);
  if (ownCopy && bundlesDiverge(ownCopy, copy)) reasons.push('copies diverge');
  if (reasons.length) return { status: 'rejected', address, reasons };
  return { status: 'verified', address, ref: fixtureRef(address, contentHash(copy)), bundleHash: expectedHash };
}

// Small structural guards reused by callers.
export function isProtocolAgreement(value) {
  return isPayeeBoundAgreementDocument(value);
}

export function partyBundleHash(bundle) {
  return identityBundleHash(bundle);
}

export { ARTIFACT_SEPARATORS };

// Save the due time with the goods, so restarting the buyer leaves the same wait in force.
export function pendingDeliveryPatch(pending, now, differs = false) {
  const retryMs = Math.min(60_000, (pending.retryMs ?? 2500) * 2);
  return { stage: 'delivered-evidence-pending', deliveredPending: { ...pending, retryMs, retryAt: now + retryMs,
    evidenceDiffers: differs || pending.evidenceDiffers === true } };
}
