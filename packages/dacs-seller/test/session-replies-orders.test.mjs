import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { beginWorld, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('the delegated host exposes replies only for its own saved two-sided order', async t => {
  const w = await beginWorld(t);
  await w.start();
  const path = DACS_SELLER_SESSION_PATHS.replies;
  const post = async (n, expected) => {
    const response = await w.post({ jobId: jobOf(n) }, { path });
    assert.equal(response.status, expected, response.bytes.toString());
    assert.equal(response.header, null);
    if (expected === 404) assert.equal(response.json.error, 'not_found');
  };
  const save = (n, value) => withDatabase(w.path, db => db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(jobOf(n), canonicalize(value), w.clock.time));
  await post(1, 404);
  save(1, PUBLIC_PROFILE);
  save(2, FIXTURE_PROFILE);
  for (const restart of [false, true]) {
    if (restart) {
      await w.running().close();
      await w.start();
    }
    await post(1, 404);
    // Only the private job reaches the route's ordinary body validation.
    await post(2, 400);
    await post(1, 404);
  }
  save(2, { ...FIXTURE_PROFILE, modules: [] });
  await post(2, 503);
  await post(3, 404);
  save(2, FIXTURE_PROFILE);
  await post(2, 400);
  assert.equal(w.count('signer'), 0);
  assert.deepEqual(w.rows(), []);
});
