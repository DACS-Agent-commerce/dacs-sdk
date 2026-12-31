import assert from 'node:assert/strict';
import test from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { contentHash } from '@kynesyslabs/dacs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { createProtocolPurchases } from '../src/dacs/protocol-purchases.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { checkpoint } from './helpers/payment-proof-world.mjs';
import { handoff, partyCheck } from './helpers/two-sided-order.mjs';

// A two-sided order has its party check in the approved terms and the start of its payment proof in the handoff, as the service saves them.
function bindHandoff(t, w, tx, twoSided) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const now = () => tx.content.timestamp;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now });
  const coordinates = createCoordinateStore({ db, now });
  createProtocolPurchases({ db, ops, coordinates, now, store: createSqlitePurchaseStore(), admission: w.bound,
    dacsProtocol: { walletAgreement: { sourceCapability: w.transport(), journal: w.journal(), bridgeFor: () => ({}) } } });
  const { to, amount, nonce } = tx.content;
  const terms = { network: 'testnet', buyer: { wallet: w.address }, seller: { payee: to }, price: { amountOs: amount }, ...(twoSided && { protocol: partyCheck }) };
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now()).toISOString());
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'TEST-reopen',
    status: 'approved', terms, termsHash: contentHash(terms), expiresAt: new Date(now() + 600_000).toISOString() });
  const { payloadHash } = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: terms.network, from: w.address,
    nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs: amount, payload: { content: tx.content } });
  const data = { nonceFence: nonce - 1, expectedNonce: nonce, payloadHash };
  ops.transition(operation.id, 'approved', 'payment_handoff', twoSided ? handoff(ops.get('local', operation.id), { ...data, proofStart: checkpoint(0) }) : { data });
  return () => ops.transition(operation.id, 'payment_handoff', 'cancelled');
}

// A payment that the host's stop withheld, and its purchase. `reopen` asks for it again, and the purchase is closed meanwhile: the bind takes the
// first fence, and the close comes while the signature lease takes the second.
async function closedDuringReopen(t, twoSided) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const journal = w.faultyJournal((key, row) => {
    if (key.startsWith('devnet/native-transfer/') && row.stage === 'broadcast-started') w.stopped = true;
    return false;
  });
  w.open({}, { journal });
  const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), { code: 'writes_stopped' });

  const grants = createReopenGrants();
  await w.restart({}, { reopenGrants: { consume: grants.consume } });
  w.stopped = false;
  const { operationId, lane } = (await w.records(tx))[0];
  const capability = grants.register({ operationId, lane, hash: tx.hash });
  const closeHandoff = bindHandoff(t, w, tx, twoSided), seen = { acquisitions: 0, closed: null };
  w.fence.onAcquire = () => {
    if (++seen.acquisitions === 2) seen.closed = closeHandoff().status;
  };
  return { w, tx, seen, reopen: (signRpc) => w.transport().reopenWithheldBroadcast({ capability, signRpc }) };
}

test('P1.4 A withheld payment needs an open purchase at signature lease grant', async t => {
  const { w, seen, reopen } = await closedDuringReopen(t, true);
  const signRpc = t.mock.fn(() => assert.fail('the closed purchase reached RPC signing'));
  await assert.rejects(reopen(signRpc), { code: 'outcome_unknown' });
  assert.deepEqual(seen, { acquisitions: 2, closed: 'cancelled' });
  assert.equal(signRpc.mock.callCount(), 0);
  assert.deepEqual(w.node.broadcasts, []);
});

// Phase 0's reopen never reads the purchase: its grant and the journal's proof that nothing was sent decide.
test('P1.4 An ordinary withheld payment is reopened as in phase 0: once, also when its purchase was closed at the lease grant', async t => {
  const { w, tx, seen, reopen } = await closedDuringReopen(t, false);
  const signRpc = t.mock.fn(w.signRpc);
  await reopen(signRpc);
  assert.equal(seen.closed, 'cancelled');
  assert.equal(signRpc.mock.callCount(), 2);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  await assert.rejects(reopen(signRpc));
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});
