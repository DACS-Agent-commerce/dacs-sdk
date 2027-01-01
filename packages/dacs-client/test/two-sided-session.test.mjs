import test from 'node:test';
import assert from 'node:assert/strict';
import { accountId, now, world } from './helpers/unpaid-world.mjs';
import { job, second, seller, profile, pin, join } from './helpers/two-sided-orders.mjs';

for (const [label, releaseProfiles] of [
  ['empty release', []], ['duplicate matches', [profile, structuredClone(profile)]],
  ['other base', [{ ...profile, base: 'a'.repeat(40) }]], ['other revision', [{ ...profile, revision: 'later' }]],
  ['other modules', [{ ...profile, modules: { ...pin.modules, CORE: '7.1' } }]],
  ['extra module', [{ ...profile, modules: { ...pin.modules, extra: '1.0' } }]],
  ['other chain', [{ ...profile, chainIdentity: 'a'.repeat(64) }]],
  ['other network pin', [{ ...profile, pinVersion: 'other' }]],
  ['wrong protocol id', [{ ...profile, id: 'other' }]],
]) test('prepare refuses ' + label + ' before any order or signature', async t => {
  const w = world(t);
  const { list, prepare } = await join(w, { releaseProfiles });
  list.add(seller, now());
  for (const id of [job, job, second]) {
    await assert.rejects(prepare(id), error => error.code === 'seller_profile_unavailable' && /purchase/i.test(error.message));
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  }
});

test('one exact match is independent of the closed admission on repeat and on the next order', async t => {
  const w = world(t);
  const { list, prepare } = await join(w, { releaseProfiles: [{ ...profile, revision: 'another' }, profile] });
  list.add(seller, now());
  for (const id of [job, job, second]) {
    const op = await prepare(id);
    const saved = w.ops.get(accountId, op.id).state.protocol;
    assert.deepEqual(saved.versionAdmission, { jobId: id, party: seller, role: 'seller', pin });
    assert.deepEqual(saved.sellerProfile, profile);
  }
});
