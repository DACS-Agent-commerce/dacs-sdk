import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { overtakenWorld, intentKey, NUMBER } = await import('./helpers/overtaken-purchase-world-two-sided.mjs');
const { BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const worker = fileURLToPath(new URL('./helpers/purchase-step-worker.mjs', import.meta.url));

test('a refused payment without a closing relay stays held across a stop and unreadable transfer or signing records', async t => {
  for (const fault of ['intent', 'payer lane', 'signing history']) {
    const { w, open, reserve, retain, node } = await overtakenWorld(t, standIns);
    const twin = await reserve('TEST-twin', { status: 'cancelled' }), p = await reserve('TEST-refused');
    const first = await open();
    await first.keepCancelled(twin);
    await assert.rejects(first.lease(p.payload), { code: 'payment_cancelled' });
    assert.equal((await first.reportRefused(p)).operation.status, 'payment_handoff');

    // Another transfer used this number. Both the intent and the payer lane record it.
    const other = 'c3'.repeat(32), pass = 'TEST-other';
    await retain(other, { ...p.content, amount: '7', data: ['native', { nativeOperation: 'send', args: [p.content.to, '7'] }] }, { stage: 'observed' });
    node.nonce = NUMBER;
    await w.recordPasses((await w.durable.get(intentKey(other))).signedTransaction, [[pass, 'signed']]);
    const rows = await w.durable.entries();
    const [record, saved] = rows.find(([key, value]) => fault === 'signing history' ? value.passId === pass
      : key.startsWith(fault === 'intent' ? 'devnet/native-transfer/' : 'devnet/native-wallet/'));
    // Keep the dispatch index readable so the first process reaches the used-number save.
    await w.durable.put(record, fault === 'signing history' ? { ...saved, bytes: null } : {});
    const before = await w.durable.entries();
    const child = spawnSync(process.execPath, [worker, JSON.stringify({ step: 'cancel', directory: w.directory,
      address: w.wallet.address, payee: w.seller.address, operationId: p.operationId, clock: w.clock, chainNonce: NUMBER })], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);

    const next = await open();
    const blocking = () => next.coordinates.unresolvedForSender(w.wallet.address, '', BLOCKS_PURCHASE).map(row => row.operationId);
    assert.equal(next.events(p, 'payment_nonce_used').length, 1);
    assert.deepEqual(blocking(), [p.operationId], fault);
    const refused = await next.protocol.nativePaymentRefused(next.operation(p), next.coordinates.get(p.operationId), { consumer: true });
    assert.deepEqual([refused.consumer.sameTerms, refused.unsigned], [false, false], fault);
    const { cancelled, operation } = await next.cancel(p);
    assert.deepEqual([cancelled, operation.status, next.events(p, 'cancelled')], [false, 'payment_handoff', []], fault);
    assert.deepEqual(blocking(), [p.operationId], fault);
    assert.deepEqual([next.writes, node.broadcasts], [[], []], fault);
    assert.deepEqual(await next.journal.entries(), before, fault);
  }
});
