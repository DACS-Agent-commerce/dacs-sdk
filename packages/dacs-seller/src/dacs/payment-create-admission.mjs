// The last Deliverable admission at an address is kept with the signed row, separately from the delegated send decision.
const key = (address) => 'payment-admission:' + address;
const record = /^(direct|delegated|replacement):([0-9a-f]{64})$/;

/** Reads and saves the admission of one CREATE in the journal's own transaction. Earlier rows can have no admission. */
export function createPaymentAdmissions(db) {
  function read(address) {
    const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key(address));
    if (row === undefined) return null;
    const match = typeof row.value === 'string' && record.exec(row.value);
    if (!match) throw Object.assign(new Error('the CREATE admission cannot be read. Check the original seller journal before resuming'), { code: 'wallet_journal_unreadable' });
    return { mode: match[1], hash: match[2] };
  }
  function keep(address, hash, mode) {
    db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?, ?)').run(key(address), mode + ':' + hash);
  }
  return { read, keep };
}
