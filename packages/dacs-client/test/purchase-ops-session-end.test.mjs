import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PURCHASE_STATE_SCHEMA, createPurchaseOperations, createSqlitePurchaseStore } from '../src/index.mjs';
import { T0 } from './helpers/wire-client-fixture.mjs';

const ACCOUNT = 'TEST-buyer';
const now = () => T0;
let created = 0;

function purchaseStore(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(ACCOUNT, 'TEST', ACCOUNT, new Date(T0).toISOString());
  const store = createSqlitePurchaseStore();
  return { ops: createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now }) };
}
const createPurchase = (ops, status = 'settled_verified') => ops.createIdempotent({ accountId: ACCOUNT, kind: 'purchase', idempotencyKey: `TEST-key-${++created}`,
  request: { created }, status, terms: {}, termsHash: 'TEST-terms', expiresAt: new Date(T0 + 1_800_000).toISOString(),
  state: { protocol: { stage: 'payment-verified', sessionDelegation: { payload: { expiresAt: T0 + 1_800_000 } } } } }).operation;
const deliver = (ops, operation) => ops.transition(operation.id, 'settled_verified', 'settled_verified', { state: { protocol: { ...operation.state.protocol, stage: 'delivered' } } });

test('the purchase store notifies once when a same-status save ends the seller session, not again while it stays ended, not for a same-status save that does not end it, and still for a status change', async (t) => {
  const { ops } = purchaseStore(t), seen = [];
  ops.onTransition((changed) => seen.push([changed.id, changed.status, changed.state.protocol.sellerSessionFinalAt]));
  const paid = createPurchase(ops), other = createPurchase(ops);
  assert.equal(deliver(ops, paid).state.protocol.sellerSessionFinalAt, T0);
  ops.transition(paid.id, 'settled_verified', 'settled_verified', { state: { note: 'TEST-after-end' } });
  ops.transition(other.id, 'settled_verified', 'settled_verified', { state: { note: 'TEST-no-end' } });
  await null;
  assert.deepEqual(seen, [[paid.id, 'settled_verified', T0]]);
  ops.transition(other.id, 'settled_verified', 'payment_uncertain');
  await null;
  assert.deepEqual(seen, [[paid.id, 'settled_verified', T0], [other.id, 'payment_uncertain', undefined]]);
});
