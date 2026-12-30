// A purchase waits for the payment that was signed and sent for it. The purchase service, its stores, the approval, the handoff, the wallet
// journal and the sending transport are the real ones; the node, the seller and the clock are stand-ins, and nothing leaves this machine.
import { BOUND_PIN_VERSION, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world.mjs');

const BEFORE = 1, NUMBER = 2, REFERENCE = 100;

// A purchase whose payment, at NUMBER, was signed and sent once and is in no block yet.
async function sentPayment(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const p = await w.issue('TEST-purchase', { createNonce: BEFORE }), { address, signHex } = w.wallet;
  const payment = await signPayment(w, p, { change: { reference_block: REFERENCE } });
  assert.equal(payment.tx.content.nonce, NUMBER);
  const relay = openPaymentRelay(w.durable, { nonce: () => BEFORE });
  try { await sendPayment(relay, payment); } finally { await relay.transport.close(); }
  const chain = createReferenceBlockNode({ head: REFERENCE, address, signHex });
  chain.number = BEFORE;
  w.readNode = async (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 0
    ? undefined : Response.json(await chain.handle({ method: 'nodeCall', params: [{ message, data }] })));
  const lane = nativeWalletLaneKey(w.native.source.pins, address);
  return { w, p, chain, relay, hash: payment.hash, tx: payment.tx,
    other: (nonce, timestamp) => signedTransaction({ ...nativePaymentContent({ from: address, to: `0x${'5'.repeat(64)}`, amount: '1', nonce, timestamp }), reference_block: REFERENCE }, signHex),
    read: (more) => w.native.source.binding({ phase: 'readback', address, hash: payment.hash, ...more }),
    stages: async () => [(await w.durable.get(lane)).stage, (await w.durable.get(`devnet/native-transfer/${payment.hash}`)).stage],
    // How many different signed transactions the wallet's history holds; each pass of one saves it again.
    signed: async () => new Set((await createEffectHistory({ journal: w.durable }).readLane({ lane })).map(({ artifactHash }) => artifactHash)).size };
}

test('a sent payment keeps its purchase and wallet held while other transactions of the wallet are in a block, and is its one payment once it lands', async (t) => {
  const { w, p, chain, relay, hash, tx, other, read, stages, signed } = await sentPayment(t);
  const sent = await stages(), first = other(BEFORE, NOW), second = other(NUMBER, NOW + 1);
  // One block with a failed transaction at the number before the payment's and an executed one at the payment's own.
  chain.later(1);
  chain.record(first, 'failed');
  chain.record(second, 'confirmed');
  const request = { accountId: w.accountId, operationId: p.operationId }, verify = (txHash) => w.service.verifyDeal({ ...request, token: p.token, txHash });
  const held = async (why) => {
    for (const shown of [second, first]) {
      const { disposition, resolved } = await read({ consumedByHash: shown.hash });
      assert.deepEqual([disposition, resolved], ['pending', undefined], why);
      const { verification } = await verify(shown.hash);
      assert.ok(!['verified', 'superseded', 'mismatch', 'never_executed'].includes(verification.outcome), `${why}: ${verification.outcome}`);
    }
    assert.equal((await w.service.cancel(request)).cancelled, false, why);
    assert.deepEqual([w.operation(p).status, await stages(), await signed(), w.sends()], ['payment_uncertain', sent, 1, 0], why);
    await assert.rejects(w.handOff(`TEST-next ${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
  };
  for (const answered of [NUMBER, BEFORE]) {
    chain.number = answered;
    w.chainNonce = answered;
    await held(`the node answers number ${answered}`);
  }
  await w.restart();
  await held('after a restart');
  // The payment can still run by the rules of the node, and it does.
  assert.deepEqual(chain.makeBlock([tx]).executed, [hash]);
  w.chainNonce = NUMBER;
  const { operation, verification } = await w.recheck(p);
  assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', hash]);
  assert.equal((await w.service.cancel(request).catch(({ code }) => ({ code }))).code, 'invalid_state');
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.history(p).filter(({ type }) => type === 'settled_verified').length], ['settled_verified', hash, 1]);
  assert.deepEqual([await stages(), await signed(), relay.broadcasts, w.sends()], [['observed', 'observed'], 1, [hash], 0]);
  const next = await w.handOff('TEST-after', { createNonce: NUMBER }, p);
  assert.equal(w.coordinates.get(next.operationId).expectedNonce, NUMBER + 1);
});
