await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { checkpoint, world } = await import('./helpers/payment-proof-world.mjs');
const { paymentProofChecks } = await import('../src/host/payment-proof-checks.mjs');

for (const legacy of [false, true]) {
  test('saved result walk resumes after restart from ' + (legacy ? 'the release' : 'the handoff'), async t => {
    const dir = mkdtempSync(join(tmpdir(), 'result-walk-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = world(t, dir), id = first.seed({ hint: 30000 });
    const txHash = 'a'.repeat(64), request = { accountId: 'account', operationId: id };
    if (legacy) first.db.prepare("UPDATE operation_events SET data='{}' WHERE operation_id=? AND type='payment_handoff'").run(id);
    else first.ops.record(id, 'payment_in_signed_block', { txHash, height: 30000, hash: 'c'.repeat(64) });
    const starts = [];
    function service(w) {
      const chain = { genesisHash: checkpoint(100).genesisHash };
      const reader = paymentProofChecks({ chain }, {
        startFor: () => ({ checkpoint: checkpoint(100) }),
        trustFrom: (_, __, saved, reached) => ({ checkpoint: reached ?? saved }),
        async provePayment({ start, onReached }) {
          const from = start.checkpoint.height;
          starts.push(from);
          if (from === 100) {
            onReached?.(checkpoint(10300));
            return { state: 'not-checked' };
          }
          if (from === 10300) return { state: 'further', last: checkpoint(20500) };
          return { state: 'listed', txHash, block: checkpoint(30000) };
        },
      });
      Object.assign(w.checks, { finalResultFrom: 1, provePayment: reader.provePayment });
      return w.service();
    }
    const before = first.coordinates.get(id);
    const check = service(first);
    for (let i = 0; i < 2; i++) {
      assert.equal((await check.verifyDeal(request)).verification.reason, 'payment_result_unproven');
      assert.deepEqual(first.coordinates.get(id), before);
    }
    const reopened = world(t, dir), next = service(reopened);
    assert.deepEqual(reopened.event(id, 'payment_look_up_reached').map(e => e.data.height), [10300, 20500]);
    assert.equal((await next.verifyDeal(request)).verification.outcome, 'verified');
    assert.deepEqual(starts, [100, 10300, 20500]);
    assert.equal((await next.prepare(reopened.prepare('next'))).created, true);
    reopened.db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='payment_handoff'")
      .run('{"proofStart":null}', id);
    assert.equal((await next.verifyDeal(request)).verification.reason, 'payment_result_unproven');
    assert.equal(starts.length, 3);
  });
}
