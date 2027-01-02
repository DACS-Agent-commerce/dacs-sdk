// The kit's one durable challenge ledger (K1). It issues seller challenge nonces, consumes a nonce on
// its first authenticated presentation attempt, records which attempt owns the validation, and keeps
// either the one accepted presentation with its admission or the definite refusal.
// The transport store builds it on its own SQLite handle for the host, the context route and the seller agent. The
// caller owns the SQLite handle, the immediate-transaction helper, the startup lock and the terminal-state view.
import { randomBytes, randomUUID } from 'node:crypto';
import * as sdk from '@kynesyslabs/dacs';
import { canonicalize, identityBundleHash, isCanonicalClaimReference, isCanonicalJobId, sameCanonicalClaimIdentity, sha256Hex } from '@kynesyslabs/dacs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { SELLER_PROFILE, SESSION_CHALLENGE_LIFETIME_MS, sessionAdmissionProblem, twoSidedProfile } from './session-admission.mjs';
import { SellerTransportError, TERMINAL_CONTEXT_STATES } from './seller-transport-auth.mjs';
import { deepFreeze, isRecord } from '../util/plain-values.mjs';

const CHALLENGE_WINDOW_MS = 3_600_000;
/** The ledger's limits and their defaults; `limits` may override any of these names. */
export const CHALLENGE_LIMIT_DEFAULTS = Object.freeze({
  maxChallenges: 10_000, maxContextRecords: 10_000, maxPerBuyerPerHour: 5, maxPerHour: 12, maxPerJob: 16,
  maxStartsPerBuyerPerHour: 5, maxStartsPerHour: 12,
});
const ACCEPTED_KEYS = ['admission', 'admittedAt', 'buyerBundleHash', 'buyerBundleText', 'firstAdmission'];
const FIRST_ADMISSION_KEYS = ['challengeExpiresAt', 'checkedAt', 'generatedAt'];
const RFQ_ADMISSION_KEYS = ['challengeExpiresAt', 'checkedAt'];
const HASH = /^[0-9a-f]{64}$/;

const isHash = (value) => typeof value === 'string' && HASH.test(value);
const isUint = (value) => Number.isSafeInteger(value) && value >= 0;
const hasExactKeys = (value, sortedKeys) => isRecord(value) && Object.keys(value).sort().join() === sortedKeys.join();
const fail = (code, status = 409) => { throw new SellerTransportError(code, status); };
const refused = (code, status = 409, cause) => Object.freeze({ kind: 'refused', code, status, ...(cause === undefined ? {} : { cause }) });
const answerOf = ({ nonce, expiresAt }) => Object.freeze({ sessionNonce: nonce, expiresAt });
const ownerText = (owner) => (isRecord(owner) && typeof owner.generation === 'string' && owner.generation !== '' && typeof owner.attemptId === 'string' && owner.attemptId !== ''
  ? JSON.stringify({ generation: owner.generation, attemptId: owner.attemptId }) : null);
// A stored column that cannot be read back never matches or answers anything.
const parseColumn = (text) => { try { return text === null ? null : JSON.parse(text); } catch { return null; } };

// No asynchronous work may run inside SQLite: a promise is refused, and a rejected one is handled.
function requireSynchronous(value, name) {
  if (typeof value?.then !== 'function') return value;
  Promise.resolve(value).catch(() => {});
  throw new TypeError(`${name} must answer synchronously`);
}

const readCount = (value, name) => {
  if (!isUint(value)) throw new TypeError(`${name} must be a non-negative safe integer`);
  return value;
};

function validateIssueRequest(request, challengeScopeHash) {
  if (!isRecord(request) || !isCanonicalJobId(request.jobId)) fail('peer_job_invalid');
  const unknownMember = Object.keys(request).some((key) => key !== 'jobId' && key !== 'buyer');
  if (unknownMember || !isCanonicalClaimReference(request.buyer) || !isHash(challengeScopeHash)) fail('context_scope_invalid');
}

// The presenting claim of the accepted bundle when it is exactly the presentation this row was attempted with, else null: canonical
// bytes whose hash the row stored, for this nonce and canonical buyer, and the bundle hash callers derive from it.
function presenterOfRowBundle(accepted, row) {
  try {
    const bundle = JSON.parse(accepted.buyerBundleText);
    const exact = isRecord(bundle) && accepted.buyerBundleText === canonicalize(bundle) && sha256Hex(accepted.buyerBundleText) === row.presentationHash
      && bundle.sessionNonce === row.nonce && sameCanonicalClaimIdentity(bundle.presentedBy, row.buyer) && identityBundleHash(bundle) === accepted.buyerBundleHash;
    return exact ? bundle.presentedBy : null;
  } catch { return null; }
}

// Whether the retained admission still binds this row's job, the presenter and the record's bundle hash.
function admissionBindsRow(admission, buyerBundleHash, row, buyer, purchaseProfile) {
  if (!isRecord(admission) || admission.jobId !== row.jobId) return false;
  const participants = Array.isArray(admission.participants) ? admission.participants : [];
  const seller = participants.find((entry) => entry?.role === 'seller')?.claim;
  return sessionAdmissionProblem(admission, { jobId: row.jobId, buyer, buyerBundleHash, seller, listingPin: admission.listingPin, purchaseProfile }) === null;
}

function acceptedIsComplete(accepted, row, negotiated = false, purchaseProfile) {
  const keys = negotiated ? RFQ_ADMISSION_KEYS : FIRST_ADMISSION_KEYS;
  if (!hasExactKeys(accepted, ACCEPTED_KEYS) || typeof accepted.buyerBundleText !== 'string' || !isHash(accepted.buyerBundleHash) || !isUint(accepted.admittedAt)
    || !hasExactKeys(accepted.firstAdmission, keys) || !keys.every((key) => isUint(accepted.firstAdmission[key]))) return false;
  if (negotiated && (accepted.firstAdmission.challengeExpiresAt !== row.expiresAt
    || accepted.firstAdmission.checkedAt < row.issuedAt || accepted.firstAdmission.checkedAt >= row.expiresAt)) return false;
  if (negotiated && (!isHash(row.challengeScopeHash) || (negotiated !== true &&
    (!Array.isArray(accepted.admission?.participants) || accepted.admission.participants.find(p => p?.role === 'seller')?.claim !== negotiated.seller
      || canonicalize(accepted.admission.listingPin ?? null) !== canonicalize(negotiated.listingPin))))) return false;
  const presenter = presenterOfRowBundle(accepted, row);
  return presenter !== null && admissionBindsRow(accepted.admission, accepted.buyerBundleHash, row, presenter, purchaseProfile);
}

// The text to store for `record`: its own JSON form, checked as stored so the caller keeps no handle on it.
function acceptedText(record, row, negotiated) {
  try {
    const text = JSON.stringify(record);
    return acceptedIsComplete(JSON.parse(text), row, negotiated) ? text : null;
  } catch { return null; }
}

// Old operator acceptances kept a structured bundle. Preserve its canonical bytes and historical check time.
function legacyAcceptance(legacy) {
  try {
    const accepted = legacy.attempt.accepted;
    const admittedAt = accepted === undefined ? legacy.issuedAt : accepted.admittedAt;
    const buyerBundleHash = accepted === undefined ? legacy.buyerBundleHash : accepted.buyerBundleHash;
    const row = { nonce: legacy.sessionNonce, jobId: legacy.jobId, buyer: legacy.buyer, challengeScopeHash: null,
      issuedAt: legacy.issuedAt, expiresAt: legacy.expiresAt, state: 'accepted', presentationHash: legacy.attempt.presentationHash,
      owner: null, attemptedAt: admittedAt, failure: null, accepted: accepted === undefined ? null : {
        buyerBundleText: canonicalize(accepted.buyerBundle), buyerBundleHash, admission: accepted.admission, admittedAt,
        firstAdmission: { challengeExpiresAt: legacy.expiresAt, generatedAt: admittedAt, checkedAt: admittedAt } } };
    if (legacy.kind !== 'session-challenge' || legacy.attempt.admitted !== true || !isHash(row.nonce) || !isCanonicalJobId(row.jobId)
      || !isCanonicalClaimReference(row.buyer) || !isHash(row.presentationHash) || !isHash(buyerBundleHash)
      || ![row.issuedAt, row.expiresAt, admittedAt].every(isUint) || row.expiresAt <= row.issuedAt
      || (row.accepted !== null && !acceptedIsComplete(row.accepted, row))) fail('context_challenge_attempt_invalid');
    return { row, buyerBundleHash, admittedAt, retired: legacy.attempt.retired === true };
  } catch (error) {
    if (error instanceof SellerTransportError) throw error;
    fail('context_challenge_attempt_invalid');
  }
}

// The attempt as every answer compares it, each field read once: an absent scope is null, and a presentation hash that is not 64 lowercase hex is null.
const normaliseAttempt = ({ nonce, jobId, buyer, challengeScopeHash, presentationHash, path }) => ({
  nonce, jobId, buyer, path, challengeScopeHash: challengeScopeHash ?? null, presentationHash: isHash(presentationHash) ? presentationHash : null,
});

// Whether the attempt is the row's own party: its job, scope and canonical buyer.
const isRowParty = (row, input) => input.jobId === row.jobId
  && input.challengeScopeHash === row.challengeScopeHash && sameCanonicalClaimIdentity(row.buyer, input.buyer);

// A row is attempted and answered on the `context` path. The one other path is a continuation: the context step's row,
// read on `proposal` while it validates (`attempted`) or once it is `accepted`, and never written.
const CONTINUED_STATES = Object.freeze(['attempted', 'accepted']);
const onContextPath = (input) => input.path === 'context';
const isContinuation = (row, input) => input.path === 'proposal' && CONTINUED_STATES.includes(row.state);

// Whether a later challenge replaced `row`: one issued at or after its end. `jobRows` are the job's rows in the order they were issued.
const isReplaced = (jobRows, row) => jobRows.slice(jobRows.findIndex(({ nonce }) => nonce === row.nonce) + 1).some(({ issuedAt }) => issuedAt >= row.expiresAt);

function continuation(row, negotiated, purchaseProfile) {
  return acceptedIsComplete(row.accepted, row, negotiated, purchaseProfile) ? Object.freeze({ kind: 'continuation', accepted: row.accepted }) : refused('session_admission_unavailable', 503);
}

// The stored answer of a row past `issued`, by state. Each receives a row its party has already matched.
const REPLAY_ANSWERS = Object.freeze({
  accepted: (row, _strict, negotiated, purchaseProfile) => continuation(row, negotiated, purchaseProfile),
  attempted: () => refused('context_attempt_pending', 503),
  failed: (row, strict) => strict && row.failure?.code === 'unsupported' ? refused('unsupported') : refused('context_challenge_failed', 409, row.failure?.code),
});

// A row past `issued` answers only its own party presenting the stored presentation hash, on the context path or its one continuation;
// anyone else, any other path, or a state with no answer, finds it consumed. Under the strict rules the presentation a row was refused
// for as a mismatch gets that refusal again, whoever sends it and on either path.
function replayAnswer(row, input, strict, negotiated, purchaseProfile) {
  if (strict && row.failure?.code === 'context_challenge_mismatch' && input.presentationHash === row.presentationHash) return refused('context_challenge_mismatch');
  const matched = isRowParty(row, input) && (onContextPath(input) || isContinuation(row, input))
    && input.presentationHash === row.presentationHash && Object.hasOwn(REPLAY_ANSWERS, row.state);
  return matched ? REPLAY_ANSWERS[row.state](row, strict, negotiated, purchaseProfile) : refused('context_challenge_consumed');
}

/**
 * Creates the challenge ledger on the caller's SQLite handle and returns a frozen API.
 * `transaction(fn, rollback = false)` runs fn synchronously in BEGIN IMMEDIATE and returns its result.
 * `now()` is the seller clock in ms; `generation` identifies this process, drawn after the seller state
 * lock is held. `sessionState({ jobId })` is the store's synchronous observation adapter and answers with a state string or null.
 * Its unavailable-state errors propagate at issuance; reclamation treats them as unknown and retains the row.
 * `admissionCounts({ jobId })` returns `{ contextRecords, starts, buyerStarts(buyer) }`
 * over durable rows (`jobId` is the job being issued for, so a count may leave out a record that job already holds). `ready()` and `stopped()` are synchronous booleans; anything else fails closed.
 * `stopped()` is read again inside the issue and attempt transactions, before any write.
 * A job's challenges follow each other: one is replaced by the next, which is issued at or after its end. The newest decides for the job.
 * Entries: `issue(request, challengeScopeHash, authorization)` returns
 * `{ sessionNonce, expiresAt }` or throws SellerTransportError (a guard refusal keeps its own class);
 * `authorization.evaluationInputs` holds the route's canonical settings for a new challenge.
 * `authorization.assertStillLive()` is the route's final synchronous request and delegation expiry check;
 * it, the guard and the stop check also run before a reused live nonce is returned. Ordinary jobs can hold several issued scopes.
 * For a saved two-sided job or a price range, while a challenge is open its buyer gets it again for
 * the same scope and any other request is refused `context_challenge_mismatch`. Once it has expired only its own buyer may replace it, with
 * a scope the job has not used; a used one is refused `context_challenge_expired`. An answered newest challenge closes the job.
 * `attempt(input)` returns `{ kind: 'validate', owner }`, `{ kind: 'continuation', accepted }` or
 * `{ kind: 'refused', code, status, cause? }`. The row's party is its job, scope (absent counts as null) and
 * canonical buyer, with the presentation hash it stored. A row's path is `context`, plus one continuation: the row
 * read on `proposal`, only while `attempted` or once `accepted`, so the proposal continues the context step's acceptance.
 * An `accepted`, `attempted` or `failed` row answers its continuation, `context_attempt_pending` or
 * `context_challenge_failed` with the stored cause only to its party on one of its paths;
 * anyone else, or any other path or state, gets `context_challenge_consumed` and nothing is written. A nonce of another job
 * is `context_challenge_mismatch` in every state, with nothing written. The first attempt uses the row up, also when it is refused: by anyone
 * but the party or on `proposal` as `context_challenge_mismatch`, which the same presentation then gets again; after the job ended as
 * `context_job_closed`; by a seller that is not ready, stopped or without a usable clock with that code; late, or on a replaced row whatever
 * the clock says, as `context_challenge_expired`. A refusal or a failed validation also closes the challenges the row replaced as
 * `context_job_closed`, and an ended job every unfinished one; on a replaced row it closes that row alone.
 * For a one-sided job a 503 refusal and an attempt on `proposal` write nothing: the buyer may answer the challenge again.
 * Throws if the row changed under the lock. `accept` and `recordFailed` return whether the row was
 * `attempted` by that owner and changed; their `Within` forms need an open transaction and open none.
 * `accept` stores only the canonical bytes of the presentation the row was attempted with (its stored hash, its nonce
 * and its canonical buyer) and refuses any other record as `context_challenge_attempt_invalid`; a stored record
 * that does not match its row answers `session_admission_unavailable` on continuation.
 * `accept` also binds the job to the accepted presentation in the same transaction and throws
 * SellerTransportError `seller_job_bound` when another nonce already bound the job. `jobBinding(jobId)`
 * returns the detached frozen `{ jobId, nonce, buyer, presentationHash, buyerBundleHash, admittedAt }` or null.
 * Opening the ledger binds every job that has an `accepted` row and no binding yet (a store written before the
 * binding existed) to its earliest accepted row, by `attemptedAt` then nonce, before any caller or reclamation can run.
 * `closeLostValidations()` returns how many earlier-generation attempts it closed. `retained(nonce)`
 * returns a detached frozen row or null; its caller compares the buyer and the exact bundle bytes.
 * `retainedForSession(nonce)` also reads the permanent accepted proof after reclamation, for restoration only.
 * `importAccepted(legacy)` imports a verified signed legacy acceptance and its job binding atomically,
 * returning whether it was inserted. Only the durable state's authenticated iterator may supply it;
 * malformed evidence throws `context_challenge_attempt_invalid`, conflicts throw `seller_job_bound`.
 * Construction throws TypeError for an unusable port, generation or limit.
 */
export function createSellerChallengeLedger({ db, transaction, now, generation, limits = {}, sessionState, admissionCounts, ready, stopped, purchaseProfile, isNegotiated = () => false, rangeOf = () => null }) {
  const admissionScope = () => rangeOf() ?? (isNegotiated() === true);
  const savedProfile = (jobId) => { try { return purchaseProfile?.(jobId); } catch { return null; } };
  function twoSidedJob(jobId, rows) {
    return usesTwoSides(jobId, rows, savedProfile(jobId));
  }
  function usesTwoSides(jobId, rows, profile) {
    if (profile === null) fail('session_admission_unavailable', 503);
    try {
      if (profile !== undefined) return twoSidedProfile(profile);
      return issuedTwoSided(jobId, rows);
    }
    catch { fail('session_admission_unavailable', 503); }
  }
  // A price range keeps one open challenge per job, as a two-sided job does.
  const strictJob = (jobId, rows) => twoSidedJob(jobId, rows) || isNegotiated() === true;
  const capacity = { ...CHALLENGE_LIMIT_DEFAULTS, ...limits };
  const ports = [transaction, now, sessionState, admissionCounts, ready, stopped];
  if (!ports.every((port) => typeof port === 'function' && port.constructor.name !== 'AsyncFunction') || typeof generation !== 'string' || generation === ''
    || !Object.keys(limits).every((name) => Object.hasOwn(CHALLENGE_LIMIT_DEFAULTS, name)) || !Object.values(capacity).every((value) => isUint(value) && value > 0)) {
    throw new TypeError('the challenge ledger needs synchronous ports, a generation and positive known limits');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS kit_challenges (
    nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, buyer TEXT NOT NULL, challengeScopeHash TEXT,
    issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('issued', 'attempted', 'accepted', 'failed')),
    presentationHash TEXT, owner TEXT, attemptedAt INTEGER, failure TEXT, accepted TEXT, evaluationInputs TEXT);
    CREATE INDEX IF NOT EXISTS kit_challenges_job ON kit_challenges(jobId);
    CREATE TABLE IF NOT EXISTS kit_job_bindings (
    jobId TEXT PRIMARY KEY, nonce TEXT NOT NULL, buyer TEXT NOT NULL, presentationHash TEXT NOT NULL,
    buyerBundleHash TEXT NOT NULL, admittedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_accepted_challenges (nonce TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args).changes;
  const hasInputs = () => one("SELECT 1 FROM pragma_table_info('kit_challenges') WHERE name = 'evaluationInputs'");
  if (!hasInputs()) transaction(() => {
    if (!hasInputs()) db.exec('ALTER TABLE kit_challenges ADD COLUMN evaluationInputs TEXT');
  });
  // A store written before the bindings existed: bind each such job to its earliest accepted row. Nothing is written on a bound store.
  if (one("SELECT 1 FROM kit_challenges WHERE state = 'accepted' AND jobId NOT IN (SELECT jobId FROM kit_job_bindings)")) {
    run(`INSERT INTO kit_job_bindings (jobId, nonce, buyer, presentationHash, buyerBundleHash, admittedAt)
      SELECT jobId, nonce, buyer, presentationHash, json_extract(accepted, '$.buyerBundleHash'), json_extract(accepted, '$.admittedAt')
      FROM kit_challenges WHERE state = 'accepted' ORDER BY attemptedAt, nonce ON CONFLICT (jobId) DO NOTHING`);
  }
  // Keep the binding's exact accepted proof before any reclamation can remove its active row.
  if (one(`SELECT 1 FROM kit_challenges c JOIN kit_job_bindings b ON b.nonce = c.nonce
    WHERE c.state = 'accepted' AND c.nonce NOT IN (SELECT nonce FROM kit_accepted_challenges)`)) {
    transaction(() => {
      for (const row of all(`SELECT c.* FROM kit_challenges c JOIN kit_job_bindings b ON b.nonce = c.nonce
        WHERE c.state = 'accepted' AND c.nonce NOT IN (SELECT nonce FROM kit_accepted_challenges)`)) archiveWithin(decodedRow(row));
    });
  }

  function readClock(headroomMs = 0) {
    const time = now();
    if (!isUint(time) || !isUint(time + headroomMs)) fail('peer_clock_invalid', 503);
    return time;
  }

  function requireOpenTransaction(entry) {
    if (!db.inTransaction) throw new TypeError(`${entry} runs inside an open transaction`);
  }

  // Only an exact terminal state answers true. The store's observation adapter owns the session read.
  // Errors from the adapter and its cleanup barrier propagate.
  const isTerminal = (jobId) => TERMINAL_CONTEXT_STATES.has(sessionState({ jobId }));
  // Reclamation keeps rows, and an attempt may validate, when the session source is unavailable; observer failures still propagate.
  function isKnownTerminal(jobId) {
    try { return isTerminal(jobId); }
    catch (error) {
      if (error?.code !== 'session_admission_unavailable' || error.status !== 503) throw error;
      return false;
    }
  }

  function decodedRow(row) {
    // Keep the private settings out of retained and archived session evidence.
    delete row.evaluationInputs;
    return { ...row, owner: parseColumn(row.owner), failure: parseColumn(row.failure), accepted: parseColumn(row.accepted) };
  }

  function retained(nonce) {
    const row = isHash(nonce) ? one('SELECT * FROM kit_challenges WHERE nonce = ?', nonce) : undefined;
    return row ? deepFreeze(decodedRow(row)) : null;
  }

  const rowsOfJob = (jobId) => all('SELECT * FROM kit_challenges WHERE jobId = ? ORDER BY rowid', jobId);

  function archived(nonce) {
    return isHash(nonce) ? parseColumn(one('SELECT value FROM kit_accepted_challenges WHERE nonce = ?', nonce)?.value ?? null) : null;
  }

  function retainedForSession(nonce) {
    return retained(nonce) ?? deepFreeze(archived(nonce));
  }

  function archiveWithin(row) {
    requireOpenTransaction('archiveWithin');
    run('INSERT INTO kit_accepted_challenges VALUES (?, ?)', row.nonce, JSON.stringify(row));
  }

  function importAccepted(legacy) {
    const { row, buyerBundleHash, admittedAt, retired } = legacyAcceptance(legacy);
    return transaction(() => {
      const binding = jobBinding(row.jobId), existing = retained(row.nonce), proof = archived(row.nonce);
      if (binding && (binding.nonce !== row.nonce || !sameCanonicalClaimIdentity(binding.buyer, row.buyer)
        || binding.presentationHash !== row.presentationHash || binding.buyerBundleHash !== buyerBundleHash || binding.admittedAt !== admittedAt)) fail('seller_job_bound');
      if (existing || proof) {
        if (!binding || (existing && canonicalize(existing) !== canonicalize(row)) || (proof && canonicalize(proof) !== canonicalize(row))) fail('seller_job_bound');
        return false;
      }
      if (binding) fail('seller_job_bound');
      // A retired admission is history: its proof and binding stay, but it takes no active row, so it never charges challenge capacity.
      if (!retired) run(`INSERT INTO kit_challenges (nonce, jobId, buyer, challengeScopeHash, issuedAt, expiresAt, state,
        presentationHash, owner, attemptedAt, failure, accepted) VALUES (?, ?, ?, NULL, ?, ?, 'accepted', ?, NULL, ?, NULL, ?)`,
      row.nonce, row.jobId, row.buyer, row.issuedAt, row.expiresAt, row.presentationHash, row.attemptedAt, JSON.stringify(row.accepted));
      archiveWithin(row);
      run('INSERT INTO kit_job_bindings VALUES (?, ?, ?, ?, ?, ?)', row.jobId, row.nonce, row.buyer, row.presentationHash, buyerBundleHash, admittedAt);
      return true;
    });
  }

  // K1 steps 10-12: the rolling-hour limits and the per-job count.
  function enforceIssuanceLimits(buyer, jobCount, time) {
    const recent = all('SELECT buyer FROM kit_challenges WHERE issuedAt > ?', time - CHALLENGE_WINDOW_MS);
    if (recent.length >= capacity.maxPerHour) fail('context_challenge_limit', 429);
    if (recent.filter((row) => sameCanonicalClaimIdentity(row.buyer, buyer)).length >= capacity.maxPerBuyerPerHour) fail('buyer_context_challenge_limit', 429);
    if (jobCount >= capacity.maxPerJob) fail('context_challenge_capacity', 503);
  }

  // K1 step 13: the nonces to delete so the new row fits, chosen before anything is deleted.
  function planReclamation(time) {
    const needed = one('SELECT COUNT(*) AS n FROM kit_challenges').n - capacity.maxChallenges + 1;
    if (needed <= 0) return [];
    const plan = [];
    for (const row of all('SELECT nonce, jobId FROM kit_challenges WHERE expiresAt <= ? AND issuedAt <= ? ORDER BY issuedAt', time, time - CHALLENGE_WINDOW_MS)) {
      if (isKnownTerminal(row.jobId)) plan.push(row.nonce);
      if (plan.length === needed) return plan;
    }
    fail('context_challenge_capacity', 503);
  }

  // K1 steps 14-15: the context-record count, then the unpaid start counts.
  function enforceAdmissionLimits(buyer, jobId) {
    const counts = requireSynchronous(admissionCounts({ jobId }), 'admissionCounts');
    if (!isRecord(counts) || typeof counts.buyerStarts !== 'function') throw new TypeError('admissionCounts must answer { contextRecords, starts, buyerStarts(buyer) }');
    if (readCount(counts.contextRecords, 'contextRecords') >= capacity.maxContextRecords) fail('peer_context_capacity', 503);
    if (readCount(counts.starts, 'starts') >= capacity.maxStartsPerHour) fail('unpaid_start_limit', 429);
    if (readCount(requireSynchronous(counts.buyerStarts(buyer), 'buyerStarts'), 'buyerStarts') >= capacity.maxStartsPerBuyerPerHour) fail('buyer_unpaid_start_limit', 429);
  }

  // K1 step 16, for a new and a reused nonce alike: the guard and the stop again, then the route's final expiry check.
  function assertStillAllowed(authorization) {
    assertKitOperationAdmitted('issue');
    if (stopped() !== false) fail('seller_stopped', 503);
    requireSynchronous(authorization.assertStillLive(), 'assertStillLive');
  }

  // Only the buyer of the job's newest challenge replaces it, once it has expired and with a scope the job has not used.
  function assertReplaceable(jobRows, buyer, challengeScopeHash, time) {
    const newest = jobRows.at(-1);
    if (newest === undefined) return;
    if (!sameCanonicalClaimIdentity(newest.buyer, buyer)) fail('context_challenge_mismatch');
    if (jobRows.some((row) => row.challengeScopeHash === challengeScopeHash)) fail('context_challenge_expired');
    if (newest.expiresAt > time) fail('context_challenge_mismatch');
  }

  // K1 steps 7-17, inside the transaction: every refusal is decided before the first write.
  function issueInTransaction({ jobId, buyer }, challengeScopeHash, authorization, time, jobDeadline) {
    if (isTerminal(jobId)) fail('context_session_terminal');
    const jobRows = rowsOfJob(jobId), { evaluationInputs } = authorization;
    const strict = strictJob(jobId, [...jobRows, { buyer, challengeScopeHash, evaluationInputs }]);
    // Only a two-sided job or a price range can leave a superseded failure behind a newer issuance.
    const closed = strict
      ? jobRows.at(-1)?.state === 'failed' || jobRows.some(row => CONTINUED_STATES.includes(row.state))
      : jobRows.some(row => row.state !== 'issued');
    if (closed) fail('context_job_closed');
    const live = jobRows.find((row) => row.state === 'issued' && row.expiresAt > time && row.challengeScopeHash === challengeScopeHash
      && sameCanonicalClaimIdentity(row.buyer, buyer) && (!strict || !isReplaced(jobRows, row)));
    const expiresAt = time + SESSION_CHALLENGE_LIFETIME_MS;
    let reclaimed = [];
    if (!live) {
      if (strict) assertReplaceable(jobRows, buyer, challengeScopeHash, time);
      if (strict && jobDeadline !== null) {
        const refusal = sdk.newChallengeRefusal?.({ until: expiresAt }, { now: time, uncertainty: 0 }, jobDeadline);
        if (refusal === 'ends-after-job') fail('context_challenge_ends_after_job');
        if (refusal === 'already-ended') fail('context_challenge_already_ended', 503);
        if (refusal !== null) fail('session_admission_unavailable', 503);
      }
      enforceIssuanceLimits(buyer, jobRows.length, time);
      reclaimed = planReclamation(time);
      enforceAdmissionLimits(buyer, jobId);
    }
    // A reused nonce is answered only while the seller may still answer: it skips the counts and the writes, not step 16.
    assertStillAllowed(authorization);
    if (live) return answerOf(live);
    const nonce = randomBytes(32).toString('hex');
    for (const stale of reclaimed) run('DELETE FROM kit_challenges WHERE nonce = ?', stale);
    run(`INSERT INTO kit_challenges (nonce, jobId, buyer, challengeScopeHash, issuedAt, expiresAt, state, evaluationInputs)
      VALUES (?, ?, ?, ?, ?, ?, 'issued', ?)`, nonce, jobId, buyer, challengeScopeHash, time, expiresAt, evaluationInputs ?? null);
    return answerOf({ nonce, expiresAt });
  }

  // `onIssueWithin(answer, db)`, when given, runs in the issue's transaction after the nonce is chosen, new or reused, on this
  // ledger's own database; a throw or a promise from it rolls the issue back with whatever it wrote.
  function issueChallenge(request, challengeScopeHash, authorization, onIssueWithin, jobDeadline = null) {
    assertKitOperationAdmitted('issue');
    validateIssueRequest(request, challengeScopeHash);
    if (typeof authorization?.assertStillLive !== 'function') throw new TypeError('issue needs the final-liveness closure assertStillLive');
    if (onIssueWithin !== undefined && typeof onIssueWithin !== 'function') throw new TypeError('onIssueWithin must be a function when given');
    // A seller that is not ready, or has no room for a whole purchase, issues nothing.
    if (ready() !== true) fail('seller_not_ready', 503);
    // K1 step 6 refuses an unusable clock before the lock is taken. The lock can be waited for: expiry,
    // reuse and the written times use the clock read again once it is held.
    readClock(SESSION_CHALLENGE_LIFETIME_MS);
    return transaction(() => {
      const answer = issueInTransaction(request, challengeScopeHash, authorization, readClock(SESSION_CHALLENGE_LIFETIME_MS), jobDeadline);
      if (onIssueWithin !== undefined) requireSynchronous(onIssueWithin(answer, db), 'onIssueWithin');
      return answer;
    });
  }

  // A transition the lock guarantees changes exactly one row; anything else throws so the caller's transaction rolls back.
  function changeOne(sql, ...args) {
    if (run(sql, ...args) !== 1) throw new Error('the challenge row changed under the ledger lock');
  }

  // Closes unfinished rows of a job that takes no further answer; a closed validation loses its owner, so it can record nothing.
  function closeWithin(rows, at) {
    const failure = JSON.stringify({ code: 'context_job_closed', status: 409, at });
    for (const { nonce, state } of rows) changeOne("UPDATE kit_challenges SET state = 'failed', owner = NULL, failure = ? WHERE nonce = ? AND state = ?", failure, nonce, state);
  }
  const unansweredReplaced = (jobRows) => jobRows.filter((row) => row.state === 'issued' && isReplaced(jobRows, row));

  // K1 attempt step 7 on an `issued` row: the refusal the first attempt uses it up with, or null when it may validate. The order is
  // the contract: a stranger learns nothing about the job. Readiness and the stop are read again here, inside the transaction.
  function firstAttemptRefusal(row, input, time, replaced, strict) {
    if (!onContextPath(input) || !isRowParty(row, input)) return refused('context_challenge_mismatch');
    if (strict) {
      if (isKnownTerminal(row.jobId)) return refused('context_job_closed');
      if (ready() !== true) return refused('seller_not_ready', 503);
      if (stopped() !== false) return refused('seller_stopped', 503);
      if (!isUint(time)) return refused('peer_clock_invalid', 503);
    }
    if (replaced || time >= row.expiresAt) return refused('context_challenge_expired');
    return input.presentationHash === null ? refused('context_challenge_attempt_invalid') : null;
  }

  // K1 attempt steps 1-7; the order of these answers is the contract.
  function attemptInTransaction(input, seen, selection) {
    const row = retained(input.nonce);
    if (row === null) return refused('context_challenge_mismatch');
    const profile = savedProfile(row.jobId), jobRows = rowsOfJob(row.jobId);
    const twoSided = usesTwoSides(row.jobId, jobRows, profile);
    // A price range follows the strict rules of a two-sided job.
    const strict = twoSided || isNegotiated() === true;
    if (selection) selection.twoSided = twoSided;
    if (strict && row.jobId !== input.jobId) return refused('context_challenge_mismatch');
    if (!strict && !isUint(seen)) fail('peer_clock_invalid', 503);
    const time = strict ? now() : readClock();
    if (row.state !== 'issued') return replayAnswer(row, input, strict, admissionScope(), profile);
    // Phase 0 leaves the nonce issued at these three barriers.
    if (!strict) {
      if (ready() !== true) return refused('seller_not_ready', 503);
      if (stopped() !== false) return refused('seller_stopped', 503);
      if (input.path === 'proposal') return refused('context_challenge_mismatch');
    }
    const replaced = strict && isReplaced(jobRows, row);
    const refusal = firstAttemptRefusal(row, input, time, replaced, strict);
    if (refusal !== null) {
      const { code, status } = refusal, at = isUint(time) ? time : null;
      changeOne("UPDATE kit_challenges SET state = 'failed', presentationHash = ?, attemptedAt = ?, failure = ? WHERE nonce = ? AND state = 'issued'",
        input.presentationHash, at, JSON.stringify({ code, status, at }), row.nonce);
      if (code === 'context_job_closed') closeWithin(jobRows.filter(({ nonce, state }) => nonce !== row.nonce && ['issued', 'attempted'].includes(state)), at);
      else if (strict && !replaced) closeWithin(unansweredReplaced(jobRows), at);
      return refusal;
    }
    const owner = Object.freeze({ generation, attemptId: randomUUID() });
    changeOne("UPDATE kit_challenges SET state = 'attempted', presentationHash = ?, owner = ?, attemptedAt = ? WHERE nonce = ? AND state = 'issued'",
      input.presentationHash, ownerText(owner), time, row.nonce);
    return Object.freeze({ kind: 'validate', owner });
  }

  function attempt(input, onAttemptWithin) {
    if (!isRecord(input) || (input.path !== 'context' && input.path !== 'proposal')) throw new TypeError('attempt needs an input naming its path, context or proposal');
    const normalised = normaliseAttempt(input), seen = now();
    if (!isUint(seen)) {
      const job = retained(normalised.nonce)?.jobId ?? normalised.jobId;
      if (!isCanonicalJobId(job) || !strictJob(job, rowsOfJob(job))) fail('peer_clock_invalid', 503);
    }
    return transaction(() => {
      // Share this job's choice under the lock without changing the public ledger answer.
      const selection = onAttemptWithin === undefined ? null : {};
      const answer = attemptInTransaction(normalised, seen, selection);
      if (selection) requireSynchronous(onAttemptWithin(answer, db, selection.twoSided), 'onAttemptWithin');
      return answer;
    });
  }

  // The row this exact attempt owns, or null: only this generation's owner can ever advance a validation.
  function ownedAttempt(owner, nonce) {
    const text = ownerText(owner);
    if (text === null || owner.generation !== generation || !isHash(nonce)) return null;
    return one("SELECT * FROM kit_challenges WHERE nonce = ? AND state = 'attempted' AND owner = ?", nonce, text) ?? null;
  }

  function acceptWithin(owner, nonce, record) {
    requireOpenTransaction('acceptWithin');
    const row = ownedAttempt(owner, nonce);
    if (row === null) return false;
    const text = acceptedText(record, row, admissionScope());
    if (text === null) fail('context_challenge_attempt_invalid');
    if (one('SELECT 1 FROM kit_job_bindings WHERE jobId = ?', row.jobId)) fail('seller_job_bound');
    if (run("UPDATE kit_challenges SET state = 'accepted', accepted = ? WHERE nonce = ? AND state = 'attempted' AND owner = ?", text, nonce, row.owner) !== 1) return false;
    archiveWithin(retained(nonce));
    const { buyerBundleHash, admittedAt } = JSON.parse(text);
    const jobRows = rowsOfJob(row.jobId), stale = unansweredReplaced(jobRows);
    if (stale.length && strictJob(row.jobId, jobRows)) closeWithin(stale, admittedAt);
    run('INSERT INTO kit_job_bindings (jobId, nonce, buyer, presentationHash, buyerBundleHash, admittedAt) VALUES (?, ?, ?, ?, ?, ?)',
      row.jobId, nonce, row.buyer, row.presentationHash, buyerBundleHash, admittedAt);
    return true;
  }

  function jobBinding(jobId) {
    const binding = typeof jobId === 'string' ? one('SELECT * FROM kit_job_bindings WHERE jobId = ?', jobId) : undefined;
    return binding ? deepFreeze({ ...binding }) : null;
  }

  // Entry requires the active acceptance, its immutable proof and the job's unique binding.
  function acceptedForEntry(input) {
    if (isNegotiated() !== true || !isHash(input?.challengeScopeHash) || !isHash(input.presentationHash)) return false;
    const row = retained(input.nonce);
    if (row?.state !== 'accepted' || row.buyer !== input.buyer || !isRowParty(row, input)
        || row.presentationHash !== input.presentationHash || !acceptedIsComplete(row.accepted, row, admissionScope(), savedProfile(row.jobId))) return false;
    const binding = jobBinding(row.jobId);
    return binding?.nonce === row.nonce && binding.buyer === row.buyer && binding.presentationHash === row.presentationHash
      && binding.buyerBundleHash === row.accepted.buyerBundleHash && binding.admittedAt === row.accepted.admittedAt
      && canonicalize(archived(row.nonce)) === canonicalize(row);
  }

  function recordFailedWithin(owner, nonce, code, status = 409) {
    requireOpenTransaction('recordFailedWithin');
    if (typeof code !== 'string' || code === '' || !Number.isInteger(status) || status < 400 || status > 599) fail('context_challenge_attempt_invalid');
    const row = ownedAttempt(owner, nonce);
    if (row === null) return false;
    const at = readClock();
    if (run("UPDATE kit_challenges SET state = 'failed', failure = ? WHERE nonce = ? AND state = 'attempted' AND owner = ?",
      JSON.stringify({ code, status, at }), nonce, row.owner) !== 1) return false;
    const jobRows = rowsOfJob(row.jobId);
    if (strictJob(row.jobId, jobRows)) closeWithin(unansweredReplaced(jobRows), at);
    return true;
  }

  function closeLostValidations() {
    readClock();
    return transaction(() => run("UPDATE kit_challenges SET state = 'failed', failure = ? WHERE state = 'attempted' AND json_extract(owner, '$.generation') IS NOT ?",
      JSON.stringify({ code: 'validator_lost', status: 409, at: readClock() }), generation));
  }

  return Object.freeze({
    issue: issueChallenge,
    attempt,
    accept: (owner, nonce, record) => transaction(() => acceptWithin(owner, nonce, record)),
    acceptWithin,
    acceptedForEntry,
    recordFailed: (owner, nonce, code, status) => transaction(() => recordFailedWithin(owner, nonce, code, status)),
    recordFailedWithin,
    closeLostValidations,
    retained,
    retainedForSession,
    importAccepted,
    jobBinding,
  });
}


// The identity route may run before admission. Only this job's retained inputs or
// purchase profile can select the extra checks, never the active host profile.
function issuedTwoSided(jobId, rows) {
  // Before admission the route keeps the verified tuple in this job's challenge inputs.
  // Older challenges have no inputs or only the seller's document versions.
  let issued;
  for (const { evaluationInputs, buyer, challengeScopeHash } of rows) {
    if (evaluationInputs == null) continue;
    const saved = JSON.parse(evaluationInputs);
    if (saved.jobId !== jobId || saved.buyer !== buyer || saved.challengeScopeHash !== challengeScopeHash ||
        canonicalize(saved) !== evaluationInputs || saved.profile == null) fail('session_admission_unavailable', 503);
    const current = canonicalize(saved.profile) !== canonicalize(SELLER_PROFILE) && twoSidedProfile(saved.profile);
    if (issued !== undefined && issued !== current) fail('session_admission_unavailable', 503);
    issued = current;
  }
  return issued === true;
}

export function twoSidedChallenge(db, jobId, challenges) {
  try {
    const kept = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId);
    if (kept) {
      const profile = JSON.parse(kept.profile);
      if (!profile || canonicalize(profile) !== kept.profile) fail('session_admission_unavailable', 503);
      return twoSidedProfile(profile);
    }
    // A counter with no matching job still charges the connection.
    if (challenges?.length === 0) return undefined;
    const rows = challenges ?? db.prepare('SELECT buyer, challengeScopeHash, evaluationInputs FROM kit_challenges WHERE jobId = ?').all(jobId);
    return issuedTwoSided(jobId, rows);
  } catch { fail('session_admission_unavailable', 503); }
}
