import { types } from 'node:util';
import * as dacs from '@kynesyslabs/dacs';
import { RELEASE_BLOCKS } from '@kynesyslabs/dacs/evidence';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { approvedPolicy, onePolicy } from "@kynesyslabs/dacs/ingress/v1";
import { OperationError } from '../client-errors.mjs';
import { fixed, refuse } from "./two-sided-vet-decision.mjs";
import { BUYER_CHALLENGE_LIFETIME_MS } from './buyer-presentation.mjs';

// The same five minutes the public page allows. The page's files are not part of this package, so the number is kept here.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const same = (a, b) => canonicalize(a) === canonicalize(b);

function vetSignatureBytes(answer) {
  if (typeof answer === 'string') {
    if (/^[0-9a-f]{128}$/.test(answer)) return Buffer.from(answer, 'hex');
    if (answer.length === 86) {
      const bytes = Buffer.from(answer, 'base64url');
      if (bytes.length === 64 && bytes.toString('base64url') === answer) return bytes;
    }
  } else if (types.isUint8Array(answer)) {
    // The payment driver already decoded its wallet answer.
    const bytes = new Uint8Array(answer);
    if (bytes.length === 64) return bytes;
  }
  refuse('bad_signature');
}

// A fresh presentation must be the full answer accepted for this order.
// The bundle hash alone omits the signature. Check time at presentation, even on replay.
export function sellerIdentityMatches(db, operation, bundle) {
  let reading = false;
  try {
    const identity = operation.state.protocol.listing.seller.identity;
    if (operation.terms.protocol.partyCheck !== 'two-sided' || operation.termsHash !== dacs.contentHash(operation.terms)) return false;
    const terms = fixed(operation);
    if (!terms || identity.presentedBy !== terms.session.parties.seller) return false;
    if (same(bundle, identity)) return true;
    const stable = (whole) => {
      const rest = { ...whole };
      for (const name of ['presentation', 'presentedAt', 'sessionNonce']) delete rest[name];
      return rest;
    };
    if (!same(stable(bundle), stable(identity))) return false;
    const expected = dacs.expectedEvaluations(terms.session, terms.requirements);
    reading = true;
    const row = db.prepare(`SELECT c.challenge, c.digest, c.nonce, c.answer, c.answer_hash, o.terms,
        json_extract(o.state, '$.protocol.versionAdmission.admittedAt') AS admitted
      FROM operations o JOIN identity_challenges c ON c.operation_id = o.id
      WHERE o.id = ? AND o.account_id = ? AND o.job_id = ? AND o.terms_hash = ? AND c.state = 'accepted'`)
      .get(operation.id, operation.accountId, terms.session.job, operation.termsHash);
    reading = false;
    if (!expected.ok || !row || !same(JSON.parse(row.terms), operation.terms)
      || dacs.sha256Hex(row.challenge) !== row.digest || dacs.sha256Hex(row.answer) !== row.answer_hash
      || !same(JSON.parse(row.answer), bundle)) return false;
    const issued = JSON.parse(row.challenge);
    // Allow cross-party clock skew on the seller's presentedAt; nonce, signature and admission stay bound.
    return same(issued.for, expected.evaluations.buyerAboutSeller) && row.nonce === issued.nonce
      && Number.isSafeInteger(row.admitted) && Number.isSafeInteger(bundle.presentedAt)
      && bundle.presentedAt <= row.admitted + CLOCK_SKEW_MS
      && bundle.presentedAt >= issued.until - BUYER_CHALLENGE_LIFETIME_MS - CLOCK_SKEW_MS
      && dacs.isInTime({ now: bundle.presentedAt, uncertainty: 0 }, issued.until + CLOCK_SKEW_MS)
      && dacs.checkPresentation(bundle, issued).ok;
  } catch (error) { if (reading) throw error; return false; }
}

function ending(pair) {
  if (!pair) return;
  const { buyerAboutSeller: ours, sellerAboutBuyer: theirs } = pair;
  for (const [result, prefix] of [[ours, ''], [theirs, 'seller-']]) {
    if (result.state === 'failed-unsigned' || result.record?.overallDecision === 'fail') return prefix + 'check-failed';
    if (result.state === 'refused') return 'answer-refused';
    if (['indeterminate', 'error'].includes(result.record?.overallDecision)) return prefix + 'check-unclear';
  }
  if (ours.state === 'undecided' || theirs.state === 'undecided') return 'records-undecided';
}

// The seller's context and every retained draft must name these same two proved writes.
export function mutualAgreementInput(input, mutual) {
  const buyer = mutual.sellerAboutBuyer.receipt, seller = mutual.buyerAboutSeller.receipt;
  if (!buyer || !seller || !input?.buyer?.vetRecordRef || !input?.seller?.vetRecordRef
    || !same(input.buyer.vetRecordRef, buyer) || !same(input.seller.vetRecordRef, seller)) {
    throw new OperationError('agreement_context_held', 'the Agreement does not name both checked records; nothing was signed or sent');
  }
  return input;
}

export const MAX_ORDINARY_QUESTION_RETRIES = 3;
const ENDING_WORDS = new Set(['ADMISSION-NOT-LISTED', 'ADMISSION-OTHER-VERSION', 'ADMISSION-MISSING', 'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY']);
const made = new WeakMap();

export function classifyAdmission(ask) {
  try {
    const answer = ask();
    if (answer?.ok === true) return { status: 'ok', code: null };
    const code = answer?.ok === false && typeof answer.error?.code === 'string' ? answer.error.code : null;
    if (ENDING_WORDS.has(code)) return { status: 'ended', code };
    return { status: 'unknown', code: code ?? 'ADMISSION-LIST-UNREADABLE' };
  } catch { return { status: 'unknown', code: 'ADMISSION-LIST-UNREADABLE' }; }
}

export async function boundedOrdinaryAsk(ask, maxRetries = MAX_ORDINARY_QUESTION_RETRIES) {
  if (typeof ask !== 'function' || !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_ORDINARY_QUESTION_RETRIES) throw new TypeError('invalid ordinary question');
  for (let attempt = 0; ; attempt++) {
    try { return await ask(attempt); }
    catch (error) { if (attempt === maxRetries) throw error; }
  }
}

export function isSlowBuyerWindowOpen(input) {
  const { challengeExpiresAt, jobDeadline, now, uncertainty = 0 } = input;
  if (!Number.isSafeInteger(challengeExpiresAt)) return false;
  const hasDeadline = 'jobDeadline' in input;
  if (hasDeadline && !Number.isSafeInteger(jobDeadline)) return false;
  const limit = hasDeadline ? Math.min(challengeExpiresAt, jobDeadline) : challengeExpiresAt;
  return dacs.isInTime({ now, uncertainty }, limit);
}

export function createTwoSidedVet({ accountId, ownList, registry, credentials, requirementFor, write, resume, signatures, replies, records, clock, currentProfile, releaseProfiles = [currentProfile] }) {
  if ([ownList?.read, registry, credentials?.read, requirementFor, write, signatures?.verify, signatures?.resolvePublicKey,
    replies, records?.fetch, clock].some(fn => typeof fn !== 'function') || !currentProfile?.base || !currentProfile.revision || !currentProfile.modules) {
    throw new TypeError('two-sided checks require all ports and a profile');
  }
  // Optional: a host without it only reads a begun write back.
  if (resume !== undefined && typeof resume !== 'function') throw new TypeError('resume must be a function when it is given');
  const capability = Object.freeze({});
  made.set(capability, { accountId, ownList, registry, credentials, requirementFor, write, resume, signatures, replies, records, clock, currentProfile, releaseProfiles: structuredClone(releaseProfiles) });
  return capability;
}
export const isTwoSidedVet = value => made.has(value);

// The policy record of the values a composed check really runs with. Kept beside the check, so that it can't be exchanged for another one.
const policies = new WeakMap();
export function keepPolicyRecord(capability, policy) {
  if (!made.has(capability) || policies.has(capability)) throw new TypeError('one policy record for each two-sided check');
  policies.set(capability, structuredClone(policy));
}
/** Refuses a two-sided purchase unless this SDK release approves the check's policy record. A new one is asked before anything is saved, signed or sent; a `saved` one before its approval and before its payment is handed out. */
export function requireApprovedPolicy(capability, saved = false) {
  const record = policies.get(capability);
  const local = onePolicy(record ? [record] : []);
  const answer = local.ok ? approvedPolicy(local.value) : local;
  if (!answer.ok) throw new OperationError(answer.error.code, saved
    ? "This version has no approved policy for a two-sided purchase, so this one can't be approved or paid here. No payment was started."
    : 'This version has no approved policy for a two-sided purchase, so none can start. Nothing was prepared, signed or sent.');
}

function valueOf(result) {
  if (result?.ok !== true) throw new OperationError(result?.error?.code ?? 'admission_unknown', result?.error?.message ?? 'The check could not be prepared.');
  return result.value;
}

// Only the buyer build can supply the digest for its pinned network.
export function buyerPolicyDigest(profile) {
  const blocks = RELEASE_BLOCKS.filter(block => block.genesisHash === profile.chainIdentity);
  const digest = blocks.length === 1 && blocks[0].approvedPolicyDigest;
  return typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
}
