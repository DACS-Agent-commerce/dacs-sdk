import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { contentHash } = await import('@kynesyslabs/dacs');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { block, world } = await import('./helpers/payment-proof-world.mjs');

const { createPurchaseService } = await import('../src/index.mjs');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');
const { binding, currentLocal } = await bindFixture();
const account = 'account';
const service = (w, options) => w.service(inputs => createPurchaseService({
  ...inputs, admission: { binding, currentLocal }, ...options,
}));
const show = (reader, id) => reader.status(account, id, undefined, 'display');

function observed(w, key, txHash) {
  const id = w.seed({ key, txHash, hint: 103 });
  w.ops.appendEvent(id, 'broadcast_reported', { txHash, source: 'portal' });
  return id;
}

test('one node keeps a saved delivery readable without declaring payment final until this order has signed evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'display-inclusion-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = world(t, dir), txHash = 'a'.repeat(64);
  const id = observed(first, 'first', txHash);
  const token = first.ops.handoffTokenFor(id);
  const report = { body: 'x'.repeat(20000) }, payloadHash = contentHash(report);
  const delivery = { status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash },
    anchorReceipt: { contentHash: payloadHash, writer: first.get(id).terms.seller.claim } };
  const incompatible = { ...first.checks, currentProfile: { ...binding.profile, revision: 'unsupported' } };
  const different = service(first, { purchaseChecks: incompatible });
  const reader = service(first);
  const due = show(reader, id);
  assert.equal(due.payment.state, 'possible');
  assert.equal(due.delivery, 'due');
  // Completion would still refuse, so nothing is offered to fetch.
  assert.deepEqual(due.actions, ['check status']);
  assert.deepEqual(show(different, id).actions, ['check status']);
  first.ops.transition(id, 'settled_verified', 'settled_verified', {
    state: { protocol: { ...first.get(id).state.protocol, delivery } }, event: 'seller_delivery',
  });
  const held = show(different, id);
  assert.equal(held.reason, 'PROFILE-JOB-HELD');
  assert.deepEqual(held.actions, ['check status', 'fetch delivery']);
  assert.equal(held.next, 'Read delivery. Keep your order number: ' + id + '.');
  first.ops.appendEvent(id, 'payment_in_signed_block', { txHash: 'b'.repeat(64), ...block(103) });
  const reopened = world(t, dir);
  for (const w of [first, reopened]) {
    const active = service(w), passive = service(w, { passiveOnly: true });
    const before = w.db.prepare('SELECT total_changes() n').get();
    for (let i = 0; i < 2; i++) {
      const d = show(active, id);
      assert.equal(d.payment.state, 'possible');
      assert.equal(d.reason, PAYMENT_NODE_ONLY);
      assert.equal(d.next, 'Check payment status and your wallet. Do not pay again. Keep your order number: ' + id + '.');
      assert.equal(d.delivery, 'verified');
      assert.equal(d.payloadHash, payloadHash);
      assert.deepEqual(d.actions, ['check status', 'fetch delivery']);
      assert.equal(d.review, null);
      assert.equal(active.readApprovalPrompt(account, id), null);
      assert.deepEqual(active.readSavedDelivery(account, id), { payloadHash, report });
      assert.deepEqual(passive.readSavedDelivery(account, id, token), { payloadHash, report });
      assert.throws(() => passive.readSavedDelivery(account, id), { code: 'not_found' });
    }
    assert.deepEqual(w.db.prepare('SELECT total_changes() n').get(), before);
    assert.equal(w.stats.reads, 0);
    assert.equal(w.stats.proofs.length, 0);
  }
  reopened.ops.appendEvent(id, 'payment_in_signed_block', { txHash, ...block(103) });
  assert.equal(show(reader, id).payment.state, 'paid');
  assert.equal(show(reader, id).delivery, 'verified');
  const next = observed(reopened, 'next', 'b'.repeat(64));
  assert.equal(show(reader, next).payment.state, 'possible');
  assert.equal(reader.readSavedDelivery(account, next), null);
  assert.equal(show(reader, id).payment.state, 'paid');
});
