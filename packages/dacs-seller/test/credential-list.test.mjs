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

test('CRED.require 13/17/18: the named Listing pins the demanded age even after settings change', async () => {
  const { buyerReadOptions } = await import('../src/dacs/buyer-credential-read.mjs');
  assert.deepEqual(buyerReadOptions(BASE_REQUIREMENT).limits, { domain: 7776000, lei: 7776000 });
  const list = possibleRequirements(BASE_REQUIREMENT, { domain: 1, lei: 1 });
  const named = [...list.values()].find(r => r.required.length === 2 &&
    r.required[1].scheme === 'domain' && r.required[1].maxAge === 2592000);
  for (const days of [7, 180, 365]) {
    assert.deepEqual(buyerReadOptions(named, ageLimits(readAgeSetting({ all: days }).value)), {
      requiredDomainMethod: 'demos-gcr-domain', limits: { domain: 2592000, lei: days * 86400 },
    });
  }
});
