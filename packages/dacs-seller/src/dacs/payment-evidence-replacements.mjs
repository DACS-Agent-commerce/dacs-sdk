// The replacements of a signed CREATE that the chain proves can never be executed, kept in the wallet journal's own file. A CREATE ends
// here only on that proof (the reader's `never-executed` answer), in the commit that also keeps its replacement, so an address has
// one live CREATE at every moment. An address gets at most MAX_REPLACEMENTS of them; after that a person decides.
//
// Each earlier CREATE is checked by hash. A record found on chain is restored as the live one.
// The reads share one time budget per claim and are repeated before signing.
import { keptBytesAskWindow } from './payment-ask-turns.mjs';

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
  return valid ? { state, numberUsedBy, sameLogicalAddress } : null;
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
 * Every write runs in the caller's transaction.
 */
export function createReplacements({ db, table, now, readState, readTimeoutMs }) {
  // What a payment claim has left of the time its proofs of ended CREATEs share, and the hashes it proved over. The time is enough for the
  // proofs of two ended CREATEs before the operator is asked and again before the signature, when each takes up to a third of `readTimeoutMs`.
  const claims = new WeakMap(), sharedMs = readTimeoutMs * 4 / 3;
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
    return row ? createOf(row) : null;
  }
  // The ended CREATEs of an address, oldest first, also those that ended without a mark.
  const ended = (logicalAddress) => db.prepare(`SELECT kept.tx_hash, kept.nonce, kept.signed_transaction, mark.value FROM ${table} kept LEFT JOIN journal_meta mark ON mark.key = ? || kept.tx_hash
    WHERE kept.logical_address = ? AND kept.superseded_at IS NOT NULL ORDER BY kept.rowid`).all(MARK_PREFIX, logicalAddress).map((row) => ({ ...createOf(row), marked: row.value === ENDED }));
  const hashesOf = (candidates) => candidates.map(({ txHash }) => txHash).join();
  // Whether this journal marked the CREATE `txHash` of the address as ended.
  const isEnded = (logicalAddress, txHash) => ended(logicalAddress).some((row) => row.txHash === txHash && row.marked);

  // Ends the live CREATE `txHash` (compare-and-swap on its live row), and marks it when its fate `checked` is the chain's proof.
  function supersede(logicalAddress, txHash, { neverExecuted = false, nonceFree = false }) {
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = ?, nonce_free = ? WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL`).run(now(), nonceFree ? 1 : 0, logicalAddress, txHash);
    if (swap.changes !== 1) throw conflict(ROW_CHANGED);
    if (neverExecuted) db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(`${MARK_PREFIX}${txHash}`, ENDED);
  }

  /**
   * Reads the ended CREATEs `candidates` back, newest first, each by its own hash, given the live CREATE `kept` of the address and its fate
   * `checked` (null for none). Resolves `{read, landed, unclear}`: the hashes decided, the one the chain executed after all or null, and the
   * hash of one without a clear answer or null. An applied live CREATE is the record, so nothing is read then.
   * With `beforeSigning` false nothing is signed on the answer, so what this claim already proved is not proven again.
   * Without a live CREATE the newest one's proof decides the next signature: it has the full read time, all others share the claim's.
   */
  async function readBack(candidates, kept, checked, beforeSigning = true) {
    const read = hashesOf(candidates), share = claimShare(), unread = checked?.applied ? [] : [...candidates].reverse();
    let unclear = null;
    for (const [place, signed] of unread.entries()) {
      if (!beforeSigning && share.over.has(signed.txHash)) continue;
      const answer = await (kept === null && place === 0 ? readState(signed) : readInShare(signed, share));
      if (answer?.state === 'applied') return { read, landed: signed.txHash, unclear: null };
      if (provesEnd(answer)) share.over.add(signed.txHash); else unclear ??= signed.txHash;
    }
    // The decision before the signature makes these proofs again: without the time for that the operator is not asked.
    if (!beforeSigning && share.leftMs < sharedMs / 2) unclear ??= candidates[0]?.txHash ?? null;
    return { read, landed: null, unclear };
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
  async function landedAfterAll(logicalAddress, kept, checked, hint) {
    const restored = deliverable && db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(restoredKey(logicalAddress));
    if (restored) {
      if (kept?.txHash !== restored.value) throw conflict(ROW_CHANGED);
      return kept;
    }
    if (checked?.applied) return null;
    const candidates = ended(logicalAddress), { landed, unclear } = hint?.read === hashesOf(candidates) ? hint : await readBack(candidates, kept, checked);
    if (landed !== null) return restore(logicalAddress, landed);
    if (checked?.conflict) throw conflict(checked.reason);
    if (unclear !== null && !checked?.alive) throw conflict(`an earlier signed CREATE of this address, ${unclear}, has no clear answer from the chain; nothing is signed again. If the fresh reads exceed one call, the write stays held on every check`);
    return null;
  }

  // The signed bytes the record of the address is read back with, or null: the live CREATE's, unless the chain executed an ended one
  // and not the live one. Both are signed for the same program address, so the live one's bytes would never recognize that program. One
  // whose end this claim proved is not read. A read: nothing is changed or signed on it.
  async function bytesToReadBack(logicalAddress) {
    const { over } = claimShare(), kept = live(logicalAddress), candidates = ended(logicalAddress).filter(({ txHash }) => !over.has(txHash));
    const answer = candidates.length > 0 && kept !== null ? await readState(kept) : undefined;
    const { landed } = await readBack(candidates, kept, { applied: answer?.state === 'applied' }, false);
    return (candidates.find(({ txHash }) => txHash === landed) ?? kept)?.signedTransaction ?? null;
  }

  // The number of the address's next signature, 1 for its first; refused once every replacement was used.
  function nextAttempt(logicalAddress) {
    const attempt = ended(logicalAddress).length + 1;
    if (attempt <= MAX_REPLACEMENTS + 1) return attempt;
    throw Object.assign(new Error(`the record of this order was signed ${attempt - 1} times and the chain executed none of them. Nothing more is signed. The order stays open: a person must check the seller's node and wallet, then decide`), { code: PERSON_REQUIRED });
  }
  return Object.freeze({ live, ended, isEnded, supersede, readBack, landedAfterAll, bytesToReadBack, nextAttempt });
}
