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
// Order of one write: `reserve` claims the nonce, `bindApprovalIntent` stores the exact approval request text before the
// approval is prepared, `bindApproval` attaches the approval ledger's id (a null manual id is kept by this instance only),
// and `bindSigned` stores the signed bytes. The caller sends the bytes only after `bindSigned` returns them. If the
// approval ends while signed bytes are kept, `renewApproval` stores the id of a replacement for the same request text. Before a
// send under a later reference block than the signed one, `noteReferenceBlock` stores that block with the signed bytes.
//
// A reservation ends in one put. `consume` ends it on an authenticated execution of the stored bytes and moves the floor past
// the nonce; `retireUnsigned` ends one with no key call or signed bytes and keeps the floor, so the nonce can be chosen again;
// `retireNeverExecuted` ends one on the chain's proof that its signed bytes can never be executed. Each first settles the approval
// ledger's hold by id (`spent` or `released`), which is idempotent, so a crash between the settlement and the put is finished by
// repeating the call. `consume` never reads the ledger to decide: a caller that has shown the ledger no longer
// holds the approval open passes `approvalEnded: true`, and only then does `consume` end the reservation without a settlement.
// Signed bytes end only on an execution or on that proof. While a retirement has settled the approval `released` and its
// put has not committed, this instance refuses `bindSigned` for that reservation (`signer_retirement_unfinished`), and the next
// `reserve` finishes the retirement before it claims.
//
// `recover` removes the lock rows of other, dead processes, which changes no record, then retires every unmarked unsigned
// reservation, which no live caller can finish. It needs the host's ownership proof (the state lock is held and the journal lies inside
// its directory), never uses elapsed time, and never touches the rows of a live handle in this process.
//
// Lock order: the kit writer lock, then the signer lock; the signer lock is never re-entered. The native transport takes the signer
// lock inside its own lane lock to issue a write, and nothing here takes a lane lock. The payment-evidence adapter takes the signer
// lock alone to send the bytes a reservation holds.
import { randomUUID } from 'node:crypto';
import { canReclose, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertNoCallerSignatureDomain, savedSignatureDomain, signatureDomainFromSavedRecord, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { activeRig, rememberNetwork, selectedRig, trackNetworkWrite } from '../util/network-selection.mjs';
import { keptNumber } from './payment-evidence-intake.mjs';
import { EXECUTION_WINDOW_BLOCKS } from './storage-write-fate.mjs';

const FORMAT = 'dacs-signer-reservation/v3';
const KEY_ROOT = 'devnet/signer-reservation';
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_ID_BYTES = 256;
const OPERATIONS = ['payment-evidence', 'native', 'artifact'];
const SIGNATURE_DATA = /^(?:0x)?[a-f0-9]{128}$/;
const UNCHANGED = Symbol('unchanged');
const SPENT = Symbol('spent');
const RETIRED_CLOSED = Symbol('retired-closed');
const refused = () => { throw new Error('approval ledger not configured'); };

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isHex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isAddress = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/.test(value);
const isText = (value, limit = MAX_ID_BYTES) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit && !value.includes('\0');
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => isPlain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isClosingBlock = value => hasExactKeys(value, ['number', 'hash']) && isCount(value.number) && isHex64(value.hash);
const isClosedMark = value => (hasExactKeys(value, ['block']) && (value.block === null || isClosingBlock(value.block)))
  || (hasExactKeys(value, ['block', 'build']) && isClosingBlock(value.block) && typeof value.build === 'string');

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
  selectedRig()?.assertWrite();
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
// and its Ed25519 signature verifies against the signer's key under the kept signature domain (bare hash when absent).
function validateSigned(signed, signer, nonce) {
  check(isHex64(signed?.txHash) && isHex64(signed.inputDigest) && isText(signed.projectionText, MAX_TEXT_BYTES), 'invalid signed projection');
  let domain;
  try { domain = signatureDomainFromSavedRecord(signed.signatureDomain); } catch (cause) { fail('signer_reservation_invalid', cause); }
  let projection;
  try { projection = JSON.parse(signed.projectionText); } catch (cause) { fail('signer_reservation_invalid', cause); }
  check(projection?.hash === signed.txHash && projection.content?.from === signer && projection.content.nonce === nonce, 'signed fields mismatch');
  check(sha256Hex(JSON.stringify(projection.content)) === signed.txHash, 'transaction hash mismatch');
  const { signature } = projection;
  check(signature?.type === 'ed25519' && typeof signature.data === 'string' && SIGNATURE_DATA.test(signature.data)
    && verifyTransactionSignature({ address: signer, hash: signed.txHash, signature: signature.data, domain }), 'transaction signature invalid');
}

/**
 * Creates the reservation steps over a durable journal that has `get`, `put` and `withWalletLock`. `pins` supplies the
 * network, chain identity and pin version every record carries. `openApproval(requestText)` resolves null or the one open
 * `{ledgerId, requestText}` for those exact bytes; `settleApproval(ledgerId, outcome, reason, requestText)` settles by id and the exact
 * request text and is idempotent for the same outcome. Both refuse until supplied. Returns `reserve`, `bindApprovalIntent`, `bindApproval`, `bindSigned`,
 * `renewApproval`, `noteReferenceBlock`, `retireUnsigned`, `retireNeverExecuted`, `consume`, `recover` and the read-only `current(signer)`, which returns the signer's record or null.
 * Throws `signer_reservation_invalid` for a malformed record or argument, `signer_reservation_stale` for a handle that is
 * not the stored record, `signer_reservation_uncertain` when a failed write cannot be read back, `signer_lane_busy`,
 * `invalid_nonce`, `signer_retirement_unfinished`, `approval_lookup_refused`, `signer_settlement_failed` and `signer_execution_unproven`; journal errors such
 * as `journal-capacity` pass through. Each keeps the original error as its `cause`.
 */
export function createSignerReservations({ journal, pins, openApproval = refused, settleApproval = refused } = {}) {
  check(['get', 'put', 'withWalletLock'].every(name => typeof journal?.[name] === 'function'), 'durable journal required');
  const rig = activeRig(), network = rememberNetwork(), rigSelection = selectedRig();
  check(pins?.network === 'demos-testnet' && isHex64(pins.chainIdentity) && isText(pins.pinVersion) && (!rig || pins.chainIdentity === rig.chain.genesisHash), 'trusted pins required');
  const manualApprovals = new Map();
  // signer -> attemptId of a reservation whose approval was settled `released` for a retirement whose put has not committed.
  // The reservation is still stored, so nothing may sign for it; `reserve` or a repeated `retireUnsigned` finishes it.
  const unfinishedRetirements = new Map();
  const keyOf = signer => { check(isAddress(signer), 'invalid signer'); return signerReservationKey(pins, signer); };

  function validateActive(active, record) {
    check(isText(active.attemptId) && OPERATIONS.includes(active.operation) && isText(active.operationKey), 'invalid active identity');
    check(isCount(active.nonce) && active.nonce > 0 && active.nonce >= record.floor, 'invalid nonce');
    check(active.approvalIntent === null || isText(active.approvalIntent, MAX_TEXT_BYTES), 'invalid approval intent');
    check(active.approvalId === null || (isText(active.approvalId) && active.approvalIntent !== null), 'invalid approval id');
    const unsent = Object.hasOwn(active, 'unsentHash'), final = Object.hasOwn(active, 'finalDispatch');
    if (unsent || final) {
      check(unsent !== final && isPlain(active.signed), 'invalid dispatch marks');
      check((unsent ? active.unsentHash : active.finalDispatch) === active.signed.txHash, 'dispatch hash mismatch');
    }
    if (Object.hasOwn(active, 'keyCall')) {
      const mark = active.keyCall;
      check(active.operation === 'payment-evidence' && active.signed === null && active.approvalIntent !== null
        && hasExactKeys(mark, ['attemptId', 'nonce', 'referenceBlock', 'closing', ...(Object.hasOwn(mark ?? {}, 'answer') ? ['answer'] : [])])
        && mark.attemptId === active.attemptId && mark.nonce === active.nonce && isCount(mark.referenceBlock)
        && isCount(mark.referenceBlock + EXECUTION_WINDOW_BLOCKS), 'invalid evidence key call');
      const { closing } = mark;
      if (Object.hasOwn(mark, 'answer')) {
        const { answer } = mark;
        check(closing === null && hasExactKeys(answer, ['txHash', 'inputDigest', 'projectionText', 'signatureDomain']), 'invalid evidence key answer');
        validateSigned(answer, record.signer, active.nonce);
        check(JSON.parse(answer.projectionText).content.reference_block === mark.referenceBlock, 'key answer height mismatch');
      }
      check(closing === null || (isClosedMark(closing) && savedWindowBuild(closing.build) && isClosingBlock(closing.block)
        && closing.block.number >= mark.referenceBlock + EXECUTION_WINDOW_BLOCKS), 'invalid evidence closing block');
    }
    if (active.signed === null) return;
    check(active.approvalIntent !== null, 'signed without approval intent');
    check(active.signed.referenceBlock === undefined || isCount(active.signed.referenceBlock), 'invalid reference block');
    if (active.signed.closed !== undefined) {
      check(active.operation !== 'native', 'native payments cannot be closed');
      check(isClosedMark(active.signed.closed), 'invalid closing mark');
    }
    validateSigned(active.signed, record.signer, active.nonce);
  }
  function validateClosedBlocks(closedBlocks) {
    if (closedBlocks === undefined) return;
    check(isPlain(closedBlocks), 'invalid closed blocks');
    for (const [txHash, entry] of Object.entries(closedBlocks)) {
      check(isHex64(txHash) && (hasExactKeys(entry, ['number', 'hash', 'nonce'])
        || (hasExactKeys(entry, ['number', 'hash', 'nonce', 'build']) && typeof entry.build === 'string'))
        && isCount(entry.number) && isHex64(entry.hash) && isCount(entry.nonce) && entry.nonce > 0, 'invalid closed block entry');
    }
  }
  async function readRecord(signer) {
    network.assertSame();
    const record = await journal.get(keyOf(signer));
    if (record === undefined) return null;
    check(record?.format === FORMAT && record.signer === signer && isText(record.pinVersion), 'format or signer mismatch');
    check(record.network === pins.network && record.chainIdentity === pins.chainIdentity, 'chain mismatch');
    check(isCount(record.revision) && record.revision > 0 && isCount(record.floor), 'invalid revision or floor');
    if (record.active !== null) validateActive(record.active, record);
    validateClosedBlocks(record.closedBlocks);
    return record;
  }
  async function write(record) {
    return trackNetworkWrite(network, rigSelection, async () => {
      const key = keyOf(record.signer);
      try { await journal.put(key, record); } catch (cause) {
        let saved;
        try { saved = await journal.get(key); } catch { fail('signer_reservation_uncertain', cause); }
        if (!isDeepStrictEqual(saved, record)) throw cause;
      }
      return record;
    });
  }
  // Runs `step` on the stored record under the signer's lock; a handle that is not the stored record is stale.
  // `step` returns the next `active`, UNCHANGED to return the stored record without a write, null to end the reservation
  // keeping the floor, or SPENT to end it with the floor past its nonce.
  function nextClosedBlocks(existing, added = null) {
    // They stay once their nonce is used: each ended write is proven over again from its own blocks only.
    const entries = { ...(existing ?? {}), ...(added ?? {}) };
    return Object.keys(entries).length > 0 ? entries : undefined;
  }
  async function update(reservation, step, locked = false) {
    network.assertWrite();
    check(isAddress(reservation?.signer), 'reservation required');
    const commit = async () => {
      const record = await readRecord(reservation.signer);
      if (!isDeepStrictEqual(record, reservation)) fail('signer_reservation_stale');
      check(record.active !== null, 'active reservation required');
      const active = await step(record);
      if (active === UNCHANGED) return record;
      const spent = active === SPENT;
      const added = isPlain(active) && Object.hasOwn(active, RETIRED_CLOSED) ? active[RETIRED_CLOSED] : null;
      check(isCount(record.revision + 1) && (!spent || isCount(record.active.nonce + 1)), 'revision or nonce exhausted');
      const nextFloor = spent ? Math.max(record.floor, record.active.nonce + 1) : record.floor;
      const closedBlocks = nextClosedBlocks(record.closedBlocks, added);
      const next = { ...record, revision: record.revision + 1, floor: nextFloor, active: spent || added !== null ? null : active };
      if (closedBlocks === undefined) delete next.closedBlocks; else next.closedBlocks = closedBlocks;
      return write(next);
    };
    return locked ? commit() : journal.withWalletLock(keyOf(reservation.signer), commit);
  }

  /**
   * Claims the signer for `operation` and `operationKey` under its lock, before any nonce is chosen. Returns
   * `{reservation, nonce}`: the stored reservation unchanged when this operation already holds the signer (no write and
   * no chain read), else a new claim at `max(chain + 1, floor)`, where `chain` is read through `readChainNonce({signal})`.
   * A reservation whose retirement settled its approval but did not commit is finished first (see `retireUnsigned`) and
   * the claim is then new. Another operation holding the signer is `signer_lane_busy`; a nonce without a safe successor is `invalid_nonce`.
   * `beforeClaim()`, when given, runs first under the signer's lock; a throw refuses the claim and nothing is read or written.
   */
  async function reserve({ signer, operation, operationKey, readChainNonce, signal, beforeClaim } = {}) {
    network.assertWrite();
    check(isAddress(signer) && OPERATIONS.includes(operation) && isText(operationKey) && typeof readChainNonce === 'function', 'invalid claim');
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
        if (record.active.operation !== operation || record.active.operationKey !== operationKey) {
          throw keptNumber(record.active.signed?.txHash, record.active.operation);
        }
        return { reservation: record, nonce: record.active.nonce };
      }
      const floor = record?.floor ?? 0;
      if (!isCount(floor + 1)) fail('invalid_nonce', 'the nonce floor has no safe successor');
      const chain = await readChainNonce({ signal });
      signal?.throwIfAborted();
      if (!isCount(chain) || !isCount(chain + 1)) fail('invalid_nonce', `unusable chain nonce answer: ${String(chain)}`);
      const nonce = Math.max(chain + 1, floor), revision = (record?.revision ?? 0) + 1;
      check(isCount(revision), 'revision exhausted');
      const closedBlocks = nextClosedBlocks(record?.closedBlocks);
      const next = { format: FORMAT, network: pins.network, chainIdentity: pins.chainIdentity, pinVersion: pins.pinVersion,
        signer, revision, floor, active: { attemptId: randomUUID(), operation, operationKey, nonce, approvalIntent: null, approvalId: null, signed: null } };
      if (closedBlocks !== undefined) next.closedBlocks = closedBlocks;
      const reservation = await write(next);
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
      check(!active.keyCall && active.signed === null && active.approvalIntent === approval.requestText, 'approval does not match the open intent');
      if (active.approvalId === ledgerId) return UNCHANGED;
      check(active.approvalId === null && ledgerId !== null, 'approval already bound');
      return { ...active, approvalId: ledgerId };
    });
    if (ledgerId === null) manualApprovals.set(record.signer, record.revision);
    return record;
  }
  // The adapter holds the lane and signer locks through this write and the key call.
  const liveCalls = new WeakSet();
  async function markKeyCallLocked(reservation, referenceBlock) {
    network.assertWrite();
    const { signer, revision, active } = reservation;
    if (!isDeepStrictEqual(await readRecord(signer), reservation)) fail('signer_reservation_stale');
    check(!active.keyCall && isCount(revision + 1) && unfinishedRetirements.get(signer) !== active.attemptId, 'key call unavailable');
    check(active.approvalId !== null || manualApprovals.get(signer) === revision, 'approval required');
    const keyCall = { attemptId: active.attemptId, nonce: active.nonce, referenceBlock, closing: null };
    const marked = { ...reservation, revision: revision + 1, active: { ...active, keyCall } };
    validateActive(marked.active, marked);
    await write(marked);
    if (!isDeepStrictEqual(await readRecord(signer), marked)) fail('signer_reservation_uncertain');
    if (active.approvalId === null) manualApprovals.set(signer, marked.revision);
    liveCalls.add(marked);
    return marked;
  }

  // A late answer takes one reconciliation to become a retained, unsent CREATE.
  // Without an answer, first save this attempt's closing observation. Only a later, matching proof ends it.
  async function resolveKeyCall(reservation, readClosing, prove) {
    return update(reservation, async ({ active }) => {
      const mark = active.keyCall;
      check(mark && active.signed === null, 'evidence key call required');
      if (mark.answer) {
        const { keyCall, ...bound } = active;
        return { ...bound, signed: { ...keyCall.answer, recovered: true }, unsentHash: keyCall.answer.txHash };
      }
      const closing = await readClosing(mark.closing);
      if (mark.closing === null || closing) {
        if (mark.closing) check(canReclose(mark.closing.build, closing.build) && closing.block.number >= mark.closing.block.number, 'invalid replacement');
        const next = { ...active, keyCall: { ...mark, closing } };
        validateActive(next, reservation);
        return next;
      }
      const proof = await prove(mark.closing);
      if (proof?.numberUsedBy !== null || proof.sameLogicalAddress !== false) fail('signer_execution_unproven');
      await settle(active.approvalId, active.approvalIntent, 'released', 'never-executed');
      return null;
    });
  }

  /**
   * Stores the exact signed projection `{txHash, projectionText, inputDigest, signatureDomain?}` in one write and returns
   * the reservation holding it. Refuses a stale handle, a reservation without an approval, bytes already bound, an unverified
   * signatureDomain, and a projection whose hash, signer, nonce or Ed25519 signature do not match. Refuses
   * `signer_retirement_unfinished` for a reservation whose retirement settled the approval released but did not commit.
   */
  async function bindSigned(reservation, input = {}, { late = false } = {}) {
    assertNoCallerSignatureDomain(input);
    const { txHash, projectionText, inputDigest, signatureDomain } = input;
    return update(reservation, ({ signer, revision, active }) => {
      check(active.signed === null, 'signed bytes already bound');
      if (unfinishedRetirements.get(signer) === active.attemptId) fail('signer_retirement_unfinished', 'the approval was released and the retirement is not committed');
      check(active.approvalId !== null || (active.approvalIntent !== null && manualApprovals.get(signer) === revision), 'approval required before signed binding');
      let keptDomain;
      if (signatureDomain !== undefined) {
        try { keptDomain = savedSignatureDomain(signatureDomain); } catch (cause) { fail('signer_reservation_invalid', cause); }
      }
      const signed = keptDomain === undefined ? { txHash, inputDigest, projectionText } : { txHash, inputDigest, projectionText, signatureDomain: keptDomain };
      validateSigned(signed, signer, active.nonce);
      // Only a new evidence signature carries positive evidence that dispatch has never started.
      const { keyCall, ...bound } = active;
      if (keyCall) check(liveCalls.delete(reservation) && keyCall.closing === null, 'key call no longer current');
      if (late) {
        check(keyCall && !keyCall.answer, 'open evidence key call required');
        const next = { ...active, keyCall: { ...keyCall, answer: signed } };
        validateActive(next, reservation);
        return next;
      }
      return { ...bound, signed, ...(active.operation === 'payment-evidence' ? { unsentHash: txHash } : {}) };
    });
  }

  /**
   * Replaces the approval id of signed bytes with the id of another authorization for the same exact request text, after the
   * earlier one ended, in one write; the execution then settles the new id. Refuses a reservation without signed bytes, a null
   * id and another request text. The same id again changes nothing.
   */
  async function renewApproval(reservation, approval) {
    check(isText(approval?.ledgerId), 'invalid approval');
    return update(reservation, ({ active }) => {
      check(active.signed !== null && active.signed.closed === undefined && active.approvalIntent === approval.requestText, 'renewal needs open signed bytes and the bound request text');
      return active.approvalId === approval.ledgerId ? UNCHANGED : { ...active, approvalId: approval.ledgerId };
    });
  }

  /**
   * Before dispatch, consumes the unsent mark and saves the highest confirmation reference under the signer lock.
   * Refuses a reservation without open signed bytes.
   */
  const noteReferenceBlock = (reservation, block) => saveReferenceBlock(reservation, block, false);
  // Only for the adapter already holding the lane and signer locks through dispatch.
  const noteReferenceBlockLocked = (reservation, block, finalDispatch) => saveReferenceBlock(reservation, block, true, finalDispatch);
  async function saveReferenceBlock(reservation, referenceBlock, locked, finalDispatch = false) {
    check(isCount(referenceBlock), 'invalid reference block');
    return update(reservation, ({ active }) => {
      check(active.signed !== null && active.signed.closed === undefined, 'open signed bytes required');
      if (referenceBlock <= (active.signed.referenceBlock ?? -1)) {
        return finalDispatch ? { ...active, finalDispatch: active.signed.txHash } : UNCHANGED;
      }
      const next = { ...active, signed: { ...active.signed, referenceBlock } };
      if (active.operation === 'payment-evidence') {
        const signedAt = JSON.parse(active.signed.projectionText).content.reference_block;
        if (finalDispatch || referenceBlock >= signedAt + EXECUTION_WINDOW_BLOCKS) next.finalDispatch = active.signed.txHash;
        delete next.unsentHash;
      }
      return next;
    }, locked);
  }

  /**
   * Marks the signed bytes closed under the signer's wallet lock so they are never confirmed or broadcast again. Refuses a
   * reservation without signed bytes or a native payment. Repeating on an already-closed reservation changes nothing.
   */
  async function closeSigned(reservation) {
    return update(reservation, ({ active }) => {
      check(active.signed !== null, 'signed bytes required');
      check(active.operation !== 'native', 'native payments cannot be closed');
      if (active.signed.closed !== undefined) return UNCHANGED;
      return { ...active, signed: { ...active.signed, closed: { block: null } } };
    });
  }

  // The first block that can close these signed bytes, from the saved record alone: the last block in which the network can execute
  // them, counted from the latest reference block they were signed or sent under.
  function firstClosingBlock({ projectionText, referenceBlock = 0 }) {
    const { reference_block: signedUnder = 0 } = JSON.parse(projectionText).content;
    return Math.max(signedUnder, referenceBlock) + EXECUTION_WINDOW_BLOCKS;
  }
  /**
   * Records the last confirmed block and its build read after the closing mark was saved, once. Refuses an unmarked
   * reservation, a native payment, a malformed block, a block below the last one that can execute the bytes, or any attempt to
   * lower a closing block or replace it on the same build. A saved block below that last one counts as not saved.
   */
  async function recordClosingBlock(reservation, block, build) {
    check(savedWindowBuild(build) && isClosingBlock(block), 'invalid closing block');
    return update(reservation, ({ active }) => {
      check(active.signed !== null, 'signed bytes required');
      check(active.operation !== 'native', 'native payments cannot be closed');
      check(active.signed.closed !== undefined, 'closing mark required before closing block');
      const existing = active.signed.closed.block, first = firstClosingBlock(active.signed);
      const renew = existing !== null && canReclose(active.signed.closed.build, build);
      if (existing !== null) check(renew ? block.number >= existing.number : active.signed.closed.build === build, 'closing build differs');
      if (!renew && existing !== null && existing.number >= first) {
        if (existing.number === block.number && existing.hash === block.hash) return UNCHANGED;
        fail('signer_reservation_invalid', 'closing block already saved and cannot be replaced or lowered');
      }
      check(block.number >= first, `closing block ${block.number} is below block ${first}, the last one that can execute the signed bytes`);
      return { ...active, signed: { ...active.signed, closed: { build, block: { number: block.number, hash: block.hash } } } };
    });
  }
  /**
   * Records the last confirmed block `{number, hash}` for the ended bytes `txHash`, which are never sent again, in place of the one that
   * `record` keeps for them, and returns the stored record. `first` is the last block that can execute them. Refuses a stale record or
   * one whose signer another write holds, bytes without a kept block, a block below `first`, and a same-build replacement of a kept block already high enough.
   */
  async function recordRetiredClosingBlock(record, { txHash, first }, block, build) {
    check(isAddress(record?.signer) && isCount(first) && savedWindowBuild(build) && isClosingBlock(block), 'invalid closing block');
    return journal.withWalletLock(keyOf(record.signer), async () => {
      const stored = await readRecord(record.signer), kept = stored?.closedBlocks?.[txHash];
      if (!isDeepStrictEqual(stored, record)) fail('signer_reservation_stale');
      check(stored.active === null && isCount(stored.revision + 1) &&
        (canReclose(kept?.build, build) ? block.number >= kept.number : kept?.build === build && kept.number < first), 'closing block already saved and cannot be replaced or lowered');
      check(block.number >= first, `closing block ${block.number} is below block ${first}, the last one that can execute the signed bytes`);
      return write({ ...stored, revision: stored.revision + 1, closedBlocks: { ...stored.closedBlocks, [txHash]: { ...kept, build, number: block.number, hash: block.hash } } });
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
  // Settles the approval of an unsigned reservation released, then marks the reservation unfinished until its put commits.
  async function settleRetirement(record) {
    check(!record.active.keyCall && record.active.signed === null, 'key calls and signed bytes cannot be retired as unsigned');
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
    return update(reservation, async ({ active }) => {
      check(active.signed !== null, 'signed bytes required');
      const { txHash, projectionText } = active.signed;
      if (!(observation?.status === 'executed' && observation.authenticated === true && observation.txHash === txHash && observation.projectionText === projectionText)) fail('signer_execution_unproven');
      if (!approvalEnded) await settle(active.approvalId, active.approvalIntent, 'spent', 'executed');
      return SPENT;
    });
  }
  /**
   * Ends a reservation whose signed bytes the chain proves can never be executed (storage-write-fate.mjs): `proof` is
   * `{status: 'never-executed', txHash, projectionText, numberUsedBy}` for exactly the stored bytes, read while the reservation was
   * already this one. `numberUsedBy` is null: a transaction that used the nonce ends nothing here. Settles the approval released, then in one
   * write clears the claim. The floor stays. Anything else is `signer_execution_unproven` and changes nothing. The handle is stale afterwards. Returns the stored record.
   */
  async function retireNeverExecuted(reservation, proof) {
    return update(reservation, async ({ active }) => {
      check(active.signed !== null, 'signed bytes required');
      check(active.operation !== 'native', 'native payments cannot be retired as never-executed');
      const { txHash, projectionText, closed } = active.signed;
      const proven = proof?.status === 'never-executed' && proof.txHash === txHash && proof.projectionText === projectionText && proof.numberUsedBy === null;
      if (!proven) fail('signer_execution_unproven');
      const closingProven = savedWindowBuild(closed?.build) && proof.build === closed.build && isClosingBlock(closed?.block) && closed.block.number >= firstClosingBlock(active.signed);
      if (!closingProven) fail('signer_execution_unproven', 'a closing block that ends the execution window is required before retiring an unused account number');
      await settle(active.approvalId, active.approvalIntent, 'released', 'never-executed');
      return { [RETIRED_CLOSED]: { [txHash]: { ...closed.block, build: closed.build, nonce: active.nonce } } };
    });
  }
  /**
   * Removes the lock rows of dead holders (see `releaseAbandonedJournalLocks`, same proof and refusal), then retires every
   * unmarked unsigned reservation. A key call or signature stays held: it ends only on the chain's proof. Signs and sends
   * nothing. Throws `state_ownership_required` or the refusal of a retirement.
   */
  async function recover({ stateOwnership } = {}) {
    network.assertWrite();
    await releaseAbandonedJournalLocks({ journal, stateOwnership });
    check(typeof journal.entries === 'function', 'journal entries required');
    for (const [key, row] of await journal.entries()) {
      if (!key.startsWith(`${KEY_ROOT}/`) || key !== keyOf(row?.signer)) continue;
      const record = await readRecord(row.signer);
      if (record.active?.signed === null && !record.active.keyCall) await retireUnsigned(record);
    }
  }
  return Object.freeze({ reserve, markKeyCallLocked, resolveKeyCall, bindApprovalIntent, bindApproval, bindSigned, renewApproval, noteReferenceBlock, noteReferenceBlockLocked, closeSigned, recordClosingBlock, recordRetiredClosingBlock, retireUnsigned, retireNeverExecuted, consume, recover, current: readRecord });
}
