import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { contentHash } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';

async function setup(t) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const directory = mkdtempSync(join(tmpdir(), 'pay-lease-'));
  const path = join(directory, 'orders.sqlite');
  let db, ops, coordinates;
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const times = new Map(), reads = [];
  function open() {
    db = openDatabase(path);
    ops = createOperationStore({ db, handoffSecret: 'TEST'.repeat(10), now: Date.now });
    coordinates = createCoordinateStore({ db, now: Date.now });
    bindPaymentStore(w.journal(), db);
    registerPaymentClock(db, row => { reads.push(row.id); return times.get(row.id); });
  }
  open();
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date().toISOString());
  const seed = async (key, nonce, time, stamp) => {
    const { content } = w.signedTransfer(nonce);
    content.timestamp = stamp;
    const two = time !== null;
    const to = content.to, amountOs = String(content.amount);
    const terms = { network: 'testnet', buyer: { wallet: w.address }, seller: { payee: to }, price: { amountOs },
      protocol: two ? { partyCheck: 'two-sided' } : {} };
    const { operation: { id } } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: key,
      status: 'approved', terms, termsHash: contentHash(terms), expiresAt: new Date(Date.now() + 3600000).toISOString() });
    const { payloadHash } = coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: w.address,
      nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs, payload: { content } });
    ops.transition(id, 'approved', 'payment_handoff', { data: { expectedNonce: nonce, payloadHash, ...(two && { proofStart: 'one-node' }) } });
    times.set(id, time);
    const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(content) };
    return { id, ask: async () => w.transport().binding({ phase: 'signature', binding: await w.bind(), address: w.address, transfer }) };
  };
  return { w, seed, reads, times, db: () => db, async restart() { db.close(); await w.restart({}); open(); } };
}

test('the signature lease takes time only from its own saved handoff, even at a shared payer and nonce', async t => {
  const f = await setup(t);
  const old = await f.seed('timed', 1, 0, 100);
  const ordinary = await f.seed('ordinary', 1, null, 101);
  const timed = await f.seed('another', 2, 1234, 102);
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await f.restart();
    f.reads.length = 0;
    for (const payment of [ordinary, ordinary, timed]) {
      const lease = await payment.ask();
      if (payment === ordinary) assert.equal(Object.hasOwn(lease, 'signWithinMs'), false);
      else assert.equal(lease.signWithinMs, 1234);
      await f.w.release(lease.leaseId);
    }
    await assert.rejects(old.ask(), { code: 'pay_time_over' });
    assert.deepEqual(f.reads, [timed.id, old.id]);
  }
  const next = await f.seed('next', 3, 900000, 103);
  const lease = await next.ask();
  assert.equal(lease.signWithinMs, 30000);
  await f.w.release(lease.leaseId);
  assert.equal(f.w.fence.acquired, f.w.fence.released);
  assert.deepEqual(f.w.node.broadcasts, []);
});

test('damage to the saved party check never turns its own payment into an untimed lease', async t => {
  const f = await setup(t);
  const payment = await f.seed('timed', 1, 5000, 100);
  f.db().prepare("UPDATE operations SET terms = json_remove(terms, '$.protocol.partyCheck') WHERE id = ?").run(payment.id);
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await f.restart();
    await assert.rejects(payment.ask(), { code: 'pay_time_over' });
  }
  const ordinary = await f.seed('next', 2, null, 101);
  const lease = await ordinary.ask();
  assert.equal(Object.hasOwn(lease, 'signWithinMs'), false);
  await f.w.release(lease.leaseId);
  assert.deepEqual(f.reads, []);
  assert.equal(f.w.fence.acquired, f.w.fence.released);
});
