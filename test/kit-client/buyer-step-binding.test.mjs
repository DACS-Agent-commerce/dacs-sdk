import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('a different account, job, party, price, profile or saved challenge cannot borrow a pass', async t => {
  const w = await world(t);
  const initial = w.get();
  const pass = await w.step(result => result);
  assert.deepEqual(pass.buyerAboutSeller.record, w.local);
  assert.deepEqual(pass.sellerAboutBuyer.record, w.remote);
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  await assert.rejects(w.passive().planRequest(w.get()), { code: 'two_sided_check_off' });
  for (const change of [
    op => { op.accountId = 'other'; }, op => { op.id = 'other'; },
    op => { op.terms.protocol.jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0B'; },
    op => { op.terms.buyer.wallet = w.seller.address; }, op => { op.terms.seller.claim = w.buyer.claim; },
    op => { op.terms.price.amountOs = '1'; }, op => { op.terms.protocol.wireProfile.revision = 'other'; },
    op => { op.state.protocol.challenge.sessionNonce = 'a'.repeat(64); },
  ]) {
    const changed = structuredClone(initial);
    change(changed);
    await assert.rejects(w.protocol.twoSidedStep(changed, assert.fail), { code: 'purchase_not_open' });
  }
  const abort = new AbortController();
  w.onReceipt = () => abort.abort();
  await assert.rejects(w.step(assert.fail, { signal: abort.signal }), { code: 'payment_state_unknown' });
  w.onReceipt = undefined;
  w.unknown = true;
  await assert.rejects(w.step(assert.fail), { code: 'payment_state_unknown' });
  w.unknown = false;
  w.uncertainty = Date.parse(w.get().expiresAt) - w.at;
  await assert.rejects(w.step(assert.fail), { code: 'purchase_deadline_passed' });
  w.uncertainty = 0;
  const marked = w.db.prepare('SELECT vet_operation_id FROM operations WHERE id=?').get(w.id);
  w.db.prepare('UPDATE operations SET vet_operation_id=? WHERE id=?').run('changed', w.id);
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  w.db.prepare('UPDATE operations SET vet_operation_id=? WHERE id=?').run(marked.vet_operation_id, w.id);
  assert.deepEqual(w.get(), initial);
  assert.equal(await w.step(() => true), true);
});
