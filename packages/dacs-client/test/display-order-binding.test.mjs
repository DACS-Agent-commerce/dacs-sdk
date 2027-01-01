import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { account, orders } from './helpers/display-orders.mjs';

const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');

test('only this saved two-sided row opens display, approval or a claim across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'display-binding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const first = orders(t, file);
  const ordinary = first.seed('ordinary', false, true), broken = first.seed('broken');
  const { operationId, jobId, revision, step, hash, expiresAt } = first.prompt(broken);
  const input = { account, operationId, jobId, revision, step, hash, expiresAt };
  first.db.prepare("UPDATE operations SET terms=json_remove(terms,'$.protocol.partyCheck') WHERE id=?").run(broken);
  first.db.prepare('UPDATE operations SET expires_at=? WHERE id=?').run(new Date(0).toISOString(), ordinary);
  const next = first.seed('next');
  for (const w of [first, orders(t, file)]) {
    let calls = 0, requests = 0;
    w.checks.provenUnpaid = row => { if (row.id !== next) calls++; return true; };
    const wallet = { request() { requests++; throw new Error('unexpected wallet request'); } };
    for (let i = 0; i < 2; i++) {
      assert.equal(w.service.status(account, ordinary).operation.status, 'expired');
      for (const id of [ordinary, broken]) {
        assert.equal(w.show(id), UNAVAILABLE_DISPLAY);
        assert.equal(w.prompt(id), null);
        assert.equal(w.service.readSavedDelivery(account, id), null);
      }
      await assert.rejects(w.service.sendApprovedStep(input, { wallet }), { code: 'review_changed' });
      assert.equal(w.ops.history(broken).some(e => e.type === 'approval_step_claimed'), false);
      assert.equal(w.show(next).review.hash, w.prompt(next).hash);
      assert.equal(w.prompt(next).step, 'Start');
    }
    assert.equal(calls, 0);
    assert.equal(requests, 0);
  }
});

test('public Start and Pay use the exact frozen display review, not a second decision', async t => {
  const w = orders(t, ':memory:');
  for (const step of ['Start', 'Pay']) {
    const id = w.seed(step, step === 'Pay');
    const before = w.db.prepare('SELECT total_changes() n').get(), reads = w.authority.state.calls;
    const d = w.show(id), prompt = w.prompt(id);
    assert.deepEqual(d.actions, ['review ' + step]);
    assert.deepEqual(d.review, { step, hash: sha256Hex(prompt.text), expiresAt: prompt.expiresAt });
    assert.equal(prompt.network, 'testnet');
    assert.equal(d.revision, prompt.revision);
    assert.equal(d.payment.maximumDebitOs, prompt.maximumDebitOs);
    assert.equal(prompt.maximumDebitOs, step === 'Pay' ? '3800000100' : null);
    assert.equal(prompt.counterpartyRows[0].text, 'Saved report');
    assert.ok(Object.isFrozen(prompt) && Object.isFrozen(prompt.counterpartyRows[0]));
    assert.equal(w.authority.state.calls, reads);
    assert.deepEqual(w.db.prepare('SELECT total_changes() n').get(), before);
    if (step === 'Pay') {
      const input = { account, operationId: id, jobId: d.jobId, revision: d.revision, ...d.review };
      const ports = { wallet: { request: assert.fail }, authorizePaidSend: assert.fail };
      await assert.rejects(w.service.sendApprovedStep(input, ports), { code: 'payment_margin_unmeasured' });
      assert.equal(w.ops.history(id).some(e => e.type === 'approval_step_claimed'), false);
    }
  }
});
