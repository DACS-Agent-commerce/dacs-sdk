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
