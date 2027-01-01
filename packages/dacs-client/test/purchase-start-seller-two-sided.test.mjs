// The seller's startup gate applies to saved module profiles.
await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';

const { contentHash, generateCanonicalJobId } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { seller, buyer } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../../dacs-seller/src/dacs/seller-transport-auth.mjs');
const { createSellerDurableState } = await import('../../dacs-seller/src/dacs/seller-durable-state.mjs');
const { acquireSellerStateLock } = await import('../../dacs-seller/src/devnet-demo/seller-state-lock.mjs');
const { directory, inspect, transport, edit } = await import('./helpers/purchase-start-files.mjs');
const { twoSidedProfile } = await import('./helpers/two-sided-order.mjs');
const profile = twoSidedProfile(TP1_APPROVED_IDENTITY_RECORD);
const refused = { code: 'previous_purchase_open' };

test('the current seller continues a valid open proposal that a later revision refuses', async t => {
  const root = directory(t), job = generateCanonicalJobId();
  fs.mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  const durable = await createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(job, profile));
    inspect('seller', root, Date.now, [profile.revision]);
    await durable.withJob(job, () => durable.saveSession({ jobId: job, stage: 'proposed', buyerBundle: { presentedBy: buyer.claim }, commitCreatedAt: Date.now() }));
  } finally { durable.close(); store.close(); }
  assert.throws(() => inspect('seller', root), refused);
  const lock = await acquireSellerStateLock(root);
  try { assert.equal(lock.held(), true); }
  finally { lock.release(); }
  assert.equal(fs.existsSync(join(root, 'seller-state.lock')), false);
});

test('seller accepts a context retirement but refuses a non-binary job retirement', async t => {
  const root = directory(t), job = generateCanonicalJobId();
  fs.mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(job, profile));
  } finally { store.close(); }
  const set = value => edit(transport(root), db => db.prepare(
    'INSERT OR REPLACE INTO kit_slot_retirements(job, job_retired, context_retired) VALUES (?,?,1)').run(job, value));
  for (const invalid of [2, -1, 0.5, 'unknown']) {
    set(invalid);
    await assert.rejects(acquireSellerStateLock(root), refused);
  }
  set(0);
  (await acquireSellerStateLock(root)).release();
});
