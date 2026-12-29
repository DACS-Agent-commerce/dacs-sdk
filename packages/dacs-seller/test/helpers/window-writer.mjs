// The parent owns the in-memory journal. Deliberately allow an intervening
// claim even while this writer is paused, to exercise the journal fence too.
import { once } from 'node:events';
import { closedCommitmentProof } from '../../src/devnet-demo/never-signed-line.mjs';
import { address, closeSource, pins } from './commitment-close-world.mjs';

async function request(action, data = {}) {
  process.send({ action, ...data });
  const [reply] = await once(process, 'message');
  if (reply.fenced) throw new Error('writer fenced');
  return reply.value;
}
const [{ tx, closingBlock, slow }] = await once(process, 'message');
const deadline = new AbortController();
const timeoutJournal = {
  get: key => request('get', { key }),
  async put(key, value) {
    if (value.prefix && slow === 'save') await request('pause');
    await request('put', { key, value });
  },
  async compareAndPut(key, expected, value) {
    if (value.prefix && slow === 'save') await request('pause');
    await request('compare', { key, expected, value });
  },
};
const node = { head: 227, number: 0, known: true, calls: [], blocks: [] };
const base = closeSource(pins, tx, node, () => {}, () => true);
const source = { ...base, currentLocal: () => ({ connectionId: 'old' }), async fetchImpl(url, options) {
  const message = options.body && JSON.parse(options.body).params[0].message;
  if (message === 'getTxByHash') {
    deadline.abort();
    if (slow === 'status') await request('pause');
  }
  return base.fetchImpl(url, options);
} };
const result = await closedCommitmentProof({ chain: { source }, pins, address, tx, referenceBlock: tx.content.reference_block,
  closingBlock, sent: true, save() { throw new Error('unexpected close'); }, timeoutJournal, turnDeadline: deadline.signal }, deadline.signal);
process.send({ action: 'done', result });
process.disconnect();
