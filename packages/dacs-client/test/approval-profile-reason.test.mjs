import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
await import('../../../test/wire/privateProfile.mjs');
const { api, world } = await import('./helpers/two-sided-service.mjs');

test('approval names the missing profile on repeat and reopen, without blaming the list', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'buyer.sqlite');
  const first = world(null, path);
  const { id } = first.seed();
  async function held(w, code, reason) {
    w.checks.admission = () => ({ status: 'unknown', code });
    const result = await w.handout();
    assert.equal(result.refused, 'admission_unknown');
    assert.equal(result.payload, null);
    assert.equal(w.coordinates.get(id), null);
    assert.equal(w.get().status, 'approved');
    assert.match(result.refusal, reason);
    assert.doesNotMatch(result.refusal, /list of sellers/i);
  }
  try {
    for (let i = 0; i < 2; i++) await held(first, 'PROFILE-LOCAL-MISSING', /buyer.*profile.*missing/i);
  } finally { first.db.close(); }
  const next = world(t, path, { reopen: true });
  next.request = next.requestFor(id);
  await held(next, 'PROFILE-PEER-MISSING', /seller.*profile.*missing/i);
  await held(next, 'PROFILE-PEER-UNKNOWN', /seller.*profile.*verif/i);
  await held(next, 'PROFILE-JOB-POLICY-CHANGED', /buyer.*policy/i);
  await held(next, 'PROFILE-CANDIDATE-NOT-ENABLED', /profile.*enabled/i);
  next.checks.admission = () => ({ status: 'unknown', code: 'ADMISSION-LIST-UNREADABLE' });
  assert.equal((await next.handout()).refusal, api.OWN_LIST_UNREADABLE);
  next.seed();
  next.checks.admission = () => ({ status: 'ok' });
  assert.ok((await next.handout()).payload);
  assert.equal((await next.handout()).payload, null);
  assert.equal(next.coordinates.get(id), null);
});
