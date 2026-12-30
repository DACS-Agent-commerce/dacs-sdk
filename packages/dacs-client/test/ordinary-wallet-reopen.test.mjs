import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';

import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { createProtocolPurchases } from '../src/dacs/protocol-purchases.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';

async function bindStore(t, w, tx, status) {
  const db = openDatabase(join(w.path, '..', 'purchases.sqlite'));
  t.after(() => db.close());
  const now = w.clock.now, { from, to, nonce, amount } = tx.content;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now });
  const coordinates = createCoordinateStore({ db, now });
  createProtocolPurchases({ db, ops, coordinates, now, store: createSqlitePurchaseStore(), admission: await bindFixture(),
    dacsProtocol: { walletAgreement: { sourceCapability: w.session.transport, journal: w.journal, bridgeFor: () => ({}) } } });
  if (status === 'empty' || db.prepare('SELECT id FROM operations').get()) return;
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(now()).toISOString());
  const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to }, price: { amountOs: String(amount) } };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'TEST-reopen',
    status, terms, termsHash: contentHash(terms), expiresAt: new Date(now() + 600_000).toISOString() });
  coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: terms.network, from,
    nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs: String(amount), payload: { content: tx.content } });
}

for (const status of ['unbound', 'empty', 'expired']) test('ordinary keystore buyer reopens retained bytes once with store ' + status, async t => {
  const file = keystoreDir(t).file();
  let stopped = false;
  const first = await keystoreWorld(t, file, {}, { journalWrap: journal => ({
    ...journal, async appendUnderLock(lane, key, record) {
      if (record.state === 'dispatch-started') {
        stopped = true;
        throw new Error('TEST stop before dispatch');
      }
      return journal.appendUnderLock(lane, key, record);
    },
  }) });
  const counts = await buildCountingSigns(t, first);
  const request = first.request();
  const { prepared, content } = await first.session.preparePaidWrite(request, { feeCeilingOs: '50000000000' });
  const paidApproval = await first.session.authorizePaidWrite(prepared, content);
  await inPlainPass(first, () => first.session.wallet.request(request, { paidApproval }));
  assert.ok(stopped);
  assert.equal(first.node.broadcasts.length, 0);
  assert.equal(counts.inSign, 1);
  const signed = (await first.records()).find(r => r.state === 'signed' && r.bytes);
  const tx = JSON.parse(Buffer.from(signed.bytes, 'base64'));
  const scope = { operationId: signed.operationId, lane: signed.lane, hash: tx.hash,
    operationClass: 'job-resume', currentAuthorization: () => true };
  await first.close();
  const restart = async () => {
    const w = await keystoreWorld(t, file, {}, { path: first.path });
    await w.build();
    if (status !== 'unbound') await bindStore(t, w, tx, status);
    const { register, reopen } = w.session.withheldReopen;
    const retry = () => inPlainPass(w, () => reopen({ capability: register(scope), signRpc: async text => (await counts.signHex(text)).slice(2) }));
    return { w, retry };
  };
  const { w, retry } = await restart();
  await retry();
  assert.deepEqual(w.node.broadcasts, [tx]);
  await assert.rejects(retry, { code: 'outcome_unknown' });
  assert.equal(w.node.broadcasts.length, 1);
  await w.close();
  const again = await restart();
  await assert.rejects(again.retry, { code: 'outcome_unknown' });
  assert.equal(again.w.node.broadcasts.length, 0);
  assert.equal(counts.inSign, 1);

  // The restarted scripted node can now show the accepted transaction.
  again.w.node.applied.set(tx.hash, tx);
  again.w.node.nonce = tx.content.nonce;
  const read = await again.w.session.transport.binding({ phase: 'readback', address: tx.content.from, hash: tx.hash });
  assert.equal(read.disposition, 'included');
  const next = again.w.request();
  next.params[0].content.nonce = tx.content.nonce + 1;
  const preview = await again.w.session.preparePaidWrite(next, { feeCeilingOs: '50000000000' });
  const permit = await again.w.session.authorizePaidWrite(preview.prepared, preview.content);
  const sent = await inPlainPass(again.w, () => again.w.session.wallet.request(next, { paidApproval: permit }));
  assert.equal(sent.success, true, sent.error?.code);
  assert.equal(again.w.node.broadcasts.length, 1);
  assert.equal(again.w.node.broadcasts[0].content.nonce, 2);
  assert.notEqual(again.w.node.broadcasts[0].hash, tx.hash);
});
