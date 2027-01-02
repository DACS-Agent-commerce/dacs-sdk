// The replacements of a signed CREATE that the chain proves can never be executed, kept in the wallet journal's own file. A CREATE ends
// here only on that proof (the reader's `never-executed` answer), in the commit that also keeps its replacement, so an address has
// one live CREATE at every moment. An address gets at most MAX_REPLACEMENTS of them; after that a person decides.
//
// Each earlier CREATE is checked by hash. A record found on chain is restored as the live one.
// The reads share one time budget per claim and are repeated before signing.
import { sha256Hex } from '@kynesyslabs/dacs';
import { savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { createPaymentAdmissions } from './payment-create-admission.mjs';
import { ASK_LEASE_MARGIN_MS, keptBytesAskWindow } from './payment-ask-turns.mjs';

/** The state of a CREATE that the chain proves can never be executed. */
export const NEVER_EXECUTED = 'never-executed';
/** How many times one record is signed again after its first signature. */
export const MAX_REPLACEMENTS = 3;
/** The code of the refusal once every replacement was used. */
export const PERSON_REQUIRED = 'payment_evidence_person_required';
const MARK_PREFIX = 'never-executed:';
// The value of the mark of a CREATE that ended on its own proof.
const ENDED = 'number-unused';
const TX_HASH = /^[0-9a-f]{64}$/;
const ROW_CHANGED = 'the wallet journal row changed while it was checked';
const conflict = (message) => Object.assign(new Error(message), { code: 'wallet_journal_conflict' });

/**
 * A reader's `{state: 'never-executed', numberUsedBy, sameLogicalAddress}` as this journal uses it, or null for any other answer.
 * An occupied address blocks a replacement even when the reader cannot name its transaction.
 */
export function neverExecutedAnswer(value) {
  if (value === null || typeof value !== 'object' || value.state !== NEVER_EXECUTED) return null;
  const { state, numberUsedBy, sameLogicalAddress } = value;
  const valid = typeof sameLogicalAddress === 'boolean' && (numberUsedBy === null
    || (typeof numberUsedBy === 'string' && TX_HASH.test(numberUsedBy)));
  return valid ? { state, numberUsedBy, sameLogicalAddress, proof: value.proof } : null;
}
const provesEnd = (answer) => answer?.state === NEVER_EXECUTED && answer.numberUsedBy === null && answer.sameLogicalAddress === false;

/**
 * Only an unoccupied address and the retained write's own proof permit a replacement.
 */
export function neverExecutedFate({ txHash, nonce }, answer, accountNonce) {
  if (provesEnd(answer)) return { alive: false, neverExecuted: true, nonceFree: accountNonce === nonce - 1, reason: `the kept signed CREATE ${txHash} (nonce ${nonce}) can never be executed: its time on the chain is over` };
  const occupied = answer.sameLogicalAddress ? ' Another record is present: another write for the same address.' : '';
  if (answer.numberUsedBy === null) return { alive: true, conflict: true, reason: `the kept CREATE ${txHash} stays held.${occupied}` };
  return { alive: true, conflict: true, reason: `the kept signed CREATE ${txHash} stays held, nothing is signed again: ${answer.numberUsedBy} at its account number does not prove its end.${occupied}` };
}

/**
 * Creates the replacement records over the journal's open database `db` and its CREATE `table`. `readState(signed, timeoutMs)` resolves
 * the chain's answer `{state}` for a kept CREATE, or undefined when it cannot be read in `timeoutMs` (`readTimeoutMs` by default).
 * The proof save is one conditional statement. Only the replacement transaction changes the live row.
 */
export function createReplacements({ db, table, now, network, readState, readTimeoutMs }) {
  const mark = ({ txHash, signedTransaction }, proof) =>
    JSON.stringify({ txHash, proof, digest: sha256Hex(JSON.stringify([txHash, signedTransaction, proof])) });
  function finished(signed, value = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(MARK_PREFIX + signed.txHash)?.value) {
    if (typeof value !== 'string' || value === ENDED) return;
    try {
      const { proof } = JSON.parse(value), { block, build } = proof;
      if (Number.isSafeInteger(block.number) && block.number >= 0 && TX_HASH.test(block.hash) && savedWindowBuild(build) && value === mark(signed, proof)) return proof;
    } catch { /* An unreadable mark needs a fresh proof. */ }
  }
  // Validate while reading. Only the writer consuming this observation may persist it.
  function prepareSave(signed, answer) {
    if (!provesEnd(answer) || !answer.proof) return;
    const value = mark(signed, answer.proof);
    if (!finished(signed, value)) throw conflict(ROW_CHANGED);
    return () => {
      network.assertWrite();
      const saved = db.prepare(`INSERT OR REPLACE INTO journal_meta SELECT ?, ? FROM ${table}
        WHERE tx_hash = ? AND signed_transaction = ? AND nonce = ? AND logical_address = ? AND superseded_at IS ?`)
        .run(MARK_PREFIX + signed.txHash, value, signed.txHash, signed.signedTransaction, signed.nonce, signed.logicalAddress, signed.superseded ?? null);
      if (saved.changes !== 1) throw conflict(ROW_CHANGED);
    };
  }
  // The live or first unfinished CREATE has its own deadline. The other two share one read budget across both rounds.
  const claims = new WeakMap(), sharedMs = readTimeoutMs;
  function claimShare() {
    const claim = keptBytesAskWindow(), share = claims.get(claim) ?? { leftMs: sharedMs, over: new Set() };
    if (claim !== undefined) claims.set(claim, share);
    return share;
  }
  async function readInShare(signed, share) {
    if (share.leftMs <= 0) return undefined;
    const from = performance.now();
    try { return await readState(signed, Math.min(share.leftMs, readTimeoutMs)); } finally { share.leftMs -= performance.now() - from; }
  }
  const createOf = (row) => ({ txHash: row.tx_hash, nonce: Number(row.nonce), signedTransaction: row.signed_transaction });
  // The live CREATE of an address, or null.
  function live(logicalAddress) {
    const row = db.prepare(`SELECT tx_hash, nonce, signed_transaction FROM ${table} WHERE logical_address = ? AND superseded_at IS NULL`).get(logicalAddress);
    return row ? { ...createOf(row), logicalAddress } : null;
  }
  // The ended CREATEs of an address, oldest first, also those that ended without a mark.
  const ended = (logicalAddress) => db.prepare(`SELECT kept.tx_hash, kept.nonce, kept.signed_transaction, kept.superseded_at, mark.value FROM ${table} kept LEFT JOIN journal_meta mark ON mark.key = ? || kept.tx_hash
    WHERE kept.logical_address = ? AND kept.superseded_at IS NOT NULL ORDER BY kept.rowid`).all(MARK_PREFIX, logicalAddress).map((row) => ({ ...createOf(row), logicalAddress, superseded: row.superseded_at, marked: row.value === ENDED || !!finished(createOf(row), row.value) }));
  const hashesOf = (candidates) => candidates.map(({ txHash }) => txHash).join();
  // Whether this journal marked the CREATE `txHash` of the address as ended.
  const isEnded = (logicalAddress, txHash) => ended(logicalAddress).some((row) => row.txHash === txHash && row.marked);

  // Ends the live CREATE `txHash` (compare-and-swap on its live row), and marks it when its fate `checked` is the chain's proof.
  function supersede(logicalAddress, txHash, { neverExecuted = false, nonceFree = false, saveProof }) {
    saveProof?.();
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = ?, nonce_free = ? WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL`).run(now(), nonceFree ? 1 : 0, logicalAddress, txHash);
    if (swap.changes !== 1) throw conflict(ROW_CHANGED);
    if (neverExecuted) db.prepare('INSERT OR IGNORE INTO journal_meta VALUES (?, ?)').run(`${MARK_PREFIX}${txHash}`, ENDED);
  }

  /**
   * Reads unfinished windows first, then completed CREATEs by hash, given the live CREATE `kept` of the address and its fate
   * `checked` (null for none). Resolves `{read, landed, unclear}`: the hashes decided, the one the chain executed after all or null, and the
   * hash of one without a clear answer or null. An applied live CREATE is the record, so nothing is read then.
   * Each round checks every hash, including those checked in the projection or before approval.
   * Without a live CREATE the first proof has the full read time, all others share the claim's.
   */
  async function readBack(candidates, kept, checked, beforeSigning = true) {
    const read = hashesOf(candidates), share = claimShare(), unread = checked?.applied ? [] : [...candidates].reverse();
    unread.sort((a, b) => Number(!!finished(a)) - Number(!!finished(b)));
    const saves = [];
    let unclear = null;
    for (const [place, signed] of unread.entries()) {
      const newest = kept === null && place === 0, from = performance.now();
      const answer = await (newest ? readState(signed) : readInShare(signed, share));
      if (answer?.saveProof) saves.push(answer.saveProof);
      if (newest && !beforeSigning && performance.now() - from >= readTimeoutMs / 2) unclear = signed.txHash;
      if (answer?.state === 'applied') return { read, saves, landed: signed.txHash, unclear: null };
      if (provesEnd(answer)) share.over.add(signed.txHash); else unclear ??= signed.txHash;
    }
    // Reserve time for the hash checks before signing, including the deadline of the last read.
    if (!beforeSigning && !checked?.alive && share.leftMs <= sharedMs / 2) unclear ??= candidates[0]?.txHash ?? null;
    if (!beforeSigning && checked?.readMs >= readTimeoutMs / 2) unclear ??= kept.txHash;
    // A saved live proof takes five reads. Project their measured cost onto
    // the 26 waits after approval plus five per earlier CREATE. A full scan
    // includes work the signing round will not repeat.
    if (!beforeSigning && checked?.neverExecuted && !checked.scanned && candidates.length && keptBytesAskWindow() &&
        checked.readMs / 5 * (26 + 5 * candidates.length) >= ASK_LEASE_MARGIN_MS) unclear ??= kept.txHash;
    return { read, saves, landed: null, unclear };
  }

  // The execution that restored a Deliverable remains authoritative across reopen and later inconclusive reads.
  const deliverable = table === 'deliverable_creates';
  const restoredKey = (logicalAddress) => 'restored-deliverable:' + logicalAddress;

  // Makes the ended CREATE `txHash`, which the chain executed after all, the address's live one again; its replacement is never sent again.
  function restore(logicalAddress, txHash) {
    db.prepare(`UPDATE ${table} SET superseded_at = ? WHERE logical_address = ? AND superseded_at IS NULL`).run(now(), logicalAddress);
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = NULL, nonce_free = 0 WHERE logical_address = ? AND tx_hash = ?`).run(logicalAddress, txHash);
    if (swap.changes !== 1) throw conflict(ROW_CHANGED);
    db.prepare('DELETE FROM journal_meta WHERE key = ?').run(`${MARK_PREFIX}${txHash}`);
    if (deliverable) db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(restoredKey(logicalAddress), txHash);
    return live(logicalAddress);
  }

  /**
   * Resolves the ended CREATE of the address that the chain executed after all, live again, or null when there is none. `hint` is the
   * `readBack` answer made before the lock for the same live CREATE `kept`, or undefined; it is used only for the same ended CREATEs. Throws
   * `wallet_journal_conflict` when nothing may be signed: a `conflict` fate, or an ended CREATE without a clear answer while none is alive.
   */
  async function landedAfterAll(logicalAddress, kept, checked, hint, { progress, preliminary }) {
    const restored = deliverable && db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(restoredKey(logicalAddress));
    if (restored) {
      if (kept?.txHash !== restored.value) throw conflict(ROW_CHANGED);
      return kept;
    }
    if (checked?.applied) {
      // The first direct Deliverable has no send marker. It can land while the
      // replacement approval is open, after the first writer rolled back its end.
      // Keep that execution just as we do when restoring an already ended row.
      const admission = deliverable && createPaymentAdmissions(db).read(logicalAddress);
      if (admission?.mode === 'direct' && admission.hash === kept.txHash) {
        db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(restoredKey(logicalAddress), kept.txHash);
      }
      return null;
    }
    const candidates = ended(logicalAddress), { landed, unclear, saves } = hint?.read === hashesOf(candidates) ? hint : await readBack(candidates, kept, checked);
    // Either writer can hit the confirmation wait after checking the windows.
    // On rollback only the conditional proof statements may be replayed.
    // A timed-out live read is alive but pending. prepareAnchor rejects it
    // even if every earlier window finished and none was unclear.
    const holding = landed === null && (!checked?.alive || checked.conflict || checked.pending || unclear !== null);
    if (holding) {
      if (!checked?.alive && checked?.saveProof) progress.push(checked.saveProof);
      progress.push(...saves);
    }
    if (!preliminary || !holding) {
      for (const save of saves) save();
    }
    if (landed !== null) return restore(logicalAddress, landed);
    if (checked?.conflict) throw conflict(checked.reason);
    if (unclear !== null) throw conflict(`an earlier signed CREATE of this address, ${unclear}, has no clear answer from the chain; nothing is signed again. If the fresh reads exceed one call, the write stays held on every check`);
    return null;
  }

  // The signed bytes the record of the address is read back with, or null: the live CREATE's, unless the chain executed an ended one
  // and not the live one. Both are signed for the same program address, so the live one's bytes would never recognize that program. One
  // whose end this claim proved is not read. The projection never writes. Hand
  // one finished window to the writer for fresh checks on the same live bytes.
  const projections = new WeakMap();
  function takeProjected(signed) {
    const scope = keptBytesAskWindow() ?? db, pending = projections.get(scope);
    projections.delete(scope);
    if (pending?.address !== signed.logicalAddress) return;
    const proof = finished(signed, pending.value);
    if (proof) return { proof, saveProof: pending.saveProof };
  }
  async function bytesToReadBack(logicalAddress) {
    const scope = keptBytesAskWindow() ?? db;
    projections.delete(scope);
    const { over } = claimShare(), kept = live(logicalAddress), candidates = ended(logicalAddress).filter(({ txHash }) => !over.has(txHash));
    for (const signed of candidates.length ? [kept, ...candidates.reverse()] : []) {
      if (!signed) continue;
      const executionOnly = signed !== kept || !!finished(signed);
      const answer = await readState(signed, readTimeoutMs, executionOnly);
      if (answer?.state === 'applied') return signed.signedTransaction;
      if (!executionOnly && answer?.saveProof) {
        projections.set(scope, { address: logicalAddress, value: mark(signed, answer.proof), saveProof: answer.saveProof });
      }
    }
    return kept?.signedTransaction ?? null;
  }

  // The number of the address's next signature, 1 for its first; refused once every replacement was used.
  function nextAttempt(logicalAddress) {
    const attempt = ended(logicalAddress).length + 1;
    if (attempt <= MAX_REPLACEMENTS + 1) return attempt;
    throw Object.assign(new Error(`the record of this order was signed ${attempt - 1} times and the chain executed none of them. Nothing more is signed. The order stays open: a person must check the seller's node and wallet, then decide`), { code: PERSON_REQUIRED });
  }
  return Object.freeze({ finished, prepareSave, takeProjected, live, ended, isEnded, supersede, readBack, landedAfterAll, bytesToReadBack, nextAttempt });
}
