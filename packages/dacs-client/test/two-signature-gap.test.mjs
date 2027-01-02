import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import {
  BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment,
} from './helpers/native-payment-relay.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

async function signedTwice(t, connection) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  w.native.context.connectionId = connection;
  const p = await w.issue('TEST-reply', { createNonce: 1, deadline: NOW + 1_800_000 });
  const chain = createReferenceBlockNode({ reviewed: true, address: w.wallet.address, signHex: w.wallet.signHex, notFoundMode: '404' });
  chain.number = 1;
  const payment = await signPayment(w, p, { change: { reference_block: 100 } });
  const first = await signPayment(w, p, { change: { reference_block: 99 } });
  assert.notEqual(first.hash, payment.hash);
  assert.deepEqual([first.tx.content.nonce, payment.tx.content.nonce], [2, 2]);
  const relay = openPaymentRelay(w.durable, {
    nonce: () => 1,
    broadcastReply: () => Response.json({ result: 200, response: null, require_reply: false, extra: null }),
  });
  try {
    const lease = await leasePayment(relay, first);
    try { await confirmPayment(relay, first); }
    finally { await releasePayment(relay, first, lease); }
    await sendPayment(relay, payment);
    assert.deepEqual(relay.confirms, [first.hash, payment.hash]);
    assert.deepEqual(relay.broadcasts, [payment.hash]);
  } finally { await relay.transport.close(); }
  return { w, p, chain, first, payment };
}

// Keep the same chain across restarts. Silence is specific to the first hash.
async function gap(t, name, { spent = true, alreadyIncluded = false } = {}) {
  const connection = 'TEST-gap-' + name;
  const { w, p, chain, first, payment } = await signedTwice(t, connection);
  const lane = nativeWalletLaneKey(w.native.source.pins, payment.address);
  const operation = { accountId: w.accountId, operationId: p.operationId };
  const intent = tx => w.durable.get(`devnet/native-transfer/${tx.hash}`);
  let preparing = true, pendingReplies = 0;
  let silent = true, missed = 0, included = 0, inProof = 0, firstBlock, named = false;
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    // A readable pending status lets the reported proof run without
    // starting the first signature's proof. Once in the gap, go silent.
    // Once its history has named the first hash as the user of the number, its status does too.
    if (message === 'getTransactionHistory') named = alreadyIncluded;
    if (preparing && !named && message === 'getTransactionStatus' && data.hash === first.hash) {
      pendingReplies++;
      return Response.json({ result: 200, response: { state: 'pending' }, require_reply: false, extra: null });
    }
    if (!preparing && silent && data?.hash === first.hash) {
      missed++;
      throw new Error('TEST no answer');
    }
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    if (data?.hash === first.hash && answer.response?.state === 'included') preparing ? inProof++ : included++;
    return Response.json(answer);
  };

  function include() {
    if (chain.inRoom(first.tx.content.reference_block)) assert.deepEqual(chain.makeBlock([first.tx]).executed, [first.hash]);
    else {
      // This node confirms the payment after its last legal block.
      chain.later(1);
      chain.record(first.tx, 'confirmed');
      chain.number = 2;
    }
    firstBlock = chain.head;
    w.chainNonce = 2;
  }
  if (spent) {
    chain.spend();
    w.chainNonce = 2;
  } else if (alreadyIncluded) include();

  const row = value => [value?.stage, value?.closing?.block?.number, value?.failure];
  async function record(action, answer) {
    const earlier = await intent(first), reported = await intent(payment);
    t.diagnostic(JSON.stringify([name, chain.head, ...row(earlier), ...row(reported), action, answer,
      w.operation(p).status, w.sends(), firstBlock, preparing ? 'pending' : silent ? 'silent' : included ? 'included' : 'readable']));
    assert.equal(w.sends(), 0);
    return { earlier, reported };
  }
  async function pending(blocks = 0) {
    chain.later(blocks);
    const { verification } = await w.service.verifyDeal({ ...operation, txHash: payment.hash });
    const state = await record('verify reported', verification.outcome);
    assert.equal(verification.outcome, 'awaiting_inclusion');
    return state;
  }

  function checkGap({ earlier, reported }) {
    assert.equal(earlier, undefined);
    assert.deepEqual(row(reported), ['failed', 112, { blockNumber: 112, nonceFence: 1 }]);
    assert.equal(reported.hash, payment.hash);
  }

  const start = await pending(112 - chain.head);
  assert.equal(start.earlier, undefined);
  assert.deepEqual(row(start.reported), ['broadcast-answered', 112, undefined]);
  checkGap(await pending(16));
  assert.ok(pendingReplies >= 2);
  // The reported proof reads the first hash once, as the user of the number.
  assert.equal(inProof, alreadyIncluded ? 1 : 0);
  preparing = false;
  checkGap(await pending());
  assert.ok(missed > 0);
  assert.equal(included, 0);
  assert.deepEqual(row(await w.durable.get(lane)), row(await intent(payment)));

  async function restart() {
    assert.equal(w.sends(), 0);
    await w.restart();
    w.native.context.connectionId = connection;
    checkGap(await record('restart', 'reopened'));
    checkGap(await pending());
  }
  async function cancel() {
    await assert.rejects(w.service.cancel(operation), { code: 'invalid_state' });
    await record('cancel', 'invalid_state');
    assert.ok(!w.history(p).some(event => event.type === 'cancelled'));
  }
  async function handOff() {
    await assert.rejects(w.handOff('TEST-blocked-' + name, { createNonce: 1 }), { code: 'unresolved_payment' });
    // Seeding the competing CREATE sets the fixture nonce back to one.
    w.chainNonce = chain.number;
    await record('same wallet and number', 'unresolved_payment');
  }
  async function openWindow() {
    silent = false;
    const { earlier } = await pending();
    assert.deepEqual(row(earlier), ['failed', 128, { unsent: true }]);
  }
  async function settle() {
    silent = false;
    // Checking the reported hash must still leave the first hash available for verification.
    await pending();
    assert.ok(included > 0);
    const { verification, operation: paid } = await w.service.verifyDeal({ ...operation, txHash: first.hash });
    await record('verify first', verification.outcome);
    assert.deepEqual([verification.outcome, verification.txHash, paid.status], ['verified', first.hash, 'settled_verified']);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, first.hash);
    await cancel();
    assert.deepEqual(w.history(p).filter(e => ['payment_handoff', 'settled_verified', 'cancelled'].includes(e.type))
      .map(e => e.type), ['payment_handoff', 'settled_verified']);
  }
  return { chain, include, restart, pending, cancel, handOff, openWindow, settle };
}

test('cancel is refused after the reported proof while the first hash is silent', async t => {
  const { cancel } = await gap(t, 'a');
  await cancel();
});

test('a second handoff at the same wallet number is refused during the gap', async t => {
  const { handOff } = await gap(t, 'b');
  await handOff();
});

test('the gap still prevents cancellation and reuse after restart', async t => {
  const { restart, cancel, handOff } = await gap(t, 'c');
  await restart();
  await cancel();
  await handOff();
});

test('the first signature is included during silence after the reported proof', async t => {
  const { include, pending, cancel, settle } = await gap(t, 'd', { spent: false });
  include();
  await pending();
  await cancel();
  await settle();
});

test('inclusion in the first signature’s own window settles the purchase once', async t => {
  const { chain, openWindow, include, settle } = await gap(t, 'e', { spent: false });
  await openWindow();
  chain.later(7);
  include();
  await settle();
});

test('one block short of the first proof, the payment and wallet are still held', async t => {
  const { openWindow, pending, cancel, handOff } = await gap(t, 'f');
  await openWindow();
  const { earlier } = await pending(15);
  assert.deepEqual([earlier.closing.block.number, earlier.failure], [128, { unsent: true }]);
  await cancel();
  await handOff();
});

for (const reopen of [false, true]) {
  test(`an already included first hash answers only after the reported proof${reopen ? ' and restart' : ''}`, async t => {
    const { restart, cancel, handOff, settle } = await gap(t, reopen ? 'g-restart' : 'g', { spent: false, alreadyIncluded: true });
    if (reopen) await restart();
    await cancel();
    await handOff();
    await settle();
  });
}
