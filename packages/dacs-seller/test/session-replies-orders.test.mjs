import test from 'node:test';
import assert from 'node:assert/strict';

// The private build can serve replies. Only a job with its own two-sided profile gets through.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { FIXTURE_PROFILE, ORDINARY_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');
const { beginWorld, jobOf } = await import('./helpers/delegated-session-routes-world.mjs');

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
  save(1, ORDINARY_PROFILE);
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
