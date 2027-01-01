await import('../../../test/wire/privateProfile.mjs');
// What frees a buyer's wallet once a native payment was handed to it, and what keeps the purchase open: through the real
// purchase service, protocol, stores, wallet journal, native transport and effect boundary. Keys, funds, the seller, the listing
// and the node are synthetic, and nothing leaves this process or the child processes it starts.
const { BOUND_PIN_VERSION, openPaymentRelay, sendPayment, signPayment } = await import('./helpers/native-payment-relay.mjs'); // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';

await import('./helpers/wire-client-fixture.mjs');

const { installRetainedReadbackStandIns } = await import('./helpers/retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');

const OTHER = 'b2'.repeat(32);
 // longer ago than any lease of this transport lasts
const code = (expected) => (error) => error?.code === expected;

async function issued(t, options = {}) {
  const w = await timedLane(await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ...options }));
  return { w, p: await w.issue('TEST-payment') };
}
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const verifyDeal = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash });

const isIntent = (key) => key.startsWith('devnet/native-transfer/');

const eventsOf = (w, p, type) => w.history(p).filter((event) => event.type === type);

let purchases = 0;
const nextKey = () => `TEST-next-${purchases++}`;
// The purchase cannot be cancelled and its wallet gets no other payment.
async function staysOpen(w, p, why) {
  assert.equal((await cancel(w, p)).cancelled, false, why);
  assert.equal(w.operation(p).status, 'payment_uncertain', why);
  await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'), why);
}
// The purchase blocks the wallet until it is cancelled; the next purchase is then handed out, paid once and settled.

// ---- the harmful order ----

// The wallet signs, the node confirms the bytes, and the host stops just before the broadcast.
async function confirmedThenWithheld(t) {
  const { w, p } = await issued(t);
  let stopping = true, stop = false;
  const grants = createReopenGrants(), request = await signPayment(w, p);
  const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce, stopped: () => stop, reopenGrants: { consume: grants.consume },
    onWrite: (key, row) => { if (stopping && isIntent(key) && row.stage === 'broadcast-started') stop = true; } });
  t.after(() => relay.transport.close());
  await assert.rejects(sendPayment(relay, request), code('writes_stopped'));
  assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], []]);
  w.node.set(p, { ...request.tx, mode: 'not-found' });
  return { w, p, relay, request, grants, resume: () => { stopping = stop = false; } };
}

// ---- one stop at each state of the dispatch history ----

// ---- one doubt at a time about bytes that were only signed ----

// ---- a source that does not send ----

// ---- signs of a payment in the purchase's own records ----

// As staysOpen; a hash that is still attached is answered by the ordinary settlement path.

// ---- the decision itself ----

// ---- after a valid cancel ----

// The failed payment used its number. Only its own hash, reported or found in the wallet's journal, can show that.
for (const [name, report, ends] of [
  ['a recheck finds its hash in the wallet journal', ({ w, p }) => w.recheck(p), true],
  ['its own hash is reported', ({ w, p, request }) => verifyDeal(w, p, request.hash), true],
  ['a hash is reported that the node does not know', ({ w, p }) => verifyDeal(w, p, OTHER), false],
  ['the hash of another failed transaction of the same terms is reported', ({ w, p, request }) => {
    w.node.set(p, { hash: OTHER, mode: 'failed', content: request.tx.content });
    return verifyDeal(w, p, OTHER);
  }, false],
]) {
  test(`a failed payment that used its number saves that reading, is not paid and blocks the wallet, and ${ends ? 'ends once' : 'stays held when'} ${name}`, async (t) => {
    const { w, p, request } = await confirmedThenWithheld(t);
    w.node.set(p, { hash: request.hash, mode: 'failed', content: request.tx.content });
    assert.equal(w.chainNonce, p.expectedNonce);
    await staysOpen(w, p, 'no hash is known');
    assert.ok(w.history(p).some(({ data }) => data?.nonce === p.expectedNonce || data?.usedNonce === p.expectedNonce), 'the used number is saved');
    assert.notEqual((await report({ w, p, request })).verification.outcome, 'verified');
    if (ends) {
      assert.deepEqual([w.operation(p).status, (await cancel(w, p)).cancelled, w.operation(p).status], ['payment_uncertain', true, 'cancelled']);
      // Only a complete final-block proof frees the next two-sided order.
      const key = 'devnet/native-transfer/' + request.hash;
      const saved = await w.durable.get(key);
      assert.deepEqual(saved.closing.block, { number: saved.failure.blockNumber, hash: saved.failure.blockHash });
      await w.durable.put(key, { ...saved, closing: { block: saved.closing.block } });
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('payment_state_unknown'));
      await w.durable.put(key, saved);
      const next = await w.handOff(nextKey(), { createNonce: w.chainNonce });
      assert.equal(w.operation(next).terms.protocol.partyCheck, 'two-sided');
      assert.equal(w.operation(next).status, 'payment_handoff');
    } else {
      assert.equal(await cancel(w, p).then(({ cancelled }) => cancelled, (error) => { assert.notEqual(error.code, undefined); return false; }), false);
      assert.deepEqual([w.operation(p).status === 'cancelled', eventsOf(w, p, 'cancelled')], [false, []]);
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
    }
    assert.equal(w.table('wallet_nonce_consumptions'), '[]', 'nothing counts as paid');
  });
}

// ---- a reopen of a payment that was stopped before its send ----

const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const SIGNED = [['p1', 'signed']], CONFIRMING = [...SIGNED, ['p1', 'confirm-started']];
const SENDING = [...CONFIRMING, ['p1', 'confirm-acknowledged'], ['p2', 'signed'], ['p2', 'dispatch-started']];

const acceptedPayment = tx => ({ result: 200, response: { data: { valid: true, gas_operation: null, transaction: tx } } });

for (const [stop, history, retained = false] of [
  ['signed', () => SIGNED],
  ['confirm-withheld', () => [...CONFIRMING, ['p1', 'confirm-withheld']]],
  ['confirm-withheld then confirmed', tx => [...CONFIRMING, ['p1', 'confirm-withheld'], ['p2', 'signed'],
    ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged', acceptedPayment(tx)]]],
  ['confirm-acknowledged', tx => [...CONFIRMING, ['p1', 'confirm-acknowledged', acceptedPayment(tx)]]],
  ['dispatch-withheld', () => [...SENDING, ['p2', 'dispatch-withheld']]],
  ['another envelope', () => [...SIGNED, ['p1', 'dispatch-started'], ['p1', 'dispatch-withheld']], true],
  ['missing fee view', tx => [...CONFIRMING, ['p1', 'confirm-acknowledged', acceptedPayment(tx)]], true],
]) {
  test('a refused payment reopen needs independent proof to end the hold after ' + stop, async t => {
    const { w, p } = await issued(t);
    const { tx, hash } = await signPayment(w, p);
    const lane = laneOf(w), operationId = 'TEST-lease', grants = createReopenGrants();
    const intent = `devnet/native-transfer/${hash}`;
    await w.recordPasses(tx, history(tx), { operationId });
    if (retained) {
      const row = { stage: 'broadcast-started', hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() };
      await w.durable.put(lane, row);
      await w.durable.put(intent, row);
      if (stop === 'another envelope') await w.recordPasses({ ...tx, extra: true }, SENDING, { operationId: 'other' });
    } else {
      assert.equal(await w.durable.get(intent), undefined);
      assert.notEqual((await w.durable.get(lane))?.hash, hash);
    }
    const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce, reopenGrants: { consume: grants.consume } });
    t.after(() => relay.transport.close());
    bindPaymentLane({}, relay.transport, w.db);
    const scope = { operationId, lane, hash };
    assert.equal((await relay.transport.reopenEligibility(scope)).status, 'unavailable');
    await assert.rejects(relay.transport.reopenWithheldBroadcast({
      capability: grants.register(scope), signRpc: () => assert.fail('unexpected RPC signature'),
    }), { code: 'outcome_unknown', eligibility: 'unavailable' });
    w.node.set(p, { hash, mode: 'not-found' });
    const result = await cancel(w, p);
    if (stop === 'signed') {
      assert.deepEqual([result.cancelled, w.operation(p).status], [true, 'cancelled']);
    } else {
      assert.deepEqual([result.cancelled, w.operation(p).status], [false, 'payment_uncertain']);
      // How the payment settles is in wallet-release.test.mjs and, for a two-sided order, in retained-payment-settle-two-sided.test.mjs.
    }
    assert.deepEqual([relay.confirms, relay.broadcasts, w.sends()], [[], [], 0]);
  });
}

test('a proven cancellation still refuses the reopen as cancelled when both payment rows are missing', async t => {
  const { w, p } = await issued(t);
  const { hash, tx } = await signPayment(w, p);
  const lane = laneOf(w), grants = createReopenGrants();
  await w.recordPasses(tx, SIGNED);
  w.node.set(p, { hash, mode: 'not-found' });
  assert.equal((await cancel(w, p)).cancelled, true);
  const view = { ...w.durable, get: key => key === lane ? undefined : w.durable.get(key) };
  assert.equal(await view.get(`devnet/native-transfer/${hash}`), undefined);
  const relay = openPaymentRelay(view, { reopenGrants: { consume: grants.consume } });
  t.after(() => relay.transport.close());
  bindPaymentLane({}, relay.transport, w.db);
  const scope = { operationId: 'TEST-lease', lane, hash };
  assert.equal((await relay.transport.reopenEligibility(scope)).status, 'unavailable');
  await assert.rejects(relay.transport.reopenWithheldBroadcast({
    capability: grants.register(scope), signRpc: () => assert.fail('unexpected RPC signature'),
  }), { code: 'payment_cancelled' });
  assert.deepEqual([relay.confirms, relay.broadcasts, w.operation(p).status], [[], [], 'cancelled']);
});
