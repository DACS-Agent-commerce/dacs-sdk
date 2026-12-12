// Internal durable signer reservation: one live write per signer, claimed before a nonce is chosen or anything is signed.
// This module signs nothing and sends nothing; it records who may use a signer's next nonce and settles the approval ledger's
// hold for that use.
//
// Each signer has one record in the journal, under the same key as the signer's journal lock, so every process on the
// journal file contends for the same row. A stalled holder is never timed out; the journal reclaims only a holder it can
// prove dead. Every step reads the record under that lock, checks that the caller's handle is still the stored record and
// writes the whole next record in one put. A refused or interrupted put therefore leaves the previous record unchanged,
// and no step depends on another record. A put that throws is read back: the same record means it committed, another
// record means it did not (the put's error is rethrown), and an unreadable answer is `signer_reservation_uncertain`.
//
// Order of one write: `reserve` claims the nonce and, when the caller has one, the input digest those bytes must carry.
// `bindApprovalIntent` stores the exact approval request text before the approval is prepared, `bindApproval` attaches the
// approval ledger's id (a null manual id is kept by this instance only), and `bindSigned` stores the signed bytes only when
// their input digest is the one `reserve` stored. The same put appends an attempt the record keeps after the reservation
// ends, so the hash still finds those bytes. The caller sends the bytes only after `bindSigned` returns them. `noteDispatch`
// records `started` before the send and `answered` after it, and must run while the caller already holds this signer's lock.
// A repeated `reserve` of a claim whose dispatch has started is `signer_lane_busy`. If the approval ends while signed bytes
// are kept, `renewApproval` stores the id of a replacement for the same request text.
//
// A reservation ends in one put. `consume` ends it on an authenticated execution of the stored bytes and moves the floor past
// the nonce; `retireUnsigned` ends one that has no signed bytes and keeps the floor, so the nonce can be chosen again.
// `retireUndispatched` is the one way signed bytes end without an execution: dispatch is still null and the chain nonce the
// caller read is below the reserved nonce, so those bytes were never sent. The floor stays. Each first
// settles the approval ledger's hold by id (`spent` or `released`), which is idempotent, so a crash between the settlement and the
// put is finished by repeating the call. `consume` never reads the ledger to decide: a caller that has shown the ledger no longer
// holds the approval open passes `approvalEnded: true`, and only then does `consume` end the reservation without a settlement.
// Signed bytes are never retired: only an execution frees them. While a retirement has settled the approval `released` and its
// put has not committed, this instance refuses `bindSigned` for that reservation (`signer_retirement_unfinished`), and the next
// `reserve` finishes the retirement before it claims.
//
// `recover` removes the lock rows of other, dead processes, which changes no record, then retires every reservation without signed
// bytes, which no live caller can finish. It needs the host's ownership proof (the state lock is held and the journal lies inside
// its directory), never uses elapsed time, and never touches the rows of a live handle in this process.
//
// Lock order: the kit writer lock, then the signer lock; the signer lock is never re-entered. The native transport takes the signer
// lock inside its own lane lock to issue a write, and nothing here takes a lane lock. The payment-evidence adapter takes the signer
// lock alone to send the bytes a reservation holds.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifyDemosSignature } from '../signatures.mjs';
import { sha256Hex } from '../util/ids.mjs';

const FORMAT = 'dacs-signer-reservation/v4';
const ATTEMPT_FORMAT = 'dacs-signer-attempt/v1';
const KEY_ROOT = 'devnet/signer-reservation';
const ATTEMPT_ROOT = 'devnet/signer-attempt';
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_ID_BYTES = 256;
const OPERATIONS = ['payment-evidence', 'native', 'artifact'];
const SIGNATURE_DATA = /^(?:0x)?[a-f0-9]{128}$/;
const UNCHANGED = Symbol('unchanged');
const SPENT = Symbol('spent');
const refused = () => { throw new Error('approval ledger not configured'); };

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isHex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isAddress = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/.test(value);
const isText = (value, limit = MAX_ID_BYTES) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit && !value.includes('\0');

/** The journal key of a signer's reservation record on this network and chain; the native transport reads it to leave a held signer alone. */
export const signerReservationKey = ({ network, chainIdentity }, signer) => `${KEY_ROOT}/${JSON.stringify([network, chainIdentity, signer])}`;

function fail(code, detail = code) { throw Object.assign(new Error(code, { cause: detail instanceof Error ? detail : new Error(detail) }), { code }); }
function check(condition, message) { if (!condition) fail('signer_reservation_invalid', message); }

/**
 * Removes the lock rows of other, dead processes from a client durable journal and changes no record. Requires the host's
 * ownership proof `{directory, held()}`: `held()` must resolve true and the journal's real path must lie inside the real
 * directory. Never removes a row of this journal handle, of another live handle in this process or of a holder that is still
 * alive, and never by elapsed time. A dead holder that had this process's pid (a restart in a container, or after a reboot) is released.
 * Returns `{released: [lock keys]}`. Throws `state_ownership_required` (cause kept) without the proof.
 */
export async function releaseAbandonedJournalLocks({ journal, stateOwnership } = {}) {
  let proven = false, reason;
  try {
    const inside = relative(realpathSync(stateOwnership.directory), realpathSync(journal.path));
    proven = (await stateOwnership.held()) === true && inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  } catch (error) { reason = error; }
  if (!proven) fail('state_ownership_required', reason);
  check(['inspectLocks', 'releaseAbandonedLock'].every(name => typeof journal[name] === 'function'), 'journal lock recovery required');
  const released = [];
  for (const row of journal.inspectLocks()) {
    if (row.thisInstance || row.holder === 'this-process' || row.holder === 'live') continue;
    journal.releaseAbandonedLock({ key: row.key, instance: row.instance, fence: row.fence });
    released.push(row.key);
  }
  return { released };
}

// The signed projection must be the transaction this signer signed for this nonce: its hash is the digest of its content
// and its Ed25519 signature over that hash verifies against the signer's key.
function validateSigned(signed, signer, nonce) {
  check(isHex64(signed?.txHash) && isHex64(signed.inputDigest) && isText(signed.projectionText, MAX_TEXT_BYTES), 'invalid signed projection');
  let projection;
  try { projection = JSON.parse(signed.projectionText); } catch (cause) { fail('signer_reservation_invalid', cause); }
  check(projection?.hash === signed.txHash && projection.content?.from === signer && projection.content.nonce === nonce, 'signed fields mismatch');
  check(sha256Hex(JSON.stringify(projection.content)) === signed.txHash, 'transaction hash mismatch');
  const { signature } = projection;
  check(signature?.type === 'ed25519' && typeof signature.data === 'string' && SIGNATURE_DATA.test(signature.data)
    && verifyDemosSignature({ address: signer, message: signed.txHash, signature: signature.data }), 'transaction signature invalid');
}

/**
 * Creates the reservation steps over a durable journal that has `get`, `put` and `withWalletLock`. `pins` supplies the
 * network, chain identity and pin version every record carries. `openApproval(requestText)` resolves null or the one open
 * `{ledgerId, requestText}` for those exact bytes; `settleApproval(ledgerId, outcome, reason, requestText)` settles by id and the exact
 * request text and is idempotent for the same outcome. Both refuse until supplied. Returns `reserve`, `bindApprovalIntent`, `bindApproval`, `bindSigned`,
 * `noteDispatch`, `renewApproval`, `retireUnsigned`, `retireUndispatched`, `consume`, `recover`, `attemptByHash` and the read-only
 * `current(signer)`, which returns the signer's record or null.
 * Throws `signer_reservation_invalid` for a malformed record or argument, `signer_reservation_stale` for a handle that is
 * not the stored record, `signer_reservation_uncertain` when a failed write cannot be read back, `signer_lane_busy`,
 * `invalid_nonce`, `signer_retirement_unfinished`, `approval_lookup_refused`, `signer_settlement_failed` and `signer_execution_unproven`; journal errors such
 * as `journal-capacity` pass through. Each keeps the original error as its `cause`.
 */
export function createSignerReservations({ journal, pins, openApproval = refused, settleApproval = refused } = {}) {
  check(['get', 'put', 'withWalletLock'].every(name => typeof journal?.[name] === 'function'), 'durable journal required');
  check(pins?.network === 'demos-testnet' && isHex64(pins.chainIdentity) && isText(pins.pinVersion), 'trusted pins required');
  const manualApprovals = new Map();
  // signer -> attemptId of a reservation whose approval was settled `released` for a retirement whose put has not committed.
  // The reservation is still stored, so nothing may sign for it; `reserve` or a repeated `retireUnsigned` finishes it.
  const unfinishedRetirements = new Map();
  const keyOf = signer => { check(isAddress(signer), 'invalid signer'); return signerReservationKey(pins, signer); };
  const attemptKey = (signer, txHash) => `${ATTEMPT_ROOT}/${JSON.stringify([pins.network, pins.chainIdentity, signer, txHash])}`;

  function validateActive(active, record) {
    check(isText(active.attemptId) && OPERATIONS.includes(active.operation) && isText(active.operationKey), 'invalid active identity');
    check(isCount(active.nonce) && active.nonce > 0 && active.nonce >= record.floor, 'invalid nonce');
    check(active.approvalIntent === null || isText(active.approvalIntent, MAX_TEXT_BYTES), 'invalid approval intent');
    check(active.approvalId === null || (isText(active.approvalId) && active.approvalIntent !== null), 'invalid approval id');
    check(active.inputDigest === null || isHex64(active.inputDigest), 'invalid input digest');
    check(active.dispatch === null || active.dispatch === 'started' || active.dispatch === 'answered', 'invalid dispatch stage');
    if (active.signed !== null) { check(active.approvalIntent !== null, 'signed without approval intent'); validateSigned(active.signed, record.signer, active.nonce); }
  }
  function validateAttempts(attempts, signer) {
    check(Array.isArray(attempts), 'invalid attempts');
    for (const attempt of attempts) {
      check(isHex64(attempt?.txHash) && isHex64(attempt.inputDigest), 'invalid attempt');
      check(attempt.projectionText === undefined || isText(attempt.projectionText, MAX_TEXT_BYTES), 'invalid attempt projection');
      check(isCount(attempt.nonce) && OPERATIONS.includes(attempt.operation) && isText(attempt.operationKey), 'invalid attempt identity');
      if (attempt.projectionText !== undefined) validateSigned({ txHash: attempt.txHash, inputDigest: attempt.inputDigest, projectionText: attempt.projectionText }, signer, attempt.nonce);
    }
  }
  // The live claim holds the projection. When the claim ends, that projection moves to its own record so the signer's
  // record does not keep every past projection.
  async function archiveAttempt(record) {
    const row = record.attempts.find(attempt => attempt.txHash === record.active.signed.txHash);
    check(row !== undefined, 'missing attempt');
    const attempt = { format: ATTEMPT_FORMAT, ...row, projectionText: record.active.signed.projectionText };
    validateSigned({ txHash: attempt.txHash, inputDigest: attempt.inputDigest, projectionText: attempt.projectionText }, record.signer, attempt.nonce);
    await journal.put(attemptKey(record.signer, attempt.txHash), attempt);
    return record.attempts.filter(candidate => candidate.txHash !== attempt.txHash);
  }
  async function readRecord(signer) {
    const record = await journal.get(keyOf(signer));
    if (record === undefined) return null;
    check(record?.format === FORMAT && record.signer === signer && isText(record.pinVersion), 'format or signer mismatch');
    check(record.network === pins.network && record.chainIdentity === pins.chainIdentity, 'chain mismatch');
    check(isCount(record.revision) && record.revision > 0 && isCount(record.floor), 'invalid revision or floor');
    validateAttempts(record.attempts, signer);
    if (record.active !== null) validateActive(record.active, record);
    return record;
  }
  async function write(record) {
    const key = keyOf(record.signer);
    try { await journal.put(key, record); } catch (cause) {
      let saved;
      try { saved = await journal.get(key); } catch { fail('signer_reservation_uncertain', cause); }
      if (!isDeepStrictEqual(saved, record)) throw cause;
    }
    return record;
  }
  // Runs `step` on the stored record. A handle that is not the stored record is stale. `step` returns the next `active`,
  // `{active, attempts}` when the attempt list changes, UNCHANGED to return the stored record without a write, null to end
  // the reservation keeping the floor, or SPENT to end it with the floor past its nonce. Does not take the signer lock.
  async function apply(reservation, step) {
    check(isAddress(reservation?.signer), 'reservation required');
    const record = await readRecord(reservation.signer);
    if (!isDeepStrictEqual(record, reservation)) fail('signer_reservation_stale');
    check(record.active !== null, 'active reservation required');
    const result = await step(record);
    if (result === UNCHANGED) return record;
    const shaped = result !== null && typeof result === 'object' && Object.hasOwn(result, 'attempts');
    const active = shaped ? result.active : result;
    const attempts = shaped ? result.attempts : record.attempts;
    const spent = active === SPENT;
    check(isCount(record.revision + 1) && (!spent || isCount(record.active.nonce + 1)), 'revision or nonce exhausted');
    if (shaped) validateAttempts(attempts, record.signer);
    return write({ ...record, revision: record.revision + 1, floor: spent ? Math.max(record.floor, record.active.nonce + 1) : record.floor,
      active: spent || active === null ? null : active, attempts });
  }
  // The locked form of `apply`.
  const update = (reservation, step) => journal.withWalletLock(keyOf(reservation.signer), () => apply(reservation, step));

  /**
   * Claims the signer for `operation` and `operationKey` under its lock, before any nonce is chosen. `inputDigest`, when
   * given, is the digest `bindSigned` must present. Returns `{reservation, nonce}`: the stored reservation unchanged when
   * this operation already holds the signer and dispatch has not started (no write and no chain read), else a new claim at
   * `max(chain + 1, floor)`, where `chain` is read through `readChainNonce({signal})`. A reservation whose retirement
   * settled its approval but did not commit is finished first (see `retireUnsigned`) and the claim is then new. Another
   * operation, a claim whose dispatch has started, or a different stored input digest is `signer_lane_busy`. A nonce
   * without a safe successor is `invalid_nonce`. `beforeClaim()`, when given, runs first under the signer's lock; a throw
   * refuses the claim and nothing is read or written.
   */
  async function reserve({ signer, operation, operationKey, inputDigest, readChainNonce, signal, beforeClaim } = {}) {
    check(isAddress(signer) && OPERATIONS.includes(operation) && isText(operationKey) && typeof readChainNonce === 'function', 'invalid claim');
    check(inputDigest === undefined || inputDigest === null || isHex64(inputDigest), 'invalid input digest');
    const digest = inputDigest ?? null;
    return journal.withWalletLock(keyOf(signer), async () => {
      await beforeClaim?.();
      signal?.throwIfAborted();
      let record = await readRecord(signer);
      if (record?.active && unfinishedRetirements.get(signer) === record.active.attemptId) {
        await settleRetirement(record);
        record = await write({ ...record, revision: record.revision + 1, active: null });
        unfinishedRetirements.delete(signer);
      }
      if (record?.active) {
        if (record.active.dispatch !== null || record.active.operation !== operation || record.active.operationKey !== operationKey) fail('signer_lane_busy');
        if (record.active.inputDigest !== null && digest !== null && record.active.inputDigest !== digest) fail('signer_lane_busy');
        return { reservation: record, nonce: record.active.nonce };
      }
      const floor = record?.floor ?? 0;
      if (!isCount(floor + 1)) fail('invalid_nonce', 'the nonce floor has no safe successor');
      const chain = await readChainNonce({ signal });
      signal?.throwIfAborted();
      if (!isCount(chain) || !isCount(chain + 1)) fail('invalid_nonce', `unusable chain nonce answer: ${String(chain)}`);
      const nonce = Math.max(chain + 1, floor), revision = (record?.revision ?? 0) + 1;
      check(isCount(revision), 'revision exhausted');
      const reservation = await write({ format: FORMAT, network: pins.network, chainIdentity: pins.chainIdentity, pinVersion: pins.pinVersion,
        signer, revision, floor, attempts: record?.attempts ?? [],
        active: { attemptId: randomUUID(), operation, operationKey, nonce, approvalIntent: null, approvalId: null, signed: null, inputDigest: digest, dispatch: null } });
      return { reservation, nonce };
    });
  }

  /** Stores the exact approval request text before the approval is prepared; returns the reservation. The same text again changes nothing; another text is refused. */
  async function bindApprovalIntent(reservation, requestText) {
    check(isText(requestText, MAX_TEXT_BYTES), 'invalid approval intent');
    return update(reservation, ({ active }) => {
      if (active.approvalIntent === requestText) return UNCHANGED;
      check(active.approvalIntent === null, 'approval intent already bound');
      return { ...active, approvalIntent: requestText };
    });
  }
  /**
   * Attaches the approval `{ledgerId, requestText}` to the stored intent, whose text must match exactly, and returns the
   * reservation. A null `ledgerId` is a manual grant: this instance keeps it for the current revision and nothing durable
   * records it. Refuses after the signed bytes are bound, and refuses a ledger id other than one already bound.
   */
  async function bindApproval(reservation, approval) {
    const ledgerId = approval?.ledgerId;
    check((ledgerId === null || isText(ledgerId)) && isText(approval?.requestText, MAX_TEXT_BYTES), 'invalid approval');
    const record = await update(reservation, ({ active }) => {
      check(active.signed === null && active.approvalIntent === approval.requestText, 'approval does not match the open intent');
      if (active.approvalId === ledgerId) return UNCHANGED;
      check(active.approvalId === null && ledgerId !== null, 'approval already bound');
      return { ...active, approvalId: ledgerId };
    });
    if (ledgerId === null) manualApprovals.set(record.signer, record.revision);
    return record;
  }
  /**
   * Stores the exact signed projection `{txHash, projectionText, inputDigest}` in one write and returns the reservation
   * holding it. The same write appends an attempt the record keeps after the reservation ends. Refuses a stale handle, a
   * reservation without an approval, bytes already bound, an input digest other than the one `reserve` stored, and a
   * projection whose hash, signer, nonce or Ed25519 signature do not match. Refuses `signer_retirement_unfinished` for a
   * reservation whose retirement settled the approval released but did not commit.
   */
  async function bindSigned(reservation, { txHash, projectionText, inputDigest } = {}) {
    return update(reservation, ({ signer, revision, active, attempts }) => {
      check(active.signed === null, 'signed bytes already bound');
      if (unfinishedRetirements.get(signer) === active.attemptId) fail('signer_retirement_unfinished', 'the approval was released and the retirement is not committed');
      check(active.approvalId !== null || (active.approvalIntent !== null && manualApprovals.get(signer) === revision), 'approval required before signed binding');
      if (active.inputDigest !== null && active.inputDigest !== inputDigest) fail('signer_reservation_invalid', 'input digest mismatch');
      const signed = { txHash, inputDigest, projectionText };
      validateSigned(signed, signer, active.nonce);
      const attempt = { txHash, inputDigest, nonce: active.nonce, operation: active.operation, operationKey: active.operationKey };
      const known = attempts.find(row => row.txHash === txHash);
      const sameAttempt = known && known.inputDigest === attempt.inputDigest && known.nonce === attempt.nonce && known.operation === attempt.operation && known.operationKey === attempt.operationKey
        && (known.projectionText === undefined || known.projectionText === projectionText);
      if (known && !sameAttempt) fail('signer_reservation_invalid', 'attempt record conflict');
      return { active: { ...active, signed }, attempts: known ? attempts : [...attempts, attempt] };
    });
  }
  /**
   * Records `started` before a send and `answered` after the send's answer, and returns the reservation. The caller must
   * already hold this signer's lock: this does not take it. The same stage again changes nothing. A `started` note after
   * `answered` changes nothing.
   */
  function noteDispatch(reservation, stage) {
    check(stage === 'started' || stage === 'answered', 'invalid dispatch stage');
    return apply(reservation, ({ active }) => {
      check(active.signed !== null, 'signed bytes required before dispatch');
      if (active.dispatch === stage || (stage === 'started' && active.dispatch === 'answered')) return UNCHANGED;
      if (stage === 'started') check(active.dispatch === null, 'dispatch already noted');
      if (stage === 'answered') check(active.dispatch === 'started', 'dispatch has not started');
      return { ...active, dispatch: stage };
    });
  }
  /**
   * The attempt `{txHash, inputDigest, projectionText, nonce, operation, operationKey}` stored for this hash, or null.
   * It remains after `consume` and `retireUndispatched` clear the live claim.
   */
  async function attemptByHash(signer, txHash) {
    check(isAddress(signer) && isHex64(txHash), 'invalid attempt query');
    const archived = await journal.get(attemptKey(signer, txHash));
    if (archived?.format === ATTEMPT_FORMAT && archived.txHash === txHash) return archived;
    const record = await readRecord(signer);
    const attempt = record?.attempts.find(row => row.txHash === txHash) ?? null;
    if (attempt === null) return null;
    const signed = record.active?.signed;
    return signed?.txHash === txHash ? { ...attempt, projectionText: signed.projectionText } : attempt;
  }

  /**
   * Replaces the approval id of signed bytes with the id of another authorization for the same exact request text, after the
   * earlier one ended, in one write; the execution then settles the new id. Refuses a reservation without signed bytes, a null
   * id and another request text. The same id again changes nothing.
   */
  async function renewApproval(reservation, approval) {
    check(isText(approval?.ledgerId), 'invalid approval');
    return update(reservation, ({ active }) => {
      check(active.signed !== null && active.approvalIntent === approval.requestText, 'renewal needs signed bytes and the bound request text');
      return active.approvalId === approval.ledgerId ? UNCHANGED : { ...active, approvalId: approval.ledgerId };
    });
  }

  async function settle(ledgerId, requestText, outcome, reason) {
    if (ledgerId === null) return;
    try { await settleApproval(ledgerId, outcome, reason, requestText); } catch (cause) { fail('signer_settlement_failed', cause); }
  }
  // The ledger id to settle for a reservation, or null when it holds none. An unsigned reservation with an intent and no id may
  // hold an approval whose id a crash left unrecorded: it is looked up by the exact intent text, and an answer that is not one
  // exact open approval refuses, so a possible hold is never dropped. A signed one without an id was a manual grant.
  async function approvalOf({ signer, revision, active }) {
    if (active.approvalId !== null) return active.approvalId;
    if (active.signed !== null || active.approvalIntent === null || manualApprovals.get(signer) === revision) return null;
    let found;
    try { found = await openApproval(active.approvalIntent); } catch (cause) { fail('approval_lookup_refused', cause); }
    if (found === null) return null;
    if (!(isText(found?.ledgerId) && found.requestText === active.approvalIntent)) fail('approval_lookup_refused', 'the lookup did not return one exact open approval');
    return found.ledgerId;
  }

  /**
   * Ends a reservation that has no signed bytes: settles its approval released, then in one write clears the claim and keeps
   * the floor, so the nonce can be chosen again. A recorded intent without an id is looked up first (`approval_lookup_refused`
   * keeps the reservation). Refuses signed bytes. The handle is stale afterwards. Returns the stored record, whose `active` is null.
   */
  async function retireUnsigned(reservation) {
    const retired = await update(reservation, async record => { await settleRetirement(record); return null; });
    if (unfinishedRetirements.get(retired.signer) === reservation.active.attemptId) unfinishedRetirements.delete(retired.signer);
    return retired;
  }
  /**
   * Ends a reservation whose signed bytes were never dispatched, when `chainNonce` is below the reserved nonce: settles
   * the approval released, then clears the claim and keeps the floor and the attempt. A dispatch that has started, a
   * chain nonce that has reached the reserved nonce, or a reservation with no signed bytes is refused and nothing changes.
   */
  async function retireUndispatched(reservation, chainNonce) {
    check(isCount(chainNonce), 'invalid chain nonce');
    return update(reservation, async record => {
      const { active } = record;
      check(active.signed !== null && active.dispatch === null, 'only a never-dispatched signed reservation can be retired this way');
      if (chainNonce >= active.nonce) fail('signer_lane_busy', 'the chain nonce does not show the reserved nonce unused');
      await settle(active.approvalId, active.approvalIntent, 'released', 'never-dispatched');
      return { active: null, attempts: await archiveAttempt(record) };
    });
  }
  // Settles the approval of an unsigned reservation released, then marks the reservation unfinished until its put commits.
  async function settleRetirement(record) {
    check(record.active.signed === null, 'signed bytes cannot be retired as unsigned');
    await settle(await approvalOf(record), record.active.approvalIntent, 'released', 'unsigned-retired');
    unfinishedRetirements.set(record.signer, record.active.attemptId);
  }
  /**
   * Ends a reservation on an authenticated execution of its exact signed bytes: `observation` is
   * `{status: 'executed', authenticated: true, txHash, projectionText}` from the lane's reader. Settles the approval spent, then
   * in one write clears the claim and moves the floor past the nonce. Anything else (pending, failed, unauthenticated, other
   * bytes) is `signer_execution_unproven` and changes nothing. With `approvalEnded: true` the caller has shown that the ledger
   * refused the spend and no longer holds the approval open (an operator released it): nothing is settled and the reservation
   * ends all the same. The handle is stale afterwards. Returns the stored record.
   */
  async function consume(reservation, observation, { approvalEnded = false } = {}) {
    return update(reservation, async record => {
      const { active } = record;
      check(active.signed !== null, 'signed bytes required');
      const { txHash, projectionText } = active.signed;
      if (!(observation?.status === 'executed' && observation.authenticated === true && observation.txHash === txHash && observation.projectionText === projectionText)) fail('signer_execution_unproven');
      if (!approvalEnded) await settle(active.approvalId, active.approvalIntent, 'spent', 'executed');
      return { active: SPENT, attempts: await archiveAttempt(record) };
    });
  }
  /**
   * Removes the lock rows of dead holders (see `releaseAbandonedJournalLocks`, same proof and refusal), then retires every
   * reservation without signed bytes. A reservation with signed bytes is kept: it ends only on an execution. Signs and sends
   * nothing. Throws `state_ownership_required` or the refusal of a retirement.
   */
  async function recover({ stateOwnership } = {}) {
    await releaseAbandonedJournalLocks({ journal, stateOwnership });
    check(typeof journal.entries === 'function', 'journal entries required');
    for (const [key, row] of await journal.entries()) {
      if (!key.startsWith(`${KEY_ROOT}/`) || key !== keyOf(row?.signer)) continue;
      const record = await readRecord(row.signer);
      if (record.active?.signed === null) await retireUnsigned(record);
    }
  }
  return Object.freeze({ reserve, bindApprovalIntent, bindApproval, bindSigned, noteDispatch, renewApproval, retireUnsigned, retireUndispatched, consume, recover, attemptByHash, current: readRecord });
}
