import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const { at, world } = await import('./helpers/two-sided-service.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');

test('the next purchase counts elapsed holds until nonpayment is proven and saves each expiry once', async t => {
  t.mock.method(performance, 'now', () => 0);
  const dir = mkdtempSync(join(tmpdir(), 'expiry-places-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const stage of ['agreement_pending', 'awaiting_approval', 'approved']) {
    const file = join(dir, stage);
    let w = world(null, file);
    try {
      const row = w.seed(stage, { end: stage === 'approved' ? at + 1800000 : at });
      if (stage === 'agreement_pending') {
        // This order is still waiting for its Agreement at restart.
        w.db.prepare(`UPDATE operations SET state = json_set(
          json_remove(state, '$.protocol.commitment', '$.protocol.agreement'), '$.protocol.stage', 'agreement-signing') WHERE id = ?`).run(row.id);
      }
      const reopen = () => {
        w.db.close();
        w = world(null, file, { reopen: true });
        w.request = w.requestFor(row.id);
      };
      if (stage === 'approved') w.time = at + 900000;
      const second = { accountId: 'second' };
      w.proof = false;
      await assert.rejects(w.prepare(), { code: 'unpaid_purchase_account_limit' });
      await assert.rejects(w.prepare(second), { code: 'unpaid_purchase_wallet_limit' });
      assert.equal(w.get().status, stage);
      reopen();
      if (stage === 'approved') w.time = at + 900000;
      w.verify = () => { w.proof = false; };
      await assert.rejects(w.prepare(second), { code: 'unpaid_purchase_wallet_limit' });
      assert.equal(w.get().status, stage);
      w.verify = undefined;
      // Match the initial state written by the two-sided protocol for the new purchase.
      const { prepareTerms } = w.protocol;
      w.protocol.prepareTerms = (...args) => {
        const prepared = prepareTerms(...args);
        prepared.state.paymentRequest = NO_PAYMENT_REQUEST;
        prepared.state.session = 'vet-pending';
        return prepared;
      };
      w.proof = true;
      assert.equal((await w.prepare(second)).created, true);
      assert.equal(w.get().status, 'expired');
      reopen();
      assert.equal((await w.prepare(second)).created, false);
      assert.equal(w.get().status, 'expired');
      assert.equal(w.ops.history(row.id).filter(e => e.type === 'expired').length, 1);
    } finally { if (w.db.isOpen) w.db.close(); }
  }
});

test('an unfinished Agreement CREATE still counts when the approval time is over', async t => {
  const w = world(t);
  w.seed('agreement_pending', { end: at, anchor: { job: 'open' } });
  await assert.rejects(w.prepare(), { code: 'unpaid_purchase_account_limit' });
  await assert.rejects(w.prepare({ accountId: 'second' }), { code: 'unpaid_purchase_wallet_limit' });
  assert.equal(w.get().status, 'agreement_pending');
});
