import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';
import { packagedDeploymentRecordEnd } from '../src/devnet-demo/deployment-qualification.mjs';
import { onWindowDeployment } from './helpers/order-deployment.mjs';
import { stageFields } from './helpers/range-listing.mjs';

const { lastOrderFor } = await privateModule(new URL('../src/host.mjs', import.meta.url), ['lastOrderFor']);
const hour = 3_600_000, age = 30 * 24 * hour;
const listing = { pricing: { price: { currency: 'DEM' } }, terms: { deadlineSecAfterCommit: 7200 } };
// The packaged record names a build without a proven execution window, so beside the cutoff the host keeps new orders out.
const until = newOrdersUntil => ({ newOrdersUntil, windowProven: false });

test('a range Listing takes new talks under the same deployment window and cutoff as a fixed price', async t => {
  const { lastOrderFor: onDeployment } = await privateModule(new URL('../src/host.mjs', import.meta.url), ['lastOrderFor'], source => source
    .replace('await readOrderDeployment(', 'await orderDeployment(readOrderDeployment, ')
    + "\nimport { orderDeployment } from '../test/helpers/order-deployment.mjs';");
  const end = await packagedDeploymentRecordEnd();
  t.mock.method(Date, 'now', () => end - age + hour);
  const { listing: range } = stageFields().at(-1);
  const fixed = { ...listing, terms: range.terms }, last = end - 26 * hour - range.terms.deadlineSecAfterCommit * 1000;
  assert.equal(range.pricing.kind, 'negotiable');
  for (const one of [fixed, range]) {
    assert.deepEqual(await onWindowDeployment(onDeployment, one, undefined), { newOrdersUntil: last, windowProven: true });
    assert.deepEqual(await onDeployment(one, undefined), until(last));
  }
});

test('a DEM Listing takes the earlier of the deployment cutoff and the configured last order time', async t => {
  const end = await packagedDeploymentRecordEnd(), last = end - 28 * hour;
  t.mock.method(Date, 'now', () => end - age + hour);
  for (const [value, expected] of [[undefined, last], [last + 1, last], [last, last], [last - 1, last - 1], [0, 0]]) {
    assert.deepEqual(await lastOrderFor(listing, value), until(expected), String(value));
  }
  assert.deepEqual(await lastOrderFor({ ...listing, terms: { deadlineSecAfterCommit: Number.MAX_SAFE_INTEGER } }, undefined), until(0));
});

for (const [when, offset] of [['before observation', -age - 1], ['after expiry', 1]]) {
  test(`a DEM Listing uses the verified record's cutoff ${when}`, async t => {
    const end = await packagedDeploymentRecordEnd();
    t.mock.method(Date, 'now', () => end + offset);
    for (const value of [undefined, end]) {
      assert.deepEqual(await lastOrderFor(listing, value), until(end - 28 * hour));
    }
  });
}
