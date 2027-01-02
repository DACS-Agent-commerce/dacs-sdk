// Unshipped test helper: the count of tries the wallet's transport keeps, for a test whose transport is a double.
import { randomUUID } from 'node:crypto';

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

// The double's chain: a CREATE signed under block REFERENCE can run up to block CLOSING, and its proof needs every block through HEAD.
const REFERENCE = 1, CLOSING = 12, HEAD = 28;
export const reviewedBuild = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
const BUILD = reviewedBuild.version + '@' + reviewedBuild.commit;
const blockHash = (number) => String(number).padStart(64, 'b');
const reply = (response, { result = 200, extra = null } = {}) => ({ result, response, require_reply: false, extra });

/**
 * Makes the double of `{ source, sourceJournal, journal, controls }` (anchorFixture) end a write as the transport does. A pending readback
 * that names no tries gets a try that is due. `over()` lets the blocks pass after which the chain proves that every kept CREATE whose
 * readback is pending can never run: the transport's own row says so, and its readback, until it is no longer pending. The CREATE must
 * name reference block 1 (signSdkCreate). The node then answers the reads of that proof; `controls.proofRead(message, data)` answers one
 * in its place unless it returns undefined. `use(nonce)` lets another transaction use that account number and names it in the wallet's
 * history, which ends no write; a test that only sets `controls.nonce` leaves it unnamed. Call it after `source.binding` and countTries.
 */
export function provableEnds({ source, sourceJournal, journal, controls }, { identifyUsed = false } = {}) {
  // The proof keeps the blocks and the build it read of a connection, so each double is a connection of its own.
  const { binding, observeBinding, readRpc } = source, ended = new Map(), ownConnection = `TEST-connection-${randomUUID()}`;
  let lastHistoryAddress = null;
  source.observeBinding = async (...args) => ({ ...await observeBinding?.(...args), connectionId: controls.connectionId ?? ownConnection });
  // As the transport's own: the route check answers the connection, and its durable journal answers undefined for a row it does not hold.
  source.checkRoute ??= async () => (await source.observeBinding()).connectionId;
  const { get } = sourceJournal;
  sourceJournal.get = async (...args) => await get.apply(sourceJournal, args) ?? undefined;
  source.binding = async (query) => {
    const answer = await binding(query), { hash } = query;
    if (answer?.disposition !== 'pending') return answer;
    if (ended.has(hash)) return { disposition: 'failed', hash, nonce: ended.get(hash), noResend: true, resolved: true, neverExecuted: true };
    return { ...answer, tries: answer.tries ?? { count: 0, nextAt: 0 } };
  };
  source.readRpc = async (path, body, ...rest) => {
    const { message, data } = body?.params?.[0] ?? {}, told = await controls.proofRead?.(message, data);
    if (told !== undefined) return told;
    if (message === 'getLastBlockNumber') return reply(HEAD);
    if (message === 'getBlockByNumber' && data.blockNumber > 0) {
      const { blockNumber: number } = data;
      const ordered_transactions = identifyUsed && number === CLOSING ? [...controls.usedBy.values()].filter((hash) => !ended.has(hash)) : [];
      return reply({ number, status: 'confirmed', hash: blockHash(number), content: { previousHash: blockHash(number - 1), ordered_transactions } });
    }
    if (identifyUsed && message === 'getTransactionHistory' && typeof data?.address === 'string' && controls.usedBy.size > 0) {
      lastHistoryAddress = data.address;
      const rows = [];
      for (const [nonce, hash] of controls.usedBy) {
        if (!ended.has(hash)) rows.push({ hash, status: 'confirmed', content: { from: data.address, from_ed25519_address: data.address, nonce } });
      }
      return reply(rows);
    }
    const used = identifyUsed && lastHistoryAddress !== null && typeof data?.hash === 'string' && !ended.has(data.hash)
      ? [...controls.usedBy].find(([, hash]) => hash === data.hash) : undefined;
    if (used && message === 'getTransactionStatus') return reply({ state: 'included', blockNumber: CLOSING });
    if (used && message === 'getTxByHash') {
      const [nonce, hash] = used;
      return reply({ hash, status: 'confirmed', blockNumber: CLOSING, content: {
        from: lastHistoryAddress, from_ed25519_address: lastHistoryAddress, nonce,
        gcr_edits: [{ type: 'nonce', operation: 'add', amount: 1, account: lastHistoryAddress }],
      } });
    }
    if (ended.has(data?.hash) && message === 'getTransactionStatus') return reply({ state: 'unknown', checkedThroughBlock: HEAD }, { result: 404, extra: { reason: 'not_found' } });
    if (ended.has(data?.hash) && message === 'getTxByHash') return reply(null, { result: 404, extra: { reason: 'not_found', checkedThroughBlock: HEAD } });
    const answer = await readRpc(path, body, ...rest);
    if (message !== 'getNetworkInfo') return answer;
    return reply({ ...answer.response, nodeVersion: controls.legacyProof ? { version: '1.0.0-rc.33' } : reviewedBuild,
      forks: { ...answer.response?.forks, l2psSettlement: { activated: true, activationHeight: 0 }, l2psGate: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true, activationHeight: 0 } } });
  };
  return {
    use(nonce) {
      controls.usedBy.set(nonce, String(nonce).padStart(64, 'e'));
      controls.nonce = nonce;
    },
    async over() {
      const rows = await sourceJournal.entries(), kept = [...rows, ...await journal.entries()].map(([, row]) => row?.signedTransaction).filter(Boolean);
      for (const signedTransaction of new Map(kept.map((tx) => [tx.hash, tx])).values()) {
        const { hash, content: { nonce } } = signedTransaction;
        if ((await binding({ phase: 'readback', hash }))?.disposition !== 'pending') continue;
        const end = { stage: 'failed', hash, nonce, signedTransaction, storageWriteTries: { count: 0, lastAt: 0 }, storageWriteReferenceBlock: REFERENCE,
          closing: { build: controls.legacyProof ? '1.0.0-rc.33' : BUILD, block: { number: CLOSING, hash: blockHash(CLOSING) } }, failure: { blockNumber: CLOSING, nonceFence: nonce - 1 } };
        for (const [key, row] of rows) if (row?.hash === hash) await sourceJournal.put(key, { ...row, ...end });
        await sourceJournal.put(`devnet/native-transfer/${hash}`, end);
        ended.set(hash, nonce);
      }
    },
  };
}
