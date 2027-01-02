// A present result binds the party inputs to a fixed plan or local final. Record signatures,
// requirement provenance, receipts and delivery readiness belong to admission.
// The capability is built in one Vet mode and keeps it: the default counterparty
// mode (the buyer verifies the seller's record; a seller presentation of the
// Listing bundle is accepted) or the TP-1 G3 orchestrator mode "W" (the seller
// verifies both records; only the exact Listing seller bundle is accepted).
import { canonicalize, compositeVerificationAddress, contentHash, deriveFixedPriceAgreement, isAttestationRef, isPayeeBoundAgreementDocument, requireCanonicalJobId, sameCanonicalClaimIdentity, sellerFulfilmentVetModeOf } from '@kynesyslabs/dacs';
import { deriveProposedRfqAgreement } from '@kynesyslabs/dacs/negotiate';
import { isDemDeliveryContextAuthority } from '@kynesyslabs/dacs-client';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { DEM_RAIL } from './listing.mjs';
import { addressForClaim } from './demos-claims.mjs';
import { isTp1AuthorityToken } from '@kynesyslabs/dacs-client/node-wallet';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { admitKitCapabilityAuthority } from './capability-authority.mjs';
import { agreementInput, listingPin } from './purchase-protocol.mjs';
import { isOrchestratorVetMode, sellerBundleProblem, sellerRecordVerifier } from './session-admission.mjs';
import { cutText } from '../util/text.mjs';
import { resolveWithDeadline, boundedResolutionValue } from '../util/bounded-resolution.mjs';

/** Fixed context limits; providers must also cap wire bytes before decoding. */
export const DEM_DELIVERY_CONTEXT_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 64 * 1024, maxValues: 4096, maxDepth: 32, maxListEntries: 256, maxVetRequirements: 64 });
export const DEM_DELIVERY_CONTEXT_SOURCE = 'dacs-chatgpt-plugin/dem-delivery-context/v1';
const capabilities = new WeakMap();
const HELD = ['absent', 'rejected', 'indeterminate'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const snapshot = value => JSON.parse(canonicalize(value));
const held = (disposition, reason) => ({ disposition: HELD.includes(disposition) ? disposition : 'indeterminate', reason: cutText(reason, 240) });

/** Whether a value is a canonical `TEST-` or `TP1-` label string (the client's predicate). A label names an authority and grants none. */
export { isDemDeliveryContextAuthority };

const HOST_CALLBACKS = ['recoverBuyer', 'resumableBuyer', 'bindRetainedScope'];
const refuseConfiguration = () => { throw new TypeError('DEM delivery context requires explicit TEST authority or bound TP-1 token and buyer/seller resolvers'); };

/** Register buyer/seller resolvers and optional lifecycle callbacks in one Vet mode
 * (`vetMode`, default counterparty); throws on invalid configuration or an unsupported mode.
 * `authority` is a `TEST-` label or a TP-1 token admitted for `binding`, the composition's own binding; the capability keeps
 * the label. A token throws kit_operation_guard_off, profile_not_admitted (hold held) or authority_unbound (another binding), as a `TP1-` string does.
 * `recoverBuyer`, `resumableBuyer` and `bindRetainedScope` are the callbacks the seller host
 * needs (see `demDeliveryContextHost`); each must be a function when given. `withheldVet` and `resumeWithheldVet`
 * (the provider's members of the same names) let the host keep and explicitly resume a withheld Vet CREATE; a
 * capability built without them gets no Vet resume, and the host ends a failed start as before. */
export function createDemDeliveryContext({ authority, binding, vetMode, resolveBuyer, resolveSeller, release = null, usage = null, recoverBuyer = null, resumableBuyer = null, bindRetainedScope = null, withheldVet = null, resumeWithheldVet = null }) {
  if (isTp1AuthorityToken(authority)) assertKitOperationAdmitted('createDemDeliveryContext');
  const hostCallbacks = { recoverBuyer, resumableBuyer, bindRetainedScope, withheldVet, resumeWithheldVet };
  if (typeof resolveBuyer !== 'function' || typeof resolveSeller !== 'function' || (release !== null && typeof release !== 'function') || (usage !== null && typeof usage !== 'function')
    || Object.values(hostCallbacks).some(callback => callback !== null && typeof callback !== 'function')) {
    refuseConfiguration();
  }
  const label = admitKitCapabilityAuthority(authority, { binding, refuse: refuseConfiguration });
  const mode = sellerFulfilmentVetModeOf(vetMode);
  if (mode === null) throw new TypeError('DEM delivery context vetMode is not a supported fulfilment Vet mode');
  const capability = Object.freeze({ source: DEM_DELIVERY_CONTEXT_SOURCE, authority: label });
  capabilities.set(capability, { authority: label, vetMode: mode, resolveBuyer, resolveSeller, release, usage, ...hostCallbacks });
  return capability;
}

// A host call carries the attempt's write check and cancellation signal; a missing check must never default to "writable".
const hostCall = callback => async (input, options) => {
  if (!object(input) || typeof options?.writable !== 'function' || !(options.signal instanceof AbortSignal)) throw new TypeError('a host context call needs its input and a writable check and abort signal');
  return callback(input, options);
};

/**
 * The calls the seller host makes on a registered capability: `resolveBuyer`, `recoverBuyer` and `resumableBuyer`
 * (each takes `(input, { writable, signal })`, hands both objects to the provider's callback unchanged and rejects
 * with a TypeError when the options are missing) and `bindRetainedScope(reader)`, which returns the provider's pinned
 * `{ sellerBundlePresentedBy }`. A capability built with the Vet resume members also exposes `resumeWithheldVet`, a host call
 * like the three above whose options (`admitResume` included) reach the provider unchanged, and `withheldVet({ jobId })`, which runs
 * outside an attempt, rejects with a TypeError without a job id and resolves true only when the provider answers true.
 * Throws a TypeError for a copied descriptor or a capability built without the recovery callbacks.
 */
export function demDeliveryContextHost(capability) {
  const configured = capabilities.get(capability);
  if (!configured || HOST_CALLBACKS.some(key => typeof configured[key] !== 'function')) throw new TypeError('the seller host requires a constructed capability with the recovery and binding callbacks');
  const vetResume = configured.resumeWithheldVet === null ? {} : { resumeWithheldVet: hostCall(configured.resumeWithheldVet) };
  const vetWithheld = configured.withheldVet === null ? {} : { withheldVet: async (input) => {
    if (!object(input) || typeof input.jobId !== 'string') throw new TypeError('a withheld Vet read needs a job id');
    return (await configured.withheldVet({ jobId: input.jobId })) === true;
  } };
  return Object.freeze({
    resolveBuyer: hostCall(configured.resolveBuyer),
    recoverBuyer: hostCall(configured.recoverBuyer),
    resumableBuyer: hostCall(configured.resumableBuyer),
    bindRetainedScope(reader) {
      const bound = configured.bindRetainedScope(reader);
      if (typeof bound?.sellerBundlePresentedBy !== 'string' || bound.sellerBundlePresentedBy === '') throw new TypeError('the provider named no seller presenter');
      return Object.freeze({ sellerBundlePresentedBy: bound.sellerBundlePresentedBy });
    },
    ...vetResume,
    ...vetWithheld,
  });
}

/** Admit a registered capability or explicit absence; throws for a copied descriptor. */
export function demDeliveryContextConfig(value) {
  if (value == null) return null;
  if (!capabilities.has(value)) throw new TypeError('demDeliveryContext requires a constructed application capability');
  return value;
}
const capabilityFor = value => capabilities.get(demDeliveryContextConfig(value));

/** The Vet mode a registered capability was built in; throws for an absent or copied descriptor. */
export function demDeliveryContextVetMode(capability) {
  const configured = capabilityFor(capability);
  if (!configured) throw new TypeError('demDeliveryContext requires a constructed application capability');
  return configured.vetMode;
}

/** Return synchronous usage or null; rejected/async usage is reported as an error. */
export function demDeliveryContextUsage(capability) {
  try {
    const value = capabilityFor(capability)?.usage?.() ?? null;
    if (typeof value?.then !== 'function') return value;
    Promise.resolve(value).catch(() => {});
  } catch { /* report callback/configuration failure */ }
  return { status: 'error' };
}

/** Best-effort eviction: generatedAt retains the saved plan; null ends the job.
 * Throws for a noncanonical job. Eviction cannot change purchase authority. */
export function releaseDemDeliveryContext(capability, { jobId, generatedAt = null }) {
  requireCanonicalJobId(jobId);
  try { Promise.resolve(capabilityFor(capability)?.release?.({ jobId, generatedAt })).catch(() => {}); } catch { /* eviction only */ }
}

function failureText(error) {
  try { return String(error?.message ?? error); } catch { return 'unreadable provider failure'; }
}

const hasResolver = deal => typeof deal?.boundAgreementHashOf === 'function' && typeof deal.resolve === 'function';

async function retainedResult(jobId, privateDeal) {
  const hash = await privateDeal.boundAgreementHashOf(jobId);
  if (hash === null) return null;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('Check the saved job.');
  const result = await privateDeal.resolve(jobId, hash);
  if (result?.ok !== true || !result.value) throw new Error('Check the saved job.');
  return result.value.agreementHash === hash ? structuredClone(result.value) : null;
}

// An uncertain read throws. Only a confirmed absence or mismatch returns null.
export async function resolveRetainedFinal(input, privateDeal) {
  const { jobId } = input;
  const result = await resolveWithDeadline(() => retainedResult(jobId, privateDeal), DEM_DELIVERY_CONTEXT_LIMITS);
  if (!result) return null;
  const { agreement, agreementHash: hash, rfqSession: session } = result;
  if (!isPayeeBoundAgreementDocument(agreement) || agreement.jobId !== jobId || contentHash(agreement) !== hash) return null;
  const { signatures, ...draft } = agreement;
  if (signatures.length !== 2 || signatures[0].party !== input.buyer.identityBundle.presentedBy
    || signatures[1].party !== input.seller.identityBundle.presentedBy) return null;
  try {
    const derived = deriveProposedRfqAgreement({ ...input, session, generatedAt: draft.generatedAt });
    return canonicalize(derived) === canonicalize(draft) ? agreement : null;
  } catch { return null; }
}

function unpricedInput({ jobId, listing, buyerBundle }) {
  const verifiedListing = { disposition: 'verified', listing, pin: listingPin(listing) };
  if (classifyPurchase(verifiedListing).kind !== 'rfq') return null;
  const identityBundle = listing.seller.identity;
  return { jobId, verifiedListing, buyer: { identityBundle: buyerBundle }, seller: { identityBundle }, selectedRail: DEM_RAIL,
    payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(identityBundle.presentedBy) }] };
}

function reconstruct(input, expected, vetMode, rfq) {
  const buyerClaim = expected.buyer.identityBundle.presentedBy, sellerClaim = expected.seller.identityBundle.presentedBy;
  const roles = [['buyer', buyerClaim, sellerClaim], ['seller', sellerClaim, sellerRecordVerifier(vetMode, sellerClaim, buyerClaim)]];
  for (const [role, party, verifier] of roles) {
    const ref = input[role]?.vetRecordRef;
    if (!isAttestationRef(ref)) return `${role} Vet ref is not an exact signed record ref`;
    if (ref.anchor.kind !== 'storage-program' || ref.anchor.locator !== compositeVerificationAddress(expected.jobId, party)) {
      return `${role} Vet ref is not at the canonical composite address`;
    }
    if (typeof ref.signer !== 'string' || !sameCanonicalClaimIdentity(ref.signer, verifier)) {
      return isOrchestratorVetMode(vetMode) && role === 'seller' ? 'seller Vet ref is not signed by the seller as orchestrator verifier' : `${role} Vet ref is not signed by its counterparty verifier`;
    }
    expected[role].vetRecordRef = ref;
  }
  const sellerProblem = sellerBundleProblem(input.seller?.identityBundle, expected.seller.identityBundle, vetMode);
  if (sellerProblem) return `seller identity differs: ${sellerProblem}`;
  expected.seller.identityBundle = input.seller.identityBundle;
  if (canonicalize(input) !== canonicalize(expected)) return 'input differs from the captured purchase';
  if (!rfq) deriveFixedPriceAgreement(expected);
  return null;
}

/** Resolve bound, derivable seller input under read limits, or a held cause.
 * Throws for an invalid job or copied capability before invoking callbacks. */
export async function resolveDemDeliverySellerContext(capability, { jobId, listing, buyerBundle, generatedAt, privateDeal }) {
  requireCanonicalJobId(jobId);
  const configured = capabilityFor(capability);
  if (!configured) return held('indeterminate', 'DEM delivery context capability is absent');
  const rfq = listing?.pricing?.kind === 'negotiable';
  try {
    if (rfq && (generatedAt !== undefined || !hasResolver(privateDeal))) return held('rejected', 'This talk is unavailable.');
    const time = rfq ? {} : { generatedAt };
    const local = snapshot({ jobId, listing, buyerBundle, ...time });
    const expected = rfq ? unpricedInput(local) : agreementInput(local);
    if (!expected) return held('rejected', 'This talk is unavailable.');
    const request = snapshot({ jobId, listingPin: listingPin(local.listing), buyerIdentityBundle: local.buyerBundle, ...time });
    const reply = await resolveWithDeadline(options => configured.resolveSeller(request, options), DEM_DELIVERY_CONTEXT_LIMITS);
    const answer = boundedResolutionValue(reply, DEM_DELIVERY_CONTEXT_LIMITS);
    const malformed = 'DEM delivery seller context is malformed';
    if (rfq && answer?.disposition !== 'present') return held(answer?.disposition, 'Check the saved job.');
    if (object(answer) && HELD.includes(answer.disposition)) {
      return held(answer.disposition, typeof answer.reason === 'string' ? answer.reason : malformed);
    }
    if (!object(answer) || answer.disposition !== 'present') {
      return held('indeterminate', typeof answer?.reason === 'string' ? answer.reason : malformed);
    }
    if (!object(answer.value) || !object(answer.value.input) || !Array.isArray(answer.value.vetRequirements)) return held('indeterminate', malformed);
    if (answer.value.vetRequirements.length > DEM_DELIVERY_CONTEXT_LIMITS.maxVetRequirements) return held('indeterminate', 'DEM delivery context exceeds Vet requirement limit');
    const input = snapshot(answer.value.input);
    const problem = reconstruct(input, expected, configured.vetMode, rfq);
    if (rfq && (problem || !await resolveRetainedFinal(expected, privateDeal))) return held('rejected', 'Check the saved job.');
    if (problem) return held('rejected', `DEM_DELIVERY_CONTEXT_INPUT_MISMATCH: ${problem}`);
    return { disposition: 'present', input: snapshot(expected), vetRequirements: snapshot(answer.value.vetRequirements), authority: configured.authority, vetMode: configured.vetMode };
  } catch (error) { return held('indeterminate', rfq ? 'Check the saved job.' : `DEM delivery seller context failed: ${failureText(error)}`); }
}
