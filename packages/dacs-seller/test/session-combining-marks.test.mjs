import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';

test('session begin refuses a long run as an invalid request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-combining-'));
  const store = createSellerTransportStore({ path: join(dir, 'transport.sqlite') });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const seller = 'did:example:seller';
  const listing = { listingId: 'item', listingVersion: 1, seller: { identity: { presentedBy: seller } } };
  const { handlers } = createDelegatedSessionRoutes({
    listing, wire: { stopped: () => false }, now: () => 1, internals: sellerStoreInternals(store), maxStartsPerHour: 12,
  });
  const body = {
    buyerProof: { value: '\u0300'.repeat(31) }, challengeScope: {}, requestId: 'request',
    scope: {
      agreementHash: null, buyer: 'did:example:buyer', contextScopeHash: '', expiresAt: 2,
      jobId: '01K7FZ8Q9W3V5T2R1N0M8K6J4H', listingPin: {}, route: '/a', seller,
    },
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  await assert.rejects(handlers['/dacs/v1/sessions/begin']({ rawBody, body }),
    { status: 400, code: 'seller_session_request_invalid' });
});
