import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { world } from './helpers/payment-proof-world.mjs';

const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');

test('H3 only the saved two-sided row can show delivery alongside a pending payment proof', t => {
  const path = mkdtempSync(join(tmpdir(), 'display-scope-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const w = world(t, path);
  const service = w.service();
  const read = id => service.status('account', id, undefined, 'display');
  const save = w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?, status = ? WHERE id = ?');
  function store(op) {
    save.run(JSON.stringify(op.terms), contentHash(op.terms), JSON.stringify(op.state), op.status, op.id);
  }
  function seed(key, txHash) {
    const id = w.seed({ key, txHash });
    w.ops.record(id, 'broadcast_reported', { txHash, source: 'portal' });
    const row = w.get(id);
    const report = { key }, payloadHash = contentHash(report);
    row.state.protocol.delivery = {
      status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash },
      anchorReceipt: { writer: row.terms.seller.claim, contentHash: payloadHash },
    };
    return row;
  }

  const ordinary = seed('ordinary', 'b'.repeat(64));
  for (const key of ['partyCheck', 'requirement', 'requirementHash', 'credentialLimits']) delete ordinary.terms.protocol[key];
  delete ordinary.terms.protocol.wireProfile.modules;
  delete ordinary.state.protocol.versionAdmission;
  store(ordinary);
  // An ordinary order has phase 0's display: its status answer, and nothing from the private selector.
  const before = service.status('account', ordinary.id);
  assert.equal(before.operation.status, 'settled_verified');
  assert.equal(before.coordinates.reportedTxHash, 'b'.repeat(64));
  assert.equal(before.protocol.payment.txHash, 'b'.repeat(64));
  assert.equal(read(ordinary.id), UNAVAILABLE_DISPLAY);
  const two = seed('two', 'c'.repeat(64));
  store(two);
  assert.equal(read(two.id).payment.state, 'possible');
  assert.equal(read(two.id).delivery, 'verified');
  for (const status of ['payment_uncertain', 'payment_failed', 'payment_mismatch']) {
    store({ ...two, status });
    const display = read(two.id);
    assert.equal(display.payment.state, 'possible');
    assert.equal(display.delivery, 'unknown');
    assert.equal(display.payloadHash, null);
    assert.deepEqual(display.actions, ['check status']);
    assert.equal(service.readSavedDelivery('account', two.id), null);
  }
  two.terms.protocol.partyCheck = null;
  store(two);
  assert.equal(read(two.id).reason, 'Verification unavailable');
  assert.equal(service.readSavedDelivery('account', two.id), null);
  assert.deepEqual(service.status('account', ordinary.id), before);
  assert.equal(read(ordinary.id), UNAVAILABLE_DISPLAY);
  assert.equal(w.stats.reads, 0);
  assert.equal(w.stats.proofs.length, 0);
});
