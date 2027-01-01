import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { vetKey } = await import('@kynesyslabs/dacs');

test('the original buyer record must still be present and intact at the last read before the key', async t => {
  const w = await world(t);
  const { request } = await w.plan();
  const key = vetKey(w.buyer.claim, w.get().terms.protocol.jobId);
  const original = JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows WHERE key=?').get(key).value);
  const keep = row => w.db.prepare('INSERT OR REPLACE INTO directed_vet_rows(key, value) VALUES (?,?)').run(key, JSON.stringify(row));
  const held = async (label, code = 'vet_not_passed') => {
    await assert.rejects(w.text().then(text => w.sign(text)), { code }, label);
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0], label);
  };
  w.db.prepare('DELETE FROM directed_vet_rows WHERE key=?').run(key);
  await held('missing');
  for (const [label, change] of [
    ['unreadable', () => ({})],
    ['other job', row => ({ ...row, body: { ...row.body, jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0B' } })],
    ['other party', row => ({ ...row, signature: w.remote.signature })],
    ['other receipt', row => ({ ...row, receipt: { ...row.receipt, writer: w.seller.claim } })],
    ['unsigned', row => ({ ...row, signature: null })],
  ]) {
    keep(change(original));
    await held(label);
  }
  keep(original);
  w.onReceipt = () => keep({ ...original, receipt: null });
  await held('lost while reading the seller receipt');
  w.onReceipt = undefined;
  keep(original);
  assert.deepEqual(await w.text(), request);
  w.at = Date.parse(w.get().expiresAt);
  await held('expired', 'purchase_deadline_passed');
});

test('loss of payment proof during a record read prevents an otherwise proven closing', async t => {
  const w = await world(t);
  await w.plan();
  w.onReceipt = () => {
    w.list.remove(w.seller.claim);
    w.unknown = true;
  };
  await assert.rejects(w.text(), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  assert.equal(w.ops.history(w.id).filter(e => e.type === 'closed_unpaid').length, 0);
  w.onReceipt = undefined;
  w.unknown = false;
  await assert.rejects(w.text(), { code: 'admission_ended' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.ops.history(w.id).filter(e => e.type === 'closed_unpaid').length, 1);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});
