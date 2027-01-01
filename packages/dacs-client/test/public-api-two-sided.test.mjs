// Public ESM boundary. Also runnable from an empty packed-package consumer.
import test from 'node:test';
import assert from 'node:assert/strict';

import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// The in-process cases run with purchase actions held, set through the test seam, whatever the shipped constant says. The two
// cases that install the packed archives run the shipped constant.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');

const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');

// The ceiling for one write and the purchase total and the chain fee reader both purchase factories require.
const FEE_CEILING = { feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };

const PASSIVE_PROTOCOL_METHODS = new Set(['assertBuyerAccess', 'supportsMode', 'readIssued', 'readIssuedPayment', 'observeReportedPayment', 'assertSellerReceiptReservation', 'readRetainedNativePaymentLane', 'readClaimedCreate']);
const PASSIVE_SERVICE_METHODS = new Set(['readApprovalPrompt', 'readSavedDelivery', 'status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead', 'verifyDealPassive']);
const refusesAsPromise = (member, name) => {
  const result = member({});
  assert.ok(result instanceof Promise, `${name} returns a Promise`);
  return assert.rejects(result, error => error.code === 'profile_not_admitted', name);
};

// The real public objects, with every host write counted. Nothing here is typed in as a member list.
async function heldPublicObjects() {
  const client = await import('@kynesyslabs/dacs-client');
  const { binding, currentLocal } = await bindFixture();
  const admission = { binding, currentLocal };
  const writes = { count: 0 };
  const db = openDatabase(':memory:', { twoSided: true });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => 1 });
  const counted = Object.fromEntries(Object.entries(ops).filter(([, value]) => typeof value === 'function')
    .map(([name, method]) => [name, (...args) => { writes.count++; return method(...args); }]));
  const coordinates = client.createCoordinateStore({ db });
  const store = client.createSqlitePurchaseStore();
  const protocol = client.createProtocolPurchases({ db, ops: counted, coordinates, store, admission, ...FEE_CEILING });
  const service = client.createPurchaseService({ db, ops: counted, coordinates, ...FEE_CEILING, config: {}, store, protocol, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, admission });
  const verifier = client.createListingVerifier({ directory: {}, chain: {}, admission });
  const rows = () => JSON.stringify(db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  return { service, protocol, verifier, writes, rows, close: () => db.close() };
}

// The wrapper names the functions it wraps; a passive member is the original, so it carries its own name.

test('every purchase-service member outside the passive list (status, portalOperation, portalEvidence, verifyDeal, planRunning, nativePaymentLaneRead, verifyDealPassive, readApprovalPrompt, readSavedDelivery) rejects profile_not_admitted with seller, signer, broadcast and row writes 0, and so does every active member of the Listing verifier, and every function member of the object the public createProtocolPurchases returns outside PASSIVE_PROTOCOL_METHODS (holdChainReadback, keepChainPointers and the native payment helpers such as cancelNativePayment included), with ops.transition and every other host write counter at 0', async (t) => {
  const { service, protocol, verifier, writes, rows, close } = await heldPublicObjects();
  t.after(close);
  const before = rows();
  const members = (object, passive) => Object.entries(object).filter(([name, member]) => typeof member === 'function' && !passive.has(name));
  const active = [...members(service, PASSIVE_SERVICE_METHODS), ...members(verifier, new Set()), ...members(protocol, PASSIVE_PROTOCOL_METHODS)];
  for (const name of ['holdChainReadback', 'cancelNativePayment']) assert.ok(active.some(([member]) => member === name), `${name} is an active member`);
  assert.ok(active.length > 30, 'the member lists come from the real objects');
  for (const [name, member] of active) await refusesAsPromise(member, name);
  assert.equal(writes.count, 0);
  assert.equal(rows(), before);
});
