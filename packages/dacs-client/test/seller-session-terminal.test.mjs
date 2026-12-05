// The end of a purchase's seller session stops its keyless session key: the
// purchase store notifies the end, and the protocol service's listener stops
// the key of the guarded registry its effect boundary was registered for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sellerWorld, code, T0 } from './helpers/wire-client-fixture.mjs';
import { PURCHASE_STATE_SCHEMA, createProtocolPurchases, createPurchaseOperations, createSqlitePurchaseStore } from '../src/index.mjs';
import { createSourceDemoSellerTransport } from '../src/dacs/source-demo-seller-transport.mjs';
import { createSellerSessionKeysInternal } from '../src/dacs/seller-session-keys.mjs';
import { registerApprovalPort, registerBoundaryStop } from '../src/dacs/keyless-brands.mjs';

const ACCOUNT = 'TEST-buyer', DEADLINE = T0 + 30 * 60 * 1000, BYTES = Buffer.from('TEST-signed-bytes');
const now = () => T0;
const zeroed = (buffer) => buffer.every((byte) => byte === 0);

function purchaseStore(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(ACCOUNT, 'TEST', ACCOUNT, new Date(T0).toISOString());
  const store = createSqlitePurchaseStore();
  return { db, store, ops: createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now }) };
}
let created = 0;
// A purchase that retains a seller session delegation and has not delivered yet.
const createPurchase = (ops, status = 'settled_verified') => ops.createIdempotent({ accountId: ACCOUNT, kind: 'purchase', idempotencyKey: `TEST-key-${++created}`,
  request: { created }, status, terms: {}, termsHash: 'TEST-terms', expiresAt: new Date(DEADLINE).toISOString(),
  state: { protocol: { stage: 'payment-verified', sessionDelegation: { payload: { expiresAt: DEADLINE } } } } }).operation;
// Saves a delegation naming `claim` at the purchase's unchanged status and stage.
const delegate = (ops, operation, claim) => ops.transition(operation.id, operation.status, operation.status, { state: { protocol: { ...operation.state.protocol,
  sessionDelegation: { payload: { sessionPublicKey: claim.slice('did:demos:agent:'.length), notBefore: T0 - 1000, expiresAt: DEADLINE } } } } });
// The save the protocol service makes when a paid purchase delivers: same status, stage delivered.
const deliver = (ops, operation) => ops.transition(operation.id, 'settled_verified', 'settled_verified', { state: { protocol: { ...operation.state.protocol, stage: 'delivered' } } });

// A guarded registry with a started key for `operation`, whose approval port reads the purchase row and answers approval_terminal once its seller session ended.
function keylessKey(t, ops, operation) {
  const seeds = [], keys = createSellerSessionKeysInternal({ guarded: true, fillRandom: (buffer) => { randomFillSync(buffer); seeds.push(buffer); } });
  const scope = { purchaseId: operation.id, buyer: 'did:demos:agent:TEST-buyer', binding: { profile: 'TEST-profile' } };
  const approval = {
    readForStart: () => ({ ...scope, originalDeadline: DEADLINE, approvedAt: T0, terminal: false }),
    read: (id) => ops.get(ACCOUNT, id).state.protocol.sellerSessionFinalAt === undefined
      ? { current: true, ...scope, currentDeadline: DEADLINE, terminal: false, withdrawn: false } : { current: false, code: 'approval_terminal' },
  };
  registerApprovalPort(keys, approval);
  const { claim } = keys.start(operation.id, { approval, now });
  t.after(() => keys.stopAll());
  return { keys, claim, seed: seeds[0] };
}
// A boundary registered with the stop of `keys`, or an unregistered one without `keys`.
const boundaryFor = (keys) => {
  const boundary = { signerFor() {} };
  if (keys) registerBoundaryStop(boundary, keys.boundaryStop);
  return boundary;
};
// The protocol purchase service over `ops`, with a seller transport over `effectBoundary`.
async function protocolService(t, { db, store, ops }, effectBoundary, sessionSignerFor) {
  const w = await sellerWorld(t);
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-wire', sessionSignerFor, sessionPolicyFor: () => ({ expiresAt: DEADLINE }), endpointProofFor: () => null, effectBoundary });
  return createProtocolPurchases({ db, ops, store, admission: w.admission, now, coordinates: { unresolvedForSender: () => [] }, dacsProtocol: { sellerTransport },
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } });
}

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

test('the delivered save of a keyless purchase zeroes its session key in the next microtask through the registered boundary, and the old handle then refuses', async (t) => {
  const stored = purchaseStore(t), paid = createPurchase(stored.ops), { keys, claim, seed } = keylessKey(t, stored.ops, paid);
  await protocolService(t, stored, boundaryFor(keys), keys.signerFor);
  const delegated = delegate(stored.ops, paid, claim), handle = keys.signerFor(delegated);
  await handle.sign(BYTES);
  deliver(stored.ops, delegated);
  assert.equal(zeroed(seed), false);
  await null;
  assert.equal(zeroed(seed), true);
  await assert.rejects(handle.sign(BYTES), code('session_gone_reapprove'));
});

test('a sign attempted right after the delivered save returns, before any microtask runs, refuses approval_terminal and zeroes the key', async (t) => {
  const stored = purchaseStore(t), paid = createPurchase(stored.ops), { keys, claim, seed } = keylessKey(t, stored.ops, paid);
  await protocolService(t, stored, boundaryFor(keys), keys.signerFor);
  const delegated = delegate(stored.ops, paid, claim), handle = keys.signerFor(delegated);
  deliver(stored.ops, delegated);
  const attempt = handle.sign(BYTES);
  assert.equal(zeroed(seed), true);
  await assert.rejects(attempt, code('approval_terminal'));
});

test('the session-end listener leaves a key alone for an unregistered boundary, for a boundary of another registry, and for a save that does not end the session', async (t) => {
  const stored = purchaseStore(t), paid = createPurchase(stored.ops), a = keylessKey(t, stored.ops, paid), b = keylessKey(t, stored.ops, paid);
  await protocolService(t, stored, boundaryFor(null), a.keys.signerFor);
  await protocolService(t, stored, boundaryFor(b.keys), b.keys.signerFor);
  const noted = stored.ops.transition(paid.id, 'settled_verified', 'settled_verified', { state: { note: 'TEST-no-end' } });
  await null;
  assert.deepEqual([zeroed(a.seed), zeroed(b.seed)], [false, false]);
  deliver(stored.ops, noted);
  await null;
  assert.deepEqual([zeroed(a.seed), zeroed(b.seed)], [false, true]);
});

test('a status change that ends the seller session also stops the keyless key, and over a store without transition notification the signer checks still stop it', async (t) => {
  const stored = purchaseStore(t), pending = createPurchase(stored.ops, 'agreement_pending'), key = keylessKey(t, stored.ops, pending);
  await protocolService(t, stored, boundaryFor(key.keys), key.keys.signerFor);
  stored.ops.transition(pending.id, 'agreement_pending', 'expired');
  await null;
  assert.equal(zeroed(key.seed), true);
  const quietStore = purchaseStore(t), paid = createPurchase(quietStore.ops), quiet = keylessKey(t, quietStore.ops, paid);
  const silentOps = Object.fromEntries(Object.entries(quietStore.ops).filter(([name]) => name !== 'onTransition'));
  await protocolService(t, { ...quietStore, ops: silentOps }, boundaryFor(quiet.keys), quiet.keys.signerFor);
  const delivered = deliver(quietStore.ops, delegate(quietStore.ops, paid, quiet.claim));
  await null;
  assert.equal(zeroed(quiet.seed), false);
  assert.throws(() => quiet.keys.signerFor(delivered), code('approval_terminal'));
  assert.equal(zeroed(quiet.seed), true);
});
