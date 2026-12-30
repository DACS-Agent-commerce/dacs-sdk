import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { vetKey, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');

function local(w) {
  const key = vetKey(w.buyer.claim, w.get().terms.protocol.jobId);
  const read = () => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows WHERE key=?').get(key).value);
  const keep = row => w.db.prepare('UPDATE directed_vet_rows SET value=? WHERE key=?').run(JSON.stringify(row), key);
  const mark = id => w.db.prepare('UPDATE operations SET vet_operation_id=? WHERE id=?').run(id, w.id);
  return { read, keep, mark };
}

test('a refused context waits for the matching local mark, completed write and unpaid proof', async t => {
  const w = await world(t);
  await w.step(() => true);
  const { read, keep, mark } = local(w);
  const original = read();
  const hold = () => {
    assert.throws(w.endContext, { code: 'payment_state_unknown' });
    assert.equal(w.get().status, 'agreement_pending');
  };
  mark('unrelated');
  hold();
  mark(original.operationId);
  keep({ ...original, writing: true, receipt: null });
  hold();
  keep(original);
  w.unknown = true;
  hold();
  w.unknown = false;
  assert.throws(w.endContext, { code: 'answer-refused' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.get().state.protocol.session, 'vet-failed');
});

test('program update preserves a marked local failure when the verification metadata is damaged', async t => {
  const w = await world(t, { pending: true });
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  const { read, keep, mark } = local(w);
  const row = read();
  row.body.overallDecision = 'fail';
  row.operationId = 'vet-signature-' + sha256Hex('dacs-composite:v1:' + contentHash(row.body));
  row.evaluation = 'damaged';
  keep(row);
  mark(row.operationId);
  const terms = structuredClone(w.get().terms);
  terms.protocol.wireProfile.revision = 'previous';
  w.db.prepare('UPDATE operations SET terms=?, terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), w.id);
  await assert.rejects(w.step(assert.fail), { code: 'purchase_not_open' });
  assert.equal(w.get().status, 'cancelled');
  assert.match(w.get().state.protocol.endReason, /program was updated/);
  assert.equal(w.get().state.protocol.session, 'vet-failed');
});

test('a pending local write waits for a matching chain receipt then resumes in the same process', async t => {
  const w = await world(t);
  await w.step(() => true);
  const { read, keep } = local(w);
  const original = read();
  keep({ ...original, receipt: null });
  w.missingReceipt = true;
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.equal(read().receipt, null);
  assert.equal(w.get().status, 'agreement_pending');
  w.missingReceipt = false;
  w.receiptSource = 'evaluator';
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.equal(read().receipt, null);
  w.receiptSource = 'chain';
  w.receiptRecord = w.remote;
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.equal(read().receipt, null);
  w.receiptRecord = undefined;
  const abort = new AbortController();
  w.onReceipt = () => abort.abort();
  await assert.rejects(w.step(assert.fail, { signal: abort.signal }), { code: 'payment_state_unknown' });
  assert.equal(read().receipt, null);
  const changed = { ...original, receipt: { ...original.receipt, writer: w.seller.claim } };
  w.onReceipt = () => keep(changed);
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.deepEqual(read(), changed);
  w.onReceipt = undefined;
  keep({ ...original, receipt: null });
  assert.equal(await w.step(mutual => {
    assert.deepEqual(mutual.buyerAboutSeller.record, w.local);
    return 'resumed';
  }), 'resumed');
  assert.deepEqual(read(), original);
  assert.equal(w.localWrites, 1);
  assert.deepEqual([w.signatures, w.claims, w.writes], [0, 0, 0]);
});
