import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { account, orders } from './helpers/display-orders.mjs';

const guidance = ({ actions, review, reason, next }) => ({ actions, review, reason, next });
const unavailable = () => { throw new Error('no saved credential answer'); };

test('an optional credential with no answer cannot change Start or Pay for an empty requirement', t => {
  const dir = mkdtempSync(join(tmpdir(), 'display-optional-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const first = orders(t, file);
  const start = first.seed('start'), pay = first.seed('pay', true);
  for (const w of [first, orders(t, file)]) {
    const saved = w.checks.requirementOf;
    for (const id of [start, pay]) {
      w.checks.credentialsOf = () => null;
      const offered = w.show(id);
      assert.deepEqual(offered.required, []);
      assert.deepEqual(offered.actions, [id === start ? 'review Start' : 'review Pay']);
      assert.equal(offered.credentials.state, 'not yet');
      w.checks.credentialsOf = unavailable;
      for (let i = 0; i < 2; i++) {
        const d = w.show(id);
        assert.equal(d.credentials.state, 'unknown');
        assert.deepEqual(guidance(d), guidance(offered));
        assert.equal(w.prompt(id).hash, offered.review.hash);
      }
      w.checks.requirementOf = () => null;
      assert.equal(w.show(id).required, null);
      assert.equal(w.prompt(id), null);
      w.checks.requirementOf = op => ({ ...saved(op), primaryClaimSelector: 'domain' });
      assert.match(w.show(id).required[0], /domain/);
      assert.equal(w.prompt(id), null);
      w.checks.requirementOf = saved;
    }
  }
  assert.equal(first.prompt(first.seed('next')).step, 'Start');
});

test('each open status stays held until its own unpaid proof answers, even past the deadline', t => {
  const w = orders(t, ':memory:');
  const next = w.seed('next');
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
    const id = w.seed(status, status !== 'agreement_pending');
    w.db.prepare('UPDATE operations SET status=? WHERE id=?').run(status, id);
    for (const past of [false, true]) {
      if (past) w.db.prepare('UPDATE operations SET expires_at=? WHERE id=?').run(new Date(0).toISOString(), id);
      for (const proof of [() => false, () => undefined, unavailable, undefined]) {
        w.checks.provenUnpaid = proof;
        const d = w.show(id);
        assert.equal(d.payment.state, 'unknown');
        assert.equal(d.status, status);
        assert.deepEqual(d.actions, ['check status']);
        assert.ok(d.next.includes(id));
        assert.doesNotMatch(d.next, /new purchase/i);
        assert.equal(w.service.readApprovalPrompt(account, id), null);
      }
      w.checks.provenUnpaid = () => true;
      const clear = w.show(id);
      assert.equal(clear.payment.state, 'not started');
      if (past && status !== 'approved') assert.equal(clear.status, 'expired');
      assert.equal(w.prompt(next).step, 'Start');
    }
  }
});
