// A buyer's wallet bridge in its own process, over the existing journal file argv names and a scripted node of its own. It sends `ready`,
// then runs one `{ op }` message at a time:
// `refuse`: the wallet refuses the first CREATE for its fee. The answer is held back from the bridge for good, and `refused` is sent.
// `sign`:   the wallet signs the first CREATE and the node never answers its confirmation; `confirming` is sent once the node has it.
// `next`:   anchors the second CREATE and sends its outcome. With `hold` the node answers its confirmation, announced by `confirming`,
//           only after a `go` message.
import { canonicalize } from '@kynesyslabs/dacs';
import { createKeyRows } from '../../src/wallet/create-key-row.mjs';
import { createJournals } from '../../src/wallet/journal-identity.mjs';
import { createWalletLaneView } from '../../src/wallet/wallet-lane.mjs';
import { once } from 'node:events';
import { agreementConfiguration, agreementInput, readableNode, SECOND_JOB } from './agreement-bridge-world.mjs';
import { finalizedWorld } from './finalized-node-world.mjs';
const { createDemosSr2WalletBridge } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');

const [path, lockTimeoutMs] = process.argv.slice(2), forever = () => new Promise(() => {});
const w = await finalizedWorld({ after() {} }, { path, journalOptions: { lockTimeoutMs: Number(lockTimeoutMs) } });
await w.build();
const reads = readableNode(w.node, w.session.transport.pins.chainIdentity), readable = w.node.intercept;

function bridge(afterRefusal = answer => answer) {
  return createDemosSr2WalletBridge({ ...agreementConfiguration(w), walletFactory: options => {
    const wallet = w.session.walletFactory(options);
    return { ...wallet, request: async (...args) => afterRefusal(await wallet.request(...args)) };
  } });
}
const atConfirm = work => { w.node.intercept = async row => {
  if (row.body?.params?.[0]?.extra === 'confirmTx') { process.send({ event: 'confirming' }); await work(); }
  return readable(row);
}; };

const operations = {
  async saveCall({ row, pins, content }) {
    const { journal } = w;
    const rows = createKeyRows({ pins }, code => Object.assign(new Error(code), { code }), value => canonicalize(value ?? null));
    const record = { row, journals: createJournals(journal), transportStore: journal, rowStore: journal };
    try {
      await rows.saveKeyCall(record, createWalletLaneView({ journal }), content);
      process.send({ saved: record.savedCall });
    } catch (error) { process.send({ code: error.code }); }
  },
  async refuse() {
    reads.networkFee = 2;
    await bridge(answer => { process.send({ event: 'refused', code: answer.error.code }); return forever(); }).anchor(await agreementInput(w), '2000000000');
  },
  async sign() {
    atConfirm(forever);
    await bridge().anchor(await agreementInput(w), '2000000000');
  },
  async next({ hold }) {
    if (hold) atConfirm(() => once(process, 'message'));
    const outcome = await bridge().anchor(await agreementInput(w, SECOND_JOB), '3000000000').then(({ status, code }) => ({ status, code }), ({ code }) => ({ thrown: code }));
    process.send({ event: 'done', ...outcome, broadcasts: w.node.broadcasts.length });
  },
};
process.on('message', ({ op, ...options }) => { if (op !== 'go') void operations[op](options); });
process.send({ event: 'ready' });
