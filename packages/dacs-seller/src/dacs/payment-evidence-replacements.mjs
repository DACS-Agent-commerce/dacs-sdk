// The replacements of a signed CREATE that the chain proves can never be executed, kept in the wallet journal's own file. A CREATE ends
// here only on that proof (the reader's `never-executed` answer), in the commit that also keeps its replacement, so an address has
// one live CREATE at every moment. An address gets at most MAX_REPLACEMENTS of them; after that a person decides.
//
// While its account number is unused, an ended CREATE is still read back: should the chain show it executed after all, it is the
// address's one record again and nothing more is signed. Without a clear answer for it nothing new is signed either.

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
  if (sameLogicalAddress) return { alive: true, conflict: true, reason: `another write for the same address, ${numberUsedBy}, used the account number ${nonce} of the kept signed CREATE ${txHash}; nothing is signed again` };
  return { alive: false, neverExecuted: true, numberUsedBy, nonceFree: numberUsedBy === null,
    reason: `the kept signed CREATE ${txHash} (nonce ${nonce}) can never be executed: ${numberUsedBy === null ? 'its time on the chain is over and its account number is unused' : `transaction ${numberUsedBy} used its account number`}` };
}

/**
 * Creates the replacement records over the journal's open database `db` and its CREATE `table`. `readState(signed)` resolves the
 * chain's answer `{state}` for a kept CREATE, or undefined when it cannot be read. Every write runs in the caller's transaction.
 */
export function createReplacements({ db, table, now, readState }) {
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
   * Reads the ended CREATEs `candidates` back, given the live CREATE `kept` of the address and its fate `checked` (null for none). One
   * whose number another transaction used, or whose number the live one's proof just showed unused, cannot have been executed and is
   * not read. Resolves `{read, landed, unclear}`: the hashes decided, the one the chain executed after all or null, and whether
   * any other has no clear answer. An applied live CREATE is the record, so nothing is read then.
   */
  async function readBack(candidates, kept, checked) {
    const read = hashesOf(candidates);
    let unclear = false;
    for (const signed of checked?.applied ? [] : candidates) {
      if (!signed.numberUnused || (checked?.nonceFree && signed.nonce === kept.nonce)) continue;
      const answer = await readState(signed);
      if (answer?.state === 'applied') return { read, landed: signed.txHash, unclear: false };
      if (answer?.state !== NEVER_EXECUTED || answer.sameLogicalAddress) unclear = true;
    }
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
  // read: nothing is changed.
  async function bytesToReadBack(logicalAddress) {
    const kept = live(logicalAddress), candidates = ended(logicalAddress).filter(({ numberUnused }) => numberUnused);
    const applied = candidates.length > 0 && kept !== null && (await readState(kept))?.state === 'applied';
    const { landed } = await readBack(candidates, kept, { applied });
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
