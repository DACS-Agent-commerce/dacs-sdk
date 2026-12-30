import { savePaymentApproval } from './helpers/payment-approval.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyWalletChecks, NO_PAYMENT_REQUEST } from './helpers/unpaid-world.mjs';
import { createPurchaseService } from '../src/purchases.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const WALL = Date.parse('2030-01-01T00:00:00.000Z');
const LIFETIME = '2040-01-01T00:00:00.000Z';
const WALLET = '0x' + 'a'.repeat(64), HASH = '1'.repeat(64);
const METHODS = ['portalOperation', 'portalEvidence', 'protocolRecheck'];
const tokenHash = token => createHash('sha256').update(`dacs-handoff-hash:${token}`).digest('hex');
const denial = { code: 'not_found', message: 'unknown or invalid approval link' };

// Provision only with valid clocks; the service clock is independently mutable.
function fixture(t, { path = ':memory:' } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: WALL });
  const db = openDatabase(path), store = createSqlitePurchaseStore();
  t.after(() => db.close());
  let businessClock = WALL, lookup = null, refusal = null;
  const calls = { lookup: 0, coordinates: 0, readback: 0 };
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => WALL });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(WALL).toISOString());
  const terms = { buyer: { wallet: WALLET }, seller: { claim: 'TEST-seller', payee: WALLET },
    price: { amount: '2.5', amountOs: '2500000000' }, network: 'testnet', rail: 'demos-native:DEM',
    listing: { listingId: 'TEST-listing', version: 1, contentHash: HASH },
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: HASH },
    protocol: { profile: 'TEST-profile' } };
  const makeOperation = key => {
    const operation = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: key,
      request: {}, status: 'broadcast_reported', terms, termsHash: HASH,
      expiresAt: new Date(WALL + 3600000).toISOString() }).operation;
    db.prepare('UPDATE operations SET handoff_expires_at=? WHERE id=?').run(LIFETIME, operation.id);
    return operation;
  };
  const op = makeOperation('TEST-first'), token = ops.handoffTokenFor(op.id);
  const coordinates = createCoordinateStore({ db, now: () => WALL });
  const getCoordinates = coordinates.get;
  coordinates.get = (...args) => { calls.coordinates++; return getCoordinates(...args); };
  // Deliberately permissive host: package authentication must stand alone.
  ops.getByHandoff = id => { calls.lookup++; return lookup ? lookup(id) : ops.get(op.accountId, id); };
  const closed = Object.assign(new Error('TEST-closed'), { code: 'buyer_access_closed' });
  const protocol = {
    assertBuyerAccess() { if (refusal) throw refusal; },
    async readIssued() { calls.readback++; return true; },
  };
  const service = () => createPurchaseService({ db, purchaseChecks: emptyWalletChecks(db, () => WALL), config: {}, ops, coordinates, protocol, store,
    now: () => typeof businessClock === 'function' ? businessClock() : businessClock,
    purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
  let purchases = service();
  const run = (method, id = op.id, supplied = token) => {
    refusal = method === 'protocolRecheck' ? closed : null;
    return method === 'protocolRecheck'
      ? purchases.protocolRecheck({ operationId: id, token: supplied })
      : purchases[method](id, supplied);
  };
  const snapshot = () => ({
    tables: db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]),
    changes: db.prepare('SELECT total_changes() n').get().n,
  });
  return { db, ops, op, token, coordinates, calls, run, snapshot, makeOperation,
    purchases: () => purchases, reopenService: () => { purchases = service(); },
    clock: value => { businessClock = value; }, host: value => { lookup = value; },
    buyerRefusal: value => { refusal = value; },
    patch: (column, value) => db.prepare(`UPDATE operations SET ${column}=? WHERE id=?`).run(value, op.id),
  };
}

async function positive(w, method) {
  const value = await w.run(method);
  assert.ok(value);
  if (method === 'protocolRecheck') assert.equal(value.verification.outcome, 'readback_only');
}

async function refused(w, method, id = w.op.id, token = w.token) {
  const before = { ...w.calls };
  await assert.rejects(async () => w.run(method, id, token), denial);
  assert.deepEqual(w.calls, before, 'denied before host lookup, coordinates or readback');
}

for (const status of ['awaiting_approval', 'agreement_pending']) {
  test(`${status}: repeated/reopened evidence and status project expiry without writes`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'dacs-portal-read-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'state.sqlite'), w = fixture(t, { path });
    await positive(w, 'portalEvidence');
    w.patch('status', status);
    w.patch('state', JSON.stringify({ protocol: { paymentRequest: NO_PAYMENT_REQUEST } }));
    w.patch('expires_at', new Date(WALL - 1000).toISOString());
    const before = w.snapshot(), events = w.ops.history(w.op.id);
    for (let repeat = 0; repeat < 2; repeat++) {
      assert.equal(w.purchases().portalEvidence(w.op.id, w.token).actionable, false);
      assert.equal(w.purchases().status(w.op.accountId, w.op.id).operation.status, 'expired');
      w.reopenService();
    }
    assert.deepEqual(w.snapshot(), before);
    assert.equal(w.ops.get(w.op.accountId, w.op.id).status, status);
    assert.deepEqual(w.ops.history(w.op.id), events);
    const reopened = new DatabaseSync(path);
    try {
      const restartedOps = createOperationStore({ db: reopened, handoffSecret: 'TEST-'.repeat(8), now: () => WALL });
      const restarted = createPurchaseService({ db: reopened, purchaseChecks: emptyWalletChecks(reopened, () => WALL), config: {}, ops: restartedOps,
        coordinates: createCoordinateStore({ db: reopened, now: () => WALL }), store: createSqlitePurchaseStore(),
        now: () => WALL, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
      for (let repeat = 0; repeat < 2; repeat++) {
        assert.equal(restarted.portalEvidence(w.op.id, w.token).actionable, false);
        assert.equal(restarted.status(w.op.accountId, w.op.id).operation.status, 'expired');
      }
      assert.equal(reopened.prepare('SELECT total_changes() n').get().n, 0);
      assert.equal(reopened.prepare('SELECT status FROM operations WHERE id=?').get(w.op.id).status, status);
      // A second running service must observe durable revocation too.
      w.patch('handoff_token_hash', tokenHash('TEST-rotated'));
      assert.throws(() => restarted.portalEvidence(w.op.id, w.token), denial);
      w.patch('handoff_token_hash', tokenHash(w.token));
    }
    finally { reopened.close(); }
    assert.equal(w.purchases().portalOperation(w.op.id, w.token).status, 'expired');
    assert.equal(w.ops.history(w.op.id).length, events.length + 1);
  });
}

for (const status of ['approved', 'payment_handoff', 'payment_uncertain', 'settled_verified', 'cancelled', 'expired']) {
  test(`${status}: evidence and status have no state or nonce effects`, async t => {
    const w = fixture(t);
    await positive(w, 'portalEvidence');
    w.patch('status', status);
    if (status === 'approved') savePaymentApproval(w.db, w.op, WALL);
    const before = w.snapshot();
    for (let repeat = 0; repeat < 2; repeat++) {
      assert.ok(w.purchases().portalEvidence(w.op.id, w.token));
      assert.equal(w.purchases().status(w.op.accountId, w.op.id).operation.status, status);
    }
    assert.deepEqual(w.snapshot(), before);
  });
}
