import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../../packages/dacs-client/src/purchases.mjs');
const state = w => w.get().state.protocol;
const events = (w, name) => w.ops.history(w.id).filter(e => e.type === name).length;

test('each step needs both passes again, including repeated text, replay and the last save before CREATE', async t => {
  const w = await world(t);
  const gates = [
    ['plan entry', 1, w.plan, false],
    ['derive from context', 2, w.plan, false],
    ['save plan', 3, w.plan, false],
    ['first signing text', 4, w.plan, true],
    ['repeat saved plan', 2, w.plan, true],
    ['direct signing text', 1, w.text, true],
  ];
  function withhold(n) {
    w.missingReceipt = false;
    w.onRead = () => { if (--n === 0) w.missingReceipt = true; };
  }
  for (const [label, n, action, saved] of gates) {
    withhold(n);
    await assert.rejects(action(), { code: 'vet_not_passed' }, label);
    assert.equal(Boolean(state(w).planned), saved, label);
    assert.equal(state(w).signatures, undefined, label);
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0], label);
  }
  withhold(0);
  const request = await w.text();
  const signature = w.sign(request);
  for (const [label, n, signed, exchanges] of [
    ['accept signature', 1, false, 0],
    ['start proposal', 2, true, 0],
    ['replay saved signature', 1, true, 0],
    ['save CREATE intent', 2, true, 1],
  ]) {
    withhold(n);
    await assert.rejects(w.submit(signature), { code: 'vet_not_passed' }, label);
    assert.equal(Boolean(state(w).signatures), signed, label);
    assert.equal(state(w).walletAnchor, undefined, label);
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [1, exchanges, 0], label);
  }
  assert.equal(events(w, 'protocol_agreement_signed'), 1);
  assert.equal(events(w, 'protocol_wallet_anchor_intent'), 0);
});

test('if payment becomes unknown under the wallet lock the key stays unused and the retained intent only resumes', async t => {
  const w = await world(t);
  const signature = w.sign((await w.plan()).request);
  w.beforeClaim = () => { w.unknown = true; };
  await w.submit(signature);
  assert.equal(w.get().status, 'agreement_pending');
  assert.equal(events(w, 'protocol_wallet_anchor_intent'), 1);
  assert.equal(events(w, 'protocol_wallet_anchor_claimed'), 0);
  assert.deepEqual([w.claims, w.writes], [0, 1]);
  w.unknown = false;
  await w.reopen();
  w.unreadable = true;
  await w.submit();
  assert.equal(events(w, 'protocol_wallet_anchor_intent'), 1);
  assert.deepEqual([w.claims, w.writes, w.resumes], [0, 1, 1]);
});

test('a verified seller failure closes only the proven unpaid job and frees the wallet without an Agreement', async t => {
  const w = await world(t, { sellerFails: true });
  await assert.rejects(w.plan(), { code: 'vet_not_passed' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(state(w).session, 'vet-failed');
  assert.equal(state(w).endReason, "closed by us, reason: the seller's check failed");
  assert.equal(events(w, 'closed_unpaid'), 1);
  assert.equal(ACTIONABLE.has(w.get().status), false);
  assert.equal(BLOCKS_PURCHASE.includes(w.get().status), false);
  assert.equal(w.db.prepare('SELECT count(*) n FROM write_coordinates').get().n, 0);
  assert.equal(state(w).planned, undefined);
  assert.deepEqual([w.signatures, w.exchanges, w.writes, w.claims], [0, 0, 0, 0]);
});
