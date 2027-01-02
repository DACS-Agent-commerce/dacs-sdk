import { contentHash } from '@kynesyslabs/dacs/canonical';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { checkedRange, selection } from './rfq-selection.mjs';
import { OperationError } from '../client-errors.mjs';

const RESERVE = 30 * 60_000;
const EVENT = 'purchase_talk_end';
const changed = () => { throw new OperationError('changed', 'Check the saved job.'); };
const late = () => { throw new OperationError('late', 'Too little time was left to finish the purchase.'); };
const iso = ms => new Date(ms).toISOString();
const lastSignature = (talkEnd, timeoutSec) => talkEnd - timeoutSec * 1000 - 30_000;

export { isRange } from './rfq-selection.mjs';

// Accepts only the real createListingVerifier output for a verified range Listing
// (transactable:false, price:null, no own listing, verifiedListing proof matching pin and checks).
export function verifiedRangeListing(verification) {
  if (!verification || verification.transactable !== false || verification.disposition !== 'verified'
    || verification.eligibility !== 'not-transactable' || !Object.hasOwn(verification, 'price')
    || verification.price !== null || Object.hasOwn(verification, 'listing')) return null;
  const proof = verification.verifiedListing;
  if (!proof || proof.disposition !== 'verified' || proof.listing?.pricing?.kind !== 'negotiable') return null;
  const { pin, listing } = proof;
  if (!pin || pin.listingId !== verification.listingId || pin.version !== verification.version
    || pin.contentHash !== verification.contentHash || listing.listingId !== pin.listingId
    || listing.listingVersion !== pin.version || contentHash(listing) !== pin.contentHash
    || listing.seller?.identity?.presentedBy !== verification.seller) return null;
  if (!Array.isArray(verification.checks) || verification.checks.length === 0
    || verification.checks.some(check => check?.name !== 'v0.1-purchase-support' && check?.ok !== true)
    || !verification.checks.some(check => check?.name === 'standard-reader-verified' && check?.ok === true)
    || !verification.checks.some(check => check?.name === 'v0.1-purchase-support' && check?.ok === false)) return null;
  const selected = classifyPurchase(proof);
  return selected.ok !== false && selected.kind === 'rfq' ? listing : null;
}

export const rangeSelection = (listing, pin) => checkedRange(classifyPurchase, listing, pin);

export function preparedEnd(listing, start) {
  const seconds = listing.terms.deadlineSecAfterCommit, duration = seconds * 1000;
  const limit = listing.validity && Object.hasOwn(listing.validity, 'notAfter') ? listing.validity.notAfter : start + 7_200_000;
  if (seconds <= 0 || ![start, seconds, duration, start + duration, start + 7_200_000, limit].every(Number.isSafeInteger)) late();
  const end = Math.min(limit, start + 7_200_000, start + duration);
  const timeoutSec = listing.pipeline?.[0]?.parameters?.timeoutSec;
  if (timeoutSec !== undefined && lastSignature(end - RESERVE, timeoutSec) < start) late();
  return end;
}

function savedWindow(row) {
  const { terms, state: { protocol: p } } = row, start = Date.parse(terms.preparedAt);
  const selected = selection(classifyPurchase, p.listing, terms.listing);
  if (selected.kind !== 'rfq') changed();
  const limit = preparedEnd(p.listing, start), current = Date.parse(row.expiresAt);
  if (terms.buyer.accountId !== row.accountId || contentHash(terms) !== row.termsHash
    || terms.approvalExpiresAt !== iso(limit) || !Number.isSafeInteger(current) || current > limit || row.expiresAt !== iso(current)) changed();
  return { start, current, timeoutSec: selected.timeoutSec };
}

const AGREED = ['price', 'agreementHash', 'deadline'];
const agreedFields = ({ terms }) => AGREED.filter(field => Object.hasOwn(terms, field)).length;

// The ends of a talk that has started. The last start time does not end it: the signing check refuses a new price and an
// Agreement signature after signEnd, and the caller refuses a talk without a purchase after talkEnd. An adopted row has all
// agreed fields. Whether it is the approved purchase is the caller's check.
export function talkTimes(row, until, now) {
  const { start, current, timeoutSec } = savedWindow(row);
  if (row.status !== 'agreement_pending' || Object.hasOwn(row.terms, 'generatedAt') || ![0, AGREED.length].includes(agreedFields(row))) changed();
  if (![until, now].every(Number.isSafeInteger)) late();
  const talkEnd = Math.min(until, current - RESERVE), signEnd = lastSignature(talkEnd, timeoutSec), expiresAt = talkEnd + RESERVE;
  if (![talkEnd, signEnd].every(Number.isSafeInteger) || now < start || now >= expiresAt) late();
  return { talkEnd, signEnd, expiresAt };
}

// Local buyer limits only, for a start. The original preparation time survives every read.
export function consentTimes(row, until, now) {
  if (agreedFields(row)) changed();
  const times = talkTimes(row, until, now);
  if (now > times.signEnd) late();
  return times;
}

function recorded(ops, row) {
  const entries = ops.history(row.id).filter(entry => entry.type === EVENT);
  if (entries.length === 0) return null;
  const { jobId, talkEnd, expiresAt } = entries[0].data;
  if (entries.length !== 1 || jobId !== row.terms.protocol.jobId || !Number.isSafeInteger(talkEnd)
    || expiresAt !== talkEnd + RESERVE || iso(expiresAt) !== row.expiresAt) changed();
  return expiresAt;
}

export function sessionEnd(ops, row, now, times = consentTimes) {
  const end = recorded(ops, row);
  if (end === null) changed();
  return times(row, end - RESERVE, now).expiresAt;
}

// Record even a full-length choice. The expiry column alone cannot distinguish it from preparation.
export function saveTalkEnd({ db, ops, transaction, now }, id, jobId, end) {
  return transaction(db, () => {
    const owner = db.prepare("SELECT account_id FROM operations WHERE id = ? AND job_id = ? AND kind = 'purchase' AND withdrawn_at IS NULL").get(id, jobId);
    const row = owner && ops.get(owner.account_id, id);
    if (!row || row.terms.protocol.jobId !== jobId || !Number.isSafeInteger(end)) changed();
    const saved = recorded(ops, row);
    if (saved !== null) {
      if (saved !== end) changed();
      savedWindow(row);
      return { talkEnd: end - RESERVE, expiresAt: end };
    }
    if (row.expiresAt !== row.terms.approvalExpiresAt || row.state.protocol.sessionBegin) changed();
    const { talkEnd, expiresAt } = consentTimes(row, end - RESERVE, now());
    if (expiresAt !== end) changed();
    const result = db.prepare("UPDATE operations SET expires_at = ? WHERE id = ? AND job_id = ? AND status = 'agreement_pending' AND expires_at = ? AND terms_hash = ?")
      .run(iso(end), id, jobId, row.expiresAt, row.termsHash);
    if (result.changes !== 1) changed();
    ops.appendEvent(id, EVENT, { jobId, talkEnd, expiresAt });
    return { talkEnd, expiresAt };
  });
}
