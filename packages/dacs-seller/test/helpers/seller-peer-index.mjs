import { createProvenChain } from '../../../../test/kit-client/proven-chain.mjs';
import { nodeSearchRow } from '../../../../test/helpers/node-transaction-answer.mjs';
import { peer } from './seller-peer-history.mjs';

// A short history page is not EOF. The address index includes failed and
// pending transactions in both directions, sorted by signed time.
function historyPage(rows, { address, type, start, limit }) {
  const page = [];
  let bytes = 2;
  for (const row of rows.filter(({ content: c }) => c.type === type && (c.from === address || c.to === address))
    .sort((a, b) => b.content.timestamp - a.content.timestamp).slice(start, start + limit)) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (page.length && bytes > 8192) break;
    page.push(row);
  }
  return page;
}

export async function indexedPeer(t, parties) {
  const chain = createProvenChain({ startHeight: 120330 });
  const w = await peer(t, chain, parties);
  const calls = [], programs = new Map();
  const reply = response => Response.json({ result: 200, response });
  async function fetchImpl(url, init) {
    const path = new URL(url).pathname;
    const { message, data } = init.body ? JSON.parse(init.body).params[0] : { message: path };
    calls.push({ message, data });
    if (w.offline || w.fail === message) throw new Error('offline');
    if (message === 'getTransactionHistory') return reply(historyPage(w.history, data));
    if (message === 'searchStoragePrograms') {
      const { offset, limit, exactMatch } = data.options;
      const matches = [...programs.values()].filter(p => exactMatch && p.programName === data.query);
      return reply(matches.slice(offset, offset + limit).map(nodeSearchRow));
    }
    if (message === 'getStorageProgramsByOwner') {
      return reply([...programs.values()].filter(p => p.owner === data.owner).map(nodeSearchRow));
    }
    if (path.startsWith('/storage-program/')) return Response.json(programs.get(path.split('/').pop()) ?? null);
    const source = w.transactionSource ?? chain;
    if (message === 'getTxByHash') return reply(source.getTxByHash(data.hash));
    if (message === 'getTransactionStatus') return reply(source.getTransactionStatus(data.hash));
    if (message === 'getBlockByNumber' && data.blockNumber) return reply(source.getBlockAnswer(data.blockNumber));
    return w.fixture.fetchImpl(url, init);
  }
  const create = w.create;
  w.create = async (...args) => {
    const record = await create(...args);
    const { signed, state } = w.fixture;
    Object.assign(state.native, { createdByTx: signed.hash, interactionTxs: [signed.hash] });
    programs.set(state.native.storageAddress, state.native);
    return record;
  };
  return Object.assign(w, { node: { fetchImpl }, chain, calls, programs,
    requests: method => calls.filter(({ message }) => method === message).map(({ data }) => data) });
}
