import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { block, world } = await import('./helpers/payment-proof-world.mjs');

test('a portal recheck needs the result again even after delivery and a saved inclusion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-result-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = world(t, dir), id = first.seed({ hint: 103 });
  const auth = first.args(id);
  first.ops.appendEvent(id, 'payment_in_signed_block', { txHash: 'a'.repeat(64), ...block(103) });
  const saved = first.coordinates.get(id);
  for (const w of [first, world(t, dir)]) {
    w.checks.finalResultFrom = 103;
    const listed = w.state.prove;
    const service = w.service();
    // A listed answer without the hash of its block proves nothing either.
    for (const answer of [{ state: 'not-checked', reason: 'proof-unverified' }, { state: 'listed', block: { height: 103 } }, { state: 'listed', block: { height: 103, hash: 'C'.repeat(64) } }]) {
      w.state.prove = ({ txHash }) => ({ txHash, ...answer });
      const result = await service.protocolRecheck(auth);
      assert.equal(result.verification?.reason, 'payment_result_unproven');
      assert.equal(w.stats.continuation, 0);
      assert.equal(result.operation.status, 'settled_verified');
      assert.deepEqual(result.operation.state.protocol.delivery, { report: 'kept' });
      assert.deepEqual(w.coordinates.get(id), saved);
    }
    w.state.prove = listed;
    assert.equal((await service.protocolRecheck(auth)).verification.outcome, 'verified');
    assert.equal(w.stats.continuation, 1);
  }
  assert.equal((await first.service().prepare(first.prepare('next'))).created, true);
});
