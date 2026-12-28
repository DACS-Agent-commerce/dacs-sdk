// Independent process over the parent's durable journal, killed before the selected request returns.
import './transport-boundary.mjs';
import { createWorld, JOB_IDS } from './native-create-world.mjs';
import { droppedAt } from './dropped-create.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const journal = openDurableWalletJournal({ path: process.env.DACS_LOCK_ORDER_JOURNAL, mode: 'open' });
const cut = process.env.DACS_LOCK_ORDER_SCENARIO === 'recovery-confirm' ? 'confirmTx' : 'broadcastTx';
const world = createWorld({ journal, answer: droppedAt(), referenceBlock: () => 1, onNode: async message => {
  if (message !== cut) return;
  const event = cut === 'confirmTx' ? 'at-confirm' : 'at-broadcast';
  await new Promise(resolve => process.send({ event, sentBefore: world.sent.broadcasts.length }, resolve));
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
} });
await world.recover(await world.makeCreateAt(JOB_IDS[0], 1, 1));
throw new Error('the selected recovery request was never made');
