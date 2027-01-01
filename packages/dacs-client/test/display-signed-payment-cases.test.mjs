import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { contentHash } = await import('@kynesyslabs/dacs');
const { payee, wallet, world } = await import('./helpers/payment-proof-world.mjs');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');
const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');

const account = 'account', txHash = 'a'.repeat(64);

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'display-signed-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// The seller's delivery as the purchase saves it, and the page's report of the transaction hash.
function deliver(w, id, report = { text: 'the report' }) {
  const payloadHash = contentHash(report);
  w.ops.record(id, 'broadcast_reported', { txHash, source: 'portal' });
  const delivery = { status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash }, anchorReceipt: { contentHash: payloadHash, writer: w.get(id).terms.seller.claim } };
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol: { ...w.get(id).state.protocol, stage: 'delivered', delivery } } });
  return payloadHash;
}
const show = (w, id) => w.service().status(account, id, undefined, 'display');

test('a payment one node has shown stays possible beside its delivery until its signed block is saved', async t => {
  const path = directory(t), w = world(t, path), id = w.seed(), payloadHash = deliver(w, id);
  const before = show(w, id);
  assert.equal(before.payment.state, 'possible');
  assert.equal(before.payment.txHash, txHash);
  assert.equal(before.reason, PAYMENT_NODE_ONLY);
  assert.ok(before.next.includes(id));
  assert.match(before.next, /do not pay again/i);
  assert.deepEqual([before.delivery, before.payloadHash], ['verified', payloadHash]);
  assert.deepEqual(before.actions, ['check status', 'fetch delivery']);
  assert.equal(before.review, null);
  assert.deepEqual(show(w, id), before);
  assert.deepEqual(w.service().readSavedDelivery(account, id), { payloadHash, report: { text: 'the report' } });

  // The next purchase of the same buyer keeps its own answer.
  const next = w.approved('next');
  assert.equal(show(w, next).payment.txHash, 'none yet');

  await w.look(id);
  assert.equal(w.event(id, 'payment_in_signed_block').length, 1);
  const after = show(w, id);
  assert.deepEqual([after.payment.state, after.payment.txHash, after.delivery, after.reason, after.next], ['paid', txHash, 'verified', null, 'Read delivery.']);
  assert.deepEqual(show(world(t, path), id), after);
  assert.equal(show(w, next).payment.txHash, 'none yet');
});

test('a changed report is not handed out beside a payment one node has shown', t => {
  const w = world(t, directory(t)), id = w.seed();
  deliver(w, id);
  const { protocol } = w.get(id).state;
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol: { ...protocol, delivery: { ...protocol.delivery, report: { text: 'changed' } } } } });
  const shown = show(w, id);
  assert.deepEqual([shown.payment.state, shown.delivery, shown.payloadHash], ['possible', 'due', null]);
  assert.equal(w.service().readSavedDelivery(account, id), null);
});

test('a one-sided purchase without a saved proof start keeps its status answer and has no private display', t => {
  const w = world(t, directory(t)), id = w.approved('single', wallet, false);
  w.store.transaction(w.db, () => {
    w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, target: payee, amountOs: '100', nonceFence: 5, expectedNonce: 6, payload: {} });
    w.ops.transition(id, 'approved', 'payment_handoff', { data: {} });
  });
  w.seed({ handedOff: id });
  deliver(w, id);
  assert.equal(show(w, id), UNAVAILABLE_DISPLAY);
  const status = w.service().status(account, id, w.args(id).token);
  assert.equal(status.operation.status, 'settled_verified');
  assert.notEqual(status.next, PAYMENT_NODE_ONLY);
});
