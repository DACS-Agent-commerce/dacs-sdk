import test from 'node:test';
import assert from 'node:assert/strict';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createAgreementCreateClaim } from '../src/dacs/agreement-create-claim.mjs';
import { DemosSr2BridgeError } from '../src/dacs/demos-sr2-wallet-bridge.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';

const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64) };
const scope = { ...pins, jobId: 'job', writer: 'buyer', logicalAddress: 'address', agreementHash: 'b'.repeat(64), envelopeHash: sha256Hex(canonicalize({})) };
const intent = { ...scope, receiptContentHash: scope.agreementHash, artifact: {} };
const request = { method: 'sendTransaction', params: [{ jobId: scope.jobId, transaction: { content: { nonce: 8 } } }] };
const identity = { planId: 'plan', nativeAddress: 'storage', nonce: 8, requestHash: sha256Hex(canonicalize(request.params[0])) };
const create = { ...identity, scope, request };
const claimed = 'protocol_wallet_anchor_claimed';

function purchase(t, { status = 'agreement_pending', expiresAt = '2099-01-01T00:00:00.000Z', walletAnchor = intent } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ops = createPurchaseOperations({ db, store: { transaction, isUniqueViolation }, handoffSecret: 'TEST-agreement-create-hook-0000000000', handoffTtlMs: 3600000 });
  db.exec(`INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account', 'TEST', 'buyer', 'now');
    CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT NOT NULL)`);
  const { operation } = ops.createIdempotent({ accountId: 'account', kind: 'purchase', idempotencyKey: scope.jobId, jobId: scope.jobId,
    request: {}, status, terms: {}, termsHash: scope.agreementHash, state: { protocol: { walletAnchor } }, expiresAt });
  const targets = (onAgreementCreateClaimed, checks) => createAgreementCreateClaim({ db, ops, transaction, now: Date.now, pins,
    isStopped: () => false, sameProgress: () => true, nextProgress: () => ({ revision: 1 }), onAgreementCreateClaimed, ...checks });
  const record = db.prepare('INSERT INTO requests VALUES (?, ?)');
  const write = ({ operationId, requestHash }) => { record.run(operationId, requestHash); };
  const read = () => ({ row: ops.get(operation.accountId, operation.id), events: ops.history(operation.id), requests: db.prepare('SELECT * FROM requests').all() });
  return { db, targets, operation, write, read };
}

test('the synchronous hook sees the saved claim and stores a separate request without changing the purchase or event format', async (t) => {
  const a = purchase(t), b = purchase(t), seen = [];
  // A nested BEGIN would itself fail the hook. The store arms its TEMP marker before BEGIN,
  // sets present inside the transaction and disarms it before COMMIT.
  const [{ name }] = a.db.prepare("SELECT name FROM temp.sqlite_master WHERE type='table' AND name LIKE 'dacs_purchase_%'").all();
  const active = () => Boolean(a.db.prepare(`SELECT 1 FROM temp."${name}" WHERE armed = 1 AND present = 1`).get());
  assert.equal(active(), false);
  const next = a.targets((input) => {
    const { row, events } = a.read();
    seen.push([active(), row.state.protocol.walletAnchorClaimed, events.at(-1).type, events.at(-1).data.requestHash, input]);
    a.write(input);
    queueMicrotask(() => seen.push(inTransaction(a.db)));
  }).claim(a.operation, create);
  const control = b.targets().claim(b.operation, create);
  assert.equal(active(), false);
  const expected = { operationId: a.operation.id, accountId: 'account', jobId: scope.jobId, ...identity, request };
  assert.deepEqual(seen, [[true, true, claimed, identity.requestHash, expected]]);
  assert.notEqual(seen[0][4].request.params[0].transaction, request.params[0].transaction);
  assert.throws(() => { seen[0][4].request.params[0].transaction.content.nonce = 9; }, TypeError);
  assert.deepEqual(next.state, control.state);
  assert.deepEqual(a.read().events.at(-1).data, b.read().events.at(-1).data);
  assert.deepEqual(b.read().events.at(-1).data, { ...identity, logicalAddress: scope.logicalAddress, agreementHash: scope.agreementHash });
  assert.deepEqual(b.read().requests, []);
  assert.equal(a.read().requests[0].hash, identity.requestHash);
  await Promise.resolve();
  assert.equal(seen[1], false);
});

const failure = new Error('TEST request unavailable');
for (const [label, refuse] of [
  ['a throw', () => { throw failure; }],
  ['a resolved Promise', () => Promise.resolve()],
  ['a rejected Promise', () => Promise.reject(failure)],
  ['a returned value', () => false],
]) {
  test(`${label} rolls back the claim and request together and permits a later claim`, (t) => {
    const { targets, operation, write, read } = purchase(t), before = read();
    let tries = 0;
    const api = targets((input) => { write(input); if (++tries === 1) return refuse(); });
    assert.throws(() => api.claim(operation, create), (error) => error instanceof DemosSr2BridgeError && error.code === 'create-not-claimed'
      && (label === 'a throw' ? error.cause === failure : error.cause instanceof TypeError));
    assert.deepEqual(read(), before);
    api.claim(operation, create);
    assert.deepEqual([tries, read().requests.length, read().events.at(-1).type], [2, 1, claimed]);
  });
}

test('a caught statement failure or an ended transaction refuses the claim with its cause', (t) => {
  const { db, targets, operation, write, read } = purchase(t), before = read();
  for (const fail of [
    () => write({ operationId: operation.id, requestHash: 'duplicate' }),
    () => db.prepare('INSERT INTO absent VALUES (?)'),
    () => db.exec("INSERT INTO requests VALUES ('second', NULL)"),
    () => db.exec("INSERT OR ROLLBACK INTO requests VALUES ('second', NULL)"),
    () => db.exec('COMMIT'),
    () => db.exec('ROLLBACK'),
  ]) {
    let caught;
    const api = targets((input) => { write(input); try { fail(); } catch (error) { caught = error; } });
    assert.throws(() => api.claim(operation, create), (error) => error instanceof DemosSr2BridgeError && error.code === 'create-not-claimed'
      && (caught ? error.cause === caught : error.cause?.code === 'purchase_store_transaction_ended'));
    assert.deepEqual(read(), before);
  }
  targets(write).claim(operation, create);
  assert.equal(read().requests.length, 1);
});

test('only an open matching first claim reaches the hook', (t) => {
  const seen = [], hook = ({ operationId }) => { seen.push(operationId); };
  for (const [row, checks, reason] of [
    [{}, { isStopped: () => true }, /stopped/],
    [{ status: 'cancelled' }, {}, /cancelled/],
    [{ expiresAt: '2020-01-01T00:00:00.000Z' }, {}, /window/],
    [{ withdrawn: true }, {}, /withdrawn/],
    [{}, { isSuspended: () => true }, /suspended/],
    [{}, { isTooLate: () => true }, /too little time/],
    [{}, { sameProgress: () => false }, /newer progress/],
    [{ walletAnchor: null }, {}, /saved intent/],
    [{ walletAnchor: { ...intent, writer: 'other' } }, {}, /saved intent/],
  ]) {
    const { db, operation, targets } = purchase(t, row);
    if (row.withdrawn) db.prepare("UPDATE operations SET withdrawn_at = 'now' WHERE id = ?").run(operation.id);
    assert.throws(() => targets(hook, checks).claim(operation, create), { code: 'create-not-claimed', message: reason });
  }
  assert.deepEqual(seen, []);
  const { operation, targets } = purchase(t);
  const saved = targets(hook).claim(operation, create);
  assert.throws(() => targets(hook).claim(saved, create), { code: 'create-not-claimed', message: /claimed before/ });
  assert.deepEqual(seen, [operation.id]);
});

test('a refusal before the hook keeps the intent outside hook cleanup', t => {
  const { operation, targets, read } = purchase(t), before = read();
  const api = targets(() => assert.fail('the hook requires an open purchase'), { isStopped: () => true });
  assert.throws(() => api.claim(operation, create), error => error.code === 'create-not-claimed' && !api.hookRefused(error));
  assert.deepEqual(read(), before);
});

test('the claim preserves each value thrown by the hook and rolls back its request', t => {
  const { operation, targets, write, read } = purchase(t), before = read();
  for (const cause of [undefined, null, 0, 'unavailable', { reason: 'busy' }]) {
    const api = targets(input => { write(input); throw cause; });
    assert.throws(() => api.claim(operation, create), error => api.hookRefused(error) && Object.hasOwn(error, 'cause') && error.cause === cause);
    assert.deepEqual(read(), before);
  }
});

test('a deferred foreign key checked at commit rolls back the request and claim', t => {
  const { db, targets, write, read, operation } = purchase(t), before = read();
  db.exec('CREATE TABLE pending (id TEXT REFERENCES requests(id) DEFERRABLE INITIALLY DEFERRED)');
  let finished = false;
  const api = targets(input => {
    write(input);
    db.prepare('INSERT INTO pending VALUES (?)').run('another');
    finished = true;
  });
  assert.throws(() => api.claim(operation, create), error => api.hookRefused(error) && /FOREIGN KEY/.test(error.cause.message));
  assert.equal(finished, true);
  assert.deepEqual([read(), db.prepare('SELECT * FROM pending').all()], [before, []]);
});

test('a statement failure on a second connection is local to that connection', t => {
  const a = purchase(t), b = purchase(t);
  const api = a.targets(input => {
    a.write(input);
    assert.throws(() => b.db.prepare('SELECT * FROM absent'), /no such table/);
  });
  api.claim(a.operation, create);
  assert.deepEqual([a.read().events.at(-1).type, a.read().requests.length, b.read().requests.length], [claimed, 1, 0]);
});

test('the claim retains a caught iterator step failure', t => {
  const { db, targets, operation, write, read } = purchase(t), before = read();
  let caught;
  const api = targets(input => {
    write(input);
    const iterator = db.prepare('SELECT 1 UNION ALL SELECT abs(-9223372036854775808)').iterate();
    try { iterator.next(); iterator.next(); } catch (error) { caught = error; }
    finally { iterator.return(); }
  });
  assert.throws(() => api.claim(operation, create), error => api.hookRefused(error) && caught instanceof Error && error.cause === caught);
  assert.deepEqual(read(), before);
});

test('the claim requires successful database registrations and changesets', t => {
  const { db, targets, operation, write, read } = purchase(t), before = read();
  const calls = [() => db.function('host', () => 1), () => db.applyChangeset(null)];
  if (db.aggregate) calls.push(() => db.aggregate('host', { start: 0, step: n => n + 1 }));
  if (db.createTagStore) {
    const tags = db.createTagStore();
    calls.push(() => tags.run`INSERT INTO absent VALUES (1)`);
  }
  for (const call of calls) {
    let caught;
    const api = targets(input => {
      write(input);
      try { call(); } catch (error) { caught = error; }
    });
    assert.throws(() => api.claim(operation, create), error => api.hookRefused(error) && caught instanceof Error && error.cause === caught);
    assert.deepEqual(read(), before);
  }
});
