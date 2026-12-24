// The replacements of a signed CREATE that the chain proves can never be executed, kept in the wallet journal's own file. A CREATE ends
// here only on that proof (the reader's `never-executed` answer), in the commit that also keeps its replacement, so an address has
// one live CREATE at every moment. An address gets at most MAX_REPLACEMENTS of them; after that a person decides.
//
// While its account number is unused, an ended CREATE is still read back: should the chain show it executed after all, it is the
// address's one record again and nothing more is signed. Without a clear answer for it nothing new is signed either.
//
// An account number has one user, so one proof of a number answers for every CREATE signed with it. The proofs of ended CREATEs share
// one time per payment claim; once it is used up they have no clear answer and the claim is held. The decision right before a new
// signature takes no proof from before it: each is read again then.
import { keptBytesAskWindow } from './payment-ask-turns.mjs';

/** The state of a CREATE that the chain proves can never be executed. */
export const NEVER_EXECUTED = 'never-executed';
/** How many times one record is signed again after its first signature. */
export const MAX_REPLACEMENTS = 3;
/** The code of the refusal once every replacement was used. */
export const PERSON_REQUIRED = 'payment_evidence_person_required';
const MARK_PREFIX = 'never-executed:';
const NUMBER_UNUSED = 'number-unused';
const TX_HASH = /^[0-9a-f]{64}$/;
const ROW_CHANGED = 'the wallet journal row changed while it was checked';
const conflict = (message) => Object.assign(new Error(message), { code: 'wallet_journal_conflict' });

/**
 * A reader's `{state: 'never-executed', numberUsedBy, sameLogicalAddress}` as this journal uses it, or null for any other answer.
 * `numberUsedBy` is the hash of the transaction that used the account number, or null while it is unused.
 */
export function neverExecutedAnswer(value) {
  if (value === null || typeof value !== 'object' || value.state !== NEVER_EXECUTED) return null;
  const { state, numberUsedBy, sameLogicalAddress } = value;
  const valid = numberUsedBy === null ? sameLogicalAddress === false : typeof numberUsedBy === 'string' && TX_HASH.test(numberUsedBy) && typeof sameLogicalAddress === 'boolean';
  return valid ? { state, numberUsedBy, sameLogicalAddress } : null;
}

/**
 * The fate of the kept CREATE `{txHash, nonce}` after that answer. One whose number a write for the same address used stays alive: the
 * address may already have its record, so nothing is signed for it (`conflict`).
 */
export function neverExecutedFate({ txHash, nonce }, { numberUsedBy, sameLogicalAddress }) {
  if (sameLogicalAddress) return { alive: true, conflict: true, numberUsedBy, reason: `another write for the same address, ${numberUsedBy}, used the account number ${nonce} of the kept signed CREATE ${txHash}; nothing is signed again` };
  return { alive: false, neverExecuted: true, numberUsedBy, nonceFree: numberUsedBy === null,
    reason: `the kept signed CREATE ${txHash} (nonce ${nonce}) can never be executed: ${numberUsedBy === null ? 'its time on the chain is over and its account number is unused' : `transaction ${numberUsedBy} used its account number`}` };
}

/**
 * Creates the replacement records over the journal's open database `db` and its CREATE `table`. `readState(signed, timeoutMs)` resolves
 * the chain's answer `{state}` for a kept CREATE, or undefined when it cannot be read in `timeoutMs` (`readTimeoutMs` by default), and
 * `readAccountNonce()` the account's last used number, or null. Every write runs in the caller's transaction.
 */
export function createReplacements({ db, table, now, readState, readAccountNonce, readTimeoutMs }) {
  // What a payment claim has left of the time its proofs of ended CREATEs share, and the numbers it proved used by a write for another
  // address (with the hash of that write) or unused (null). At a speed at which the proof of an unused number just fits `readTimeoutMs`,
  // that of a used one takes a third of it: the time is enough for two of them before the operator is asked and again before the signature.
  const claims = new WeakMap(), sharedMs = readTimeoutMs * 4 / 3;
  function claimShare() {
    const claim = keptBytesAskWindow(), share = claims.get(claim) ?? { leftMs: sharedMs, users: new Map() };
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
  // The ended CREATEs of an address, oldest first.
  const ended = (logicalAddress) => db.prepare(`SELECT kept.tx_hash, kept.nonce, kept.signed_transaction, mark.value FROM ${table} kept JOIN journal_meta mark ON mark.key = ? || kept.tx_hash
    WHERE kept.logical_address = ? AND kept.superseded_at IS NOT NULL ORDER BY kept.rowid`).all(MARK_PREFIX, logicalAddress).map((row) => ({ ...createOf(row), numberUnused: row.value === NUMBER_UNUSED }));
  const hashesOf = (candidates) => candidates.map(({ txHash }) => txHash).join();
  // Whether this journal ended the CREATE `txHash` of the address on the chain's proof.
  const isEnded = (logicalAddress, txHash) => ended(logicalAddress).some((row) => row.txHash === txHash);

  // Ends the live CREATE `txHash` (compare-and-swap on its live row), and marks it when its fate `checked` is the chain's proof.
  function supersede(logicalAddress, txHash, { neverExecuted = false, nonceFree = false, numberUsedBy = null }) {
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = ?, nonce_free = ? WHERE logical_address = ? AND tx_hash = ? AND superseded_at IS NULL`).run(now(), nonceFree ? 1 : 0, logicalAddress, txHash);
    if (swap.changes !== 1) throw conflict(ROW_CHANGED);
    if (neverExecuted) db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(`${MARK_PREFIX}${txHash}`, numberUsedBy ?? NUMBER_UNUSED);
  }

  /**
   * Reads the ended CREATEs `candidates` back, newest first, given the live CREATE `kept` of the address and its fate `checked` (null for
   * none). One whose number another transaction used, or whose number a proof of this call showed unused or used by another write, cannot
   * have been executed and is not read. Beside a live CREATE that may still run, one above the account's last used number has not been
   * executed: it has no clear answer and is not read. Resolves `{read, landed, unclear}`: the hashes decided, the one the chain executed
   * after all or null, and whether any other has no clear answer. An applied live CREATE is the record, so nothing is read then.
   * With `beforeSigning` false nothing is signed on the answer, so the numbers this claim already proved are not proven again.
   * Without a live CREATE the newest one's proof decides the next signature: it has the full read time, all others share the claim's.
   */
  async function readBack(candidates, kept, checked, beforeSigning = true) {
    const read = hashesOf(candidates), share = claimShare(), users = new Map(beforeSigning ? [] : share.users);
    // A proof showed the user of a number, or null while it is unused.
    const proven = (nonce, { numberUsedBy }, sameLogicalAddress) => {
      users.set(nonce, numberUsedBy);
      if (!sameLogicalAddress) share.users.set(nonce, numberUsedBy);
    };
    if (checked?.numberUsedBy !== undefined) proven(kept.nonce, checked, checked.conflict);
    let unclear = false;
    const unread = checked?.applied ? [] : candidates.filter(({ numberUnused }) => numberUnused).reverse();
    for (const [place, signed] of unread.entries()) {
      const { txHash, nonce } = signed;
      if (users.has(nonce) && users.get(nonce) !== txHash) continue;
      if (checked?.alive && nonce > checked.accountNonce) { unclear = true; continue; }
      const answer = await (kept === null && place === 0 ? readState(signed) : readInShare(signed, share));
      if (answer?.state === 'applied') return { read, landed: txHash, unclear: false };
      if (answer?.state === NEVER_EXECUTED) proven(nonce, answer, answer.sameLogicalAddress);
      if (answer?.state !== NEVER_EXECUTED || answer.sameLogicalAddress) unclear = true;
    }
    // The decision before the signature makes these proofs again: without the time for that the operator is not asked.
    if (!beforeSigning && share.leftMs < sharedMs / 2) unclear = true;
    return { read, landed: null, unclear };
  }

  // Makes the ended CREATE `txHash`, which the chain executed after all, the address's live one again; its replacement is never sent again.
  function restore(logicalAddress, txHash) {
    db.prepare(`UPDATE ${table} SET superseded_at = ? WHERE logical_address = ? AND superseded_at IS NULL`).run(now(), logicalAddress);
    const swap = db.prepare(`UPDATE ${table} SET superseded_at = NULL, nonce_free = 0 WHERE logical_address = ? AND tx_hash = ?`).run(logicalAddress, txHash);
    if (swap.changes !== 1) throw conflict(ROW_CHANGED);
    db.prepare('DELETE FROM journal_meta WHERE key = ?').run(`${MARK_PREFIX}${txHash}`);
    return live(logicalAddress);
  }

  /**
   * Resolves the ended CREATE of the address that the chain executed after all, live again, or null when there is none. `hint` is the
   * `readBack` answer made before the lock for the same live CREATE `kept`, or undefined; it is used only for the same ended CREATEs. Throws
   * `wallet_journal_conflict` when nothing may be signed: a `conflict` fate, or an ended CREATE without a clear answer while none is alive.
   */
  async function landedAfterAll(logicalAddress, kept, checked, hint) {
    if (checked?.applied) return null;
    const candidates = ended(logicalAddress), { landed, unclear } = hint?.read === hashesOf(candidates) ? hint : await readBack(candidates, kept, checked);
    if (landed !== null) return restore(logicalAddress, landed);
    if (checked?.conflict) throw conflict(checked.reason);
    if (unclear && !checked?.alive) throw conflict('an earlier signed CREATE of this address has no clear answer from the chain; nothing is signed again');
    return null;
  }

  // The signed bytes the record of the address is read back with, or null: the live CREATE's, unless the chain executed an ended one
  // and not the live one. Both are signed for the same program address, so the live one's bytes would never recognize that program. A
  // CREATE above the account's last used number has not been executed; one whose number this claim proved can never be. Neither is read. A
  // read: nothing is changed or signed on it.
  async function bytesToReadBack(logicalAddress) {
    const { users } = claimShare(), kept = live(logicalAddress), unused = ended(logicalAddress).filter(({ numberUnused, nonce }) => numberUnused && !users.has(nonce));
    const accountNonce = unused.length > 0 ? await readAccountNonce() : null, reached = ({ nonce }) => accountNonce === null || nonce <= accountNonce;
    const candidates = unused.filter(reached), answer = candidates.length > 0 && kept !== null && reached(kept) ? await readState(kept) : undefined;
    const checked = answer?.state === NEVER_EXECUTED ? neverExecutedFate(kept, answer) : { applied: answer?.state === 'applied' };
    const { landed } = await readBack(candidates, kept, checked, false);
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
