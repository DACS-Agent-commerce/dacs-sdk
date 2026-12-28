// A native payment that may have started is never cancelled, and a cancelled one is never sent, whichever process holds the
// wallet's signature lease. The real purchase service and its source cancel; a second real transport on the same durable
// journal, in this process or in its own, leases, confirms and broadcasts as the wallet's relay does. Only the nodes, the
// seller, the chain readbacks and the clocks are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { BOUND_PIN_VERSION, NOW, laneAnswer, openRelay, walletHand } = await import('./helpers/started-payment-not-cancelled-world.mjs');
const { buildNativeTransferPayload, buildStorageProgramCreatePayload } = await import('../src/dacs/wallet-transactions.mjs');

const OTHER_PAYEE = `0x${'d4'.repeat(32)}`, NOTHING = { confirms: [], broadcasts: [] };
const MAY_BE_ON_ITS_WAY = /^Not cancelled: .*may be on its way.*nothing is ever resent\.$/;
const LANE_RETRIES_MS = 100; // long enough for a waiting request to try the lane's lock again a few times
const code = (expected) => (error) => error?.code === expected;
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ code: error.code ?? error.message }));
const ended = (running) => running.then(() => 'ended', () => 'ended');
/** `reached` came first: `running` is held at that point and has not ended without passing it. */
const assertHeld = async (reached, running) => assert.equal(await Promise.race([reached.then(() => 'held'), ended(running)]), 'held');
/** `running` met the wallet lane's lock in another holder's hands (`answer`, from laneAnswer) and still waits for it: neither finished nor refused. */
async function assertWaitsForLane(answer, running) {
  assert.equal(await Promise.race([answer, ended(running)]), 'waits');
  assert.equal(await Promise.race([ended(running), delay(LANE_RETRIES_MS, 'waiting')]), 'waiting');
}
const once = (tx) => ({ confirms: [tx.hash], broadcasts: [tx.hash] });

/** A purchase handed to the wallet, its prepared `payload`, the relay the wallet uses and the wallet's hand. */
async function handedOff(t, { ownProcess = false, clockMs = 0 } = {}) {
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const w = await retainedLaneWorld({ after: (cleanup) => cleanups.push(cleanup) }, standIns, { pinVersion: BOUND_PIN_VERSION }), p = await w.issue('TEST-started');
  const relay = await openRelay({ path: w.journalPath, pins: w.native.source.pins, address: w.wallet.address, clockMs }, { ownProcess });
  cleanups.push(() => relay.close());
  const hand = walletHand(w.wallet, { clockMs }), { source } = w.native, { payload } = w.coordinates.get(p.operationId);
  const s = { w, p, relay, hand, source, payload, proofsAsked: 0, lease: async (named) => relay.lease(named && await hand.names(named), [hand.headers(), hand.headers()]),
    confirm: (tx) => relay.confirm(tx, hand.headers()),
    broadcast: (lease, tx, confirmation) => relay.broadcast(lease.leaseId, tx.hash, confirmation, hand.headers()),
    claimed: () => source.nativeTransferClaimed(w.wallet.address, payload),
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId }),
    // The source's own cancellation, with a proof that always says nothing was sent: only the lane's lock or a claim can stop it.
    cancelAtSource: () => source.cancelNativeTransfer({ address: w.wallet.address, operationId: p.operationId, payload, unissued: async () => { s.proofsAsked += 1; return true; } }) };
  return s;
}

const cancellations = async (w) => (await w.durable.entries()).filter(([key]) => key.startsWith('devnet/cancelled-payments/'));

/** The purchase was not cancelled: it is uncertain, unpaid, never handed out again, and blocks the wallet's next purchase. */
async function assertStillOpen({ w, p }, result, { told = true } = {}) {
  assert.deepEqual([result.cancelled, result.operation.status], [false, 'payment_uncertain']);
  if (told) assert.match(result.message ?? '', MAY_BE_ON_ITS_WAY);
  assert.deepEqual(await cancellations(w), [], 'no cancellation is recorded');
  await assert.rejects(w.service.prepareHandoff({ operationId: p.operationId, token: p.token }), code('invalid_state'));
  await assert.rejects(w.handOff('TEST-blocked', { createNonce: p.createNonce }), code('unresolved_payment'));
  assert.equal(w.sends(), 0, 'the purchase service sends nothing');
}

/** The node has included `tx`: the recheck finds it in the journal and the purchase counts as paid by it. */
async function assertPaidBy({ w, p }, tx) {
  w.node.set(p, { hash: tx.hash });
  w.native.transaction.content = structuredClone(tx.content);
  const { operation, verification } = await w.recheck(p);
  assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', tx.hash]);
}

for (const ownProcess of [false, true]) {
  test(`a purchase is not cancelled once the wallet holds a signature lease for its payment, lease in another process: ${ownProcess}`, async (t) => {
    const s = await handedOff(t, { ownProcess });
    const { leaseId } = await s.lease(s.payload);
    await assertStillOpen(s, await s.cancel());
    assert.equal(s.w.history(s.p).findLast((event) => event.type === 'payment_uncertain').data.claimed, 'signature-lease');
    await s.relay.release(leaseId);
    assert.equal(await s.claimed(), null, 'a released lease leaves no claim');
    assert.deepEqual(await s.relay.sent(), NOTHING);
  });
}

test('a purchase whose cancellation met a live lease is cancelled once that lease ended with nothing signed, and frees the wallet', async (t) => {
  const s = await handedOff(t), { leaseId } = await s.lease(s.payload);
  await assertStillOpen(s, await s.cancel());
  await s.relay.release(leaseId);
  assert.equal(await s.claimed(), null, 'no lease is left');
  assert.deepEqual(await s.relay.sent(), NOTHING);
  const ended = await s.cancel();
  assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled']);
  await assert.rejects(s.lease(s.payload), code('payment_cancelled'));
  const next = await nextPayment(s), tx = s.hand.sign(next), lease = await s.lease(next);
  assert.equal((await s.broadcast(lease, tx, await s.confirm(tx))).result, 200, 'the wallet pays the next purchase');
  assert.deepEqual(await s.relay.sent(), once(tx));
});

const changed = (payload, change) => buildNativeTransferPayload({ from: payload.content.from, to: payload.content.to, amountOs: payload.content.amount,
  nonce: payload.content.nonce, timestamp: NOW, encoding: 'os-string', ...change });
const agreementCreate = ({ w, source, payload }) => {
  const storageAddress = `stor-${'e'.repeat(40)}`;
  const create = buildStorageProgramCreatePayload({ from: w.wallet.address, storageAddress, programName: 'TEST-agreement', logicalAddress: 'TEST-agreement', signedListing: { TEST: 'agreement' }, nonce: payload.content.nonce, timestamp: NOW });
  Object.assign(create.content, { network: source.pins.network, chainIdentity: source.pins.chainIdentity });
  Object.assign(create.content.data[1].metadata, { artifactKind: 'Agreement', networkBinding: structuredClone(source.transportBinding) });
  return create;
};
const nextPayment = async ({ w, p }) => w.coordinates.get((await w.issue('TEST-next', { createNonce: p.expectedNonce }, p)).operationId).payload;
for (const [name, prepare] of [
  ['the next Agreement CREATE at the same transaction number', agreementCreate],
  ['the next purchase\'s payment of the same amount to the same payee', nextPayment],
  ['a payment of another amount at the same transaction number', (s) => changed(s.payload, { amountOs: '2500000001' })],
  ['a payment to another payee at the same transaction number', (s) => changed(s.payload, { to: OTHER_PAYEE })],
]) {
  test(`cancelling a payment stops that transfer only and leaves the wallet free to send ${name}`, async (t) => {
    const s = await handedOff(t);
    const ended = await s.cancel();
    assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled']);
    await assert.rejects(s.lease(s.payload), code('payment_cancelled'));
    const next = await prepare(s), tx = s.hand.sign(next);
    const lease = await s.lease(next.content.type === 'native' ? next : undefined);
    assert.equal((await s.broadcast(lease, tx, await s.confirm(tx))).result, 200);
    assert.deepEqual(await s.relay.sent(), once(tx));
    assert.equal(s.w.operation(s.p).status, 'cancelled');
  });
}

test('a lease asked for in another process while a cancellation is being recorded waits for it and is refused', async (t) => {
  const s = await handedOff(t, { ownProcess: true });
  let recording, leasing;
  // Held at the journal read under the wallet lane's lock: an earlier read, before the lock, keeps no lease away.
  const entering = laneAnswer(s.w.native.journal, () => { recording = s.w.holdEntries(); }), cancelling = s.cancel();
  try {
    assert.equal(await Promise.race([entering, ended(cancelling)]), 'entered');
    await assertHeld(recording.reached, cancelling);
    const answer = s.relay.laneAnswer();
    leasing = outcome(s.lease(s.payload));
    await assertWaitsForLane(answer, leasing);
  } finally { recording?.release(); }
  assert.equal((await cancelling).cancelled, true);
  assert.deepEqual(await leasing, { code: 'payment_cancelled' });
  assert.equal(await s.claimed(), null);
  assert.deepEqual(await s.relay.sent(), NOTHING);
});

test('a cancellation asked for while another process is granting a lease waits for it and is refused', async (t) => {
  const s = await handedOff(t, { ownProcess: true });
  await s.relay.arm('claim');
  const leasing = outcome(s.lease(s.payload));
  let cancelling;
  try {
    await assertHeld(s.relay.reached(), leasing);
    assert.equal(await s.claimed(), null, 'the claim is not written yet');
    const answer = laneAnswer(s.w.native.journal);
    cancelling = s.cancel();
    await assertWaitsForLane(answer, cancelling);
  } finally { await s.relay.letGo(); }
  assert.ok((await leasing).value?.leaseId);
  await assertStillOpen(s, await cancelling);
  assert.equal(await s.claimed(), 'signature-lease');
});

test('a payment one process leases, confirms and sends is never cancelled by another process on the same journal and goes out once', async (t) => {
  const s = await handedOff(t, { ownProcess: true }), tx = s.hand.sign(s.payload);
  const lease = await s.lease(s.payload);
  assert.deepEqual(await s.cancelAtSource(), { cancelled: false, claimed: 'signature-lease' }, 'before the confirmation');
  const confirmation = await s.confirm(tx);
  assert.deepEqual(await s.cancelAtSource(), { cancelled: false, claimed: 'signature-lease' }, 'after the confirmation');
  await s.broadcast(lease, tx, confirmation);
  assert.deepEqual(await s.cancelAtSource(), { cancelled: false, claimed: 'broadcast-accepted' }, 'after the broadcast');
  await assertStillOpen(s, await s.cancel());
  assert.deepEqual(await s.relay.sent(), once(tx));
  await assertPaidBy(s, tx);
});

for (const [name, point, recorded] of [
  ['before its record is written', 'getAddressNonce', null],
  ['while the node is answering it', 'broadcastTx', 'broadcast-started'],
]) {
  test(`a broadcast under way is not cancelled under it ${name}, though its lease has expired`, async (t) => {
    // The relay's clock is behind: its 30-second lease has run out for the purchase service while the broadcast is running.
    const s = await handedOff(t, { clockMs: -40_000 }), tx = s.hand.sign(s.payload);
    const lease = await s.lease(s.payload), confirmation = await s.confirm(tx);
    assert.equal(await s.claimed(), null, 'the lease has expired');
    s.relay.arm(point);
    const sending = s.broadcast(lease, tx, confirmation);
    let refused, cancelling;
    try {
      await assertHeld(s.relay.reached(), sending);
      refused = await s.cancel(); // the purchase service refuses at once: its records show a confirmation that may have reached the node
      assert.equal(await s.claimed(), recorded, 'what the journal shows of the broadcast while it is held');
      const answer = laneAnswer(s.w.native.journal);
      cancelling = s.cancelAtSource();
      await assertWaitsForLane(answer, cancelling);
    } finally { s.relay.letGo(); }
    assert.equal((await sending).result, 200);
    assert.deepEqual(await cancelling, { cancelled: false, claimed: 'broadcast-accepted' });
    assert.equal(s.proofsAsked, 0, 'the cancellation did not get past the lane while the broadcast held it');
    await assertStillOpen(s, refused, { told: recorded !== null });
    await assert.rejects(s.lease(s.payload), code('outcome_unknown'), 'it is read back only');
    assert.deepEqual(s.relay.sent(), once(tx));
    await assertPaidBy(s, tx);
  });
}

for (const [name, change] of [
  ['another amount', { amountOs: '2500000001' }], ['another payee', { to: OTHER_PAYEE }], ['another transaction number', { nonce: 3 }],
  ['the same terms with another time', { timestamp: NOW + 1 }],
]) {
  test(`a wallet that names its payment and signs one with ${name} is refused before the node sees it`, async (t) => {
    const s = await handedOff(t);
    await s.lease(s.payload);
    await assert.rejects(s.confirm(s.hand.sign(changed(s.payload, change))), code('transfer_mismatch'));
    assert.deepEqual(s.relay.sent(), NOTHING);
    assert.equal(await s.claimed(), 'signature-lease', 'the named payment stays claimed');
  });
}

test('a wallet that names the next payment and signs a cancelled one is refused before the node sees it', async (t) => {
  const s = await handedOff(t);
  assert.equal((await s.cancel()).cancelled, true);
  await s.lease(await nextPayment(s));
  await assert.rejects(s.confirm(s.hand.sign(s.payload)), code('transfer_mismatch'));
  assert.deepEqual(s.relay.sent(), NOTHING);
  assert.equal(s.w.operation(s.p).status, 'cancelled');
});

test('a lease that names no payment claims it at its confirmation, so another process does not cancel it and it goes out once', async (t) => {
  const s = await handedOff(t, { ownProcess: true }), tx = s.hand.sign(s.payload), lease = await s.lease();
  assert.equal(await s.claimed(), null, 'the lease alone claims nothing');
  const confirmation = await s.confirm(tx);
  assert.equal(await s.claimed(), 'signature-lease');
  await assertStillOpen(s, await s.cancel());
  await s.broadcast(lease, tx, confirmation);
  assert.deepEqual(await s.relay.sent(), once(tx));
  await assertPaidBy(s, tx);
});

test('a payment cancelled under a lease that names none is refused at its confirmation before the node sees it', async (t) => {
  const s = await handedOff(t, { ownProcess: true });
  await s.lease();
  assert.equal((await s.cancel()).cancelled, true);
  await assert.rejects(s.confirm(s.hand.sign(s.payload)), code('payment_cancelled'));
  assert.deepEqual(await s.relay.sent(), NOTHING);
  assert.equal(await s.claimed(), null);
});
