import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { simulatedBuyerRecipes } from '../../dacs-client/test/helpers/simulated-buyer-recipes.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { openJoin } from './helpers/seller-directed-join.mjs';

test('same-job registry recoveries share a read and never join creation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = await openJoin(dir, 'create', { release: { recipes: await simulatedBuyerRecipes() } });
  t.after(() => host.close());
  const { registry } = host.route;
  await assert.rejects(registry(JOB, true), { code: 'two_sided_registry_missing' });
  const pinned = await registry(JOB);

  const first = registry(JOB, true);
  const second = registry(JOB, true);
  // Drain both calls even if the old implementation loses a lease.
  await Promise.allSettled([first, second]);
  assert.ok(first === second, 'concurrent recoveries must share one promise');
  assert.equal((await first).snapshotHash, pinned.snapshotHash);

  const creating = registry(JOB);
  const recovering = registry(JOB, true);
  // Either mode may acquire the lease first. Only their independence matters here.
  await Promise.allSettled([creating, recovering]);
  assert.notEqual(recovering, creating);
  assert.notEqual(recovering, first);
  assert.equal((await registry(JOB, true)).snapshotHash, pinned.snapshotHash);
});
