// Unshipped test helper: the count of tries the wallet's transport keeps, for a test whose transport is a double.

/** A time no test clock reaches. */
export const LATER = Date.UTC(2100, 0);

/**
 * Makes the double `source` name its tries as the transport does: once it was asked to send a hash again, every readback of that
 * hash that is not included says that the next try is due LATER. A resend it reports as never sent (`resent: false`) is not counted.
 * `due()` makes the next try of each such hash due, once. Call it after both functions of `source` are set.
 */
export function countTries(source) {
  const { binding, recoverStorageWrite } = source, tried = new Map();
  source.recoverStorageWrite = async (input) => {
    const { hash } = input.signedTransaction;
    tried.set(hash, { count: (tried.get(hash)?.count ?? 0) + 1, nextAt: LATER });
    const answer = await recoverStorageWrite(input);
    if (answer?.resent === false) tried.delete(hash);
    return answer;
  };
  source.binding = async (query) => {
    const answer = await binding(query);
    return tried.has(query.hash) && answer?.disposition !== 'included' ? { ...answer, tries: tried.get(query.hash) } : answer;
  };
  return { due() { for (const [hash, { count }] of tried) tried.set(hash, { count, nextAt: 0 }); } };
}

/**
 * Makes the double of `{ source, sourceJournal, controls }` (anchorFixture) release a write as the transport does. A pending readback
 * that names no tries gets a try that is due. Asked with the transaction that used the write's account number (`consumedByHash`), a
 * pending write is released, in the source's journal rows too, and stays released until its readback is no longer pending. Any other
 * transaction refuses `readback_unverified`. `use(nonce)` lets another transaction use that account number and names it in the
 * wallet's history; a test that only sets `controls.nonce` leaves it unnamed. Call it after `source.binding` and countTries.
 */
export function releaseUsedNumbers({ source, sourceJournal, controls }) {
  const { binding } = source, released = new Map();
  source.binding = async (query) => {
    const answer = await binding(query), { hash, consumedByHash } = query;
    if (answer?.disposition !== 'pending') return answer;
    if (consumedByHash) {
      if (![...controls.usedBy.values()].includes(consumedByHash)) throw Object.assign(new Error('TEST the named transaction did not use the number'), { code: 'readback_unverified' });
      for (const [key, row] of await sourceJournal.entries()) if (row?.hash === hash) await sourceJournal.put(key, { ...row, stage: 'failed', failure: { supersededByHash: consumedByHash, blockNumber: 1 } });
      released.set(hash, consumedByHash);
    }
    if (released.has(hash)) return { disposition: 'failed', hash, noResend: true, resolved: true, consumedByHash: released.get(hash) };
    return { ...answer, tries: answer.tries ?? { count: 0, nextAt: 0 } };
  };
  return { use(nonce) {
    controls.usedBy.set(nonce, String(nonce).padStart(64, 'e'));
    controls.nonce = nonce;
  } };
}
