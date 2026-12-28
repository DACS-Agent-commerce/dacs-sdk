// Test-owned independent Node process: runs one native send or CREATE recovery
// on the caller's journal and kills itself the moment the scripted node is asked
// to broadcast, with the wallet lane lock still held. No network, no funds.
//   DACS_LOCK_ORDER_JOURNAL  absolute path of an existing journal
//   DACS_LOCK_ORDER_SCENARIO 'leased-broadcast' (nonce 2), 'recovery' (nonce 1),
//                            'recovery-confirm' (the same, killed at its confirmation request),
//                            'recover-on-go' (reports 'ready', recovers nonce 1 on the parent's message, reports
//                            its reason and what it sent, and ends; it is never killed) or
//                            'nonce-lane' (kills itself inside withWalletNonceLock, sending nothing)
import './transport-boundary.mjs'; // first: it installs the purchase-admission hook before the source modules load
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { createWorld, JOB_IDS } = await import('./native-create-world.mjs');

const SCENARIO = process.env.DACS_LOCK_ORDER_SCENARIO, onGo = SCENARIO === 'recover-on-go';
const KILLED_AT = onGo ? null : SCENARIO === 'recovery-confirm' ? 'confirmTx' : 'broadcastTx';
// Two children race for one lane, so each waits for the other's whole recovery on a loaded machine too.
const journal = openDurableWalletJournal({ path: process.env.DACS_LOCK_ORDER_JOURNAL, mode: 'open', ...(onGo ? { lockTimeoutMs: 60_000 } : {}) });
const world = createWorld({ journal, onNode: async (message) => {
  if (message !== KILLED_AT) return;
  await new Promise((resolve) => process.send({ event: message === 'confirmTx' ? 'at-confirm' : 'at-broadcast', sentBefore: world.sent.broadcasts.length }, resolve));
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
} });

if (SCENARIO === 'nonce-lane') {
  const { pins } = world.capability;
  await world.capability.withWalletNonceLock({ owner: world.wallet.address, network: pins.network, chainIdentity: pins.chainIdentity }, async () => {
    await new Promise((resolve) => process.send({ event: 'in-nonce-lane' }, resolve));
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  });
} else if (onGo) {
  const tx = await world.makeCreate(JOB_IDS[0], 1);
  const go = new Promise((resolve) => process.once('message', resolve));
  process.send({ event: 'ready' });
  await go;
  const { reason = null } = await world.recover(tx);
  journal.close();
  await new Promise((resolve) => process.send({ event: 'recovered', reason, sent: world.sent }, resolve));
  process.exit(0);
} else if (SCENARIO === 'recovery' || SCENARIO === 'recovery-confirm') {
  await world.recover(await world.makeCreate(JOB_IDS[0], 1));
} else {
  const tx = await world.makeCreate(JOB_IDS[1], 2);
  const lease = await world.lease();
  await world.broadcast(lease, await world.confirm(tx), tx.hash);
}
throw new Error('the scripted node was never asked to broadcast');
