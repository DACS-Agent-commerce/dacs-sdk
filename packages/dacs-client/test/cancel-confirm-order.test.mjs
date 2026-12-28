// A cancel and the wallet's confirmation of the same native payment, when the payment's signature lease ends between them. One of
// the two is always first under the payer's lane lock and saved there: a cancel that comes first frees the wallet and the node never
// gets the payment, a confirmation that comes first keeps the purchase open until the chain settles it. The real purchase service and
// its source cancel; a second real transport with its own handle on the same journal file, in this process or in its own, confirms.
// Only the nodes, the seller, the chain readbacks and the clocks are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { BOUND_PIN_VERSION, NOW, laneAnswer, openRelay, walletHand } = await import('./helpers/started-payment-not-cancelled-world.mjs');
const { confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment } = await import('./helpers/native-payment-relay.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const LEASE_MS = 30_000, SHORT_LOCK_WAIT_MS = 100;
const RELAY_CLOCK = NOW - LEASE_MS; // a lease granted at this time ends exactly at NOW, when the purchase service cancels
const LANE_RETRIES_MS = 100; // long enough for a waiting request to try the lane's lock again a few times
const NOTHING = { confirms: [], broadcasts: [] };
const NOT_CANCELLED = /^Not cancelled: .*(may be on its way|nothing shows that this payment was never sent).*nothing is ever resent\.$/;
const ENDS = [['1 ms before the lease ends', 1], ['exactly when the lease ends', 0], ['1 ms after the lease ended', -1]];
const PLACES = [...ENDS.map((end) => [...end, false]), [...ENDS[1], true]];
const code = (expected) => (error) => error?.code === expected;
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ code: error.code ?? error.message }));
const over = (running) => running.then(() => 'over', () => 'over');
const assertHeld = async (reached, running) => assert.equal(await Promise.race([reached.then(() => 'held'), over(running)]), 'held');
async function assertWaitsForLane(answer, running) {
  assert.equal(await Promise.race([answer, over(running)]), 'waits');
  assert.equal(await Promise.race([over(running), delay(LANE_RETRIES_MS, 'waiting')]), 'waiting');
}
function gate() {
  let reach, release;
  const reached = new Promise((resolve) => { reach = resolve; }), released = new Promise((resolve) => { release = resolve; });
  return { reached, release, pass: () => { reach(); return released; } };
}

/** The source's next request for the wallet's lane is held before it asks. */
function holdBeforeLane(journal) {
  const held = gate(), { withWalletLock } = journal;
  journal.withWalletLock = async (key, work) => {
    if (!key.startsWith('devnet/native-wallet/')) return withWalletLock(key, work);
    journal.withWalletLock = withWalletLock;
    await held.pass();
    return journal.withWalletLock(key, work);
  };
  return held;
}
/** The source's next request for the wallet's lane gets it at once and is held at its first read there. */
function holdInLane(journal) {
  const held = gate(), { get } = journal;
  void laneAnswer(journal, () => { journal.get = async (key) => { journal.get = get; await held.pass(); return get(key); }; });
  return held;
}

/** A purchase handed to the wallet, with what a cancel, the journal and the next purchase say about it. */
async function handedOff(t) {
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const w = await retainedLaneWorld({ after: (cleanup) => cleanups.push(cleanup) }, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION }), p = await w.issue('TEST-payment');
  const { payload } = w.coordinates.get(p.operationId), address = w.wallet.address, lane = nativeWalletLaneKey(w.native.source.pins, address);
  const rows = async (prefix) => (await w.durable.entries()).filter(([key]) => key.startsWith(prefix));
  return { w, p, payload, address, lane, after: (cleanup) => cleanups.push(cleanup),
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId }),
    // The source's own cancellation, with a proof that always says nothing was sent.
    cancelAtSource: () => w.native.source.cancelNativeTransfer({ address, operationId: p.operationId, payload, unissued: async () => true }),
    states: async () => (await createEffectHistory({ journal: w.durable }).readLane({ lane })).map(({ state }) => state),
    claims: async () => (await rows('devnet/transfer-claims/')).flatMap(([, { claims }]) => claims),
    cancellations: async () => (await rows('devnet/cancelled-payments/')).flatMap(([, { transfers }]) => transfers),
    refusedAt: async () => (await w.native.source.nativeTransferRefused(address, payload))?.refusal?.gate ?? null };
}

/** handedOff with the wallet's relay, in its own process when asked, whose lease ends `endsInMs` after the cancel's time. */
async function leased(t, endsInMs, ownProcess = false) {
  const s = await handedOff(t), clockMs = endsInMs - LEASE_MS, hand = walletHand(s.w.wallet, { clockMs });
  const relay = await openRelay({ path: s.w.journalPath, pins: s.w.native.source.pins, address: s.address, clockMs }, { ownProcess });
  s.after(() => relay.close());
  const lease = async (payload) => relay.lease(await hand.names(payload), [hand.headers(), hand.headers()]), tx = hand.sign(s.payload);
  Object.assign(s, { relay, tx, granted: await lease(s.payload), confirm: () => relay.confirm(tx, hand.headers()),
    broadcast: (confirmation) => relay.broadcast(s.granted.leaseId, tx.hash, confirmation, hand.headers()),
    async payNext(payload) {
      await relay.release(s.granted.leaseId);
      const next = hand.sign(payload), { leaseId } = await lease(payload);
      assert.equal((await relay.broadcast(leaseId, next.hash, await relay.confirm(next, hand.headers()), hand.headers())).result, 200);
      assert.deepEqual(await relay.sent(), { confirms: [next.hash], broadcasts: [next.hash] }, 'only the next payment reached the node');
    } });
  return s;
}

/** handedOff with a relay in this process whose next confirmation is held once its claim is marked, and whose journal can fail. */
async function marking(t, { confirm = 'accept', grants = null, lockTimeoutMs } = {}) {
  const s = await handedOff(t), durable = openDurableWalletJournal({ path: s.w.journalPath, mode: 'open', ...(lockTimeoutMs ? { lockTimeoutMs } : {}) });
  const held = gate(), fail = { read: null, save: null }, failing = (part) => { throw Object.assign(new Error(`TEST ${part} failed`), { code: 'TEST-journal' }); };
  let marked = false, holding = true;
  const journal = { ...durable,
    get: async (key) => (fail.read && key.startsWith(fail.read) ? failing('read') : durable.get(key)),
    async entries() { if (marked && holding) { holding = false; await held.pass(); } return durable.entries(); },
    appendUnderLock: async (lane, key, value) => (value.state === fail.save ? failing('save') : durable.appendUnderLock(lane, key, value)) };
  const relay = openPaymentRelay(journal, { now: () => RELAY_CLOCK, nonce: () => s.w.chainNonce, confirm, reopenGrants: grants && { consume: grants.consume },
    onWrite: (key, value) => { if (key.startsWith('devnet/transfer-claims/')) marked = value.claims.some((claim) => claim.confirmTxAt); } });
  s.after(async () => { held.release(); await relay.transport.close(); durable.close(); });
  return Object.assign(s, { relay, held, fail, request: await signPayment(s.w, s.p, { clock: RELAY_CLOCK }),
    async payNext(payload, next) {
      const request = await signPayment(s.w, next, { clock: RELAY_CLOCK });
      await sendPayment(relay, request);
      assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], [request.hash]], 'only the next payment reached the node');
    } });
}

/** The purchase is cancelled once, a second cancel changes nothing, and the wallet is free: it signs and sends the next purchase's payment. */
async function assertFreed(s) {
  const { w, p } = s;
  await assert.rejects(s.cancel(), code('invalid_state'));
  assert.deepEqual([w.operation(p).status, (await s.cancellations()).map(({ operationId }) => operationId)], ['cancelled', [p.operationId]]);
  // Review the one order whose transfer has no chain outcome before approving the next purchase.
  const { createPaidOrderCheck } = await import('../src/dacs/open-paid-orders.mjs');
  const { terms } = w.operation(p);
  const review = createPaidOrderCheck(w).list({ accountId: w.accountId, terms });
  assert.deepEqual(review, [{ operationId: p.operationId, listingId: terms.listing.listingId, version: terms.listing.version,
    payment: 'unknown', txHash: null, paidAt: null }]);
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce }, review[0]);
  assert.deepEqual(w.operation(next).state.acknowledgedPaidOrders, review);
  await s.payNext(w.coordinates.get(next.operationId).payload, next);
  assert.equal(w.operation(p).status, 'cancelled');
  assert.equal(w.sends(), 0, 'the purchase service sends nothing');
}

/** The payment may have been sent: two more cancels free nothing and no next purchase is handed to the wallet. */
async function assertKept(s) {
  const { w, p } = s;
  for (let asked = 0; asked < 2; asked += 1) {
    const kept = await s.cancel();
    assert.deepEqual([kept.cancelled, kept.operation.status], [false, 'payment_uncertain']);
    assert.match(kept.message, NOT_CANCELLED);
  }
  assert.deepEqual(await s.cancellations(), []);
  await assert.rejects(w.handOff('TEST-blocked', { createNonce: p.createNonce }), code('unresolved_payment'));
  assert.equal(w.sends(), 0, 'the purchase service sends nothing');
}

/** The chain shows the payment executed: that ends the purchase, as paid. */
async function assertChainSettles({ w, p }, tx) {
  w.node.set(p, { hash: tx.hash, content: tx.content, signature: tx.signature });
  w.chainNonce = p.expectedNonce;
  const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: tx.hash });
  assert.deepEqual([operation.status, verification.outcome], ['settled_verified', 'verified']);
}

for (const [when, endsInMs, ownProcess] of PLACES) {
  const live = endsInMs > 0, where = `wallet in another process: ${ownProcess}`;
  // The service refuses a cancel under a live lease before it asks for the lane, so there the source's own cancellation asks.
  const cancelOf = (s) => (live ? s.cancelAtSource() : s.cancel());

  test(`a cancel ${when} that has the lane first ${live ? 'is refused, and the confirmation goes out once' : 'frees the wallet, and the confirmation is refused before the node'}, ${where}`, async (t) => {
    const s = await leased(t, endsInMs, ownProcess);
    await s.relay.arm('history');
    const confirming = outcome(s.confirm());
    await assertHeld(s.relay.reached(), confirming);
    assert.equal((await s.claims())[0].confirmTxAt !== undefined, true, 'the claim is marked, and the confirmation holds no lane');
    const held = holdInLane(s.w.native.journal), cancelling = cancelOf(s);
    await assertHeld(held.reached, cancelling);
    const answer = s.relay.laneAnswer('withOwnedOrAcquiredLane');
    await s.relay.letGo();
    try { await assertWaitsForLane(answer, confirming); } finally { held.release(); }
    const cancelled = await cancelling, confirmed = await confirming;
    if (live) {
      assert.deepEqual(cancelled, { cancelled: false, claimed: 'signature-lease' });
      assert.equal(confirmed.value?.result, 200);
      assert.deepEqual(await s.relay.sent(), { confirms: [s.tx.hash], broadcasts: [] });
      await assertKept(s);
      return assertChainSettles(s, s.tx);
    }
    assert.deepEqual([cancelled.cancelled, cancelled.operation.status, confirmed], [true, 'cancelled', { code: 'payment_cancelled' }]);
    assert.deepEqual([await s.relay.sent(), await s.states(), await s.refusedAt()], [NOTHING, [], 'confirmTx']);
    await assertFreed(s);
  });

  test(`a cancel ${when} that waits for the lane while the confirmation is marked and sent frees nothing, ${where}`, async (t) => {
    const s = await leased(t, endsInMs, ownProcess), { journal } = s.w.native;
    const held = holdBeforeLane(journal), cancelling = cancelOf(s);
    await assertHeld(held.reached, cancelling);
    await s.relay.arm('confirmTx');
    const confirming = outcome(s.confirm());
    try {
      await assertHeld(s.relay.reached(), confirming);
      assert.deepEqual(await s.states(), ['signed', 'confirm-started']);
      const answer = laneAnswer(journal);
      held.release();
      await assertWaitsForLane(answer, cancelling);
    } finally { await s.relay.letGo(); }
    assert.equal((await confirming).value?.result, 200);
    assert.equal((await cancelling).cancelled, false);
    assert.deepEqual(await s.relay.sent(), { confirms: [s.tx.hash], broadcasts: [] });
    await assertKept(s);
    await assertChainSettles(s, s.tx);
  });
}

test('a payment whose confirmation the node never answers is not cancelled by a cancel that waited for it, and only the chain ends it', async (t) => {
  const s = await marking(t, { confirm: 'silent' });
  s.held.release();
  await leasePayment(s.relay, s.request);
  const held = holdBeforeLane(s.w.native.journal), cancelling = s.cancel();
  await assertHeld(held.reached, cancelling);
  const confirming = outcome(confirmPayment(s.relay, s.request));
  while (s.relay.confirms.length === 0) await delay(1);
  held.release();
  assert.equal((await cancelling).cancelled, false);
  assert.ok((await confirming).code);
  assert.deepEqual([s.relay.confirms, s.relay.broadcasts, await s.states()], [[s.request.hash], [], ['signed', 'confirm-started', 'confirm-unknown']]);
  await assertKept(s);
  await assertChainSettles(s, s.request.tx);
});

/** One whole attempt of a wallet process over the purchase's journal; with `killAt` it ends as soon as that dispatch record is saved. */
const walletProcess = ({ w }, request, killAt) => spawnSync(process.execPath, [...process.execArgv, CHILD, JSON.stringify({ journalPath: w.journalPath, clock: RELAY_CLOCK, request, killAt })],
  { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });

test('a wallet process that ends between the confirmation mark and the request keeps the wallet held over the reopened journal, and the same payment goes out once when the wallet asks again', async (t) => {
  const s = await handedOff(t), request = await signPayment(s.w, s.p, { clock: RELAY_CLOCK });
  assert.equal(walletProcess(s, request, 'confirm-started').signal, 'SIGKILL');
  await s.w.restart();
  assert.deepEqual(await s.states(), ['signed', 'confirm-started'], 'the process ended in that write, before its request');
  await assertKept(s);
  const again = walletProcess(s, request);
  assert.equal(again.stdout, JSON.stringify({ outcome: 'sent', confirms: [request.hash], broadcasts: [request.hash] }), again.stderr);
  await assertKept(s);
  await assertChainSettles(s, request.tx);
});

for (const [how, reopens] of [['confirms it under a new lease', false], ['reopens it', true]]) {
  test(`a payment signed earlier that is cancelled while the wallet ${how} keeps its signed record and never reaches the node`, async (t) => {
    const grants = createReopenGrants(), s = await marking(t, { grants }), { w, p, relay, request, lane } = s;
    assert.equal(walletProcess(s, request, 'signed').signal, 'SIGKILL');
    w.node.set(p, { hash: request.hash, mode: 'not-found' });
    const [{ operationId }] = await createEffectHistory({ journal: w.durable }).readLane({ lane });
    const reopen = () => relay.transport.reopenWithheldBroadcast({ capability: grants.register({ operationId, lane, hash: request.hash }), signRpc: async (message) => w.wallet.signHex(message).slice(2) });
    const leaseId = reopens ? null : await leasePayment(relay, request);
    const confirming = outcome(reopens ? reopen() : confirmPayment(relay, request));
    await assertHeld(s.held.reached, confirming);
    assert.equal((await s.cancel()).cancelled, true);
    s.held.release();
    assert.deepEqual(await confirming, { code: 'payment_cancelled' });
    if (leaseId) await releasePayment(relay, request, leaseId);
    await assert.rejects(leasePayment(relay, request), code('payment_cancelled'));
    await assert.rejects(reopen(), code('payment_cancelled'));
    assert.deepEqual([relay.confirms, relay.broadcasts, await s.states()], [[], [], ['signed']]);
    await assertFreed(s);
  });
}

test('a repeated confirmation is refused, not answered from the retained one, once the source keeps a cancellation, and the confirmed payment stays held', async (t) => {
  const s = await leased(t, 0), confirmation = await s.confirm();
  await s.relay.arm('history');
  const repeating = outcome(s.confirm());
  await assertHeld(s.relay.reached(), repeating);
  assert.deepEqual(await s.cancelAtSource(), { cancelled: true, claimed: null });
  await s.relay.letGo();
  assert.deepEqual(await repeating, { code: 'payment_cancelled' });
  await assert.rejects(s.broadcast(confirmation), code('native_confirmation_required'));
  assert.deepEqual(await s.relay.sent(), { confirms: [s.tx.hash], broadcasts: [] });
  assert.equal((await s.cancel()).cancelled, false, 'the source\'s cancellation alone ends no purchase that shows a confirmation');
  await assert.rejects(s.w.handOff('TEST-blocked', { createNonce: s.p.createNonce }), code('unresolved_payment'));
});

test('a purchase cancelled twice at once is cancelled, its confirmation is refused, and the wallet is free', async (t) => {
  const s = await leased(t, 0);
  await s.relay.arm('history');
  const confirming = outcome(s.confirm());
  await assertHeld(s.relay.reached(), confirming);
  const cancels = await Promise.all([outcome(s.cancel()), outcome(s.cancel())]);
  await s.relay.letGo();
  assert.deepEqual([cancels.some(({ value }) => value?.cancelled), s.w.operation(s.p).status], [true, 'cancelled']);
  assert.deepEqual([await confirming, await s.relay.sent()], [{ code: 'payment_cancelled' }, NOTHING]);
  assert.deepEqual((await s.cancellations()).map(({ operationId }) => operationId), [s.p.operationId]);
});

// ---- a lock, a list or a record that cannot be had ----

/** The confirmation is held after its mark; `spoil` breaks one part, and then nothing was sent and the purchase is not cancelled. */
async function confirmWithout(t, spoil, expected, options) {
  const s = await marking(t, options);
  await leasePayment(s.relay, s.request);
  const confirming = outcome(confirmPayment(s.relay, s.request));
  await assertHeld(s.held.reached, confirming);
  await spoil(s, async () => { s.held.release(); assert.deepEqual(await confirming, { code: expected }); });
  assert.deepEqual([s.relay.confirms, s.relay.broadcasts], [[], []]);
  assert.equal(s.w.operation(s.p).status, 'payment_handoff');
  return s;
}
const listKey = ({ w, address }) => `devnet/cancelled-payments/${JSON.stringify([w.native.source.pins.network, w.native.source.pins.chainIdentity, address])}`;

test('while another holder keeps the wallet\'s lane a confirmation sends nothing and a cancel frees nothing', async (t) => {
  const s = await confirmWithout(t, async ({ w, lane, cancel }, confirmed) => {
    const other = gate(), holding = w.durable.withWalletLock(lane, other.pass);
    try {
      await other.reached;
      await confirmed();
      await assert.rejects(cancel(), code('journal-busy'));
    } finally { other.release(); await holding; }
  }, 'journal-busy', { lockTimeoutMs: SHORT_LOCK_WAIT_MS });
  assert.deepEqual([await s.states(), await s.cancellations()], [[], []]);
  assert.equal((await s.cancel()).cancelled, true, 'with the lane free, nothing was marked or sent');
});

for (const [what, list] of [['of another shape', {}], ['of another version', { cancelledPayments: 'TEST-other', transfers: [] }], ['with a row that is not whole', { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', transfers: [{}] }]]) {
  test(`with a list of cancelled payments ${what} a confirmation sends nothing, and a cancel frees nothing and keeps the list`, async (t) => {
    const s = await confirmWithout(t, async (world, confirmed) => { await world.w.durable.put(listKey(world), list); await confirmed(); }, 'journal_error');
    await assert.rejects(s.cancel(), code('journal_error'));
    assert.equal(s.w.operation(s.p).status, 'payment_handoff');
    assert.deepEqual([await s.w.durable.get(listKey(s)), await s.states()], [list, []]);
  });
}

test('when the list of cancelled payments cannot be read a confirmation sends nothing', async (t) => {
  const s = await confirmWithout(t, ({ fail }, confirmed) => { fail.read = 'devnet/cancelled-payments/'; return confirmed(); }, 'TEST-journal');
  assert.deepEqual(await s.states(), []);
});

test('a confirmation whose mark cannot be saved sends nothing, and only then can a cancel still free the wallet', async (t) => {
  const s = await confirmWithout(t, ({ fail }, confirmed) => { fail.save = 'confirm-started'; return confirmed(); }, 'eb_persist_failed');
  s.fail.save = null;
  assert.deepEqual(await s.states(), ['signed']);
  s.w.node.set(s.p, { hash: s.request.hash, mode: 'not-found' });
  assert.equal((await s.cancel()).cancelled, true);
  assert.deepEqual(s.relay.confirms, []);
});

test('a cancel whose record cannot be saved frees nothing, and the next one can', async (t) => {
  const s = await handedOff(t), { journal } = s.w.native, { put } = journal;
  journal.put = async (key, value) => { if (key.startsWith('devnet/cancelled-payments/')) throw Object.assign(new Error('TEST save failed'), { code: 'TEST-journal' }); return put(key, value); };
  await assert.rejects(s.cancel(), code('TEST-journal'));
  assert.equal(s.w.operation(s.p).status, 'payment_handoff');
  await assert.rejects(s.w.handOff('TEST-blocked', { createNonce: s.p.createNonce }), code('unresolved_payment'));
  journal.put = put;
  assert.equal((await s.cancel()).cancelled, true);
});
