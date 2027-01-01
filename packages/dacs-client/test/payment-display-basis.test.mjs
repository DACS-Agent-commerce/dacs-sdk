import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { contentHash } = await import('@kynesyslabs/dacs');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');
const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');
const { checkpoint, payee, wallet, world } = await import('./helpers/payment-proof-world.mjs');

const txHash = 'a'.repeat(64);

function paidWorld(t) {
  const path = mkdtempSync(join(tmpdir(), 'payment-display-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return { path, w: world(t, path) };
}

// Hand out and settle one payment as the portal reports it. Only a two-sided handout saves the start of its proof.
function settle(w, two) {
  const id = w.approved('paid', wallet, two);
  w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, target: payee, amountOs: '100', nonceFence: 5, expectedNonce: 6, payload: {} });
  w.ops.transition(id, 'approved', 'payment_handoff', { data: two ? { proofStart: checkpoint(100) } : {} });
  w.seed({ handedOff: id, hint: 103 });
  w.ops.record(id, 'broadcast_reported', { txHash, source: 'portal' });
  return id;
}

function deliver(w, id) {
  const report = { text: 'TEST-report' }, payloadHash = contentHash(report);
  const protocol = { ...w.get(id).state.protocol, stage: 'delivered',
    delivery: { status: 'delivered', report, payloadHash, deliverableRef: { contentHash: payloadHash }, anchorReceipt: { contentHash: payloadHash, writer: w.get(id).terms.seller.claim } } };
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol } });
  return payloadHash;
}

const show = (w, id) => w.service().status('account', id, undefined, 'display');

test('a two-sided payment shows as paid only after its signed block, and before that only a saved delivery can be read', async t => {
  const { path, w } = paidWorld(t), id = settle(w, true);
  const waiting = (view, delivery, payloadHash) => {
    assert.equal(view.payment.state, 'possible');
    assert.equal(view.payment.txHash, txHash);
    assert.equal(view.delivery, delivery);
    assert.equal(view.payloadHash, payloadHash);
    assert.deepEqual(view.actions, delivery === 'verified' ? ['check status', 'fetch delivery'] : ['check status']);
    assert.equal(view.reason, PAYMENT_NODE_ONLY);
    assert.notEqual(view.audit, 'verified');
    assert.equal(view.review, null);
    assert.ok(view.next.includes(id));
    assert.equal(w.service().status('account', id, w.args(id).token).next, PAYMENT_NODE_ONLY);
  };
  waiting(show(w, id), 'due', null);
  const payloadHash = deliver(w, id);
  waiting(show(w, id), 'verified', payloadHash);
  // The proof of another payment does not count for this one.
  w.ops.record(id, 'payment_in_signed_block', { txHash: 'e'.repeat(64), height: 103, hash: 'c'.repeat(64) });
  waiting(show(w, id), 'verified', payloadHash);
  // A second service on the same files stands for the program after a restart.
  const again = world(t, path);
  waiting(show(again, id), 'verified', payloadHash);

  await again.look(id);
  assert.equal(again.event(id, 'payment_in_signed_block').at(-1).data.txHash, txHash);
  for (const at of [again, w]) {
    const view = show(at, id);
    assert.equal(view.payment.state, 'paid');
    assert.equal(view.payment.txHash, txHash);
    assert.equal(view.delivery, 'verified');
    assert.equal(view.payloadHash, payloadHash);
    assert.deepEqual(view.actions, ['check status', 'fetch delivery']);
    assert.equal(view.reason, null);
  }
});

test('an ordinary payment keeps the status answer, has no private display and waits for no signed block', t => {
  const { w } = paidWorld(t), id = settle(w, false);
  for (const saved of [false, true]) {
    if (saved) deliver(w, id);
    assert.equal(show(w, id), UNAVAILABLE_DISPLAY);
    const status = w.service().status('account', id, w.args(id).token);
    assert.equal(status.operation.status, 'settled_verified');
    assert.notEqual(status.next, PAYMENT_NODE_ONLY);
  }
  assert.equal(w.stats.reads, 0);
  assert.equal(w.event(id, 'payment_in_signed_block').length, 0);
});
