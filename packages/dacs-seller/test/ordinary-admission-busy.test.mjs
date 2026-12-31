import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';

test('a busy admission write only waits and retries on a two-sided job', async t => {
  const { createContextAdmissionTransaction, admissionTransactionInternals } = await privateModule(
    new URL('../src/dacs/seller-admission-transaction.mjs', import.meta.url), [],
    source => source.replace('Object.freeze({ ownedIntent })', 'Object.freeze({ ownedIntent, retryBusy })'));
  const root = mkdtempSync(join(tmpdir(), 'TEST-ordinary-busy-'));
  const now = () => 1793102400000;
  const store = createSellerTransportStore({ path: join(root, 'transport.sqlite'), now });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const capacity = createPurchaseCapacity({ store, now, sessionState: sellerStoreInternals(store).sessionState });
  const noop = () => null;
  const api = createContextAdmissionTransaction({ store, capacity, policy: { reserve: noop, release: noop },
    effectEvidence: noop, inspectContextOutcome: noop, completeWire: noop, now, ready: noop, stopped: noop, deadlines: { policyMs: 100 } });
  const { retryBusy } = admissionTransactionInternals(api);
  let writes = 0;
  const retry = purchaseProfile => retryBusy({ purchaseProfile, accepted: { firstAdmission: { challengeExpiresAt: now() + 1000 } } },
    () => ++writes, Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }));
  await assert.rejects(retry(PUBLIC_PROFILE), { code: 'SQLITE_BUSY' });
  assert.equal(writes, 0);
  assert.equal(await retry(FIXTURE_PROFILE), 1);
});
