import { canonicalize, contentHash, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { isDevnetPurchasedReport, DEVNET_PURCHASED_REPORT_KIND } from '../../devnet-demo/deliverable.mjs';
import { isHex64 } from '../seller-saved-request.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../wallet-transactions.mjs';
import { agreementTerms } from '../purchase-protocol.mjs';

const refuse = (code, extra) => ({ ok: false, code, ...(extra ?? {}) });
const success = value => ({ ok: true, value });
const isFn = values => values.every(value => typeof value === 'function');
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };

const FORBIDDEN_TALK_KEYS = new Set([
  'rfqSession', 'standingProposal', 'channelId', 'lastMessageHash', 'lastSequence',
  'turnCount', 'turns', 'offers', 'counters', 'messages', 'transcript',
  'lowestPrice', 'aimPrice', 'answerMode', 'bandCenter', 'minPct', 'maxPct',
  'agreed', 'signatures', 'derivedFromPattern', 'signatureSlots',
  'agreementApproval', 'completeBox', 'talkKey', 'openingSecret', 'entrySecret',
  'settingsRevision',
]);
const FORBIDDEN_PRICE_KEYS = new Set([
  'price', 'amount', 'amountOs', 'paymentAmount', 'purchaseAmount', 'pricing', 'band', 'priceDem',
]);
const REPORT_TEXT_MAX_BYTES = MAX_STORAGE_ARTIFACT_BYTES;

function collectSecretValues(agreement, rfqSession) {
  const secrets = [];
  if (typeof rfqSession?.channelId === 'string' && rfqSession.channelId.length >= 16) {
    secrets.push(['talk_value_in_public_record', rfqSession.channelId]);
  }
  if (typeof rfqSession?.lastMessageHash === 'string' && rfqSession.lastMessageHash.length >= 16) {
    secrets.push(['talk_value_in_public_record', rfqSession.lastMessageHash]);
  }
  if (Array.isArray(agreement?.signatures)) {
    for (const sig of agreement.signatures) {
      if (typeof sig?.value === 'string' && sig.value.length >= 16) {
        secrets.push(['agreement_signature_in_public_record', sig.value]);
      }
    }
  }
  return secrets;
}

/**
 * Checks that a record intended for publication (Deliverable report, delivery
 * SettlementEvidence, deliveryBinding or public response) contains no talk data,
 * no Agreement signatures, and (except for deliveryBinding, whose existing
 * anchor/approval contract carries purchaseAmount) no price fields.
 * Returns null when clean, or a fixed refusal code string.
 */
export function publicDeliveryProblem(record, { kind = 'report', rfqSession = null, agreement = null } = {}) {
  const forbidPrice = kind !== 'binding';
  const secrets = collectSecretValues(agreement, rfqSession);
  const seen = new WeakSet();
  function walk(value) {
    if (typeof value === 'string') {
      for (const [code, secret] of secrets) {
        if (value.includes(secret)) return code;
      }
      return null;
    }
    if (value === null || typeof value !== 'object') return null;
    if (seen.has(value)) return 'cyclic_public_record';
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = walk(item);
        if (hit) return hit;
      }
      return null;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_TALK_KEYS.has(key)) return 'talk_field_in_public_record';
      if (forbidPrice && FORBIDDEN_PRICE_KEYS.has(key)) return 'price_field_in_public_record';
      const hit = walk(entry);
      if (hit) return hit;
    }
    return null;
  }
  return walk(record);
}

/**
 * Private Agreement resolver matching the contract consumed by
 * seller-planned-agreement.mjs and dem-delivery-context-consumer.mjs.
 * Returns { boundAgreementHashOf, resolve } backed by the seller's retained
 * range record and local final resolver. Missing ports refuse and never grant.
 */
export function createPrivateDeal({ boundAgreementHashOf, resolveAgreement } = {}) {
  if (!isFn([boundAgreementHashOf, resolveAgreement])) {
    return Object.freeze({
      ok: false,
      code: 'runtime',
      boundAgreementHashOf: () => null,
      resolve: async () => refuse('runtime'),
    });
  }
  async function resolve(jobId, agreementHash) {
    if (!isCanonicalJobId(jobId) || !isHex64(agreementHash)) return refuse('invalid');
    let bound;
    try { bound = await boundAgreementHashOf(jobId); } catch { return refuse('store'); }
    if (bound === null || bound === undefined) return refuse('missing');
    if (bound !== agreementHash) return refuse('changed');
    let found;
    try { found = await resolveAgreement(jobId, agreementHash); } catch { return refuse('missing'); }
    if (found?.ok !== true || !found.value) return refuse(found?.code ?? 'missing');
    const { agreement, agreementHash: savedHash, rfqSession, closedAt } = found.value;
    if (!validTime(closedAt)) return refuse('missing');
    if (!agreement || typeof agreement !== 'object' || agreement.derivedFromPattern !== 'rfq'
        || agreement.jobId !== jobId || savedHash !== agreementHash) {
      return refuse('agreement');
    }
    let computed;
    try { computed = contentHash({ ...agreement }); agreementTerms(agreement); }
    catch { return refuse('agreement'); }
    if (computed !== agreementHash) return refuse('agreement');
    if (!rfqSession || typeof rfqSession !== 'object' || rfqSession.status !== 'accepted') {
      return refuse('agreement');
    }
    return success({
      agreement: structuredClone(agreement),
      agreementHash,
      rfqSession: structuredClone(rfqSession),
    });
  }
  return Object.freeze({
    boundAgreementHashOf: jobId => boundAgreementHashOf(jobId),
    resolve,
  });
}

/**
 * Builds one public Deliverable report strictly from the saved signed Agreement
 * (never taking price, deadline, payee or rail from the Listing) and verifies
 * that neither the talk nor the price appears in the report.
 */
export function buildTalkDeliverableReport({
  agreement, listingPin, listingTitle, settlementId, producer, produce, rfqSession = null,
}) {
  if (!isCanonicalJobId(agreement?.jobId) || agreement.derivedFromPattern !== 'rfq') return refuse('agreement');
  if (!isFn([produce]) || typeof producer !== 'string' || typeof settlementId !== 'string' || !settlementId) {
    return refuse('runtime');
  }
  let agreementHash;
  try {
    agreementHash = contentHash({ ...agreement });
    agreementTerms(agreement);
  } catch {
    return refuse('agreement');
  }
  if (!listingPin || !same(agreement.listingRef, listingPin)) return refuse('agreement');
  let raw;
  try {
    raw = produce(structuredClone({ agreement, settlementId }));
  } catch {
    return refuse('deliverable_producer_invalid');
  }
  if (raw && typeof raw.then === 'function') {
    Promise.resolve(raw).catch(() => null);
    return refuse('deliverable_producer_async');
  }
  const text = typeof raw === 'string'
    ? raw
    : raw?.mediaType === 'text/plain; charset=utf-8' && typeof raw.text === 'string' ? raw.text : null;
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > REPORT_TEXT_MAX_BYTES) {
    return refuse('deliverable_report_invalid');
  }
  const report = JSON.parse(canonicalize({
    reportVersion: '1',
    kind: DEVNET_PURCHASED_REPORT_KIND,
    jobId: agreement.jobId,
    agreementHash,
    listing: structuredClone(agreement.listingRef),
    title: listingTitle,
    settlementId,
    producer,
    content: { mediaType: 'text/plain; charset=utf-8', text },
  }));
  if (!isDevnetPurchasedReport(report, { jobId: agreement.jobId, agreementHash, producer })) {
    return refuse('deliverable_report_invalid');
  }
  const leak = publicDeliveryProblem(report, { kind: 'report', rfqSession, agreement });
  if (leak) return refuse(leak);
  return success({ report, payloadHash: sha256Hex(canonicalize(report)) });
}

/**
 * Builds the Deliverable CREATE binding from the saved signed Agreement terms
 * (never from the Listing). Ensures no talk fields or Agreement signatures
 * enter the binding metadata.
 */
export function buildTalkDeliveryBinding({
  agreement, listingPin, report, fulfilmentId, deliveryPhaseIndex = 3, rfqSession = null,
}) {
  if (!isCanonicalJobId(agreement?.jobId) || agreement.derivedFromPattern !== 'rfq') return refuse('agreement');
  if (!listingPin || !same(agreement.listingRef, listingPin)) return refuse('agreement');
  if (typeof fulfilmentId !== 'string' || fulfilmentId.length === 0 || fulfilmentId.length > 128) return refuse('invalid');
  if (!Number.isSafeInteger(deliveryPhaseIndex) || deliveryPhaseIndex < 0) return refuse('invalid');
  let terms;
  let agreementHash;
  let payloadHash;
  try {
    terms = agreementTerms(agreement);
    agreementHash = contentHash({ ...agreement });
    payloadHash = sha256Hex(canonicalize(report));
  } catch {
    return refuse('agreement');
  }
  if (report?.jobId !== agreement.jobId || report?.agreementHash !== agreementHash) return refuse('agreement');
  const binding = {
    version: '1',
    profile: 'dacs-native-delivery-publication/v1',
    jobId: agreement.jobId,
    phase: 'deliver-storage-program',
    phaseIndex: deliveryPhaseIndex,
    listing: structuredClone(agreement.listingRef),
    agreementHash,
    fulfilmentId,
    purchaseAmount: { amount: terms.price.amount, currency: terms.price.currency },
    payloadHash,
  };
  const leak = publicDeliveryProblem(binding, { kind: 'binding', rfqSession, agreement });
  if (leak) return refuse(leak);
  return success(binding);
}
