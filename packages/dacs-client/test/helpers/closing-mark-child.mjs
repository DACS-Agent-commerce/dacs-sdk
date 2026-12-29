// Child process for closing-mark durability and cross-process enforcement tests on one SQLite durable journal.
// Modes:
// - kill-after-mark: runs readTransactionState over the parent's chain and kills itself with SIGKILL right after the closing mark
//   commits, before the closing block height is written;
// - resume: broadcasts the retained bytes and reports the signature count;
// - broadcast-closed: attempts to broadcast the retained bytes from a second process on the same SQLite journal.
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { evidenceAdapter } from './evidence-write-chain.mjs';

const [path, mode, retainedJson] = process.argv.slice(2);
const retained = JSON.parse(retainedJson);
const pending = new Map();
let seq = 0;
process.on('message', ({ id, value, error }) => {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  if (error) entry.reject(Object.assign(new Error(error.message), { code: error.code }));
  else entry.resolve(value);
});
const ask = (target, ...args) => new Promise((resolve, reject) => {
  seq += 1;
  pending.set(seq, { resolve, reject });
  process.send({ id: seq, target, args });
});
const send = value => new Promise(resolve => process.send(value, resolve));

const journal = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 5_000 });
const approval = Object.fromEntries(['prepare', 'open', 'reopen', 'confirm', 'settle'].map(name => [name, (...args) => ask(name, ...args)]));
const handle = async body => {
  if (mode === 'kill-after-mark' && body.method === 'nodeCall' && body.params?.[0]?.message === 'getBlockByNumber') {
    await send({ event: 'marked' });
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  }
  return ask('handle', body);
};
const fetchImpl = async (_url, init = {}) => Response.json(await handle(JSON.parse(init.body)));
const wallet = evidenceAdapter({ chain: { connection: 'TEST-connection' }, journal, approval: { ...approval, revocationGeneration: () => 0 }, handle, fetchImpl });

try {
  if (mode === 'kill-after-mark') {
    const state = await wallet.adapter.readTransactionState(retained);
    await send({ event: 'done', state });
  } else if (mode === 'broadcast-closed' || mode === 'resume') {
    const outcome = await wallet.adapter.broadcast(retained).then(answer => ({ ok: true, answer }), error => ({ ok: false, code: error.code, message: error.message }));
    await send({ event: 'done', outcome, ...(mode === 'resume' ? { signatures: wallet.signatures } : {}) });
  }
} finally {
  journal.close();
  process.disconnect();
}
