import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { openWorld } from './helpers/completed-purchase-world.mjs';
import { signedGasAndFeesOs, storageFeeOs } from '../src/wallet/signed-write-fees.mjs';

const { driveCompletedPublicPurchase: drive, purchaseNext, protocolView } = await import('../src/index.mjs');

test('a normal purchase reads the payment inputs once and sends each signed write once', async t => {
  const w = await openWorld(t), paymentReads = [];
  let absentLookups = 0;
  w.node.intercept = ({ body }) => {
    if (body?.method !== 'nodeCall') return;
    const [{ message, data }] = body.params;
    if (['getTransactionStatus', 'getTxByHash'].includes(message) && !w.node.applied.has(data.hash)) absentLookups++;
    if (w.events.attempts && !w.counts().payments && ['getNetworkParameters', 'getLastBlockNumber'].includes(message)) paymentReads.push(message);
  };
  await drive(w.inputs);
  assert.deepEqual(paymentReads, ['getNetworkParameters', 'getLastBlockNumber']);
  assert.equal(absentLookups, 0);
  assert.deepEqual(w.counts(), { payments: 1, writes: 8, attempts: 1, signatures: 5, permits: 2 });
  assert.equal(w.node.arrivals.length, 8);
  assert.equal(w.events.creates.filter(kind => kind === 'FinalityCommitmentRecord').length, 1);
});

test('a saved Agreement continues through delayed proposal, commitment and payment replies', async t => {
  const delayed = new Map(), release = Promise.withResolvers(), deadlines = new Map();
  const w = await openWorld(t, {
    replyTimers: {
      setTimeout(expire, ms) { deadlines.set(expire, ms); return expire; },
      clearTimeout(expire) { deadlines.delete(expire); },
    },
    async onCommandReply(route, status) {
      if (![paths.proposals, paths.commitments, paths.payments].includes(route) || delayed.has(route)) return;
      delayed.set(route, [status, ...deadlines.values()]);
      if (route === paths.proposals) {
        advance(15000);
        await release.promise;
        w.advanceTime(1500);
      } else advance(16500);
    },
  });
  function advance(ms) {
    w.advanceTime(ms);
    for (const [expire, remaining] of deadlines) {
      if (ms >= remaining) expire();
      else deadlines.set(expire, remaining - ms);
    }
  }

  const pending = await drive(w.inputs).catch(error => error);
  release.resolve();
  assert.equal(pending.code, 'agreement_create_unverified');
  assert.equal(pending.cause.causeCode, 'timeout');
  const saved = w.snapshot();
  assert.equal(saved.protocol.stage, 'agreement-signing');
  assert.ok(saved.protocol.signatures.agreement);
  assert.deepEqual(w.counts(), { payments: 0, writes: 2, attempts: 0, signatures: 4, permits: 0 });

  await w.reopen();
  const { purchaseService, accountId, handoffTokenFor } = w.inputs;
  const auth = { operationId: saved.id, token: handoffTokenFor(saved.id) };
  const operation = await purchaseService.portalOperation(saved.id, auth.token);
  assert.equal(operation.status, 'agreement_pending');
  const next = purchaseNext(operation);
  assert.equal(protocolView(operation).next, next);
  assert.match(next, /seller.*answer.*nothing was paid.*Re-check DACS steps.*verify_deal/);
  assert.match(pending.message, /run again.*same purchase/);
  const cancelled = { ...operation, status: 'cancelled' };
  assert.equal(purchaseNext(cancelled), 'This purchase was cancelled before payment approval.');
  assert.equal(protocolView(cancelled).next, purchaseNext(cancelled));
  assert.equal(protocolView({ ...operation, status: 'expired' }).next, 'The approval window expired before payment approval.');
  const checked = await purchaseService.verifyDeal({ accountId, ...auth });
  assert.equal(checked.operation.status, 'awaiting_approval');
  assert.equal(checked.verification.outcome, 'no_transaction_reported');
  assert.deepEqual(w.counts(), { payments: 0, writes: 4, attempts: 0, signatures: 4, permits: 1 });

  const completed = await drive(w.inputs);
  assert.equal(completed.jobId, operation.terms.protocol.jobId);
  assert.equal(w.operation().state.protocol.stage, 'delivered');
  w.checkResume(saved);
  assert.deepEqual([...delayed], [[paths.proposals, [200, 15000]], [paths.commitments, [200, 240000]], [paths.payments, [200, 240000]]]);
  assert.deepEqual(w.counts(), { payments: 1, writes: 8, attempts: 1, signatures: 5, permits: 2 });
  const digest = sha256Hex(saved.protocol.planned.agreementMessage);
  assert.equal(w.events.signatures.filter(value => value === digest).length, 1);
  const arrivals = w.node.arrivals.map(hash => w.node.applied.get(hash).content);
  assert.equal(arrivals.length, 8);
  const writes = arrivals.filter(c => c.type === 'native' || c.data[1].metadata.artifactKind === 'Agreement');
  assert.deepEqual(writes.map(c => c.type), ['storageProgram', 'native']);
  assert.deepEqual(writes.map(c => signedGasAndFeesOs(c.transaction_fee)), [2000000000n, 2000000000n]);
  assert.equal(storageFeeOs(writes[0].data[1].data), 1000000000n);
});
