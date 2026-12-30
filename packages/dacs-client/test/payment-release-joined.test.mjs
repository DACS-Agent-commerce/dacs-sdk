import assert from 'node:assert/strict';
import test from 'node:test';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { checkpoint, world, wallet, payee } = await import('./helpers/payment-proof-world.mjs');
const { paymentDirectory } = await import('./helpers/settlement-readback.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs/canonical');
const { bindBuyerPayments } = await import('../src/dacs/wallet-release-reader.mjs');

const { createPurchaseService } = await import('../src/purchases.mjs');
const { bindPaymentLane, registerPaymentLane, sharePaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
const txHash = 'a'.repeat(64), proof = 'payment_in_signed_block';
const content = { from: wallet, to: payee, amount: '100', nonce: 6, type: 'native' };
const tx = { hash: txHash, blockNumber: 103, status: 'confirmed', content };
const block = { number: 103, hash: 'c'.repeat(64), status: 'confirmed', content: { ordered_transactions: [txHash] } };

// Use the Agreement transport's own read-only RPC and lane binding. The fixture
// chain with its separately injected payment reader must not supply the proof.
function open(t, path, active) {
  const w = world(t, path), calls = [];
  const source = { async readRpc(route, body, { signal }) {
    signal.throwIfAborted();
    assert.equal(route, '/');
    assert.equal(body.method, 'nodeCall');
    const [{ message, data }] = body.params;
    calls.push(message);
    if (message === 'getTxByHash') {
      assert.deepEqual(data, { hash: txHash });
      return { result: 200, response: w.tx };
    }
    assert.equal(message, 'getBlockByNumber');
    assert.deepEqual(data, { blockNumber: 103 });
    return { result: 200, response: w.block };
  } };
  registerPaymentLane(source, {
    journal: { get: key => JSON.parse(w.journal.prepare('SELECT value FROM rows WHERE name=?').get(key).value) },
    lane: address => 'lane/' + address, intent: hash => 'intent/' + hash,
    laneLock: (_, work) => work(),
    retain: (key, row) => w.journal.prepare('UPDATE rows SET value=?, saves=saves+1 WHERE name=?').run(JSON.stringify(row), key),
  });
  const internal = {};
  bindPaymentLane(internal, source, w.db);
  sharePaymentLane(w.protocol, internal);
  if (!active) delete w.protocol.vetStep;
  w.checks.finalResultFrom = 'not-active';
  // As in the host: only a proof made by its own check, for the block the node named, frees the payment.
  const node = async (message, data, signal) => (await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal })).response;
  const service = w.service(options => {
    const chain = { ...options.chain }, pins = { chainIdentity: chain.pinnedIdentity, network: 'testnet' };
    return createPurchaseService({ ...options, chain, purchaseChecks: bindBuyerPayments(chain, options.purchaseChecks, node, 'account', pins) });
  });
  const seed = options => {
    const id = w.seed(options), { height, hash } = checkpoint(100), genesisHash = w.get(id).terms.domain.chainIdentity;
    const digest = sha256Hex(JSON.stringify(['dacs-saved-start-v1', genesisHash, height, hash, []]));
    w.db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='payment_handoff'")
      .run(JSON.stringify({ proofStart: { genesisHash, height, hash, refreshBlocks: [], digest } }), id);
    return id;
  };
  return Object.assign(w, { calls, tx, block, service, startPaid: seed });
}

for (const active of [true, false]) {
  test('the Agreement reader releases only the matching signed payment with vetting ' + (active ? 'present' : 'absent'), async t => {
    const path = paymentDirectory(t), w = open(t, path, active), id = w.startPaid({ txHash, hint: 103 });
    const good = w.state.prove;
    w.state.prove = () => ({ state: 'not-checked', reason: 'insufficient-quorum' });
    const check = () => w.service.protocolRecheck(w.args(id));
    await check();
    assert.deepEqual(w.calls, ['getTxByHash', 'getBlockByNumber']);
    assert.equal(w.stats.proofs.length, 1);
    assert.equal(w.writes(), 1);
    assert.equal(w.held(), true);
    assert.equal(w.event(id, proof).length, 0);
    await assert.rejects(w.service.prepare(w.prepare('next')), { code: 'unresolved_payment' });
    w.state.prove = good;
    for (const change of [{ status: 'failed' }, { hash: 'b'.repeat(64) },
      ...[{ amount: '101' }, { to: wallet }, { from: payee }, { nonce: 7 }].map(patch => ({ content: { ...content, ...patch } }))]) {
      w.tx = { ...tx, ...change };
      await check();
      assert.equal(w.event(id, proof).length, 0);
    }
    w.tx = tx;
    for (const answer of [null, { ...block, hash: 'd'.repeat(64) }, { ...block, status: 'pending' }, { ...block, content: { ordered_transactions: [] } }]) {
      w.block = answer;
      await check();
      assert.equal(w.writes(), 1);
    }
    const restored = open(t, path, active);
    await restored.service.protocolRecheck(restored.args(id));
    assert.equal(restored.event(id, proof).length, 1);
    assert.equal(restored.writes(), 2);
    assert.equal(restored.held(), false);
    await restored.service.protocolRecheck(restored.args(id));
    assert.equal(restored.calls.length, 2);
    assert.equal(restored.writes(), 2);
    assert.equal(restored.stats.nonce, 0);
    assert.equal((await restored.service.prepare(restored.prepare('next'))).created, true);
    assert.equal(restored.stats.nonce, 1); // The next order reads its own anchor fence.
  });
}
