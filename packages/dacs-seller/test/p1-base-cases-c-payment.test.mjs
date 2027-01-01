import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { sellerPayment } from '../src/dacs/seller-payment-continuation.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { privateDirectory } from './helpers/kit-guard-world-target.mjs';
import { BUYER, JOB, PAYMENTS, PAYMENT_TX, PIN, SELLER, T0 } from './helpers/reservation-accounting-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

// P1.8 — A seller-owned retry must carry the charged transaction through the closed-job check.
test('a bound pending payment on a closed job reaches the continuation readiness check', async t => {
  const directory = privateDirectory(t);
  const journal = { directory: join(directory, 'wire-journal') };
  for (const dir of [join(directory, 'transport'), journal.directory]) mkdirSync(dir, { mode: 0o700 });
  const body = { payerPayingKey: BUYER.claim, txHash: PAYMENT_TX };
  const payload = {
    version: '1', kind: 'request', method: 'POST', path: PAYMENTS, buyer: BUYER.claim, seller: SELLER.claim,
    listingPin: PIN, jobId: JOB, agreementHash: sha256Hex('agreement'), bodyHash: sha256Hex(canonicalize(body)),
    nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX', expiresAt: T0 + 30_000, profile: FIXTURE_PROFILE,
  };
  const lock = await acquireSellerStateLock(directory);
  let store, pending = null;
  try {
    store = createSellerTransportStore({
      path: join(directory, 'transport', 'transport.sqlite'), now: () => T0,
      wireOperationView: target => target.jobId === JOB && target.path === PAYMENTS ? pending : null,
    });
    store.bind({ seller: payload.seller, listingPin: PIN });
    const { db } = sellerStoreInternals(store);
    const accounting = store.reservationAccounting;
    const reserve = callback => accounting.reserveAccounted({
      payload, route: PAYMENTS, operationId: wireOperationId(payload), paymentTx: PAYMENT_TX,
      keepProfile: FIXTURE_PROFILE, checked: { body, reserve: callback },
    });

    const stop = new Error('test stop after charge');
    await assert.rejects(reserve(() => { throw stop; }), error => error === stop);
    assert.equal(accounting.reservedRequest(payload), true);
    assert.equal(db.prepare('UPDATE kit_job_owners SET closed = 1 WHERE job = ?').run(JOB).changes, 1);
    pending = { state: 'pending', binding: wireOperationBinding(payload) };
    // Stop at readiness, after the continuation matched the existing charge and before any wire work.
    const ready = t.mock.fn(() => false);
    sellerPayment.prepare(payload, { store, journal }, pending, { ofJob: () => [] }, ready);
    await assert.rejects(reserve(assert.fail), { code: 'seller_effect_pending', status: 503 });
    assert.equal(ready.mock.callCount(), 1);
  } finally {
    store?.close();
    lock.release();
  }
});
