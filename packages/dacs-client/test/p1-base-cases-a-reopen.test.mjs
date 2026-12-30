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

function bindHandoff(t, w, tx) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const now = () => tx.content.timestamp;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now });
  const coordinates = createCoordinateStore({ db, now });
  createProtocolPurchases({ db, ops, coordinates, now, store: createSqlitePurchaseStore(), admission: w.bound,
    dacsProtocol: { walletAgreement: { sourceCapability: w.transport(), journal: w.journal(), bridgeFor: () => ({}) } } });
  const { to, amount, nonce } = tx.content;
  const terms = { network: 'testnet', buyer: { wallet: w.address }, seller: { payee: to }, price: { amountOs: amount } };
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now()).toISOString());
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'TEST-reopen',
    status: 'payment_handoff', terms, termsHash: contentHash(terms), expiresAt: new Date(now() + 600_000).toISOString() });
  coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: terms.network, from: w.address,
    nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs: amount, payload: { content: tx.content } });
  return () => ops.transition(operation.id, 'payment_handoff', 'cancelled');
}

test('P1.4 A withheld payment needs an open purchase at signature lease grant', async t => {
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
  const closeHandoff = bindHandoff(t, w, tx);
  // The bind takes the first fence. Close the purchase while the signature lease takes the second.
  let acquisitions = 0;
  w.fence.onAcquire = () => {
    if (++acquisitions === 2) closeHandoff();
  };
  const signRpc = t.mock.fn(() => assert.fail('the closed purchase reached RPC signing'));
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability, signRpc }), { code: 'outcome_unknown' });
  assert.equal(acquisitions, 2);
  assert.equal(signRpc.mock.callCount(), 0);
  assert.deepEqual(w.node.broadcasts, []);
});
