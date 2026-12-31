import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { contentHash } from '@kynesyslabs/dacs';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { nativeWorld, PINS } from './helpers/native-effect-world.mjs';
import { createWorld } from './helpers/native-create-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { checkpoint } from './helpers/payment-proof-world.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { bindPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { signedGasAndFeesOs } from '../src/wallet/signed-write-fees.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');

// Both orders have retained bytes and a withheld dispatch, before either has issued a broadcast.
async function seed(w, db, lane, twoSided = true, nonces = [1, 2]) {
  const now = Date.now();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => now });
  const coordinates = createCoordinateStore({ db, now: () => now });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now).toISOString());
  const orders = [];
  for (const nonce of nonces) {
    const tx = w.signedTransfer(nonce);
    const { from, to, amount } = tx.content;
    const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to }, price: { amountOs: String(amount) },
      ...(twoSided && { protocol: { partyCheck: 'two-sided' } }) };
    const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'order-' + nonce,
      status: 'approved', terms, termsHash: contentHash(terms), expiresAt: new Date(now + 3600000).toISOString() });
    savePaymentApproval(db, operation, now);
    const operationId = operation.id;
    const { payloadHash } = coordinates.save({ operationId, kind: 'dem-transfer', network: 'testnet', from, nonceFence: nonce - 1,
      expectedNonce: nonce, target: to, amountOs: String(amount), payload: { content: tx.content } });
    ops.transition(operationId, 'approved', 'payment_handoff', twoSided ? { data: {
      expectedNonce: nonce, nonceFence: nonce - 1, payloadHash, proofStart: checkpoint(100) } } : undefined);

    const debitOs = String(signedGasAndFeesOs(tx.content.transaction_fee));
    const pass = { operationId, lane, kind: 'native', paidWrite: true, debitOs, pinVersion: PINS.pinVersion };
    const bytes = JSON.stringify(tx);
    await w.boundary.signPass(pass, async () => Buffer.from(bytes));
    const record = { ...pass, artifactHash: sha(bytes), passId: 'p1' };
    await w.history.append({ ...record, state: 'dispatch-started' });
    await w.history.append({ ...record, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
    const row = { stage: 'failed', hash: tx.hash, nonce, signedTransaction: tx, networkBinding: await w.bind(), failure: { withheld: true } };
    if (twoSided) {
      await w.plant(lane, row);
      await w.plant('devnet/native-transfer/' + tx.hash, row);
    }
    orders.push({ operationId, lane, hash: tx.hash });
  }
  return orders;
}

// An independent connection fence and journal handle force contention at the wallet lane itself.
async function contend({ path, dbPath, order, twoSided = true }) {
  const base = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 0 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const grants = createReopenGrants();
  const attempts = [];
  let entered = 0, signs = 0;
  const count = lock => (key, work) => {
    if (key !== order.lane) return base[lock](key, work);
    attempts.push(key);
    return base[lock](key, owner => { entered++; return work(owner); });
  };
  const journal = { ...base, withWalletLock: count('withWalletLock'), withOwnedOrAcquiredLane: count('withOwnedOrAcquiredLane') };
  const { capability, sent } = createWorld({ journal, pins: PINS, reopenGrants: { consume: grants.consume } });
  try {
    bindPaymentLane({}, capability, db);
    await assert.rejects(capability.reopenWithheldBroadcast({ capability: grants.register(order),
      signRpc: () => { signs++; throw Object.assign(new Error('contender asked to sign'), { code: 'asked-to-sign' }); } }),
    { code: twoSided ? 'journal-busy' : 'asked-to-sign' });
    assert.deepEqual(attempts, twoSided ? [order.lane] : []);
    assert.equal(entered, 0);
    assert.equal(signs, twoSided ? 0 : 1);
    assert.deepEqual(sent, { confirms: [], broadcasts: [] });
  } finally { await capability.close(); db.close(); base.close(); }
}

if (process.argv[2] === '--contend') {
  await contend(JSON.parse(process.argv[3]));
} else for (const otherProcess of [false, true]) {
  test('only one reopen of a two-sided order can enter the wallet grant ' + (otherProcess ? 'across processes' : 'in one process'), async t => {
    const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
    const base = w.journal(), lane = nativeWalletLaneKey(PINS, w.address);
    const dbPath = base.path + '.purchases';
    const db = openDatabase(dbPath, { twoSided: true });
    t.after(() => db.close());
    const grants = createReopenGrants();
    const unavailable = new Error('test stopped the holder at its locked lane read');
    let locked = false, entered = 0, signs = 0;
    const journal = { ...base,
      withOwnedOrAcquiredLane: (key, work) => base.withOwnedOrAcquiredLane(key, async owner => {
        if (key !== lane) return work(owner);
        entered++;
        locked = true;
        try { return await work(owner); } finally { locked = false; }
      }),
      async get(key) {
        if (!locked || key !== lane) return base.get(key);
        const request = { path: base.path, dbPath, order: first };
        if (otherProcess) await promisify(execFile)(process.execPath, [import.meta.filename, '--contend', JSON.stringify(request)]);
        else await contend(request);
        // No proof from this read. Even the lock holder must stop before RPC authentication.
        throw unavailable;
      }
    };
    const transport = w.open({}, { journal, reopenGrants: { consume: grants.consume } });
    bindPaymentLane({}, transport, db);
    const [first] = await seed(w, db, lane, true, [1]);
    await assert.rejects(transport.reopenWithheldBroadcast({ capability: grants.register(first),
      signRpc: () => { signs++; assert.fail('holder asked to sign'); } }), unavailable);
    assert.equal(entered, 1);
    assert.equal(signs, 0);
    assert.equal(w.node.confirms, 0);
    assert.deepEqual(w.node.broadcasts, []);
    assert.equal(w.fence.released, w.fence.acquired);
    assert.deepEqual(base.inspectLocks(), []);
  });
}

if (process.argv[2] !== '--contend') test('an ordinary reopen is granted without the wallet lane lock, as in Phase 0', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const base = w.journal(), lane = nativeWalletLaneKey(PINS, w.address);
  const dbPath = base.path + '.purchases';
  const db = openDatabase(dbPath);
  t.after(() => db.close());
  w.open({}, { journal: base });
  const [order] = await seed(w, db, lane, false, [1]);
  await base.withWalletLock(lane, () => contend({ path: base.path, dbPath, order, twoSided: false }));
});
