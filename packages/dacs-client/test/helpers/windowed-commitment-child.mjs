// Independent holder of the same durable lane. Either race a second holder or
// die at the broadcast request, after recovery has durably counted the resend.
import './transport-boundary.mjs';
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { createWorld } = await import('./native-create-world.mjs');
const { commitment, droppedAt } = await import('./windowed-commitment.mjs');

const race = process.env.DACS_LOCK_ORDER_SCENARIO === 'recover-on-go';
const journal = openDurableWalletJournal({ path: process.env.DACS_LOCK_ORDER_JOURNAL, mode: 'open', ...(race ? { lockTimeoutMs: 60_000 } : {}) });
const report = message => new Promise(resolve => process.send(message, resolve));
const world = createWorld({ journal, answer: droppedAt(), referenceBlock: () => 1, onNode: async message => {
  if (race || message !== 'broadcastTx') return;
  await report({ event: 'at-broadcast', sentBefore: world.sent.broadcasts.length });
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
} });
const tx = await commitment(world);
if (race) {
  const go = new Promise(resolve => process.once('message', resolve));
  await report({ event: 'ready' });
  await go;
}
const { reason } = await world.recover(tx);
if (!race) throw new Error('the scripted node was never asked to broadcast');
journal.close();
await report({ event: 'recovered', reason, sent: world.sent });
process.disconnect();
