await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

test('purchase and portal guidance show the saved delivery while payment proof is pending', async t => {
  const path = mkdtempSync(join(tmpdir(), 'payment-view-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const w = world(t, path), id = w.seed(), service = w.service();
  const { token } = w.args(id);
  const views = () => [service.status(w.get(id).accountId, id, token), service.portalEvidence(id, token)];
  const original = w.get(id);
  w.ops.record(id, 'payment_in_signed_block', { txHash: 'e'.repeat(64), height: 103, hash: 'c'.repeat(64) });
  for (const view of views()) {
    assert.equal(view.next, PAYMENT_NODE_ONLY);
    assert.equal(view.protocol.next, PAYMENT_NODE_ONLY);
    assert.equal(view.protocol.layers.service, 'test-report-delivered-and-verified');
    assert.equal(view.protocol.delivery.report, 'kept');
  }
  assert.deepEqual(w.get(id), original);
  assert.equal(w.held(), true);
  await w.look(id);
  for (const view of views()) {
    assert.equal(view.protocol.layers.service, 'test-report-delivered-and-verified');
    assert.equal(view.protocol.delivery.report, 'kept');
  }
  assert.equal(w.held(), false);
});

test('one seller claim and delivery survive restart while signed blocks are unavailable', async t => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { deliver } = await import('./helpers/payment-proof-world.mjs');
  const worker = fileURLToPath(new URL('./helpers/payment-proof-worker.mjs', import.meta.url));
  for (const step of ['claim', 'delivery']) {
    const path = mkdtempSync(join(tmpdir(), 'payment-delivery-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, [worker, path, step], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + child.stderr);
    const w = world(t, path), id = w.db.prepare('SELECT id FROM operations').get().id;
    const service = w.service(), args = w.args(id);
    assert.equal(w.event(id, 'seller_claim').length, 1);
    assert.equal(w.event(id, 'seller_delivery').length, Number(step === 'delivery'));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await deliver(w, id);
      assert.equal(result.verification.outcome, 'not-proven');
      assert.equal(result.operation.state.protocol.delivery.report, 'kept');
      const view = service.status('account', id, args.token);
      assert.equal(view.operation.status, 'settled_verified');
      assert.equal(view.protocol.payment.txHash, w.event(id, 'seller_claim')[0].data.txHash);
      assert.equal(view.protocol.delivery.report, 'kept');
      assert.equal(view.next, PAYMENT_NODE_ONLY);
      assert.equal(w.event(id, 'seller_claim').length, 1);
      assert.equal(w.event(id, 'seller_delivery').length, 1);
      assert.equal(w.event(id, 'payment_in_signed_block').length, 0);
      assert.equal(w.held(), true);
      assert.equal(w.writes(), 1);
      for (const method of ['completionRequest', 'completionCountersign']) {
        await assert.rejects(service[method](args), { code: 'payment_state_unknown' });
      }
      assert.equal(w.stats.completion, 0);
    }
  }
});
