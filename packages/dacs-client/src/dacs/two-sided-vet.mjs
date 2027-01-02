import { types } from 'node:util';
import * as dacs from '@kynesyslabs/dacs';
import { RELEASE_BLOCKS } from '@kynesyslabs/dacs/evidence';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { admitParticipant, approvedPolicy, expectParticipant, onePolicy, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { boundJournalId } from '../wallet/journal-identity.mjs';
import { joinSessionOrders, SESSION_CHECK_UNAVAILABLE } from '../wallet/purchase-peers.mjs';
import { OperationError } from '../client-errors.mjs';
import { createAgeSettingStore } from '../host/age-setting-store.mjs';
import { createVetDecision, fixed, refuse } from './two-sided-vet-decision.mjs';
import { addressForClaim, claimForAddress } from '../signatures.mjs';
import { boundTermsMismatch } from './purchase-protocol.mjs';
import { directedVetMark, directedVetRows } from './buyer-directed-vet.mjs';
import { BUYER_CHALLENGE_LIFETIME_MS } from './buyer-presentation.mjs';
import { CLOCK_SKEW_MS } from '../util/clock-skew.mjs';
import { RECHECK, WITHDRAWN } from './negotiation-view.mjs';
import { hasRfqPaymentTerms } from './rfq-payment-record.mjs';
import { isRange } from './rfq-window.mjs';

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
export const SLOW_BUYER_CHALLENGE_MS = 600_000;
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

export function joinTwoSidedVet(capability, { db, store, ops, transaction, binding, journal, claimsKey, freeEndedPlans, now, transport, assertPurchaseOpen }) {
  const { accountId: listOwner, ownList, registry, credentials, requirementFor, write, resume, signatures, replies, records, clock, currentProfile, releaseProfiles } = made.get(capability);
  const { base, revision, modules } = currentProfile, pin = { base, revision, modules };
  const rows = { ...directedVetRows(db, store), requireStoredProof: true };
  let own, saved, failureOf, check, inspect, decision, readBack, snapshot, verificationInputs;
  let payClock, opening, payment, presentation, buyerPresented, prepareBuyerAnswer, provenUnpaid;
  const time = () => ({ ...clock(), now: payClock() });
  const byId = id => db.prepare('SELECT account_id FROM operations WHERE id = ?').get(id)?.account_id;
  const findJob = job => {
    const row = db.prepare('SELECT id, account_id, withdrawn_at FROM operations WHERE job_id = ? AND kind = ?').get(job, 'purchase');
    const operation = row && ops.get(row.account_id, row.id);
    if (operation?.terms.protocol?.partyCheck !== 'two-sided') return null;
    if (operation.terms.protocol.jobId !== job) refuse('purchase_not_open');
    return { operation, withdrawn: row.withdrawn_at !== null };
  };
  const byJob = job => findJob(job) ?? refuse('purchase_not_open');
  const close = ({ accountId, id }, why, holds, failRow = false) => payment.closeUnpaid({ db, ops, transaction },
    { accountId, id, why, holds, journal, claimsKey, now, failRow });
  const seller = (jobId, party) => ({ jobId, party, role: 'seller' });
  const admission = op => classifyAdmission(() => stillAdmitted(op.state.protocol.versionAdmission, ownList.read(op.accountId), pin,
    seller(op.terms.protocol.jobId, op.terms.seller.claim)));

  function checkSeller(op) {
    const expected = op.state.protocol.versionAdmission;
    if (!expected || Object.hasOwn(expected, 'admittedAt')) return admission(op);
    return classifyAdmission(() => {
      const result = expectParticipant(ownList.read(op.accountId), pin, seller(op.terms.protocol.jobId, op.terms.seller.claim));
      if (!result.ok || canonicalize(result.value) === canonicalize(expected)) return result;
      return { ok: false, error: { code: 'ADMISSION-OTHER-PARTY' } };
    });
  }

  // Only the buyer release can supply the rest of the profile. Count pin matches
  // before checking the network, so another network cannot break a tie.
  function profileFor(admitted, network) {
    const matches = releaseProfiles.filter(p => p?.base === admitted.base && p.revision === admitted.revision
      && same(p.modules ?? null, admitted.modules));
    const { chainIdentity, pinVersion, recordWrites } = network ?? {};
    const expected = { ...admitted, id: TP1_PROFILE_ID, chainIdentity, pinVersion, ...(recordWrites !== undefined ? { recordWrites } : {}) };
    if (matches.length !== 1 || !chainIdentity || !pinVersion || !same(matches[0], expected)) {
      throw new OperationError('seller_profile_unavailable', 'This wallet cannot match the seller to one release profile on its network. Check the listing before preparing a purchase.');
    }
    return structuredClone(matches[0]);
  }

  // No await, close or transition here. A refused key call cannot end an order.
  function beforeSessionKey({ jobId, id, accountId, termsHash }, pins, matches) {
    assertPurchaseOpen?.();
    // Until start() has loaded the payment records, nothing proves this order unpaid.
    if (!payClock || !provenUnpaid) throw new OperationError(SESSION_CHECK_UNAVAILABLE, 'The purchase check has not started yet, so nothing was signed. Try again.');
    transaction(db, () => {
      const { operation: op, withdrawn } = byJob(jobId);
      const { buyer, seller, protocol: terms } = op.terms, p = op.state.protocol;
      const claim = claimForAddress(buyer.wallet);
      if (withdrawn || op.id !== id || op.accountId !== accountId || op.status !== 'agreement_pending'
        || p.session !== 'vet-pending' || p.sellerSessionFinalAt != null || !matches(op, claim)
        || op.termsHash !== termsHash || op.termsHash !== dacs.contentHash(op.terms)
        || !boundJournalId(binding, journal, claim)
        || seller.claim !== p.listing?.seller?.identity?.presentedBy) refuse('purchase_not_open');
      const deadline = Math.min(Date.parse(op.expiresAt), p.sessionBegin?.scope?.expiresAt ?? Infinity,
        p.sessionDelegation?.payload?.expiresAt ?? Infinity, p.challenge?.expiresAt ?? Infinity);
      if (!dacs.isInTime(time(), deadline)) refuse('purchase_deadline_passed');
      if (!provenUnpaid(op)) refuse('payment_state_unknown');
      // The wallet's pins name the network only. How records are written comes from this buyer's own profile, compared below.
      if (!p.sellerProfile || !same(p.sellerProfile, profileFor(pin, { ...pins, recordWrites: binding.profile?.recordWrites }))
        || !same(terms.wireProfile, binding.profile)) refuse('seller_profile_unavailable');
      const { status } = checkSeller(op);
      if (status !== 'ok') refuse(status === 'ended' ? 'admission_ended' : 'admission_unknown');
    });
  }

  // Plain reads without a write lock. The wallet makes one for each session message, so an order counts from the moment any process saved it.
  const savedOrders = (where, value) => db.prepare(`SELECT id, account_id FROM operations WHERE kind = 'purchase' AND job_id IS NOT NULL AND ${where}`).all(value)
    .map(row => ops.get(row.account_id, row.id)).filter(op => op.terms.protocol?.partyCheck === 'two-sided');
  joinSessionOrders(binding, listOwner, {
    db, check: beforeSessionKey,
    byJob: job => savedOrders('job_id = ?', job),
    open: () => savedOrders("withdrawn_at IS ? AND status IN ('agreement_pending','awaiting_approval','approved')", null),
    // A presentation carries only a digest, so its order is the one that saved these very bytes.
    presented: message => savedOrders('instr(state, ?) > 0', message).filter(op => op.state.protocol.identity?.message === message),
  });
  // The purchase service reports each saved message here. The wallet reads the saved order itself, so nothing is kept.
  const track = () => {};

  async function prepareTerms(accountId, party, listing) {
    if (listing !== undefined) {
      const demand = listing?.buyerRequirement;
      const described = dacs.describeRequirement(demand, 'buyer');
      if (!described.ok) throw new OperationError(described.error.code, described.error.reason);
      // New terms carry no extra claims. The buyer presents only its own DID.
      const [unmet] = dacs.unmetByOwnClaims(demand, []);
      if (unmet) throw new OperationError('listing_not_dacs_protocol', unmet);
    }
    await open();
    const setting = dacs.readAgeSetting(createAgeSettingStore({ db, accountId }).read());
    if (!setting.ok) throw new OperationError(setting.error.code,
      "Your setting for the age of a credential check can't be read. Choose it again.");
    const ages = setting.value;
    const requirement = valueOf(requirementFor(ages));
    const policyDigest = buyerPolicyDigest(currentProfile);
    return {
      terms: { partyCheck: 'two-sided', ...(policyDigest && { policyDigest }), requirement, requirementHash: dacs.requirementHash(requirement), credentialLimits: dacs.ageLimits(ages) },
      forJob(job) {
        const versionAdmission = valueOf(expectParticipant(ownList.read(accountId), pin, seller(job, party)));
        const sellerProfile = profileFor(versionAdmission.pin, binding?.profile);
        return { recipeSnapshotHash: null, versionAdmission, sellerProfile };
      },
    };
  }

  const jobs = {
    read(job) {
      const found = findJob(job);
      if (!found) return null;
      const { operation: op, withdrawn } = found;
      const wallet = op.terms.buyer.wallet;
      const reading = payment.walletFactsSync(journal, { wallet, claimsKey: claimsKey(wallet), now: payClock() });
      const terms = fixed(op);
      if (!terms || withdrawn) return null;
      return { operationId: op.id, standing: payment.standingOf(db, op.id, reading), ...terms };
    },
    admit(job, presented) {
      const { operation: op } = byJob(job);
      purchaseOpen(db, job);
      const protocol = op.state.protocol;
      if (Object.hasOwn(protocol.versionAdmission, 'admittedAt')) refuse('purchase_not_open');
      const result = admitParticipant(protocol.versionAdmission, seller(job, presented.bundle.presentedBy), payClock());
      const status = classifyAdmission(() => result.ok
        ? stillAdmitted(result.value, ownList.read(op.accountId), pin, seller(job, op.terms.seller.claim)) : result).status;
      if (status === 'ended') return false;
      if (status !== 'ok') refuse('admission_unknown');
      const versionAdmission = result.value;
      ops.transition(op.id, 'agreement_pending', 'agreement_pending', { event: 'seller_admitted', state: { protocol: { ...protocol, versionAdmission } } });
      return true;
    },
    end(id, why) {
      close({ id, accountId: byId(id) }, why === 'check-lost' ? 'check-interrupted' : 'answer-refused', () => true);
    },
  };

  function purchaseOpen(_, job) {
    const { operation: op, withdrawn } = byJob(job);
    if (withdrawn || op.status !== 'agreement_pending' || op.state.protocol.session !== 'vet-pending') refuse('purchase_not_open');
    if (!provenUnpaid(op)) refuse('payment_state_unknown');
    if (!dacs.isInTime(time(), Date.parse(op.expiresAt))) refuse('purchase_deadline_passed');
  }

  function admitted(_, job) {
    const { operation: op } = byJob(job);
    const status = admission(op).status;
    if (status !== 'ok') refuse(status === 'ended' ? 'admission_ended' : 'admission_unknown');
    if (!fixed(op) || canonicalize(op.terms.protocol.wireProfile) !== canonicalize(currentProfile)) refuse('purchase_not_open');
  }

  const challenge = id => db.prepare('SELECT why, challenge, state FROM identity_challenges WHERE operation_id = ? ORDER BY position DESC LIMIT 1').get(id);

  async function start() {
    payment = await import('./unpaid-closing.mjs');
    const api = await import('./buyer-presentation.mjs');
    ({ buyerPresented, prepareBuyerAnswer } = api);
    provenUnpaid = payment.createProvenUnpaid({ db, journal, claimsKey, now });
    const connect = () => api.openBuyerPresentation({ db, store, jobs, clock: time });
    try { presentation = await connect(); }
    catch (error) {
      if (error.code !== 'purchase_store_busy') throw error;
      presentation = await connect();
    }
    ({ own, saved, failureOf, check, inspect, decision, readBack, snapshot, verificationInputs } = createVetDecision({
      db, store, ops, transaction, rows, registry, credentials, signatures, fetchRecords, currentProfile, payClock, time,
      payment, presentation, buyerPresented, provenUnpaid, byJob, close, purchaseOpen, admitted,
      admission, checkSeller,
    }));
    ops.joinTransition(op => {
      if (op.terms.protocol?.partyCheck !== 'two-sided') return;
      if (payment.ENDED_STATUSES.has(op.status)) presentation.closeChallenges(op.terms.protocol.jobId);
    });
    const errors = [], pending = [];
    for (const { id, account_id: account } of db.prepare("SELECT id, account_id FROM operations WHERE kind = 'purchase' AND job_id IS NOT NULL").all()) {
      try {
        const op = ops.get(account, id);
        if (op.terms.protocol?.partyCheck !== 'two-sided') continue;
        const ended = payment.ENDED_STATUSES.has(op.status);
        if (!ended && transport && payment.paymentFacts(db, op.id, { signed: 'none', claim: 'none' }).handoff === 'none'
          && !await payment.refreshUnpaidDomain(transport, journal, { wallet: op.terms.buyer.wallet, claimsKey: claimsKey(op.terms.buyer.wallet), now: now() })) continue;
        if (!ended && !transaction(db, () => provenUnpaid(op))) continue;
        const current = ended ? op : await inspect(op);
        const row = await saved(current);
        if (row?.writing && !row.receipt && !(ended && (row.endedCreateHash || row.endedRequestHash))) pending.push(current);
      } catch (error) { errors.push({ operationId: id, code: error.code ?? 'unknown' }); }
    }
    errors.push(...await freeEndedPlans());
    for (const op of pending) {
      try { await readBack(op); }
      catch (error) { errors.push({ operationId: op.id, code: error.code ?? 'unknown' }); }
    }
    return errors;
  }
  function open() {
    if (!payClock) refuse('two_sided_check_off');
    return opening ??= start().catch(error => { opening = null; throw error; });
  }
  function usePaymentClock(fn) {
    if (typeof fn !== 'function' || (payClock && payClock !== fn)) throw new TypeError('one payment clock required');
    payClock = fn;
    return open();
  }

  async function context(operation, ask) {
    await open();
    const job = operation.terms.protocol.jobId;
    const current = await inspect(operation);
    if (current.status !== 'agreement_pending') refuse(challenge(current.id)?.why ?? 'purchase_not_open');
    transaction(db, () => purchaseOpen(db, job));
    const controller = new AbortController();
    const signedRecord = async () => {
      const row = await decision(job);
      if (!row?.signature) refuse('vet_signature_required');
      return dacs.signedRecord(row);
    };
    try {
      records.begin?.(job);
      const command = ask();
      const loop = replies({ operation: current, presentation, signal: controller.signal, signedRecord,
        savedRecord: async () => {
          const row = await saved(current);
          if (row) await snapshot(job, row);
          return row && dacs.signedRecord(row);
        }, challengeLifetimeMs: SLOW_BUYER_CHALLENGE_MS });
      return await Promise.race([command, loop.then(() => command)]);
    } catch (error) {
      const why = challenge(current.id)?.why;
      if (why && why !== 'job-stopped') refuse(why);
      if (error.answerClass === 'definite' || error.answerClass === 'failed-bootstrap') endContext(current, error.code);
      throw error;
    } finally { controller.abort(); }
  }

  function canEnd(local, mark) {
    return local === null ? mark === null
      : mark != null && local.operationId === mark && (local.writing === false || local.receipt != null);
  }

  function endContext(operation, code) {
    // closeUnpaid calls holds synchronously inside its closing transaction.
    const result = close(operation, 'answer-refused', () => {
      const { buyer, protocol } = ops.get(operation.accountId, operation.id).terms;
      const key = dacs.vetKey(claimForAddress(buyer.wallet), protocol.jobId);
      return canEnd(rows.read(key), directedVetMark(db).read(protocol.jobId));
    });
    if (!result.closed) refuse('payment_state_unknown');
    refuse(challenge(operation.id)?.why ?? code ?? 'answer-refused');
  }

  // A missing receipt is not a failed write. Only the exact saved CREATE's
  // completed non-inclusion proof can end this still-unpaid check.
  async function fetchRecords(op, row, signal) {
    const job = op.terms.protocol.jobId;
    const pending = row?.writing && !row.receipt ? dacs.signedRecord(row) : undefined;
    const found = await boundedOrdinaryAsk(() => records.fetch(job, pending));
    if (!pending || !found.ended) return found;
    const unsigned = Object.hasOwn(found.ended, 'requestHash');
    const hash = unsigned ? found.ended.requestHash : found.ended.hash;
    if ((unsigned && Object.hasOwn(found.ended, 'hash')) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)
      || !same(pending, found.ended.record)) refuse('vet_not_passed');
    transaction(db, () => {
      const { operation: current } = byJob(job);
      const key = dacs.vetKey(row.evaluator, job);
      if (signal?.aborted || current.id !== op.id || current.termsHash !== op.termsHash || !same(current.terms, op.terms)
        || current.state.protocol.recipeSnapshotHash !== row.registryHash
        || directedVetMark(db).read(job) !== row.operationId || !same(rows.read(key), row)) refuse('vet_not_passed');
      if (!payment.ENDED_STATUSES.has(current.status)) {
        if (current.status !== 'agreement_pending' || current.state.protocol.session !== 'vet-pending' || !provenUnpaid(current)
          || !close(current, 'check-interrupted', () => true).closed) refuse('payment_state_unknown');
      }
      // A failure record can be published after cancellation. Keep its one-use
      // claim even when the publication itself has ended.
      rows.update(key, () => ({ ...row, writing: Boolean(failureOf(row)), [unsigned ? 'endedRequestHash' : 'endedCreateHash']: hash }));
    });
    return found;
  }

  // The last proof with which the step of a price talk went on, beside the exact texts it was made from. In memory only. For the same texts the
  // signature and content of both records are not judged again. The chain, the clock and every expiry are asked each time.
  let good;
  // Keep the rows used by asynchronous verification to compare again in the saving transaction.
  async function proofs(op, signal) {
    const terms = fixed(op), job = terms.session.job;
    let row = await saved(op);
    if (!row?.signature || (!row.receipt && !row.writing) || failureOf(row)) return { row };
    const { snapshotHash } = await snapshot(job, row);
    const accepted = presentation.accepted(job);
    const { buyerAboutSeller: ours, sellerAboutBuyer: theirs } = dacs.expectedEvaluations(terms.session, terms.requirements).evaluations;
    const { question, checkOwn, deps } = verificationInputs(op, terms, theirs, accepted, snapshotHash);
    const recordsRead = await fetchRecords(op, row, signal);
    const { copies, receiptOf, outOfReach, ended } = recordsRead;
    if (ended) return { row };
    if (!row.receipt) {
      // saved() also reports null for a mismatched receipt. Recover only a
      // genuinely empty slot, unchanged through the chain lookup.
      const key = dacs.vetKey(terms.session.parties.buyer, job);
      if (!same(rows.read(key), row)) refuse('vet_not_passed');
      const found = await receiptOf(dacs.signedRecord(row));
      if (found?.from !== 'chain') return { row, historyLimit: recordsRead.historyLimit };
      transaction(db, () => {
        live(op, signal);
        if (!same(rows.read(key), row)) refuse('vet_not_passed');
      });
      row = await own({ receipt: found.receipt }).finish(terms.session.parties.buyer, job);
      if (!row?.receipt) return { row };
    }
    const seen = new Map();
    const kept = {
      requireStoredProof: true,
      read(key) {
        const value = rows.read(key);
        if (seen.has(key) && !same(seen.get(key), value)) refuse('vet_not_passed');
        seen.set(key, value);
        return value;
      },
      update: (key, change) => transaction(db, () => {
        live(op, signal);
        kept.read(key);
        const value = rows.update(key, change);
        seen.set(key, value);
        return value;
      }),
    };
    const arrived = copies.map(copy => copy?.from === 'chain' || copy?.from === 'evaluator'
      ? copy : { from: 'evaluator', record: copy?.record ?? copy });
    let unproven = false;
    const prove = async record => {
      const found = await receiptOf(record);
      if (found?.from !== 'chain') unproven = true;
      return found;
    };
    const last = good, text = isRange(op) && JSON.stringify([op.id, op.terms, op.state.protocol, row, accepted, snapshotHash, arrived]);
    const reused = text && last?.text === text && payClock() <= last.until
      && last.rows.every(([key, value]) => JSON.stringify(kept.read(key)) === value) ? JSON.parse(last.sides) : null;
    // The same condition as countedReceipt in the SDK: what another writer put on the chain counts for nothing.
    const counted = found => found && (found.from === 'evaluator' || dacs.sameCanonicalClaimIdentity(found.receipt.writer, question.evaluation.evaluator)) ? found.receipt : null;
    for (const copy of reused?.sellerAboutBuyer.copies ?? []) copy.receipt = counted(await prove(copy.verification.record));
    const sellerAboutBuyer = reused?.sellerAboutBuyer ?? await dacs.otherSide(kept, arrived, question, deps, prove);
    // Our record of a price talk can be older than the peer's. Prove that same CREATE again when its proof is out of reach.
    if (hasRfqPaymentTerms(op) && outOfReach?.(row.receipt)) {
      const again = (await prove(dacs.signedRecord(row)))?.receipt;
      if (!again || again.contentHash !== row.receipt.contentHash || !same(again.transactionRef, row.receipt.transactionRef)) return { row, unproven: true };
    }
    // Keep mismatch evidence for read-back only. It cannot authorize or end an Agreement here.
    const { verification } = (reused?.buyerAboutSeller ?? await checkOwn(row, ours)).copies[0];
    const { presented } = accepted;
    const buyerAboutSeller = { state: 'fetched', presented, copies: [{ verification, signed: null, receipt: row.receipt }] };
    const sides = { sellerAboutBuyer, buyerAboutSeller };
    // Only a complete proof can be remembered, and not past the first end of a presented claim. step() keeps it once the commit went through.
    const proven = reused ? last : text && !unproven && sellerAboutBuyer.copies?.every(copy => copy.verification.status === 'valid') && {
      text, rows: [...seen].map(([key, value]) => [key, JSON.stringify(value)]), sides: JSON.stringify(sides),
      until: Math.min(...[accepted, question].flatMap(({ presented: { bundle } }) => bundle.claims.map(claim => claim.expiresAt ?? Infinity))) };
    return { row, unproven, presented, seen, sides, proven, historyLimit: recordsRead.historyLimit };
  }

  // Asked only after a missing proof of a price talk. A record that was proven before and is now withdrawn or replaced never
  // comes back, so trying again cannot help. Every doubt is false.
  async function gone(op) {
    try {
      const { buyer, seller, protocol: { jobId } } = op.terms, row = rows.read(dacs.vetKey(claimForAddress(buyer.wallet), jobId));
      if (typeof records.gone !== 'function') return false;
      const known = row?.signature && row.receipt ? [{ record: dacs.signedRecord(row), receipt: row.receipt }] : [];
      const copies = dacs.vetKey(seller.claim, jobId) + '/copies';
      for (const { id, receipt } of rows.read(copies)?.proven ?? []) if (receipt) known.push({ record: rows.read(copies + '/' + id), receipt });
      for (const { record, receipt } of known) {
        if (record && await boundedOrdinaryAsk(() => records.gone(jobId, record, receipt)).catch(() => false) === true) return true;
      }
    } catch { /* Unreadable saved rows prove nothing. */ }
    return false;
  }

  function live(op, signal) {
    assertPurchaseOpen?.();
    const { operation: current, withdrawn } = byJob(op.terms.protocol.jobId);
    if (withdrawn || current.id !== op.id || current.accountId !== op.accountId || current.status !== op.status
      || !(['agreement_pending', 'awaiting_approval'].includes(current.status) || (current.status === 'approved' && hasRfqPaymentTerms(current))) || current.expiresAt !== op.expiresAt
      || current.termsHash !== op.termsHash || !same(current.terms, op.terms) || !same(current.state.protocol, op.state.protocol)) refuse('purchase_not_open');
    if (signal?.aborted || !provenUnpaid(current)) refuse('payment_state_unknown');
    return current;
  }

  // Two requests for the identity message can meet. The first one is saved. The order of the second is still open and only its steps moved on.
  function requireNotOvertaken(op) {
    const { operation: current, withdrawn } = byJob(op.terms.protocol.jobId);
    if (!withdrawn && current.id === op.id && current.accountId === op.accountId && current.status === 'agreement_pending' && op.status === current.status
      && current.expiresAt === op.expiresAt && current.termsHash === op.termsHash && same(current.terms, op.terms)
      && current.state.protocol.session === 'vet-pending' && !same(current.state.protocol, op.state.protocol)) {
      throw new OperationError('purchase_not_open', 'Another request for this purchase was saved at the same moment, so this one was not. Nothing was issued twice. Try again.');
    }
  }

  function commit(op, save, { identity, proof, signal }) {
    const result = transaction(db, () => {
      if (identity) requireNotOvertaken(op);
      const current = live(op, signal), { jobId, wireProfile } = current.terms.protocol;
      const state = current.state.protocol, terms = fixed(current), at = time();
      const deadline = Math.min(Date.parse(current.expiresAt), state.planned?.draft.terms.deadline ?? Infinity,
        state.sessionBegin?.scope?.expiresAt ?? Infinity, state.sessionDelegation?.payload?.expiresAt ?? Infinity,
        state.sessionCommandCapability?.expiresAt ?? Infinity);
      if (!dacs.isInTime(at, deadline)) refuse('purchase_deadline_passed');
      const key = dacs.vetKey(claimForAddress(current.terms.buyer.wallet), jobId);
      const local = rows.read(key), mark = directedVetMark(db).read(jobId);
      // closeUnpaid checks the journal again. Throw only after its transaction commits.
      const end = (why, code) => {
        if (canEnd(local, mark)) {
          if (!close(current, why, () => true, Boolean(local?.body && failureOf(local))).closed) return { code: 'payment_state_unknown' };
        }
        return { code };
      };
      if (!wireProfile || !same(wireProfile, currentProfile)) return end('program-updated', 'purchase_not_open');
      if (!terms || current.termsHash !== dacs.contentHash(current.terms)) refuse('vet_not_passed');
      const status = (identity || !local ? checkSeller(current) : admission(current)).status;
      if (status === 'ended') return end('admission-ended', 'admission_ended');
      if (status !== 'ok') refuse('admission_unknown');
      if (identity) {
        if (current.status !== 'agreement_pending' || state.session !== 'vet-pending') refuse('purchase_not_open');
        const value = save(challenge => {
          const expected = dacs.expectedEvaluations(terms.session, terms.requirements);
          if (!expected.ok) refuse('vet_not_passed');
          const answer = prepareBuyerAnswer(state, { evaluation: expected.evaluations.sellerAboutBuyer, issuer: current.terms.seller.claim,
            job: jobId, challenge, address: current.terms.buyer.wallet, time: at, claims: current.terms.protocol.claims ?? [] });
          if (answer.refusal) refuse(answer.refusal);
          return answer;
        });
        if (typeof value?.then === 'function') throw new TypeError('a purchase step must save synchronously');
        return { value };
      }
      const row = proof?.row;
      if (!row || row.operationId !== mark || !same(row, local) || row.registryHash !== state.recipeSnapshotHash) refuse('vet_not_passed');
      // live() established nonpayment on this order. A distance never authorizes a step.
      function waitingForReceipt() {
        const { done, all } = proof.historyLimit ?? {};
        if (Number.isSafeInteger(done) && done > 0 && Number.isSafeInteger(all) && all > done) {
          throw new OperationError('vet_not_passed',
            `This program is still reading the blocks of the network (${done} of about ${all}). Try again later. Nothing was paid.`);
        }
        refuse('vet_not_passed');
      }
      if (row.writing && !row.receipt) waitingForReceipt();
      const why = check(current, row);
      if (why) return end(why, why === 'credential-ended' ? 'credential_out_of_date' : 'vet_not_passed');
      if (!row.signature && !state.vet && state.session === 'vet-pending') {
        // An unsigned decision can survive a restart. It proves neither pass.
        const vet = { buyerAboutSeller: { result: 'not known yet' }, sellerAboutBuyer: { result: 'not known yet' } };
        ops.transition(current.id, current.status, current.status, { event: 'vet_records_pending', state: { protocol: { ...state, vet } } });
        return { code: 'vet_not_passed' };
      }
      if (!proof.sides || !same(proof.presented, presentation.accepted(jobId)?.presented)) refuse('vet_not_passed');
      for (const [key, value] of proof.seen) if (!same(rows.read(key), value)) refuse('vet_not_passed');
      const { job, pair, mutual } = dacs.decidePair({ ...terms, deadline, time: time(), sides: proof.sides });
      if (!mutual || job !== 'goes-on') {
        const reason = job === 'ends-if-unpaid' && ending(pair);
        if (reason) return end(reason, 'vet_not_passed');
        waitingForReceipt();
      }
      if (state.planned) {
        const { draft, plan, agreementMessage } = state.planned;
        const named = draft.parties.find(p => p.role === 'seller').bundleHash;
        const identity = state.listing.seller.identity;
        const seller = state.contextAcceptance || current.terms.protocol.sellerTransport?.delegation
          ? state.contextAcceptance?.resolved?.input?.seller?.identityBundle
          : named === dacs.identityBundleHash(identity) ? identity : proof.presented.bundle;
        mutualAgreementInput(Object.fromEntries(draft.parties.map(p => [p.role, p])), mutual);
        if (boundTermsMismatch(current, draft) || !same(draft, plan.draft)
          || draft.parties.find(p => p.role === 'buyer').bundleHash !== dacs.identityBundleHash(state.buyerBundle)
          || !sellerIdentityMatches(db, current, seller) || named !== dacs.identityBundleHash(seller)
          || agreementMessage !== new TextDecoder().decode(dacs.fixedPriceAgreementSignedBytes(plan))) refuse('vet_not_passed');
      }
      if (signal?.aborted) refuse('payment_state_unknown');
      const value = save(mutual, (next, work) => commit(next, work, { proof, signal }));
      if (typeof value?.then === 'function') throw new TypeError('a purchase step must save synchronously');
      return { value };
    });
    if (result.code) refuse(result.code);
    return result.value;
  }

  async function step(op, save, { signal } = {}) {
    await open();
    transaction(db, () => live(op, signal));
    if (op.state.protocol.recipeSnapshotHash && (!dacs.keepCopy || !dacs.otherSide)) {
      const row = await saved(op);
      if (row && !row.signature) await readBack(op);
      refuse('vet_not_passed');
    }
    let proof, unproven;
    try {
      proof = await proofs(op, signal);
      unproven = proof.unproven === true;
    } catch (error) { unproven = !['vet_not_passed', 'registry_unknown'].includes(error?.code); /* A local refusal can still be established. */ }
    try {
      const value = commit(op, save, { proof, signal });
      good = proof.proven || good;
      return value;
    } catch (error) {
      // Both records of a talk can be proven again later. Until then nothing is signed or paid.
      if (unproven && isRange(op) && error?.code === 'vet_not_passed') {
        throw await gone(op) ? new OperationError('withdrawn', WITHDRAWN) : new OperationError('recheck', RECHECK);
      }
      throw error;
    }
  }

  async function identityStep(op, save) {
    await open();
    return commit(op, save, { identity: true });
  }

  async function refreshCredentials(op, { signal } = {}) {
    await open();
    const read = db.prepare('SELECT * FROM credential_reads WHERE job_id = ?');
    const before = transaction(db, () => {
      const current = live(op, signal), terms = fixed(current), row = read.get(current.terms.protocol.jobId);
      if (!row || !terms) refuse('credential_state_unknown');
      let earlier;
      try { earlier = JSON.parse(row.answer); }
      catch { refuse('credential_state_unknown'); }
      if (!Array.isArray(earlier?.credentials)) refuse('credential_state_unknown');
      const evaluatedAt = payClock();
      const { required, oneOf = [] } = terms.requirements.buyerAboutSeller;
      const demanded = new Set([...required, ...oneOf.flat()].filter(m => m.verificationRequired).map(m => m.scheme));
      if (!dacs.runOut(earlier, evaluatedAt).some(claim => !demanded.has(claim.split(':')[0]))) return;
      const bundle = presentation.accepted(row.job_id)?.presented.bundle;
      if (!bundle) refuse('credential_state_unknown');
      if (row.requirement_hash !== current.terms.protocol.requirementHash || earlier.jobId !== row.job_id || earlier.judgedAt !== row.read_at
        || earlier.bundleHash !== row.bundle_hash || dacs.identityBundleHash(bundle) !== row.bundle_hash) refuse('credential_state_unknown');
      return { row, earlier, evaluatedAt, bundle, terms };
    });
    if (!before) return true;
    const { row, earlier, evaluatedAt, bundle, terms } = before;
    const domain = terms.requirements.buyerAboutSeller.required.find(m => m.scheme === 'domain' && m.verificationRequired);
    const { read: next } = await credentials.read({ jobId: row.job_id, checkedBy: terms.session.parties.buyer, bundle,
      signedBy: addressForClaim(bundle.presentedBy).slice(2), requiredDomainMethod: domain?.parameters?.verificationMethod ?? null,
      limits: terms.credentialLimits, earlier, evaluatedAt, acceptInCode: false }, { savedPass: () => null });
    return transaction(db, () => {
      live(op, signal);
      const accepted = presentation.accepted(row.job_id);
      if (next.jobId !== row.job_id || next.bundleHash !== row.bundle_hash || next.judgedAt !== evaluatedAt
        || !accepted || !same(bundle, accepted.presented.bundle)) return false;
      return db.prepare(`UPDATE credential_reads SET answer = ?, read_at = ?
        WHERE job_id = ? AND bundle_hash = ? AND requirement_hash = ? AND answer = ? AND read_at = ?`)
        .run(JSON.stringify(next), evaluatedAt, row.job_id, row.bundle_hash, row.requirement_hash, row.answer, row.read_at).changes === 1;
    });
  }

  async function view(op) {
    await open();
    const row = await saved(op), { vet } = op.state.protocol;
    return {
      buyerAboutSeller: vet?.buyerAboutSeller ?? { result: row?.body.overallDecision ?? 'absent', signed: Boolean(row?.signature) },
      sellerAboutBuyer: vet?.sellerAboutBuyer ?? { result: 'absent' },
      closing: payment.closingText(op.state.protocol),
    };
  }

  // The orders whose own record this process is writing now. Another call for one of them only reads.
  const writes = new Map();
  async function writing(id, work) {
    writes.set(id, (writes.get(id) ?? 0) + 1);
    try { return await work(); }
    finally { if (writes.get(id) > 1) writes.set(id, writes.get(id) - 1); else writes.delete(id); }
  }

  async function signature(operation, answer) {
    await open();
    const job = operation.terms.protocol.jobId;
    const op = await inspect(operation);
    const row = await saved(op);
    if (!row) refuse('vet_not_passed');
    await snapshot(job, row);
    const failure = failureOf(row);
    const guard = () => transaction(db, () => {
      const { operation: current } = byJob(job);
      if (current.state.protocol.recipeSnapshotHash !== row.registryHash) refuse('registry_unknown');
      if (failure) {
        if (current.status !== 'cancelled' || current.state.protocol.endReason !== payment.CLOSING_REASONS[failure].reason) refuse('purchase_not_open');
      } else {
        purchaseOpen(db, job);
        if (check(current, row)) refuse('purchase_not_open');
        const issued = challenge(op.id);
        if (issued?.state !== 'accepted') refuse('purchase_deadline_passed');
        let challengeExpiresAt;
        try { challengeExpiresAt = JSON.parse(issued.challenge)?.until; }
        catch { refuse('purchase_deadline_passed'); }
        if (!isSlowBuyerWindowOpen({ ...time(), challengeExpiresAt, jobDeadline: Date.parse(current.expiresAt) })) refuse('purchase_deadline_passed');
      }
      admitted(db, job);
    });
    guard();
    let message = null;
    const waiting = new Error('waiting for the buyer');
    async function sign({ bytes, lastCheck }) {
      lastCheck();
      guard();
      if (answer !== undefined) return vetSignatureBytes(answer);
      message = new TextDecoder().decode(bytes);
      if (!/^dacs-composite:v1:[0-9a-f]{64}$/.test(message)) refuse('vet_not_passed');
      throw waiting;
    }
    try {
      const guarded = port => request => port({ ...request, lastCheck() { request.lastCheck(); guard(); } });
      if (!row.writing && !row.receipt) {
        await writing(op.id, () => own({ sign, writer: guarded(write) }).finish(row.evaluator, job));
      }
      await readBack(op);
      // A write that had begun before this call and that the read-back did not settle may have stopped before the wallet.
      const left = resume && row.writing && !row.receipt ? await saved(op) : null;
      const unsettled = left?.writing && !left.receipt && !left.endedCreateHash && !left.endedRequestHash
        && (failure || !payment.ENDED_STATUSES.has(ops.get(op.accountId, op.id).status));
      if (unsettled && !writes.has(op.id)) {
        guard();
        await writing(op.id, () => own({ sign, resume: guarded(resume) }).finish(row.evaluator, job));
        await readBack(op);
      }
    } catch (error) {
      if (error !== waiting) throw error;
    }
    const current = ops.get(op.accountId, op.id);
    return { operation: current, message, view: await view(current) };
  }

  return Object.freeze({ usePaymentClock, open, prepareTerms, track, context, endContext, signature, view, step, identityStep, refreshCredentials,
    agreementStored: records.agreementStored });
}
