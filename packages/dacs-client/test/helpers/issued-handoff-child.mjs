// A keystore buyer's wallet bridge in its own process, over the existing journal file argv names and a scripted node of its own. It sends
// `ready`, then takes one `{ op: 'anchor', at, then }` message and anchors the first Agreement CREATE in an effect pass:
// `asked`   with the exact request, once the host is asked for its permit.
// `at`      once the point `at` is reached, with what this process has signed and sent. With `then: 'die'` the process then kills itself, with
//           `then: 'wait'` it goes on after `{ op: 'go' }`, and with `{ op: 'go', fail: true }` the read it stands at fails.
// `done`    with the wallet's own code, or the code the bridge threw, and the same counts.
// A last argument names the version of its node, `listedBuild` without one.
// Points: `permit`, `request`, `lane-lock` and `row-read` (before the first row), `pass-read` (the wallet's first own read in the pass; the admission reads once before it),
// `fees-read` (its fee read under the lane lock), `key-called`, and `key`, which only kills.
import { once } from 'node:events';
import { mock } from 'node:test';
import { agreementConfiguration, agreementInput, listedBuild, readableNode } from './agreement-bridge-world.mjs';
import { buildCountingSigns, inPlainPass, keystoreWorld } from './keystore-world.mjs';
const { createDemosSr2WalletBridge } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');

const { nonceLock } = await import('../../src/wallet/key-calls.mjs');
const [path, lockTimeoutMs, keystorePath, expectedAddress, stop, version = listedBuild.version] = process.argv.slice(2), LIMIT = '2000000000';
const t = { after() {}, mock };
// Pause between consecutive uses of the same number lock, after the previous writer has released it.
// The session and transport keep their own checks and their own journal operations.
const nextStep = ['before-key', 'before-history', 'before-confirm', 'before-wallet-save', 'before-intent', 'before-broadcast'];
let afterNumberLock, numberKey;
const journalWrap = journal => !nextStep.includes(stop) ? journal : { ...journal, async withWalletLock(key, work) {
  const result = await journal.withWalletLock(key, work);
  if (key === numberKey) await afterNumberLock(nextStep.shift());
  return result;
} };
const w = await keystoreWorld(t, keystorePath, { expectedAddress }, { path, journalWrap, journalOptions: { lockTimeoutMs: Number(lockTimeoutMs) } });
const counts = await buildCountingSigns(t, w);
Object.assign(w.node, listedBuild, { version });
readableNode(w.node, w.session.transport.pins.chainIdentity);
const readable = w.node.intercept, state = { entered: false, locked: false, reached: false, reads: 0 };
const marks = () => [counts.inSign, w.node.calls.filter(row => row.body?.method === 'execute').map(row => row.body.params[0].extra), w.node.broadcasts.length];

async function anchor({ at, then }) {
  // Stops at the first moment `point` is reached, and answers whether the step there must fail.
  async function reach(point) {
    if (point !== at || state.reached) return false;
    state.reached = true;
    if (then === 'die') return new Promise(() => { process.send({ event: 'at', counts: marks() }, () => process.kill(process.pid, 'SIGKILL')); });
    const go = once(process, 'message');
    process.send({ event: 'at', counts: marks() });
    return (await go)[0].fail === true;
  }
  afterNumberLock = reach;
  const isRow = key => key.startsWith('sr2/wallet/') && JSON.parse(key.slice('sr2/wallet/'.length)).length === 4;
  if (at === 'key') counts.afterKey = () => process.kill(process.pid, 'SIGKILL');
  w.node.intercept = async row => {
    const message = row.body?.params?.[0]?.message;
    if (state.entered && ++state.reads === 2 && await reach('pass-read')) throw new Error('TEST-read-failed');
    if (state.locked && message === 'getNetworkParameters' && await reach('fees-read')) throw new Error('TEST-read-failed');
    return readable(row);
  };
  const journal = { ...w.journal,
    withWalletLock: async (key, work) => {
      if (!state.entered || !key.startsWith('sr2/wallet/')) return w.options.journal.withWalletLock(key, work);
      await reach('lane-lock');
      return w.journal.withWalletLock(key, async () => { state.locked = true; try { return await work(); } finally { state.locked = false; } });
    },
    get: async key => { if (state.entered && isRow(key)) await reach('row-read'); return w.journal.get(key); },
    put: async (key, value) => {
      await w.journal.put(key, value);
      if (value.stage === 'key-called') {
        numberKey = nonceLock(w.session.transport.pins, JSON.parse(value.contentJson));
        await reach('key-called');
      }
    } };
  let code;
  const bridge = createDemosSr2WalletBridge({ ...agreementConfiguration(w), journal,
    obtainPaidWritePermit: async (request, { preparePaidWrite, authorizePaidWrite }) => {
      process.send({ event: 'asked', request });
      const { prepared, content } = await preparePaidWrite(request, { feeCeilingOs: LIMIT }), permit = await authorizePaidWrite(prepared, content);
      await reach('permit');
      return permit;
    },
    walletFactory: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: async (...args) => {
        await reach('request');
        const answer = await inPlainPass(w, () => { state.entered = true; return wallet.request(...args); }, LIMIT);
        code = answer.success ? 'sent' : answer.error.code;
        return answer;
      } };
    } });
  await bridge.anchor(await agreementInput(w), LIMIT).catch(error => { code = error.code; });
  process.send({ event: 'done', code, counts: marks() });
}
process.on('message', message => { if (message.op === 'anchor') void anchor(message); });
process.send({ event: 'ready' });
