// `dacs-seller start` again over a data directory an earlier start left: after a clean close that kept a finished paid job, and
// after a process kill in the middle of a payment. In the second case a child process (cli-start-recovery-child.mjs) starts the
// host with the real capability factory and is killed once the approval ledger has authorized the payment evidence write and
// before the wallet signs it. The next start, in this process, opens the journals the child left: the wallet's own recovery
// finds the unsigned reservation, settles its approval released through the approval cell, before the cell is bound to the
// finalized session, and retires the reservation. The purchase world's stand-ins are the ones cli-start-purchase-world.mjs lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { composedApprovalCalls, installFactoryStandIns, walletSessionCalls } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported.
installFactoryStandIns();

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { runWalletChild } = await import('./helpers/seller-node-wallet-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { signerReservationKey } = await import('../../dacs-client/src/wallet/signer-reservation.mjs');

const CHILD = new URL('./helpers/cli-start-recovery-child.mjs', import.meta.url);
const COMPOSITION_JOURNAL = 'node2-transport.sqlite';
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';

// The seller's signer reservation as the composition journal stores it, read with no host running.
async function storedReservation(world) {
  const journal = openDurableWalletJournal({ path: join(world.dataDirectory, COMPOSITION_JOURNAL), mode: 'open' });
  try { return await journal.get(signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, world.signer.address)); } finally { journal.close(); }
}

// The approval ledger's lines for the retained authorization `ledgerId`: its sign line, then each completion as `outcome:reason`.
const linesOf = (world, ledgerId) => world.ledger().lines.filter((line) => line.reservationId === ledgerId)
  .map((line) => (line.format === SIGN_FORMAT ? 'sign' : `${line.outcome}:${line.reason}`));

// Records each retained open and settle the approvals composed from now on make, with whether the approval cell (`cell()`) was
// bound at that moment: its gated confirm refuses until the binding.
function recordRetainedCalls(t, events, cell) {
  const gate = () => cell().confirm(undefined).then(() => 'bound', (error) => `${error.code}{${error.capability}}`);
  composedApprovalCalls().replaceResult = (approve) => {
    const { retained } = approve;
    approve.retained = Object.freeze({ ...retained,
      open: async (requestText) => {
        const answer = await retained.open(requestText);
        events.push({ call: 'open', requestText, answer, gate: await gate() });
        return answer;
      },
      settle: async (binding, outcome, reason) => {
        events.push({ call: 'settle', binding, outcome, reason, gate: await gate() });
        return retained.settle(binding, outcome, reason);
      } });
    return approve;
  };
  t.after(() => { delete composedApprovalCalls().replaceResult; });
}

test('a host started by the capability factory restarts cleanly after one finished paid job and serves', async (t) => {
  const first = await purchaseWorld(t, { keepChain: true }), before = await first.start();
  const job = await before.buyer.agree(before.buyer.newJobId());
  assert.equal((await before.buyer.commit(job.jobId)).body.status, 'committed');
  assert.equal((await before.buyer.pay(job.jobId)).body.status, 'payment-evidenced');
  await before.close();

  const world = await purchaseWorld(t, { dataDirectory: first.dataDirectory });
  const chain = { broadcasts: world.node.broadcasts.length, confirms: world.node.confirms.length };
  const started = await world.start();
  assert.equal(started.host.phase(), 'running', 'the restart holding the paid job serves');
  assert.equal(world.signatures.length, 0, 'the restart signed nothing');
  assert.deepEqual({ broadcasts: world.node.broadcasts.length, confirms: world.node.confirms.length }, chain, 'the restart sent nothing');
  // The new buyer driver numbers its jobs from the start again: its first id names the job the earlier start finished.
  assert.equal(started.buyer.newJobId(), job.jobId);
  const next = await started.buyer.agree(started.buyer.newJobId());
  assert.equal(next.agreement.jobId, next.jobId, 'the restarted host agreed a new job');
  await started.close();
});

test('after a process kill leaves one unsigned intent-bound payment-evidence reservation, the next start opens and settles its exact retained approval before source-binding activation, retires the reservation once, and serves without another payment or signature', async (t) => {
  const created = await purchaseWorld(t, { keepChain: true });
  const exited = await runWalletChild('payment evidence approval', null, null, { child: { url: CHILD, args: [created.dataDirectory] } });
  assert.equal(exited.signal, 'SIGKILL', `the child was killed at its cut\n${exited.stderr}`);
  const killed = JSON.parse(readFileSync(join(dirname(created.dataDirectory), 'killed.json'), 'utf8'));

  const world = await purchaseWorld(t, { dataDirectory: created.dataDirectory });
  const approval = { ledgerId: killed.ledgerId, requestText: killed.requestText };
  assert.deepEqual(linesOf(world, approval.ledgerId), ['sign'], 'the kill left the retained approval open');
  const kept = await storedReservation(world);
  assert.deepEqual([kept.active?.operation, kept.active?.approvalIntent, kept.active?.approvalId, kept.active?.signed], ['payment-evidence', approval.requestText, null, null],
    'the kill left one reservation holding the approval request text, unsigned and with no approval id');
  const chain = { broadcasts: world.node.broadcasts.length, confirms: world.node.confirms.length };

  const events = [];
  let cell = null;
  recordRetainedCalls(t, events, () => cell);
  const started = await world.start({
    afterFactory: (result) => { cell = walletSessionCalls().find((call) => call.result === result.walletSession).args[0].approve; events.push('factory'); },
    beforeBuild: () => { events.push('bound'); } });
  const [walletOptions] = walletSessionCalls().find((call) => call.result === started.walletSession).args;
  assert.equal(walletOptions.journalMode, 'open', 'the restart opens the journals the child left');
  assert.deepEqual(events, ['factory',
    { call: 'open', requestText: approval.requestText, answer: approval, gate: 'seller_capability_unavailable{approval}' },
    { call: 'settle', binding: approval, outcome: 'released', reason: 'unsigned-retired', gate: 'seller_capability_unavailable{approval}' },
    'bound'], 'the wallet\'s recovery opened and settled the exact approval through the cell before the binding');
  // The ledger format has no `unsigned-retired` reason, so it records the wallet's release as `wallet-released`.
  assert.deepEqual(linesOf(world, approval.ledgerId), ['sign', 'released:wallet-released']);
  assert.equal(started.host.phase(), 'running', 'the host serves');
  assert.equal(world.signatures.length, 0, 'the restart signed nothing');
  assert.deepEqual({ broadcasts: world.node.broadcasts.length, confirms: world.node.confirms.length }, chain, 'the restart sent no payment evidence or other write');
  await started.close();

  const retired = await storedReservation(world);
  assert.deepEqual([retired.active, retired.revision, retired.floor], [null, kept.revision + 1, kept.floor], 'one write retired the reservation and kept its nonce floor');
  events.length = 0;
  const again = await world.start();
  assert.equal(again.host.phase(), 'running');
  await again.close();
  assert.deepEqual(events, [], 'a second restart finds nothing to settle');
  assert.deepEqual(linesOf(world, approval.ledgerId), ['sign', 'released:wallet-released'], 'the approval was settled once');
  assert.deepEqual(await storedReservation(world), retired);
  assert.equal(world.signatures.length, 0);
});
