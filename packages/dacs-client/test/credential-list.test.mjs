import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BASE_REQUIREMENT, ageLimits, possibleRequirements, readAgeSetting } from '@kynesyslabs/dacs';

test('CRED.require 23: the installed SDK has the same closed list for both roles', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  for (const days of [7, 365]) {
    const limits = ageLimits(readAgeSetting({ all: days }).value);
    assert.equal(limits.domain, days * 86400);
    const list = possibleRequirements(BASE_REQUIREMENT, { domain: 1, lei: 1 });
    assert.equal(list.size, 98);
    const sorted = JSON.stringify([...list.keys()].sort());
    assert.equal(createHash('sha256').update(sorted).digest('hex'),
      '691f5b952398540ae10f2fec4ef6cd615eb26dbe666c8f1658c1b78a5810b2ff');
    assert.equal(possibleRequirements(BASE_REQUIREMENT).size, 1);
    t.mock.timers.tick(365 * 86400000);
  }
});

test('CRED.require 17/18/22: the saved age, overrides and warning agree for each choice', async () => {
  const { ageWords } = await import('@kynesyslabs/dacs');
  for (const blank of [undefined, {}]) {
    assert.deepEqual(ageLimits(readAgeSetting(blank).value), { domain: 7776000, lei: 7776000 });
  }
  for (const all of [1, 7, 30, 90, 180, 365]) {
    for (const demandable of [true, false]) {
      const ages = readAgeSetting({ all, domain: 30, lei: 365 }).value;
      assert.deepEqual(ageLimits(ages), { domain: 2592000, lei: 31536000 });
      assert.deepEqual(ageWords(ages, demandable), [
        `Accept credential checks up to ${all} ${all === 1 ? 'day' : 'days'} old. Shorter is safer; longer means fewer checks.`,
        'Web domain: up to 30 days.',
        'Company number (LEI): up to 365 days.' + (demandable ? '' : " It isn't looked up yet."),
        'A credential that was withdrawn or sold within this time can still show as proven.',
        ...(demandable ? [] : ["For now this only changes what you see. It can't stop a purchase yet."]),
        'A change counts for new purchases only.',
      ]);
    }
  }
});
