import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { NOW, seller } from './protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
// `profileJob` is a job the transport store keeps `profile` for.
export async function durableFixture(t, { profileJob, profile = FIXTURE_PROFILE, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'TEST-durable-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = profileJob === undefined ? root : join(root, 'seller');
  if (profileJob !== undefined) {
    const transportDir = join(root, 'transport');
    await mkdir(transportDir, { mode: 0o700 });
    const transport = createSellerTransportStore({ path: join(transportDir, 'transport.sqlite') });
    try {
      const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(transport);
      transaction(() => keepPurchaseProfileWithin(profileJob, profile, NOW));
    } finally { transport.close(); }
  }
  const config = { dir, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) }, ...options };
  const store = await createSellerDurableState(config); store.retainContext({ TEST: 'context' });
  return { dir, path: join(dir, 'seller-state.sqlite'), store, config, reopen: () => createSellerDurableState(config) };
}
