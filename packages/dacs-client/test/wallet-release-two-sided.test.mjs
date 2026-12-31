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
      // The journal keeps the signed bytes with their proven end. A two-sided purchase does not count that form as "nothing signed",
      // so it asks for no approval on this wallet. This is stricter than an ordinary purchase and pays nothing twice.
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('payment_state_unknown'));
    } else {
      assert.equal(await cancel(w, p).then(({ cancelled }) => cancelled, (error) => { assert.notEqual(error.code, undefined); return false; }), false);
      assert.deepEqual([w.operation(p).status === 'cancelled', eventsOf(w, p, 'cancelled')], [false, []]);
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
    }
    assert.equal(w.table('wallet_nonce_consumptions'), '[]', 'nothing counts as paid');
  });
}
