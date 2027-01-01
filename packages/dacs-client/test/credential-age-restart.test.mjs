import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BASE_REQUIREMENT, requirementHash } from '@kynesyslabs/dacs';
import { createAgeSettingStore } from '../src/host/age-setting-store.mjs';
import { accountId, now, world } from './helpers/unpaid-world.mjs';
import { join, job, seller } from './helpers/two-sided-orders.mjs';

test('CRED.require 27: damaged age text stops a new purchase with recovery instructions', async t => {
  const w = world(t);
  const { list, prepare, joined } = await join(w);
  list.add(seller, now());
  const store = createAgeSettingStore({ ...w, accountId });
  assert.ok(store.save({ all: 7 }, now()).ok);
  const prior = await prepare(job);
  for (const setting of ['{"all":', '{"all":31}']) {
    w.db.prepare('UPDATE credential_ages SET setting = ? WHERE account_id = ?').run(setting, accountId);
    for (const host of [joined, joined, (await join(w)).joined]) {
      await assert.rejects(host.prepareTerms(accountId, seller, { buyerRequirement: BASE_REQUIREMENT }), {
        code: 'REQUIREMENT-AGE-NOT-OFFERED',
        message: "Your setting for the age of a credential check can't be read. Choose it again.",
      });
    }
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 1);
    assert.deepEqual(w.ops.get(accountId, prior.id).terms.protocol.credentialLimits, { domain: 604800, lei: 604800 });
  }
  assert.ok(store.save({ all: 365 }, now()).ok);
  const next = await (await join(w)).joined.prepareTerms(accountId, seller, { buyerRequirement: BASE_REQUIREMENT });
  assert.deepEqual(next.terms.credentialLimits, { domain: 31536000, lei: 31536000 });
});

test('CRED.read 32 and CRED.require 9/19/26: saved limits survive later settings, refusal and database reopen', async t => {
  const w = world(t);
  const { list, prepare } = await join(w);
  list.add(seller, now());
  const original = await prepare(job);
  const store = createAgeSettingStore({ ...w, accountId });
  assert.ok(store.save({ all: 7 }, now()).ok);
  for (const all of [2, 366, 0, -1, 90.5, '90', null, NaN]) {
    const refusal = store.save({ all }, now());
    assert.equal(refusal.error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
    if (all === 2) assert.equal(refusal.error.reason, "2 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.");
    if (all === 366) assert.equal(refusal.error.reason, "366 days can't be chosen. The longest is 365 days.");
  }
  assert.equal(store.save({ social: 1 }, now()).error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
  const db = new DatabaseSync(w.path);
  try {
    assert.equal(createAgeSettingStore({ db, accountId }).read().all, 7);
    const again = async id => (await (await join({ ...w, db }, { account: id })).joined.prepareTerms(id, seller,
      { buyerRequirement: BASE_REQUIREMENT })).terms;
    const saved = () => w.ops.get(accountId, original.id).terms.protocol;
    const limits = days => ({ domain: days * 86400, lei: days * 86400 });
    assert.deepEqual((await again(accountId)).credentialLimits, limits(7));
    assert.deepEqual((await again('another')).credentialLimits, limits(90));
    assert.deepEqual(saved().credentialLimits, limits(90));
    assert.equal(saved().requirementHash, requirementHash(original.terms.protocol.requirement));
    assert.ok(store.save({ all: 365 }, now()).ok);
    assert.deepEqual((await again(accountId)).credentialLimits, limits(365));
    assert.deepEqual(saved().credentialLimits, limits(90));
  } finally { db.close(); }
});
