// DACS_DEM_AMOUNT_ENCODING=dem-number stays available for reading, while signing paths refuse it with os_denomination_required.
import assert from 'node:assert/strict';

import test, { beforeEach } from 'node:test';

import { setPurchaseAdmission, T0 } from './helpers/wire-client-fixture.mjs';

beforeEach((t) => t.mock.method(Date, 'now', () => T0));

const { compositionWorld, ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');
const { createPurchaseService: createInternalPurchaseService } = await import('../src/purchases.mjs');

test('purchase signing paths refuse dem-number with os_denomination_required while readback stays available', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t);
  const service = createInternalPurchaseService({ now: () => NOW, paymentInclusionMarginMs: 180_000,
    db: world.db,
    ops: world.ops,
    coordinates: world.coordinates,
    store: world.store,
    chain: world.chain,
    protocol: world.protocol,
    accounts: { listWallets: () => [{ address: world.wallet.address }] },
    verifier: { verify: async () => assert.fail('dem-number refuses before listing verification') },
    challenges: {},
    config: { demAmountEncoding: 'dem-number', publicOrigin: 'https://portal.example.invalid' },
    purposes: { APPROVE_PURCHASE: 'TEST-approve' },
    feeCeilingOs: '50000000000',
  });

  // Preparing a payment handoff for signing refuses with os_denomination_required and leaves DB untouched.
  const approved = world.seed({ status: 'approved', key: 'TEST-dem-number-handoff', protocolTerms: world.nativeTerms, currentListing: true });
  const beforeHandoff = world.rows();
  await assert.rejects(
    service.prepareHandoff({ operationId: approved.operation.id, token: approved.token }),
    (err) => err?.code === 'os_denomination_required',
  );
  assert.equal(world.rows(), beforeHandoff);

  const handedOff = world.seed({ status: 'payment_handoff', key: 'TEST-dem-number-cancel', handoff: true, protocolTerms: world.nativeTerms });
  const saved = world.coordinates.get(handedOff.operation.id);
  // An already handed-off purchase stays readback-only without throwing os_denomination_required.
  const readback = await service.prepareHandoff({ operationId: handedOff.operation.id, token: handedOff.token });
  assert.equal(readback.payload, null);
  assert.equal(readback.refused, 'native_payment_already_issued');
  assert.deepEqual(world.coordinates.get(handedOff.operation.id), saved);

  // The wallet never claimed this payment, so the cancel ends it as in Phase 0. It offers no signing payload.
  const result = await service.cancel({ accountId: ACCOUNT_ID, operationId: handedOff.operation.id });
  assert.deepEqual([result.cancelled, result.payload, result.operation.status], [true, undefined, 'cancelled']);
  assert.deepEqual(world.coordinates.get(handedOff.operation.id), saved);
});
