import test from 'node:test';
import assert from 'node:assert/strict';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { HASH } = await import('./helpers/passive-native-world.mjs');

// Exercise the public passive reader with a reported hash and no on-disk wallet.
for (const disagreement of ['missing', 'unreadable', 'changed nonce']) {
  test('a retained hash waits when the second body is ' + disagreement, async t => {
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const w = await compositionWorld(t, { shippedAdapters: true });
    const { operation } = w.seed({ key: 'TEST-retained', protocolTerms: w.nativeTerms,
      reportedTxHash: HASH, status: 'broadcast_reported' });
    const { id, terms: { buyer: { wallet: payer }, seller: { payee }, price: { amountOs } } } = operation;
    const body = { hash: HASH, status: 'confirmed', blockNumber: 7,
      content: { type: 'native', from: payer, from_ed25519_address: payer, to: payee, amount: amountOs, nonce: 7 } };
    const seen = { status: 'included', execution: 'executed', nonce: 7, txHash: HASH, payer, payee,
      amountOs, blockNumber: 7, sourceDisposition: 'included' };
    let signal, reads = 0, consistent = false;
    w.chain.observePassiveTransfer = async (hash, options) => {
      assert.equal(hash, HASH);
      signal = options.signal;
      return withTransaction({ ...seen }, structuredClone(body));
    };
    w.chain.getTransaction = async (hash, options) => {
      assert.equal(hash, HASH);
      assert.ok(signal && signal === options.signal);
      reads++;
      if (consistent) return structuredClone(body);
      if (disagreement === 'missing') return null;
      if (disagreement === 'unreadable') throw new Error('TEST-unavailable');
      return { ...body, content: { ...body.content, nonce: 8 } };
    };
    const ask = operationId => w.service.verifyDealPassive({ accountId: w.accountId, operationId, stage: 'payment' });
    const before = w.coordinates.get(id);
    assert.equal((await ask(id)).status, 'unavailable');
    assert.equal(reads, 1);
    consistent = true;
    const result = await ask(id);
    assert.equal(result.status, 'verified');
    assert.equal(result.evidence.txHash, HASH);
    assert.equal(reads, 2);
    assert.deepEqual(w.coordinates.get(id), before);
    // An ordinary reported transfer still uses its attached body alone.
    const otherHash = 'b'.repeat(64);
    const ordinary = w.seed({ key: 'TEST-ordinary', reportedTxHash: otherHash, status: 'broadcast_reported' }).operation;
    w.chain.observePassiveTransfer = async hash => withTransaction({ ...seen, txHash: hash }, { ...body, hash });
    assert.equal((await ask(ordinary.id)).status, 'verified');
    assert.equal(reads, 2);
    assert.equal(w.chain.broadcasts, 0);
  });
}
