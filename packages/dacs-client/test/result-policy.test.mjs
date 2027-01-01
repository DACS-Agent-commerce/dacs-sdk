await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { world } = await import('./helpers/payment-proof-world.mjs');
const { composePurchaseChecks } = await import('../src/host/purchase-checks.mjs');

const badRules = [undefined, null, '', '103', -1, 1.5, 2 ** 53];
test('the public composition requires an explicit result rule', () => {
  for (const finalResultFrom of badRules) {
    assert.throws(() => composePurchaseChecks({ finalResultFrom, credentialAges() {} }), /final_result/);
  }
});

test('a saved two-sided row holds on a missing rule or malformed block even with a permissive reader', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'result-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = world(t, dir), id = first.seed({ hint: 103 });
  first.ops.record(id, 'payment_in_signed_block', { txHash: 'a'.repeat(64), height: 103, hash: 'c'.repeat(64) });
  const request = { accountId: 'account', operationId: id };
  for (const w of [first, world(t, dir)]) {
    const service = w.service();
    const update = w.db.prepare("UPDATE write_coordinates SET observation=json_set(observation, '$.observation.blockNumber', json(?)) WHERE operation_id=?");
    for (const rule of badRules) {
      w.checks.finalResultFrom = rule;
      assert.equal((await service.verifyDeal(request)).verification.reason, 'payment_result_unproven');
    }
    w.checks.finalResultFrom = 103;
    for (const height of [null, '103', -1, 103.5, 2 ** 53]) {
      update.run(JSON.stringify(height), id);
      assert.equal(w.coordinates.get(id).observation.observation.blockNumber, height);
      assert.equal((await service.verifyDeal(request)).verification.reason, 'payment_result_unproven');
    }
    assert.equal(w.stats.proofs.length, 0);
    update.run('103', id);
    assert.equal((await service.verifyDeal(request)).verification.outcome, 'verified');
    assert.equal(w.stats.proofs.length, 1);
  }
  assert.equal((await first.service().prepare(first.prepare('next'))).created, true);
});
