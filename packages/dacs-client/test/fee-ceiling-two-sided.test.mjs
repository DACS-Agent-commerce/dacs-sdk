// The host's fee ceiling for a purchase and each write on the two purchase factories: the construction check, and the check made at each paid
// write (the payment handoff, the cancel release and the buyer's Agreement CREATE) before anything is saved,
// moved, offered to the wallet or sent to the seller. The hold is lifted through the test resolve hook.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { setPurchaseAdmission, T0 } from './helpers/wire-client-fixture.mjs';

beforeEach((t) => t.mock.method(Date, 'now', () => T0));

const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');

// The composed price is 2.5 DEM, the cancel release is 1 DEM and the chain double's fee is 1 OS. A tiny ceiling is below both amounts, so a
// write that passes it shows the check ignores the amount; the fee decides alone.
const TINY_CEILING_OS = '2';

// Construction inputs whose every read is counted, so a refusal can show it touched no store and read no fee.

async function admittedWorld(t, options) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  return compositionWorld(t, options);
}

// An Agreement purchase its seller has committed to, and its database rows as text. The price is 9 DEM, above the 8 DEM ceiling.
// The signed CREATE cost 4 DEM, so the ceiling leaves the payment a limit of 4 DEM.

// A world whose chain double reports `fee` for every transaction.
async function worldWithFee(t, fee, options) {
  const world = await admittedWorld(t, options);
  world.chain.getTransactionFees = async () => fee;
  return world;
}

// A world whose fee reads go through the shipped public reader to a node that answers `node.fees`.

// The buyer's delegated Agreement submission through the real protocol factory; the seller proposal is the first command the
// exchange sends.

// The seller commands the purchase saved before sending them.

// The retained intent `anchorAgreement` expects for this purchase's Agreement.

// Submits a purchase that already keeps a CREATE intent; the exchange reaches the anchor step, as the real coordinator does once
// the seller has the proposal. Returns the anchor step's answer and the events written after the intent was seeded.

// A wallet bridge that records its calls; `resume` answers with `resumeAnswer`, which may throw.

test('a cancel above the fee ceiling leaves an issued payment held without a release transfer', async (t) => {
  const world = await worldWithFee(t, 3n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = await world.issuedPayment('TEST-cancel');
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
});

test('a cancel at the per-write limit and one OS over both keep the original transfer', async (t) => {
  const world = await worldWithFee(t, 18_000_000_000n);
  const purchase = await world.issuedPayment('TEST-release');
  const request = { accountId: ACCOUNT_ID, operationId: purchase.operation.id };
  const saved = world.coordinates.get(request.operationId);
  for (const fee of [18_000_000_001n, 18_000_000_000n]) {
    world.chain.getTransactionFees = async () => fee;
    const result = await world.service.cancel(request);
    assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
    assert.deepEqual(world.coordinates.get(request.operationId), saved);
  }
});

test('a cancel at a small fee ceiling offers no other transfer', async (t) => {
  const world = await worldWithFee(t, 2n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = await world.issuedPayment('TEST-cancel-allowed');
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
});

test('an ordinary unclaimed handoff cancels without a release even above the fee ceiling', async t => {
  const world = await worldWithFee(t, 3n, { feeCeilingOs: TINY_CEILING_OS });
  const { operation } = world.seed({ status: 'payment_handoff', key: 'TEST-ordinary', handoff: true, protocolTerms: world.nativeTerms });
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: operation.id });
  assert.deepEqual([result.cancelled, result.release, result.operation.status], [true, undefined, 'cancelled']);
});
