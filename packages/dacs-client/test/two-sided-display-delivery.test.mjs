await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const { contentHash } = await import('@kynesyslabs/dacs');
const { world } = await import('./helpers/payment-proof-world.mjs');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');

const report = { text: 'saved delivery' }, payloadHash = contentHash(report);
const txHash = 'a'.repeat(64);

function delivered(w) {
  const id = w.seed({ txHash, hint: 103 });
  w.ops.record(id, 'broadcast_reported', { txHash, source: 'portal' });
  const state = w.get(id).state;
  state.protocol.delivery = {
    status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash },
    anchorReceipt: { contentHash: payloadHash, writer: w.get(id).terms.seller.claim },
  };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  return id;
}

test('H3 Q03-S1 verified delivery stays readable while the signed block is missing', async t => {
  const path = mkdtempSync(join(tmpdir(), 'display-proof-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const first = world(null, path), id = delivered(first);
  first.ops.record(id, 'payment_in_signed_block', { txHash: 'e'.repeat(64), height: 103, hash: 'c'.repeat(64) });
  const read = w => w.service().status('account', id, undefined, 'display');
  function pending(w) {
    const before = w.ops.history(id), display = read(w);
    assert.equal(display.status, 'settled_verified');
    assert.equal(display.delivery, 'verified');
    assert.equal(display.payloadHash, payloadHash);
    assert.equal(display.payment.txHash, txHash);
    assert.equal(display.payment.state, 'possible');
    assert.notEqual(display.audit, 'verified');
    assert.equal(display.reason, PAYMENT_NODE_ONLY);
    assert.ok(display.next.endsWith('Keep your order number: ' + id + '.'));
    assert.deepEqual(display.actions, ['check status', 'fetch delivery']);
    assert.equal(display.review, null);
    assert.deepEqual(w.service().readSavedDelivery('account', id), { payloadHash, report });
    assert.deepEqual(read(w), display);
    assert.deepEqual(w.ops.history(id), before);
    assert.equal(w.stats.reads, 0);
    assert.equal(w.stats.proofs.length, 0);
    assert.equal(w.held(), true);
  }
  try { pending(first); } finally { first.db.close(); first.journal.close(); }
  const w = world(t, path);
  pending(w);
  const update = w.db.prepare('UPDATE operations SET state = ? WHERE id = ?');
  const state = w.get(id).state;
  update.run(JSON.stringify(state).replace('saved delivery', 'changed delivery'), id);
  assert.equal(w.service().readSavedDelivery('account', id), null);
  assert.equal(read(w).payloadHash, null);
  update.run(JSON.stringify(state), id);
  await w.look(id);
  assert.equal(w.held(), false);
  assert.equal(read(w).payment.state, 'paid');
  assert.equal(read(w).next, 'Read delivery.');
  assert.deepEqual(w.service().readSavedDelivery('account', id), { payloadHash, report });
  const next = w.approved('next');
  const other = w.service().status('account', next, undefined, 'display');
  assert.equal(other.operationId, next);
  assert.notEqual(other.payloadHash, payloadHash);
  assert.equal(w.service().readSavedDelivery('account', next), null);
  assert.equal(read(w).payment.state, 'paid');
});
