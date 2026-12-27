import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';
import { packagedDeploymentRecordEnd } from '../src/devnet-demo/deployment-qualification.mjs';

const { lastOrderFor } = await privateModule(new URL('../src/host.mjs', import.meta.url), ['lastOrderFor']);
const hour = 3_600_000, age = 30 * 24 * hour;
const listing = { pricing: { price: { currency: 'DEM' } }, terms: { deadlineSecAfterCommit: 7200 } };

test('a DEM Listing takes the earlier of the deployment cutoff and the configured last order time', async t => {
  const end = await packagedDeploymentRecordEnd(), last = end - 28 * hour;
  t.mock.method(Date, 'now', () => end - age + hour);
  for (const [value, expected] of [[undefined, last], [last + 1, last], [last, last], [last - 1, last - 1], [0, 0]]) {
    assert.equal(await lastOrderFor(listing, value), expected, String(value));
  }
  assert.equal(await lastOrderFor({ ...listing, terms: { deadlineSecAfterCommit: Number.MAX_SAFE_INTEGER } }, undefined), 0);
});

for (const [when, offset] of [['before observation', -age - 1], ['after expiry', 1]]) {
  test(`a DEM Listing uses the verified record's cutoff ${when}`, async t => {
    const end = await packagedDeploymentRecordEnd();
    t.mock.method(Date, 'now', () => end + offset);
    for (const value of [undefined, end]) {
      assert.equal(await lastOrderFor(listing, value), end - 28 * hour);
    }
  });
}
