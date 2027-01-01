// The buyer's side of the two identity checks of a purchase. It gives the seller the buyer's challenge, checks the seller's answer
// and saves every step in the purchase database; and it prepares the buyer's own answer to the seller's challenge.
//
// What a message does is decided by the SDK's challenge functions; this file saves their decisions. It sends and reads nothing over a
// network. No nonce, signature or claim goes into an error text. `refusal` is for the buyer's own records; the other side is told
// only `reply`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  acceptedChallenge, admitRawJson, canonicalize, challengeDigest, checkPresentation, closeOpenChallenges, decideAnswer, decideAsk, decideCheck,
  expectedEvaluations, isInTime, nonceIsUsedUp, parseCanonicalClaimReference, sameCanonicalClaimIdentity, sha256Hex,
} from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';
import { isRecord } from './chain.mjs';
import { buildUnsignedIdentityBundle } from './listing.mjs';

/** How long a challenge of the buyer can be answered, in milliseconds; the same as the seller's. */
export const BUYER_CHALLENGE_LIFETIME_MS = 600_000;
/** Refused messages for one connection or one job in the window, and the size of one message. */
export const IDENTITY_MESSAGE_LIMITS = Object.freeze({ refused: 20, windowMs: 60_000, bytes: 65_536 });

const MAX_CONNECTION_PLACES = 1_000;
const SAVE_AGAIN_MS = 250;
const SQLITE_BUSY = 5;
const REQUEST_KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const reply = (status, code) => Object.freeze({ status, code });
// Also what anybody but the job's seller is told, so that nobody learns whether a job or a nonce is real.
const MISMATCH = reply(409, 'context_challenge_mismatch');
const CLOSED = reply(409, 'context_job_closed');
const FAILED = reply(409, 'context_challenge_failed');
const PENDING = reply(503, 'context_attempt_pending');
const REPLIES = {
  'too-many': reply(429, 'buyer_rate_limited'), 'too-large': reply(413, 'body_too_large'), malformed: reply(400, 'bad_json'), 'sender-unknown': MISMATCH,
  'request-key-invalid': reply(400, 'request_key_invalid'), 'other-evaluation': MISMATCH, 'request-used': MISMATCH, 'still-open': PENDING,
  'already-answered': CLOSED, 'job-closed': CLOSED, 'job-deadline-passed': CLOSED, 'ends-after-job': CLOSED,
  'no-issued-nonce': MISMATCH, 'wrong-sender': MISMATCH, late: reply(409, 'context_challenge_expired'), 'unsupported-kind': reply(409, 'unsupported'),
  'control-failed': FAILED, 'check-lost': FAILED, 'check-superseded': FAILED, 'being-checked': PENDING, 'already-used': reply(409, 'context_challenge_consumed'),
};
const refuse = (refusal) => ({ refusal, reply: REPLIES[refusal] });

function readMessage(bytes) {
  try {
    const message = admitRawJson(bytes, { maxBytes: IDENTITY_MESSAGE_LIMITS.bytes });
    return isRecord(message) && typeof message.jobId === 'string' ? message : null;
  } catch { return null; }
}

const codeDigest = (code) => createHash('sha256').update(typeof code === 'string' ? code : '').digest();
// Every open code is compared in full, also after a hit, so the time tells nothing about them.
function isOpenCode(code, open) {
  const given = codeDigest(code);
  return open.reduce((found, { nonce }) => timingSafeEqual(codeDigest(nonce), given) || found, false);
}

const isSeller = (job, claim) => sameCanonicalClaimIdentity(claim, job.session.parties.seller);

const changedRow = () => new OperationError('invalid_state', 'a saved identity challenge is not as it was written');
// The digest is compared before the text is parsed, because a parser's error quotes the text.
function savedChallenge({ challenge, digest, state, request, owner, why }) {
  if (sha256Hex(challenge) !== digest) throw changedRow();
  return { challenge: JSON.parse(challenge), state, request, owner, why };
}

// What a message with a used nonce is told, or null for an open one. A saved reason is repeated only for the bytes it was given for.
function savedReason({ state, why, answer_hash: answered }, hash) {
  if (state === 'issued') return null;
  if (why === 'job-stopped') return 'job-closed';
  if (state === 'accepted' || answered !== hash) return 'already-used';
  return state === 'attempted' ? 'being-checked' : why;
}

/**
 * Opens the buyer's challenges in the purchase database `db`, whose schema has the tables `identity_challenges` and `identity_refusals`.
 * `store` is the package's SQLite purchase store. `jobs.read(jobId)` gives `{ operationId, standing, deadline, session, requirements }` or
 * null, and `jobs.end(operationId, why)` ends an unpaid job; both run in the transaction that is open. `clock()` gives `{ now, uncertainty }`.
 * A check whose process is provably gone is closed as lost before this resolves.
 * @throws {OperationError} purchase_store_busy while another process holds the database: this step was not saved, and the same call may be made again.
 */
export async function openBuyerPresentation({ db, store, jobs, clock, pause = sleep }) {
  // Imported here because it loads node:sqlite, which Node 20 lacks.
  const { OS_IDENTITY, PROCESS_LEASE_ID, classifyHolder, formatHolderInstance, takeLease } = await import('../wallet/holder-incarnation.mjs');
  const { transaction } = purchaseStore(store);
  const { file } = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
  const leases = dirname(file);
  if (file) takeLease(leases);
  const newOwner = () => formatHolderInstance(randomBytes(16).toString('hex'), { pid: process.pid, process: PROCESS_LEASE_ID, namespace: OS_IDENTITY.self });
  const machineTime = () => new Date(OS_IDENTITY.now()).toISOString();

  const rowsOf = db.prepare('SELECT c.* FROM operations o JOIN identity_challenges c ON c.operation_id = o.id WHERE o.job_id = ? ORDER BY c.position');
  const openCodes = db.prepare("SELECT c.nonce FROM operations o JOIN identity_challenges c ON c.operation_id = o.id WHERE o.job_id = ? AND c.state = 'issued'");
  const unfinished = db.prepare("SELECT o.job_id, c.owner, c.answered_at FROM identity_challenges c JOIN operations o ON o.id = c.operation_id WHERE c.state = 'attempted'");
  const insert = db.prepare(`INSERT INTO identity_challenges (nonce, operation_id, position, request, digest, challenge, state, issued_at)
    VALUES (:nonce, :operationId, :position, :request, :digest, :challenge, 'issued', :at)`);
  const update = db.prepare(`UPDATE identity_challenges SET state = :to, owner = :owner, why = :why, answer = :answer, answer_hash = coalesce(:hash, answer_hash),
    answered_at = coalesce(:answeredAt, answered_at), finished_at = :finishedAt WHERE digest = :challenge AND state = :from AND owner IS :fromOwner`);
  const living = `at > :now - ${IDENTITY_MESSAGE_LIMITS.windowMs} AND at <= :now`;
  const sourcePlaces = db.prepare(`SELECT count(*) AS places FROM identity_refusals WHERE source = :source AND ${living}`);
  const connectionPlaces = db.prepare(`SELECT count(*) AS places FROM identity_refusals WHERE source > 'connection ' AND source < 'connection!' AND ${living}`);
  const removeExpired = db.prepare(`DELETE FROM identity_refusals WHERE at <= :now - ${IDENTITY_MESSAGE_LIMITS.windowMs} OR at > :now`);
  const insertPlace = db.prepare('INSERT INTO identity_refusals (source, at) VALUES (:source, :at)');
  const removePlace = db.prepare('DELETE FROM identity_refusals WHERE place = :place AND source = :source AND at = :at');

  function withBusyError(work) {
    try { return work(); } catch (error) {
      if ((error?.errcode & 0xff) !== SQLITE_BUSY) throw error;
      throw new OperationError('purchase_store_busy', 'the purchase database is busy; this step was not saved', undefined, { cause: error });
    }
  }
  const commit = (work) => withBusyError(() => transaction(db, work));
  // The same result is saved again until the job's deadline. A busy database never makes it a failed check.
  async function commitUntil(deadline, work) {
    for (;;) {
      try { return commit(work); } catch (error) {
        if (error?.code !== 'purchase_store_busy' || !isInTime(clock(), deadline)) throw error;
      }
      await pause(SAVE_AGAIN_MS);
    }
  }

  function load(jobId) {
    const job = jobs.read(jobId), rows = job ? rowsOf.all(jobId) : [];
    return { job, rows, history: job && { job: job.standing, deadline: job.deadline, challenges: rows.map(savedChallenge) } };
  }
  // Runs in a transaction: all changes and the end of the job are saved together, or none of them.
  function saveDecision(job, { changes, endsJob }, { hash = null, text = null } = {}) {
    const at = machineTime();
    for (const { challenge, from, fromOwner, to, owner, why } of changes) {
      const answered = why === 'job-stopped' ? null : hash;
      const saved = update.run({ challenge, from, fromOwner, to, owner, why, answer: to === 'accepted' ? text : null, hash: answered,
        answeredAt: answered && at, finishedAt: to === 'attempted' ? null : at });
      if (saved.changes !== 1) throw changedRow();
    }
    if (endsJob) jobs.end(job.operationId, changes[0].why);
  }

  // Places a busy database did not take back yet.
  const returned = new Set();
  function giveBack(place) {
    if (place) returned.add(place);
    if (!returned.size) return;
    try { commit(() => { for (const each of returned) removePlace.run(each); }); } catch (error) {
      if (error?.code === 'purchase_store_busy') return;
      throw error;
    }
    returned.clear();
  }
  function takePlace({ connection, jobId, code }) {
    giveBack();
    const pick = () => (jobId !== undefined && isOpenCode(code, openCodes.all(jobId)) ? `job ${jobId}` : `connection ${connection}`);
    const isFull = (source, now) => (source.startsWith('connection ') && connectionPlaces.get({ now }).places >= MAX_CONNECTION_PLACES)
      || sourcePlaces.get({ source, now }).places >= IDENTITY_MESSAGE_LIMITS.refused;
    // A full counter is seen without the lock, so a flood writes nothing.
    if (withBusyError(() => isFull(pick(), clock().now))) return null;
    return commit(() => {
      // Both are read again: another process may have taken the answer or a place during the wait for the lock.
      const at = clock().now, source = pick();
      removeExpired.run({ now: at });
      if (isFull(source, at)) return null;
      return { place: Number(insertPlace.run({ source, at }).lastInsertRowid), source, at };
    });
  }

  // `sender` is asked only after a place was taken, because proving a sender costs a signature check. A refusal below 500 keeps the place.
  async function admit({ connection, sender, bytes }, act) {
    const count = (refusal) => { takePlace({ connection }); return refuse(refusal); };
    if (bytes.byteLength > IDENTITY_MESSAGE_LIMITS.bytes) return count('too-large');
    const message = readMessage(bytes);
    if (!message) return count('malformed');
    const place = takePlace({ connection, jobId: message.jobId, code: message.identityBundle?.sessionNonce });
    if (place === null) return refuse('too-many');
    let result;
    try {
      const claim = await sender();
      result = parseCanonicalClaimReference(claim)?.identity ? await act(message, claim) : refuse('sender-unknown');
      return result;
    } finally { if (!(result?.reply?.status < 500)) giveBack(place); }
  }

  async function giveChallenge({ jobId, buyer, seller, idempotencyKey: request }, claim) {
    if (typeof request !== 'string' || !REQUEST_KEY.test(request)) return refuse('request-key-invalid');
    return commit(() => {
      const time = clock(), { job, history } = load(jobId);
      if (!job || !isSeller(job, claim) || !isSeller(job, seller) || !sameCanonicalClaimIdentity(buyer, job.session.parties.buyer)) return refuse('other-evaluation');
      const expected = expectedEvaluations(job.session, job.requirements);
      if (!expected.ok) return refuse('other-evaluation');
      const nonce = randomBytes(32).toString('hex');
      const { refusal, challenge, save } = decideAsk(history, { request, evaluation: expected.evaluations.buyerAboutSeller, nonce, lifetime: BUYER_CHALLENGE_LIFETIME_MS }, time);
      // The seller lets a request key go only when it is given the expired challenge of that key.
      const newest = history.challenges.at(-1);
      const expired = refusal === 'request-used' && newest.request === request && newest.state === 'issued' ? newest.challenge : null;
      if (refusal && !expired) return refuse(refusal);
      if (save) insert.run({ nonce, operationId: job.operationId, position: history.challenges.length + 1, request, digest: challengeDigest(challenge), challenge: canonicalize(challenge), at: machineTime() });
      const { for: { evaluator, subject }, nonce: sessionNonce, until: expiresAt } = challenge ?? expired;
      return { refusal: null, challenge: { issuer: evaluator, jobId, seller: subject, sessionNonce, expiresAt } };
    });
  }

  // The accepted answer from its saved row, or null. The saved text is checked again, so a changed one is never handed on.
  function handOn(jobId) {
    const { rows, history } = load(jobId), saved = history && acceptedChallenge(history);
    if (!saved) return null;
    const { answer, answer_hash: hash, digest } = rows[history.challenges.indexOf(saved)];
    const bundle = sha256Hex(answer) === hash ? JSON.parse(answer) : null, { claims } = checkPresentation(bundle, saved.challenge);
    if (!claims) throw changedRow();
    return { presented: { for: saved.challenge.for, challenge: digest, bundle }, claims };
  }

  async function takeAnswer({ jobId, identityBundle }, claim) {
    if (!isRecord(identityBundle)) return refuse('malformed');
    const text = JSON.stringify(identityBundle), hash = sha256Hex(text), owner = newOwner(), nonce = identityBundle.sessionNonce;
    // The nonce is used up, or the refusal saved, before anything is checked.
    const { refusal, toSeller, deadline, challenge } = commit(() => {
      const time = clock(), { job, rows, history } = load(jobId), row = rows.find((each) => each.nonce === nonce);
      if (!row) return { refusal: 'no-issued-nonce' };
      const saved = { toSeller: isSeller(job, claim), deadline: job.deadline, challenge: savedChallenge(row).challenge }, repeated = savedReason(row, hash);
      if (repeated) return { ...saved, refusal: repeated };
      const decision = decideAnswer(history, { job: jobId, sender: claim, nonce, owner }, time);
      saveDecision(job, decision, { hash });
      return { ...saved, refusal: decision.refusal };
    });
    if (refusal) return toSeller ? refuse(refusal) : { refusal, reply: MISMATCH };
    const check = checkPresentation(JSON.parse(text), challenge);
    const outcome = check.ok ? 'proved' : check.refusal === 'unsupported-kind' ? 'unsupported' : 'failed';
    const failed = await commitUntil(deadline, () => {
      const { job, history } = load(jobId);
      let decision = decideCheck(history, { owner, outcome });
      if (!decision.refusal && jobs.admit && jobs.admit(jobId, { bundle: identityBundle }) !== true) {
        decision = decideCheck(history, { owner, outcome: 'failed' });
      }
      saveDecision(job, decision, { text });
      return decision.refusal;
    });
    if (failed) return refuse(failed);
    const accepted = await commitUntil(deadline, () => handOn(jobId));
    return accepted ? { refusal: null, accepted } : refuse('job-closed');
  }

  for (const { job_id: jobId, owner, answered_at: acquiredAt } of withBusyError(() => unfinished.all())) {
    if (classifyHolder(leases, { instance: owner, pid: Number(owner.split(':')[1]), acquiredAt }) !== 'exited') continue;
    commit(() => {
      const { job, history } = load(jobId);
      saveDecision(job, decideCheck(history, { owner, outcome: 'lost' }));
    });
  }

  return Object.freeze({
    issue: (input) => admit(input, giveChallenge),
    receive: (input) => admit(input, takeAnswer),
    limited: admit,
    accepted: (jobId) => commit(() => handOn(jobId)),
    nonceStanding(jobId, nonce) {
      const challenges = withBusyError(() => rowsOf.all(jobId)).map(savedChallenge);
      if (!challenges.some(({ challenge }) => challenge.nonce === nonce)) return 'unknown';
      return nonceIsUsedUp({ challenges }, nonce) ? 'used-up' : 'open';
    },
    /** Belongs in the transaction that ends the job. */
    closeChallenges(jobId) {
      commit(() => saveDecision(null, { changes: closeOpenChallenges({ challenges: rowsOf.all(jobId).map(savedChallenge) }), endsJob: false }));
    },
  });
}

/**
 * Prepares the buyer's own answer to the seller's `challenge` (`{ sessionNonce, expiresAt }`), once for a purchase. `protocol` is the
 * purchase's saved protocol state, `issuer` the party that was proved to have sent the challenge and `job` the job it was sent for.
 * `claims` are the claims the person chose to show, `[]` for none. Save `patch` first; show `message` to the wallet only when that save succeeded.
 */
export function prepareBuyerAnswer(protocol, { evaluation, issuer, job, challenge, address, time, claims }) {
  if (protocol.buyerBundle) return { refusal: 'already-signed' };
  if (protocol.identity) return { refusal: 'already-asked' };
  if (!sameCanonicalClaimIdentity(issuer, evaluation.evaluator) || job !== evaluation.session.job) return { refusal: 'wrong-issuer' };
  if (!isInTime(time, challenge.expiresAt)) return { refusal: 'late' };
  const identity = buildUnsignedIdentityBundle({ address, presentedAt: time.now, sessionNonce: challenge.sessionNonce, claims });
  return { refusal: null, patch: { challenge, identity }, message: identity.message };
}

/** The buyer's own signed answer to the seller's saved challenge, or null before it is signed. */
export function buyerPresented({ buyerBundle, challenge }, evaluation) {
  if (!buyerBundle) return null;
  return { for: evaluation, challenge: challengeDigest({ for: evaluation, nonce: challenge.sessionNonce, until: challenge.expiresAt }), bundle: buyerBundle };
}

/** Whether the seller's authenticated reply to the buyer's answer is saved. Until then the buyer's bundle stays between the two parties. */
export const buyerNonceIsUsedUp = (protocol) => Boolean(protocol.sessionCommandCapability);
