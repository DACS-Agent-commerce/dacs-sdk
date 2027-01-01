import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DACS_STANDARD_PIN, readAgeSetting } from '@kynesyslabs/dacs';
import { expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { AGE_SETTING_TABLE, createAgeSettingStore } from '../src/host/age-setting-store.mjs';
import { OWN_LIST_TABLE, createOwnListStore } from '../src/host/own-list-store.mjs';
import { assertOfferedReview } from '../src/dacs/approval-steps.mjs';

const accountId = 'buyer';

test('H2 Q03-S1 Q03-S2 the buyer list distinguishes missing, wrong version, duplicate and unreadable', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(OWN_LIST_TABLE);
  const own = createOwnListStore({ db, accountId });
  const party = 'did:demos:agent:' + 'a'.repeat(64);
  const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const ask = list => expectParticipant(list, pin, { jobId: 'job', role: 'seller', party });
  const read = () => own.read(accountId);
  assert.equal(ask(read()).error.code, 'ADMISSION-NOT-LISTED');
  own.add(party, 100);
  assert.deepEqual(read(), [{ party, pin, addedAt: 100 }]);
  assert.equal(ask(read()).ok, true);
  assert.equal(ask([...read(), ...read()]).error.code, 'ADMISSION-LISTED-TWICE');
  assert.equal(ask([{ ...read()[0], pin: { ...pin, base: '0'.repeat(40) } }]).error.code, 'ADMISSION-OTHER-VERSION');
  own.remove(party);
  assert.equal(ask(read()).error.code, 'ADMISSION-NOT-LISTED');
  db.exec('DROP TABLE own_list');
  assert.equal(ask(read()).error.code, 'ADMISSION-LIST-UNREADABLE');
});

test('H2 Q03-S1 Q03-S2 only an absent age setting defaults and each change preserves the other choices', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(AGE_SETTING_TABLE);
  const ages = createAgeSettingStore({ db, accountId });
  const defaults = { all: 90, domain: null, lei: null };
  assert.deepEqual(readAgeSetting(ages.read()).value, defaults);
  assert.equal(ages.read(), undefined);
  let current = defaults;
  for (const [kind, days] of [['domain', 30], ['lei', 180], ['all', 7], ['domain', null], ['all', 1], ['all', 365]]) {
    current = { ...current, [kind]: days };
    assert.equal(ages.save(current, 100).ok, true);
    assert.deepEqual(ages.read(), current);
  }
  for (const all of [2, 366, '090', '9e1', 'same']) {
    assert.equal(ages.save({ ...current, all }, 101).error.code, 'REQUIREMENT-AGE-NOT-OFFERED');
    assert.deepEqual(ages.read(), current);
  }
  db.prepare('UPDATE credential_ages SET setting = ?').run('{"all":90}');
  assert.equal(readAgeSetting(ages.read()).ok, false);
});

test('Q03-S2 only Start accepts expected, and neither step accepts a possible payment or an expired prompt', () => {
  const end = 900000;
  for (const step of ['Start', 'Pay']) {
    const expected = { step, account: accountId, jobId: 'job', operationId: 'operation', revision: 1, hash: 'review', expiresAt: new Date(end).toISOString() };
    const offer = (state, payment = 'not started') => ({
      ...expected, format: 'purchase-display/v1', versionMatch: { state }, payment: { state: payment },
      actions: ['review ' + step], review: { step, hash: expected.hash, expiresAt: expected.expiresAt },
    });
    const check = (display, now = end - 1) => assertOfferedReview(display, expected, now);
    for (const state of ['expected', 'matched', 'unknown', 'ended']) {
      const row = offer(state);
      if (state === 'matched' || (step === 'Start' && state === 'expected')) assert.equal(check(row), row);
      else assert.throws(() => check(row), { code: 'review_changed' });
    }
    assert.throws(() => check(offer('matched', 'possible')), { code: 'review_changed' });
    assert.throws(() => check(offer('matched'), end), { code: 'challenge_expired' });
    for (const key of ['account', 'operationId', 'jobId', 'revision']) {
      assert.throws(() => check({ ...offer('matched'), [key]: 'other' }), { code: 'binding_mismatch' });
    }
  }
});
