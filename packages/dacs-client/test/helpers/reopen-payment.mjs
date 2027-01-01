import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { nativeWorld, PINS } from './native-effect-world.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { openDatabase, createOperationStore } from './composed-purchase-store.mjs';
import { createCoordinateStore } from '../../src/dacs/wallet-transactions.mjs';
import { nativeWalletLaneKey } from '../../src/wallet/devnet-native-transport.mjs';
import { bindPaymentLane } from '../../src/wallet/payment-proof-lane.mjs';
import { signedGasAndFeesOs } from '../../src/wallet/signed-write-fees.mjs';
import { createReopenGrants } from '../../src/wallet/withheld-reopen-grants.mjs';

export async function paymentWorld(t, read = (key, value) => value) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const lane = nativeWalletLaneKey(PINS, w.address), file = w.journal().path + '.payments';
  const grants = createReopenGrants(), extra = { reopenGrants: { consume: grants.consume } };
  let db, ops, coordinates;
  function bind(source) {
    db = openDatabase(file);
    const now = Date.now;
    ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now });
    coordinates = createCoordinateStore({ db, now });
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
      .run('local', 'local', 'local', new Date().toISOString());
    bindPaymentLane({}, source, db);
  }
  const journal = w.journal();
  bind(w.open({}, { ...extra, journal: { ...journal, async get(key) { return read(key, await journal.get(key)); } } }));
  t.after(() => db.close());
  async function restart() {
    db.close();
    bind(await w.restart({}, extra));
  }
  function saveHandoff(tx, { ordinary = false } = {}) {
    const { from, to, amount, nonce } = tx.content;
    const terms = { network: 'testnet', buyer: { wallet: from }, seller: { payee: to }, price: { amountOs: amount },
      ...(!ordinary && { protocol: { partyCheck: 'two-sided' } }) };
    const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'order-' + nonce,
      status: 'payment_handoff', terms, termsHash: contentHash(terms), expiresAt: new Date(Date.now() + 600000).toISOString() });
    coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from, nonceFence: nonce - 1,
      expectedNonce: nonce, target: to, amountOs: amount, payload: { content: tx.content } });
    return operation.id;
  }
  async function seed(nonce, { paired = true, ordinary = false, lease } = {}) {
    const tx = w.signedTransfer(nonce);
    const id = saveHandoff(tx, { ordinary });
    // A wallet lease of an ordinary purchase has its own random operation id.
    const operationId = lease ?? id;
    const debitOs = String(signedGasAndFeesOs(tx.content.transaction_fee));
    const pass = { operationId, lane, kind: 'native', paidWrite: true, debitOs, pinVersion: w.bound.binding.profile.pinVersion };
    const bytes = JSON.stringify(tx);
    await w.boundary.signPass(pass, async () => Buffer.from(bytes));
    const record = { ...pass, artifactHash: sha256Hex(bytes), passId: 'p1' };
    const intent = 'devnet/native-transfer/' + tx.hash;
    const row = { stage: 'failed', hash: tx.hash, nonce, signedTransaction: tx,
      networkBinding: await w.bind(), failure: { withheld: true } };
    if (paired) {
      await w.history.append({ ...record, state: 'dispatch-started' });
      await w.history.append({ ...record, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
      await w.plant(lane, row);
      await w.plant(intent, row);
    }
    const reopen = (signRpc = w.signRpc, source = w.transport()) => source.reopenWithheldBroadcast({
      capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc });
    return { intent, tx, row, record, reopen };
  }
  async function refused(order, code = 'outcome_unknown') {
    const signs = t.mock.fn(w.signRpc);
    const error = await order.reopen(signs).then(() => null, e => e);
    assert.equal(signs.mock.callCount(), 0, 'RPC signing calls');
    assert.equal(error?.code, code, error?.stack);
    assert.equal(w.node.confirms, 0);
    assert.deepEqual(w.node.broadcasts, []);
  }
  async function next(options) {
    const order = await seed(2, options);
    await order.reopen();
    assert.equal(w.node.broadcasts.length, 1);
    await assert.rejects(order.reopen(), { code: 'outcome_unknown' });
    assert.equal(w.node.broadcasts.length, 1);
  }
  return { w, lane, restart, seed, saveHandoff, grants, refused, next, extra, store: () => db };
}
