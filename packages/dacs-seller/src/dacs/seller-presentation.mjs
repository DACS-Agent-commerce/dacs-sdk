import { createHash, timingSafeEqual } from 'node:crypto';
import * as sdk from '@kynesyslabs/dacs';
import { canonicalize, sameCanonicalClaimIdentity as same } from '@kynesyslabs/dacs';
import { twoSidedProfile } from './session-admission.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { twoSidedChallenge } from './seller-challenge-ledger.mjs';

const fail = (code, status = 409, cause) => { throw new SellerTransportError(code, status, { cause }); };
const uint = (value) => Number.isSafeInteger(value) && value >= 0;
const unsupported = (bundle) => fail('unsupported', 409, bundle.presentation.kind);

// Take the whole saved evaluation while the attempt holds the write lock. An unreadable answer rolls back the mark.
function evaluationFor({ jobId, buyer }, { seller, savedEvaluation }) {
  if (savedEvaluation === null) fail('session_admission_unavailable', 503);
  try {
    const saved = savedEvaluation(jobId);
    if (typeof saved?.then === 'function') Promise.resolve(saved).catch(() => {});
    else {
      const evaluation = JSON.parse(canonicalize(saved));
      const { session, evaluator, subject, requirement } = evaluation;
      if (session.job === jobId && same(session.parties.seller, seller) && same(session.parties.buyer, buyer)
        && same(evaluator, seller) && same(subject, buyer) && typeof requirement === 'string' && /^[a-f0-9]{64}$/.test(requirement)) return evaluation;
    }
  } catch { /* No admission without a readable saved session. */ }
  fail('session_admission_unavailable', 503);
}

export function attemptBuyerAnswer(ledger, input, bundle, use) {
  let evaluation, twoSided;
  const result = ledger.attempt(input, (answer, _db, selected) => {
    if (answer.kind === 'refused') return;
    if (typeof selected !== 'boolean') fail('session_admission_unavailable', 503);
    twoSided = selected;
    if (twoSided && answer.kind === 'validate') evaluation = evaluationFor(input, use);
  });
  if (result.kind === 'refused') {
    if (result.code === 'unsupported') unsupported(bundle);
    fail(result.code, result.status, result.cause);
  }
  if (twoSided === undefined) fail('session_admission_unavailable', 503);
  return { ...result, twoSided, evaluation };
}

export const challengeOfRow = ({ nonce, expiresAt }, evaluation) => ({ for: evaluation, nonce, until: expiresAt });

export function checkAnswer(bundle, challenge) {
  const result = sdk.checkPresentation(bundle, challenge);
  if (!result.ok) {
    if (result.refusal === 'unsupported-kind') unsupported(bundle);
    if (result.refusal === 'wrong-presenter') fail('peer_context_mismatch');
    if (result.refusal === 'other-nonce') fail('context_challenge_mismatch');
    fail('buyer_bundle_unauthenticated');
  }
  return { presented: { for: challenge.for, challenge: sdk.challengeDigest(challenge), bundle }, claims: result.claims };
}

export function prepareSellerAnswer(issued, { evaluation, identity, now }) {
  const { parties, job } = evaluation.session;
  if (!same(issued?.issuer, parties.buyer) || issued.jobId !== job || !same(issued.seller, parties.seller)
    || !same(evaluation.evaluator, parties.buyer) || !same(evaluation.subject, parties.seller) || !same(identity.presentedBy, parties.seller)
    || typeof issued.sessionNonce !== 'string' || !/^[a-f0-9]{32,}$/.test(issued.sessionNonce)
    || !uint(now) || !sdk.isInTime({ now, uncertainty: 0 }, issued.expiresAt)) fail('seller_challenge_invalid');
  const bundle = { ...identity, presentedAt: now, sessionNonce: issued.sessionNonce };
  delete bundle.presentation;
  return { challenge: { for: evaluation, nonce: issued.sessionNonce, until: issued.expiresAt }, bundle, signedBytes: sdk.presentationSignedBytes(bundle) };
}

export function buyerBundleMayLeave(ledger, nonce) {
  const row = ledger.retained(nonce);
  return row !== null && sdk.isUsedUp(row.state);
}

const digest = (text) => createHash('sha256').update(text).digest();
function isOpenCode(code, rows) {
  const given = digest(typeof code === 'string' ? code : '');
  return rows.reduce((hit, row) => timingSafeEqual(given, digest(row.nonce)) || hit, false);
}

export function createRefusedMessageLimit({ db, transaction, now }) {
  // A delayed answer must never free a place that was recycled after expiry.
  db.exec(`CREATE TABLE IF NOT EXISTS kit_refused_messages (place INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_refused_messages_source ON kit_refused_messages(source, at)`);
  const delegated = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'seller_delegated_challenge_use'");
  let direct, joined;
  function challenges(jobId) {
    if (!joined && !delegated.get()) {
      direct ??= db.prepare(`SELECT buyer, challengeScopeHash, evaluationInputs,
        CASE WHEN state = 'issued' THEN nonce END AS nonce FROM kit_challenges WHERE jobId = ?`);
      return direct.all(jobId);
    }
    joined ??= db.prepare(`SELECT c.buyer, c.challengeScopeHash, c.evaluationInputs,
      CASE WHEN c.state = 'issued' AND (u.state IS NULL OR u.state != 'consumed') THEN c.nonce END AS nonce
      FROM kit_challenges c LEFT JOIN seller_delegated_challenge_use u ON u.jobId = c.jobId AND u.nonce = c.nonce
      WHERE c.jobId = ?`);
    return joined.all(jobId);
  }
  const active = db.prepare('SELECT count(*) AS places FROM kit_refused_messages WHERE source = :source AND at > :time - 60000 AND at <= :time');
  const connections = db.prepare("SELECT count(*) AS places FROM kit_refused_messages WHERE source > 'connection ' AND source < 'connection!' AND at > :time - 60000 AND at <= :time");
  const clean = db.prepare('DELETE FROM kit_refused_messages WHERE at <= :time - 60000 OR at > :time');
  const insert = db.prepare('INSERT INTO kit_refused_messages (source, at) VALUES (?, ?)');
  const giveBack = db.prepare('DELETE FROM kit_refused_messages WHERE place = ?');
  function readClock() {
    const time = now();
    if (!uint(time)) fail('peer_clock_invalid', 503);
    return time;
  }
  function checkRoom(source, time) {
    if (active.get({ source, time }).places >= 20 || (source.startsWith('connection ') && connections.get({ time }).places >= 1000)) fail('refused_message_limit', 503);
  }
  // A replies capability earns this job's allowance only under its own saved profile.
  // Read both again inside the write lock. Other routes still use their open nonce.
  function opensReply(jobId, opens) {
    if (opens(jobId) !== true) return false;
    try {
      const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId);
      if (!row) return false;
      const profile = JSON.parse(row.profile);
      if (!profile || canonicalize(profile) !== row.profile) fail('seller_session_answer_unavailable', 503);
      return twoSidedProfile(profile);
    } catch (cause) { fail('seller_session_answer_unavailable', 503, cause); }
  }
  function enter({ connection, jobId, code, opens }) {
    // Reply polls carry a capability. Recheck its job and lifetime under the same lock as the count.
    function pick() {
      const connectionSource = `connection ${connection}`;
      if (typeof jobId !== 'string') return connectionSource;
      const jobSource = `job ${jobId}`;
      if (opens !== undefined) return opensReply(jobId, opens) ? jobSource : connectionSource;
      const rows = challenges(jobId);
      if (twoSidedChallenge(db, jobId, rows) === false) return null;
      return isOpenCode(code, rows.filter(row => row.nonce !== null)) ? jobSource : connectionSource;
    }
    const source = pick();
    if (source === null) return { answered() {} };
    checkRoom(source, readClock());
    const place = transaction(() => {
      const time = readClock(), source = pick();
      if (source === null) return null;
      clean.run({ time });
      checkRoom(source, time);
      return insert.run(source, time).lastInsertRowid;
    });
    return { answered(status) { if (place !== null && !(status >= 400 && status < 500)) giveBack.run(place); } };
  }
  return Object.freeze({ enter, refused(connection) { enter({ connection }); } });
}
