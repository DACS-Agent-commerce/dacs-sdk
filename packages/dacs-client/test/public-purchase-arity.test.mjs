import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createCoordinateStore, createLocalPurchaseAccount, createProtocolPurchases,
  createPurchaseOperations, createPurchaseService, createSqlitePurchaseStore,
} from '@kynesyslabs/dacs-client';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';

test('public purchase readers keep their Phase 0 arity across repeat reads, restart and the next purchase', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-arity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { binding, currentLocal } = await bindFixture();
  const wallet = '0x' + 'a'.repeat(64);

  function open() {
    const db = openDatabase(join(dir, 'orders.sqlite'));
    t.after(() => { if (db.isOpen) db.close(); });
    const store = createSqlitePurchaseStore();
    const { accountId } = createLocalPurchaseAccount({ db, store, wallet });
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86400000 });
    const options = { db, store, ops, coordinates: createCoordinateStore({ db }), passiveOnly: true, admission: { binding, currentLocal } };
    const protocol = createProtocolPurchases(options);
    const service = createPurchaseService({ ...options, protocol, config: {}, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });

    // Both factories project results, so comparing with their internal objects can compare two zeroes.
    const expected = {
      portalOperation: 2, portalEvidence: 2, status: 3, verifyDeal: 1, planRunning: 1, nativePaymentLaneRead: 1, verifyDealPassive: 1,
      assertBuyerAccess: 1, supportsMode: 1, readIssued: 1, readIssuedPayment: 2, observeReportedPayment: 1,
      assertSellerReceiptReservation: 2, readRetainedNativePaymentLane: 2, readClaimedCreate: 1,
    };
    const readers = { ...service, ...protocol };
    for (const [name, arity] of Object.entries(expected)) assert.equal(readers[name].length, arity, name);

    const create = idempotencyKey => ops.createIdempotent({
      accountId, kind: 'purchase', idempotencyKey, request: {}, status: 'awaiting_approval',
      terms: { buyer: { wallet } }, termsHash: 'f'.repeat(64), expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const read = ({ operation, handoffToken }) => service.portalOperation(operation.id, handoffToken);
    return { db, create, read };
  }

  const first = open(), order = first.create('first');
  const view = first.read(order);
  assert.equal(view.id, order.operation.id);
  assert.deepEqual(first.read(order), view);
  first.db.close();

  const reopened = open(), next = reopened.create('next');
  assert.deepEqual(reopened.read(order), view);
  assert.notEqual(next.operation.id, view.id);
  assert.equal(reopened.read(next).id, next.operation.id);
  assert.throws(() => reopened.read({ ...next, handoffToken: order.handoffToken }), { code: 'not_found' });
});
