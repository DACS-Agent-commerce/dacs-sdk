// The end of a purchase's seller session through the public keyless boundary factory: the factory registers its
// boundary, so the protocol service stops the purchase's key when the real delivered save ends the session, and the
// boundary itself refuses at once, before that notification runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { keylessWorld, PATHS } from './helpers/keyless-boundary-world.mjs';
import { code, T0 } from './helpers/wire-client-fixture.mjs';
const { PURCHASE_STATE_SCHEMA, createProtocolPurchases, createPurchaseOperations, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');

const ACCOUNT = 'TEST-buyer';
const now = () => T0;

// A purchase store with one paid purchase that has not delivered yet.
function paidPurchase(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(ACCOUNT, 'TEST', ACCOUNT, new Date(T0).toISOString());
  const store = createSqlitePurchaseStore(), ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now });
  const row = ops.createIdempotent({ accountId: ACCOUNT, kind: 'purchase', idempotencyKey: 'TEST-key', request: {}, status: 'settled_verified', terms: {}, termsHash: 'TEST-terms',
    expiresAt: new Date(T0 + 3_600_000).toISOString(), state: { protocol: { stage: 'payment-verified' } } }).operation;
  return { db, store, ops, row };
}
// The keyless world for the stored purchase: its delegation saved on the row, and an approval port that answers terminal once the row's seller session ended.
async function storedKeyless(t, stored) {
  const k = await keylessWorld(t, { purchaseId: stored.row.id });
  const delegated = stored.ops.transition(stored.row.id, 'settled_verified', 'settled_verified', { state: { protocol: { ...stored.row.state.protocol, sessionDelegation: k.delegation } } });
  k.read = (answer, id) => (stored.ops.get(ACCOUNT, id).state.protocol.sellerSessionFinalAt === undefined ? answer : { current: false, code: 'approval_terminal' });
  return { k, delegated };
}
// The protocol service over the purchase store, with a seller transport over `effectBoundary`.
const protocolService = ({ db, store, ops }, k, effectBoundary) => createProtocolPurchases({ db, ops, store, admission: k.w.admission, now, coordinates: { unresolvedForSender: () => [] },
  dacsProtocol: { sellerTransport: createSourceDemoSellerTransport({ authority: 'TEST-wire', sessionSignerFor: (operation) => k.signer(operation), sessionPolicyFor: () => ({ expiresAt: T0 + 60_000 }),
    endpointProofFor: () => k.w.endpointProof, effectBoundary }) }, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } });
// The save the protocol service makes when a paid purchase delivers: same status, stage delivered.
const deliver = (ops, row) => ops.transition(row.id, 'settled_verified', 'settled_verified', { state: { protocol: { ...row.state.protocol, stage: 'delivered' } } });

test('the factory registers its boundary so a delivered purchase stops its key', async (t) => {
  const stored = paidPurchase(t), { k, delegated } = await storedKeyless(t, stored);
  protocolService(stored, k, k.boundary);
  assert.equal(k.registry.state(delegated), 'live');
  const delivered = deliver(stored.ops, delegated);
  assert.equal(delivered.state.protocol.sellerSessionFinalAt, T0);
  await null;
  assert.equal(k.registry.state(delivered), 'gone');

  // A boundary made directly by the internal factory is not registered, so the same save leaves its key live.
  const plain = paidPurchase(t), unregistered = await storedKeyless(t, plain);
  protocolService(plain, unregistered.k, unregistered.k.w.requests.boundary);
  const saved = deliver(plain.ops, unregistered.delegated);
  await null;
  assert.equal(unregistered.k.registry.state(saved), 'live');
});

test('after the seller session ends the boundary refuses at once with no signature', async (t) => {
  const stored = paidPurchase(t), { k, delegated } = await storedKeyless(t, stored);
  protocolService(stored, k, k.boundary);
  const auth = k.wire({ operation: delegated }), signed = await k.request(PATHS.proposals, auth);
  await signed.transmitGuards.prepareTransmit();
  assert.equal(k.signatures, 1);
  const delivered = deliver(stored.ops, delegated);
  assert.throws(() => signed.transmitGuards.beforeTransmit(), code('approval_terminal'));
  assert.equal(k.registry.state(delivered), 'gone', 'the boundary stopped the key before the store notification ran');
  await assert.rejects(k.request(PATHS.proposals, auth), code('approval_terminal'));
  assert.deepEqual([k.signatures, k.bytes], [1, 0]);
});
