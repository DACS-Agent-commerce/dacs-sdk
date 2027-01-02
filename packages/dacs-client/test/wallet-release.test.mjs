// What frees a buyer's wallet once a native payment was handed to it, and what keeps the purchase open: through the real
// purchase service, protocol, stores, wallet journal, native transport and effect boundary. Keys, funds, the seller, the listing
// and the node are synthetic, and nothing leaves this process or the child processes it starts.
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { networkInfoBeforeNonceFork } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { sender, signedTransfer, walletPaymentContent } from './helpers/signed-transfer.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { decideWalletRelease, purchaseShowsPayment } = await import('../src/devnet-demo/issued-readback.mjs');
const { PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } = await import('../src/index.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { SDK_GAS_OS, signedGasAndFeesOs } = await import('../src/wallet/signed-write-fees.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const OTHER = 'b2'.repeat(32);
const LEASE_AGE_MS = 60_000; // longer ago than any lease of this transport lasts
const code = (expected) => (error) => error?.code === expected;
const uncertain = code('payment_recovery_uncertain');
const FREE = 'no_transaction_reported';

async function issued(t, options = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ...options });
  return { w, p: await w.issue('TEST-payment') };
}
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const verifyDeal = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash });
const recheck = (w, p) => w.recheck(p).then(({ verification }) => verification.outcome, (error) => { assert.ok(uncertain(error), `${error.code} ${error.message}`); return error.code; });
const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const isIntent = (key) => key.startsWith('devnet/native-transfer/');
const statesOf = async (w) => (await createEffectHistory({ journal: w.durable }).readLane({ lane: laneOf(w) })).map((record) => record.state);
const eventsOf = (w, p, type) => w.history(p).filter((event) => event.type === type);
const usedByWallet = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash);

let purchases = 0;
const nextKey = () => `TEST-next-${purchases++}`;
// The purchase cannot be cancelled and its wallet gets no other payment.
async function staysOpen(w, p, why) {
  assert.equal((await cancel(w, p)).cancelled, false, why);
  assert.equal(w.operation(p).status, 'payment_uncertain', why);
  await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'), why);
}
// The purchase blocks the wallet until it is cancelled; the next purchase is then handed out, paid once and settled.
async function canBeCancelled(w, p, why) {
  await assert.rejects(w.handOff(nextKey(), { createNonce: p.createNonce }), code('unresolved_payment'), why);
  const ended = await cancel(w, p);
  assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled'], why);
  const { payloadHash, nonceFence } = w.coordinates.get(p.operationId);
  assert.deepEqual(w.history(p).slice(-2).map(({ type, data }) => [type, data.nonceFence, data.payloadHash]), [
    ['payment_close_checked', nonceFence, payloadHash], ['cancelled', nonceFence, undefined],
  ], why);
  const next = await w.issue(nextKey(), { createNonce: p.expectedNonce });
  assert.equal(w.operation(next).status, 'payment_handoff', why);
  const nextRequest = await signPayment(w, next), relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  try { await sendPayment(relay, nextRequest); } finally { await relay.transport.close(); }
  assert.deepEqual([relay.confirms, relay.broadcasts], [[nextRequest.hash], [nextRequest.hash]], why);
  w.node.set(next, { ...nextRequest.tx, mode: 'executed' });
  w.chainNonce = next.expectedNonce;
  const settled = await w.reportPortal(next, nextRequest.hash);
  assert.deepEqual([settled.operation.status, settled.verification.outcome], ['settled_verified', 'verified'], why);
  assert.equal((await verifyDeal(w, next, nextRequest.hash)).verification.outcome, 'verified', why);
  const nextCoords = w.coordinates.get(next.operationId);
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).verifiedAt], ['cancelled', null], why);
  assert.deepEqual([w.operation(next).status, nextCoords.reportedTxHash, nextCoords.verifiedAt !== null], ['settled_verified', nextRequest.hash, true], why);
  assert.equal(eventsOf(w, next, 'settled_verified').length, 1, why);
  assert.deepEqual(usedByWallet(w), [nextRequest.hash], why);
  assert.equal(w.sends(), 0, why);
}

// ---- the harmful order ----

// The wallet signs, the node confirms the bytes, and the host stops just before the broadcast.
async function confirmedThenWithheld(t, { cutLane = false } = {}) {
  const { w, p } = await issued(t);
  let stopping = true, stop = false, laneAtFailedIntent;
  const grants = createReopenGrants(), request = await signPayment(w, p);
  const journal = cutLane ? { ...w.durable, put(key, row) {
    if (key === laneOf(w) && row.stage === 'failed') throw new Error('TEST-lane-save');
    return w.durable.put(key, row);
  }, async putPaymentPair(lane, key, row, expected) {
    // A legacy refusal saved the failed intent before the lane write failed.
    if (stop && lane === laneOf(w) && key === `devnet/native-transfer/${request.hash}` && row.stage === 'failed') {
      await w.durable.put(key, row);
      throw new Error('TEST-lane-save');
    }
    await w.durable.putPaymentPair(lane, key, row, expected);
  } } : w.durable;
  const relay = openPaymentRelay(journal, { nonce: () => w.chainNonce, stopped: () => stop, reopenGrants: { consume: grants.consume },
    onWrite: (key, row) => {
      if (!isIntent(key)) return;
      if (stopping && row.stage === 'broadcast-started') stop = true;
      if (!cutLane && row.stage === 'failed') laneAtFailedIntent ??= w.durable.get(laneOf(w));
    } });
  t.after(() => relay.transport.close());
  await assert.rejects(sendPayment(relay, request), code('writes_stopped'));
  if (!cutLane) assert.equal((await laneAtFailedIntent).stage, 'failed');
  assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], []]);
  w.node.set(p, { ...request.tx, mode: 'not-found' });
  return { w, p, relay, request, grants, resume: () => { stopping = stop = false; } };
}

test('a passive lookup keeps an interrupted withhold issued and only the buyer recheck repairs it', async t => {
  const { w, p, request, relay } = await confirmedThenWithheld(t, { cutLane: true });
  const lane = laneOf(w), intent = `devnet/native-transfer/${request.hash}`;
  const stages = async () => [(await w.durable.get(lane)).stage, (await w.durable.get(intent)).stage];
  const lookup = async () => {
    const calls = w.native.calls.length;
    const found = await w.protocol.readIssuedPaymentForHandoff(w.operation(p));
    assert.deepEqual([found.status, found.hash, found.journalStage], ['issued', request.hash, 'failed']);
    assert.equal(w.native.calls.length, calls);
    assert.deepEqual(await stages(), ['broadcast-started', 'failed']);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  };
  await lookup();
  await w.restart();
  await lookup();
  await w.recheck(p);
  assert.deepEqual(await stages(), ['failed', 'failed']);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, request.hash);
  assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
  assert.deepEqual([relay.broadcasts, w.sends(), usedByWallet(w)], [[], 0, []]);
});

for (const reported of [false, true]) {
  test(`a payment the node confirmed before its broadcast was withheld keeps the wallet blocked and settles its own purchase when it lands later, wallet error reported: ${reported}`, async (t) => {
    const { w, p, request } = await confirmedThenWithheld(t);
    if (reported) await w.reportWalletError(p);
    await staysOpen(w, p);
    // The node held the confirmed bytes and includes them after all.
    w.node.set(p, { ...request.tx, mode: 'executed' });
    w.chainNonce = p.expectedNonce;
    assert.equal(await recheck(w, p), 'verified');
    assert.equal(w.operation(p).status, 'settled_verified');
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, request.hash);
  });
}

test('a purchase whose cancel was refused is paid once by resuming the same signed bytes, and then settles', async (t) => {
  const { w, p, relay, request, grants, resume } = await confirmedThenWithheld(t);
  await w.reportWalletError(p);
  await staysOpen(w, p);
  resume();
  const { operationId, lane } = (await createEffectHistory({ journal: w.durable }).readLane({ lane: laneOf(w) }))[0];
  await relay.transport.reopenWithheldBroadcast({ capability: grants.register({ operationId, lane, hash: request.hash }), signRpc: async (message) => w.wallet.signHex(message).slice(2) });
  assert.deepEqual(relay.broadcasts, [request.hash]);
  w.node.set(p, { ...request.tx, mode: 'executed' });
  w.chainNonce = p.expectedNonce;
  assert.equal(await recheck(w, p), 'verified');
  assert.equal(w.operation(p).status, 'settled_verified');
});

for (const confirm of ['silent', 'refuse']) {
  test(`a payment whose confirmation the node answers with ${confirm === 'silent' ? 'nothing' : 'a refusal'} keeps the wallet blocked, also after a restart`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p), relay = openPaymentRelay(w.durable, { confirm });
    await assert.rejects(sendPayment(relay, request));
    await relay.transport.close();
    assert.deepEqual([relay.confirms, relay.broadcasts, (await statesOf(w)).slice(0, 2)], [[request.hash], [], ['signed', 'confirm-started']]);
    w.node.set(p, { hash: request.hash, mode: 'not-found' });
    assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
    await staysOpen(w, p);
    await w.restart();
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.equal(await recheck(w, p), 'payment_recovery_uncertain');
    await staysOpen(w, p);
  });
}

// ---- one stop at each state of the dispatch history ----

const SIGNED = [['p1', 'signed']], CONFIRMING = [...SIGNED, ['p1', 'confirm-started']];
const SENDING = [...CONFIRMING, ['p1', 'confirm-acknowledged'], ['p2', 'signed'], ['p2', 'dispatch-started']];
const HISTORIES = [
  ['signed', SIGNED, true],
  ['signed-held', [...SIGNED, ['p1', 'signed-held']], true],
  ['a second signed pass', [...SIGNED, ['p1', 'signed-held'], ['p2', 'signed']], false],
  ['confirm-started', CONFIRMING, false],
  ['confirm-started of held bytes', [...SIGNED, ['p1', 'signed-held'], ['p2', 'signed'], ['p2', 'confirm-started']], false],
  ['confirm-withheld', [...CONFIRMING, ['p1', 'confirm-withheld']], false],
  ['confirm-unknown', [...CONFIRMING, ['p1', 'confirm-unknown']], false],
  ['confirm-acknowledged', [...CONFIRMING, ['p1', 'confirm-acknowledged']], false],
  ['dispatch-started', SENDING, false],
  ['dispatch-withheld', [...SENDING, ['p2', 'dispatch-withheld']], false],
  ['dispatch-unknown', [...SENDING, ['p2', 'dispatch-unknown']], false],
  ['dispatch-acknowledged', [...SENDING, ['p2', 'dispatch-acknowledged']], false],
];
for (const [state, passes, free] of HISTORIES) {
  for (const reported of [false, true]) {
    test(`a stop at ${state} ${free ? 'can be cancelled and frees the wallet' : 'keeps the wallet blocked'}, wallet error reported: ${reported}, also after a restart`, async (t) => {
      const { w, p } = await issued(t), request = await signPayment(w, p);
      await w.recordPasses(request.tx, passes);
      w.node.set(p, { hash: request.hash, mode: 'not-found' });
      if (reported) assert.equal((await w.reportWalletError(p)).operation.status, free ? 'payment_handoff' : 'payment_uncertain');
      if (!free) await staysOpen(w, p);
      await w.restart();
      assert.equal(await recheck(w, p), free ? FREE : 'payment_recovery_uncertain');
      if (free) await canBeCancelled(w, p); else await staysOpen(w, p);
      assert.equal(w.sends(), 0);
    });
  }
}

test('a wallet process killed right after it saved its signature leaves a payment that can be cancelled once its lease has ended', async (t) => {
  const { w, p } = await issued(t), clock = NOW - LEASE_AGE_MS, request = await signPayment(w, p, { clock });
  const { signal, stderr } = await relayChild({ journalPath: w.journalPath, clock, request, killAt: 'signed' });
  assert.equal(signal, 'SIGKILL', stderr);
  await w.restart();
  assert.deepEqual(await statesOf(w), ['signed']);
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  await w.reportWalletError(p);
  assert.equal(await recheck(w, p), FREE);
  await canBeCancelled(w, p);
});

test('a wallet process killed while the node was confirming its payment leaves the wallet blocked', async (t) => {
  const { w, p } = await issued(t), clock = NOW - LEASE_AGE_MS, request = await signPayment(w, p, { clock });
  const { signal, stderr } = await relayChild({ journalPath: w.journalPath, clock, request, killAt: 'confirm-started' });
  assert.equal(signal, 'SIGKILL', stderr);
  await w.restart();
  assert.equal(w.operation(p).status, 'payment_handoff');
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  assert.equal(await recheck(w, p), 'payment_recovery_uncertain');
  await staysOpen(w, p);
});

// The cases above lack a signed reference height. With one, only a missing reply can enter the proof.
for (const confirm of ['silent', 'refuse', 'stopped']) {
  test(`a signed payment at height 100 after the confirmation was ${confirm}: exact restart, cancel and proof results`, async t => {
    const { w, p } = await issued(t), clock = NOW - LEASE_AGE_MS;
    const request = await signPayment(w, p, { clock, change: { reference_block: 100 } });
    if (confirm === 'stopped') {
      const { signal, stderr } = await relayChild({ journalPath: w.journalPath, clock, request, killAt: 'confirm-started' });
      assert.equal(signal, 'SIGKILL', stderr);
    } else {
      const relay = openPaymentRelay(w.durable, { confirm, now: () => clock, nonce: () => 1 });
      try { await assert.rejects(sendPayment(relay, request)); } finally { await relay.transport.close(); }
      assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], []]);
      assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
      await staysOpen(w, p);
    }
    await w.restart();
    assert.equal(w.operation(p).status, confirm === 'stopped' ? 'payment_handoff' : 'payment_uncertain');
    const chain = createReferenceBlockNode({ reviewed: true, address: request.address, signHex: w.wallet.signHex, notFoundMode: '404', head: 111 });
    chain.number = 1;
    w.readNode = async (message, data) => {
      if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
      const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
      if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      return Response.json(answer);
    };
    for (const advance of [0, 0, 15, 1]) {
      chain.later(advance);
      if (confirm === 'refuse') {
        assert.equal(await recheck(w, p), 'payment_recovery_uncertain');
        await staysOpen(w, p);
        assert.equal(await w.durable.get(`devnet/native-transfer/${request.hash}`), undefined);
      } else if (advance === 1) {
        assert.equal(await recheck(w, p), 'never_executed');
        assert.equal(w.operation(p).status, 'payment_uncertain');
        await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
        const ended = await cancel(w, p);
        assert.deepEqual([ended.cancelled, ended.operation.status], [true, 'cancelled']);
      } else {
        assert.equal(await recheck(w, p), 'awaiting_inclusion');
        assert.equal(w.operation(p).status, 'broadcast_reported');
        await assert.rejects(cancel(w, p), code('invalid_state'));
        await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
      }
      assert.equal(w.sends(), 0);
    }
  });
}

// ---- one doubt at a time about bytes that were only signed ----

const nodeAnswers = (statusAnswer) => (w) => { w.native.statusAnswer = statusAnswer; };
for (const [doubt, spoil] of [
  ['the dispatch history cannot be read', (w) => w.durable.put(`eb/${encodeURIComponent(laneOf(w))}/TEST-not-a-record`, {})],
  ['two signed transactions carry it', async (w, p) => w.recordPasses((await signPayment(w, p, { change: { timestamp: NOW + 1 } })).tx, SIGNED)],
  ['a live claim names it', (w, p) => w.claimRow(p)],
  ['the source reads its nonce as used', (w, p) => { w.sourceNonce = p.expectedNonce; }],
  ['the source reads a nonce below the saved one', (w, p) => { w.sourceNonce = p.createNonce - 1; }],
  ['the nonce cannot be read', (w) => { w.sourceNonce = 'TEST-malformed'; }],
  ['the node holds it pending', nodeAnswers({ state: 'pending' })],
  ['the node includes it', nodeAnswers({ state: 'included', blockNumber: 7 })],
  ['the node says more than unknown', nodeAnswers({ state: 'unknown', blockNumber: 7 })],
  ['the status cannot be read', nodeAnswers(null)],
  ['a lane row names it', (w, p, { hash }) => w.sendRecorded(p, { hash, laneOnly: true, stage: 'failed' })],
]) {
  for (const reported of [false, true]) {
    test(`a payment that was only signed keeps the wallet blocked when ${doubt}, wallet error reported: ${reported}`, async (t) => {
      const { w, p } = await issued(t), request = await signPayment(w, p);
      await w.recordPasses(request.tx, SIGNED);
      w.node.set(p, { hash: request.hash, mode: 'not-found' });
      await spoil(w, p, request);
      if (reported) assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
      await staysOpen(w, p);
      assert.equal(await recheck(w, p), 'payment_recovery_uncertain');
      assert.equal(w.sends(), 0);
    });
  }
}

test('a payment signed under another pin version keeps the wallet blocked', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, SIGNED, { signedUnder: 'TEST-retired-pin' });
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  await staysOpen(w, p);
});

for (const [name, start] of [
  ['a lease claims it', (w, p) => w.claimRow(p)],
  ['its confirmation starts', (w, p, { tx }) => w.recordPasses(tx, CONFIRMING.slice(1))],
]) {
  test(`a signed payment is not cancelled when ${name} while the cancel reads the node`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await w.recordPasses(request.tx, SIGNED);
    w.node.set(p, { hash: request.hash, mode: 'not-found' });
    const hold = w.holdNodeRead(), pending = cancel(w, p);
    await Promise.race([hold.reached, pending.then(() => assert.fail('the cancel finished without asking the node'))]);
    await start(w, p, request);
    hold.release();
    assert.equal((await pending).cancelled, false);
    await staysOpen(w, p);
  });
}

// ---- a source that does not send ----

for (const restart of [false, true]) {
  test(`a declined payment can be cancelled and the same Listing bought without review, restart: ${restart}`, async t => {
    const { w, p } = await issued(t);
    await w.reportWalletError(p);
    assert.equal((await cancel(w, p)).cancelled, true);
    if (restart) await w.restart();
    const next = await w.issue(nextKey(), { createNonce: p.expectedNonce });
    assert.equal(w.operation(next).state.acknowledgedPaidOrders, undefined);
    assert.equal(w.sends(), 0);
  });
}

const NEVER_SIGNED = async () => {};
const SIGNED_ONLY = async (w, p) => { const request = await signPayment(w, p); await w.recordPasses(request.tx, SIGNED); w.node.set(p, { hash: request.hash, mode: 'not-found' }); };
const BEFORE = [['declined', NEVER_SIGNED, false], ['declined with a reported error', NEVER_SIGNED, true], ['signed', SIGNED_ONLY, false], ['signed with a reported error', SIGNED_ONLY, true]];
const rejecting = () => Promise.reject(new Error('TEST-late-reader'));
for (const [answers, signedLane] of [
  ['with no relay reader', undefined],
  ['when the reader answers signed', () => 'signed'],
  ['when the reader throws', () => { throw new Error('TEST-reader-failed'); }],
  ['when the reader answers a promise of unsigned', async () => 'unsigned'],
  ['when the reader answers a promise that rejects', rejecting],
  ['when the reader answers something else', () => true],
]) {
  test(`a payment handed to a wallet whose source does not send stays open ${answers}, whether it was declined, reported or signed`, async (t) => {
    for (const [name, seed, reported] of BEFORE) {
      const { w, p } = await issued(t, { ownRpc: false, signedLane });
      await seed(w, p);
      if (reported) assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain', name);
      assert.equal(await recheck(w, p), 'payment_recovery_uncertain', name);
      await staysOpen(w, p, name);
    }
  });
}

test('a payment handed to a wallet whose source does not send can be cancelled when the relay reader answers unsigned, also after a restart', async (t) => {
  for (const [name, seed, reported] of BEFORE) {
    const asked = [];
    const { w, p } = await issued(t, { ownRpc: false, signedLane: (request) => { asked.push(request); return 'unsigned'; } });
    await seed(w, p);
    if (reported) assert.equal((await w.reportWalletError(p)).operation.status, 'payment_handoff', name);
    await w.restart();
    await canBeCancelled(w, p, name);
    assert.deepEqual(new Set(asked.map((request) => JSON.stringify(request))), new Set([JSON.stringify({ operationId: p.operationId, kind: 'native' })]), name);
  }
});

for (const ownRpc of [false, true]) {
  test(`a relay reader that answers signed at its second read, under the payer's lane lock, keeps the wallet blocked, source sends itself: ${ownRpc}`, async (t) => {
    const answers = ['unsigned'];
    const { w, p } = await issued(t, { ownRpc, signedLane: () => answers.shift() ?? 'signed' });
    await staysOpen(w, p);
    assert.deepEqual(answers, []);
  });
}

test('an unsigned answer of the relay reader frees nothing by itself: the source\'s own history still decides', async (t) => {
  for (const ownRpc of [false, true]) {
    const { w, p } = await issued(t, { ownRpc, signedLane: () => 'unsigned' }), request = await signPayment(w, p);
    await w.recordPasses(request.tx, CONFIRMING);
    w.node.set(p, { hash: request.hash, mode: 'not-found' });
    await staysOpen(w, p);
  }
});

test('a purchase that was never handed to a wallet is cancelled whatever sends its payments', async (t) => {
  const { w } = await issued(t, { ownRpc: false, signedLane: () => 'signed' });
  const waiting = await w.seedCommitted('TEST-never-handed-out', { createNonce: w.chainNonce });
  assert.equal((await cancel(w, waiting)).cancelled, true);
});

test('a relay reader that is not a function is refused when the protocol is composed', async (t) => {
  for (const signedLane of ['unsigned', {}, null]) await assert.rejects(retainedLaneWorld(t, standIns, { signedLane }), { name: 'TypeError', message: 'signedLane must be a function' });
});

// ---- signs of a payment in the purchase's own records ----

function answered(w, p, signer, amount) {
  const { payload } = w.coordinates.get(p.operationId);
  const prepared = { ...payload.content, from: signer.address };
  if (amount) {
    prepared.amount = amount;
    prepared.data = ['native', { nativeOperation: 'send', args: [prepared.to, amount] }];
  }
  const tx = signedTransfer(walletPaymentContent(prepared), signer);
  const body = { ...tx, status: 'confirmed', blockNumber: 7 };
  const observation = { status: 'included', execution: 'executed', nonce: prepared.nonce, txHash: tx.hash, payer: prepared.from,
    payee: prepared.to, amountOs: prepared.amount, blockNumber: 7, sourceDisposition: 'included' };
  w.node.answer(tx.hash, { observation: withTransaction(observation, body), body });
  return tx.hash;
}
const outcomeOf = async (request) => (await request).verification.outcome;
for (const [sign, leave] of [
  ['another transfer reported at its nonce', async (w, p) => { const hash = answered(w, p, w.wallet, '1'); assert.equal(await outcomeOf(verifyDeal(w, p, hash)), 'mismatch_unproven'); }],
  ['a reported hash the node calls failed and confirmed at once', async (w, p) => {
    const tx = w.signedTransfer(p);
    w.node.answer(tx.hash, { observation: { status: 'failed', reason: 'TEST-failed' }, body: { ...tx, status: 'confirmed', blockNumber: 7 } });
    assert.equal(await outcomeOf(verifyDeal(w, p, tx.hash)), 'failed_unconfirmed');
  }],
  ['a reported hash that was rejected', async (w, p) => { const hash = answered(w, p, sender); assert.equal(await outcomeOf(verifyDeal(w, p, hash)), 'pointer_rejected'); }],
  ['a saved hash with no stored report', async (w, p) => { assert.ok(w.coordinates.reportHash(p.operationId, OTHER)); }],
  ['a saved hash that was detached after its readback, with no stored report', async (w, p) => {
    w.coordinates.reportHash(p.operationId, OTHER);
    w.coordinates.recordObservation(p.operationId, { txHash: OTHER }, false);
    w.coordinates.clearRejectedPointer(p.operationId, OTHER);
  }],
  ['a wallet error that named a hash nobody can read', async (w, p) => { await assert.rejects(w.reportWalletError(p, 'TEST-not-a-hash'), code('invalid_tx_hash')); }],
  ['a wallet report of a hash nobody can read', async (w, p) => { await assert.rejects(w.reportPortal(p, 'TEST-not-a-hash'), code('invalid_tx_hash')); }],
  ['a used nonce that verify_deal read, answered older afterwards', async (w, p) => { w.chainNonce = p.expectedNonce; assert.equal(await outcomeOf(verifyDeal(w, p)), 'hash_required'); w.chainNonce = p.createNonce; }],
  ['a used nonce that a cancel read, answered older afterwards', async (w, p) => { w.chainNonce = p.expectedNonce; assert.equal((await cancel(w, p)).cancelled, false); w.chainNonce = p.createNonce; }],
  ['a used nonce that a cancel read after a wallet error, answered older afterwards', async (w, p) => {
    await w.claimRow(p); await w.reportWalletError(p); await w.claimRow(p, { expiresInMs: 0 });
    w.chainNonce = p.expectedNonce; assert.equal((await cancel(w, p)).cancelled, false); w.chainNonce = p.createNonce;
  }],
  ['a used nonce that a recheck of signed bytes read, answered older afterwards', async (w, p) => {
    await SIGNED_ONLY(w, p); w.sourceNonce = p.expectedNonce; assert.equal(await recheck(w, p), 'payment_recovery_uncertain'); w.sourceNonce = undefined;
  }],
]) {
  test(`a purchase whose own records show ${sign} is never cancelled, also after a restart`, async (t) => {
    const { w, p } = await issued(t);
    await leave(w, p);
    await staysOpenForGood(w, p);
    await w.restart();
    await staysOpenForGood(w, p);
  });
}
// As staysOpen; a hash that is still attached is answered by the ordinary settlement path.
async function staysOpenForGood(w, p) {
  const refused = await cancel(w, p).then((result) => result.cancelled, (error) => { assert.equal(error.code, 'invalid_state'); return false; });
  assert.equal(refused, false);
  assert.ok(['payment_uncertain', 'broadcast_reported'].includes(w.operation(p).status), w.operation(p).status);
  await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
}

for (const [sign, saved, data, shows] of [
  ['a saved hash', { reportedTxHash: OTHER }, {}, true],
  ['a saved observation', { observation: { status: 'pending' } }, {}, true],
  ['an event with a hash', {}, { txHash: OTHER }, true],
  ['an event that says a hash was named', {}, { hashNamed: true }, true],
  ['an event with a nonce above the saved one', {}, { nonce: 8 }, true],
  ['an event with the saved nonce', {}, { nonce: 7 }, false],
  ['a hash from before the handoff only', {}, {}, false],
]) {
  test(`${sign} ${shows ? 'alone is' : 'is no'} sign of a payment in the purchase's own records`, () => {
    const events = [{ type: 'TEST-agreement', data: { txHash: OTHER } }, { type: 'payment_handoff', data: {} }, { type: 'TEST-later', data }];
    assert.equal(purchaseShowsPayment({ reportedTxHash: null, observation: null, nonceFence: 7, ...saved }, events), shows);
  });
}

test('a used nonce is put on record once, however often a cancel or recheck asks again', async (t) => {
  const { w, p } = await issued(t);
  w.chainNonce = p.expectedNonce;
  for (let repeat = 0; repeat < 3; repeat++) { await cancel(w, p); await recheck(w, p); }
  assert.deepEqual(eventsOf(w, p, 'payment_nonce_used').map((event) => event.data), [{ nonce: p.expectedNonce }]);
});

test('a hash that is reported and rejected while a cancel is running keeps the purchase open', async (t) => {
  const { w, p } = await issued(t);
  await w.claimRow(p); await w.reportWalletError(p); await w.claimRow(p, { expiresInMs: 0 });
  assert.equal(w.operation(p).status, 'payment_uncertain');
  const hash = answered(w, p, sender);
  // The report runs whole at the cancel's last durable write, before the status can move.
  let reported = null;
  const cancelTransfer = w.native.journal.put;
  w.native.journal.put = async (key, value) => { await cancelTransfer(key, value); if (key.startsWith('devnet/cancelled-payments/')) reported = await outcomeOf(verifyDeal(w, p, hash)); };
  const result = await cancel(w, p);
  assert.equal(reported, 'pointer_rejected');
  assert.deepEqual([result.cancelled, w.operation(p).status], [false, 'payment_uncertain']);
});

for (const status of ['broadcast_reported', 'settled_verified']) {
  test(`a wallet error that is looked up while the payment's hash arrives is not answered as unsent once the purchase is ${status}`, async (t) => {
    const { w, p } = await issued(t);
    const hold = w.holdEntries(), report = w.reportWalletError(p);
    await hold.reached;
    const payment = w.signedTransfer(p);
    w.node.set(p, { ...payment, mode: status === 'settled_verified' ? 'executed' : 'pending' });
    await w.reportPortal(p, payment.hash);
    hold.release();
    const { operation, verification } = await report;
    assert.deepEqual([operation.status, verification], [status, null]);
    assert.deepEqual(eventsOf(w, p, 'handoff_not_issued'), []);
  });
}

// ---- entries that failed in their block ----

test('while the fork is not active a failed block entry of the payment is read neither as paid nor as a used nonce, and the release decision keeps the wallet blocked', async (t) => {
  const { w, p, request } = await confirmedThenWithheld(t);
  w.node.set(p, { ...request.tx, mode: 'failed' });
  Object.assign(w, { networkInfo: networkInfoBeforeNonceFork(), chainNonce: p.createNonce });
  assert.equal((await w.protocol.readIssuedPaymentForHandoff(w.operation(p))).status, 'issued');
  assert.deepEqual(await w.protocol.cancelNativePayment(w.operation(p), w.coordinates.get(p.operationId), w.chainNonce), { cancelled: false, claimed: null });
  assert.notEqual(await recheck(w, p), 'verified');
  assert.notEqual(w.operation(p).status, 'settled_verified');
  assert.deepEqual(eventsOf(w, p, 'payment_nonce_used'), []);
  await assert.rejects(w.handOff(nextKey(), { createNonce: p.createNonce }), code('unresolved_payment'));
});

test('while the fork is not active a failed block entry of another transaction with the payment\'s nonce is read neither as the payment nor as a used nonce', async (t) => {
  const { w, p, request } = await confirmedThenWithheld(t);
  // The node knows only the failed entry; the payer's nonce was not used by it.
  const other = w.signedTransfer(p, { ...request.tx.content, amount: '1', data: ['native', { nativeOperation: 'send', args: [request.tx.content.to, '1'] }] });
  w.node.set(p, { ...other, mode: 'failed' });
  w.native.statusAnswer = { state: 'unknown' };
  Object.assign(w, { networkInfo: networkInfoBeforeNonceFork(), chainNonce: p.createNonce });
  await staysOpen(w, p);
  assert.deepEqual(eventsOf(w, p, 'payment_nonce_used'), []);
  assert.notEqual(await recheck(w, p), 'verified');
  assert.notEqual(w.operation(p).status, 'settled_verified');
});

// The failed payment used its number. Only its own hash, reported or found in the wallet's journal, can show that.
for (const [name, report, ends] of [
  ['a recheck finds its hash in the wallet journal', ({ w, p }) => w.recheck(p), true],
  ['its own hash is reported', ({ w, p, request }) => verifyDeal(w, p, request.hash), true],
  ['a hash is reported that the node does not know', ({ w, p }) => verifyDeal(w, p, OTHER), false],
  ['the hash of another failed transaction of the same terms is reported', ({ w, p, request }) => {
    const other = w.signedTransfer(p, { ...request.tx.content, timestamp: request.tx.content.timestamp + 1 });
    w.node.set(p, { ...other, mode: 'failed' });
    return verifyDeal(w, p, other.hash);
  }, false],
]) {
  test(`a failed payment that used its number saves that reading, is not paid and blocks the wallet, and ${ends ? 'ends once' : 'stays held when'} ${name}`, async (t) => {
    const { w, p, request } = await confirmedThenWithheld(t);
    w.node.set(p, { ...request.tx, mode: 'failed' });
    assert.equal(w.chainNonce, p.expectedNonce);
    await staysOpen(w, p, 'no hash is known');
    assert.ok(w.history(p).some(({ data }) => data?.nonce === p.expectedNonce || data?.usedNonce === p.expectedNonce), 'the used number is saved');
    assert.notEqual((await report({ w, p, request })).verification.outcome, 'verified');
    if (ends) {
      assert.deepEqual([w.operation(p).status, (await cancel(w, p)).cancelled, w.operation(p).status], ['payment_uncertain', true, 'cancelled']);
      await w.handOff(nextKey(), { createNonce: w.chainNonce });
    } else {
      assert.equal(await cancel(w, p).then(({ cancelled }) => cancelled, (error) => { assert.notEqual(error.code, undefined); return false; }), false);
      assert.deepEqual([w.operation(p).status === 'cancelled', eventsOf(w, p, 'cancelled')], [false, []]);
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
    }
    assert.equal(w.table('wallet_nonce_consumptions'), '[]', 'nothing counts as paid');
  });
}

// ---- the decision itself ----

const decide = (w, p, options) => decideWalletRelease({ sourceCapability: w.native.source, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId), events: w.history(p), ...options });

test('the release decision names its proof: nothing signed, or one signed transaction that was never released', async (t) => {
  const { w, p } = await issued(t);
  assert.deepEqual(await decide(w, p), { proof: 'nothing-signed' });
  await SIGNED_ONLY(w, p);
  assert.deepEqual(await decide(w, p), { proof: 'signed-never-released', hash: (await signPayment(w, p)).hash });
});

test('with an earlier decision the release decision asks no node and accepts only the same signed bytes', async (t) => {
  const { w, p } = await issued(t), before = await decide(w, p);
  await SIGNED_ONLY(w, p);
  await assert.rejects(decide(w, p, { earlier: before }), uncertain);
  const earlier = await decide(w, p), asked = w.native.calls.length;
  assert.deepEqual(await decide(w, p, { earlier }), earlier);
  assert.equal(w.native.calls.length, asked);
});

for (const [name, nonceAt] of [['cannot be read', () => null], ['is below the saved one', (p) => p.createNonce - 1], ['is above the saved one', (p) => p.expectedNonce]]) {
  test(`nothing signed does not free the wallet when the payer nonce of the cancel ${name}`, async (t) => {
    const { w, p } = await issued(t);
    await assert.rejects(decide(w, p, { payerNonce: nonceAt(p) }), uncertain);
  });
}

test('a payment is not cancelled while another write of its payer is not read back, and can be once that write failed', async (t) => {
  const { w, p } = await issued(t), nonce = p.expectedNonce + 1;
  await w.sendRecorded(p, { hash: OTHER, nonce });
  assert.equal((await cancel(w, p)).cancelled, false);
  await w.sendRecorded(p, { hash: OTHER, nonce, stage: 'failed' });
  assert.equal((await cancel(w, p)).cancelled, true);
});

for (const [name, prepared, signed] of [['state the amount in whole DEM', 2, 2], ['state an amount nobody can read', '2500000000', 'TEST-amount'],
  ['state the amount as a number, which names no unit', '2500000000', 2500000000]]) {
  test(`signed bytes that ${name} keep the handoff open as a possible payment`, async (t) => {
    const { w, p } = await issued(t), coordinates = w.coordinates.get(p.operationId), { payload } = coordinates;
    const paying = (amount) => ({ ...payload.content, from: w.wallet.address, from_ed25519_address: w.wallet.address, amount, data: ['native', { nativeOperation: 'send', args: [payload.content.to, amount] }] });
    await w.recordPasses({ hash: OTHER, content: paying(signed) }, CONFIRMING);
    await assert.rejects(decide(w, p, { coordinates: { ...coordinates, payload: { ...payload, content: paying(prepared) } } }), uncertain);
  });
}

// ---- after a valid cancel ----

function relayChild(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, CHILD, JSON.stringify(input)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (_code, signal) => resolve({ signal, stdout, stderr }));
  });
}

test('after a valid cancel the signed bytes are refused at the lease, the confirmation, the broadcast and a reopen, also by a second process', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p), grants = createReopenGrants();
  const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce, reopenGrants: { consume: grants.consume } });
  t.after(() => relay.transport.close());
  await w.recordPasses(request.tx, SIGNED);
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  assert.equal((await cancel(w, p)).cancelled, true);
  const { address, tx, hash, headers } = request, capability = grants.register({ operationId: 'TEST-lease', lane: laneOf(w), hash });
  await assert.rejects(leasePayment(relay, request), code('payment_cancelled'));
  await assert.rejects(relay.transport.reopenWithheldBroadcast({ capability, signRpc: async (message) => w.wallet.signHex(message).slice(2) }), code('payment_cancelled'));
  // A lease that names no transfer is granted, and the bytes are then refused at each gate under it.
  const { binding } = await relay.transport.binding({ phase: 'bind', address });
  const { leaseId } = await relay.transport.binding({ phase: 'signature', address, binding });
  await assert.rejects(confirmPayment(relay, request), code('payment_cancelled'));
  await assert.rejects(relay.transport.binding({ phase: 'broadcast', address, leaseId, hash }));
  const confirmation = { result: 200, response: { data: { valid: true, gas_operation: null, transaction: tx } }, require_reply: false, extra: null };
  await assert.rejects(relay.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, headers.shift()));
  await releasePayment(relay, request, leaseId);
  const second = await relayChild({ journalPath: w.journalPath, clock: NOW, request: await signPayment(w, p) });
  assert.equal(second.stdout, JSON.stringify({ outcome: 'payment_cancelled', confirms: [], broadcasts: [] }), second.stderr);
  assert.deepEqual([relay.confirms, relay.broadcasts], [[], []]);
});

test('a cancel is refused while a wallet holds the payment\'s lease, and the send that started goes out once', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p), relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  t.after(() => relay.transport.close());
  const leaseId = await leasePayment(relay, request);
  assert.equal((await cancel(w, p)).cancelled, false, 'the lease names the payment');
  const confirmation = await confirmPayment(relay, request);
  assert.equal((await cancel(w, p)).cancelled, false, 'the payment is confirmed');
  await relay.transport.binding({ phase: 'broadcast', address: request.address, leaseId, hash: request.hash });
  await relay.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, request.headers.shift());
  assert.deepEqual(relay.broadcasts, [request.hash]);
  await staysOpen(w, p);
});

test('a cancel that was kept in the journal but not in the purchase is finished by the next cancel', async (t) => {
  const { w, p } = await issued(t);
  assert.deepEqual(await w.protocol.cancelNativePayment(w.operation(p), w.coordinates.get(p.operationId), w.chainNonce), { cancelled: true, claimed: null });
  await w.restart();
  assert.equal(w.operation(p).status, 'payment_handoff');
  const { from, payload } = w.coordinates.get(p.operationId);
  assert.equal(await w.native.source.nativeTransferCancelled(from, payload), true);
  await canBeCancelled(w, p);
});

// ---- a cancel after a payment that cost all the fees it may ----

const PRICE = { amount: '2.5', amountOs: '2500000000' };

// A purchase stored without the Agreement mode, with its payment already handed to the wallet. The service makes no new one, and
// only such a purchase is offered a release.
async function storedHandoff(w) {
  const { contentHash } = await w.verifier.verify({}), from = w.wallet.address, to = w.seller.address, { amountOs } = PRICE;
  const terms = { buyer: { accountId: w.accountId, wallet: from }, seller: { claim: w.seller.claim, payee: to }, price: PRICE, network: 'testnet', rail: 'demos-native:DEM',
    listing: { listingId: 'TEST-listing', version: 1, contentHash }, domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY } };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: 'TEST-stored', request: {}, status: 'payment_handoff', terms, termsHash: 'd'.repeat(64),
    expiresAt: new Date(NOW + 1_800_000).toISOString() });
  w.chainNonce = 6;
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from, nonceFence: 6, expectedNonce: 7, target: to, amountOs,
    payload: buildNativeTransferPayload({ from, to, amountOs, nonce: 7, timestamp: NOW, encoding: 'os-string' }) });
  return { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}

// The wallet signs the payment so that gas and fees cost exactly `costOs`, and sends it. Its answer to the page is lost.
async function payAtCost(t, w, p, costOs) {
  const signHex = t.mock.method(w.wallet, 'signHex');
  const fee = { network_fee: String(costOs - SDK_GAS_OS), rpc_fee: '0', additional_fee: '0', rpc_address: null };
  const request = await signPayment(w, p, { change: { transaction_fee: fee } }), relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  assert.equal(signedGasAndFeesOs(request.tx.content.transaction_fee), costOs);
  await sendPayment(relay, request);
  await relay.transport.close();
  w.node.set(p, { ...request.tx, mode: 'pending' });
  await w.reportWalletError(p);
  // What the wallet signed, what reached the node, and what the service itself sent.
  const signatures = () => ({ payment: signHex.mock.calls.filter((call) => call.arguments[0] === request.hash).length, all: signHex.mock.callCount() });
  const effects = () => ({ signatures: signatures(), confirms: [...relay.confirms], broadcasts: [...relay.broadcasts], serviceSends: w.sends() });
  assert.deepEqual({ ...effects(), signatures: signatures().payment }, { signatures: 1, confirms: [request.hash], broadcasts: [request.hash], serviceSends: 0 });
  return { request, effects };
}

test('a cancel release at the per-write limit is offered after a payment at the same limit', async (t) => {
  const limitOs = BigInt(PAID_WRITE_FEE_CEILING_OS);
  assert.equal(limitOs, 18_000_000_000n);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION }), p = await storedHandoff(w);
  const { request, effects } = await payAtCost(t, w, p, limitOs), sent = effects(), rows = w.rows();
  assert.equal(w.operation(p).status, 'payment_handoff');
  w.chain.getTransactionFees = async () => limitOs + 1n;
  let answer = null;
  await assert.rejects(cancel(w, p).then((given) => { answer = given; }), code('write-fee-cap'));
  assert.equal(answer, null, 'one OS over the limit offers nothing');
  assert.equal(w.rows(), rows, 'one OS over the limit leaves the purchase as it was');
  assert.deepEqual(effects(), sent, 'one OS over the limit signs and sends nothing');
  // The release costs the whole limit, as the payment did. Counted together they would be over it.
  w.chain.getTransactionFees = async () => limitOs;
  const { release, cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status], [false, 'payment_uncertain']);
  assert.deepEqual([release.content.from, release.content.to], [w.wallet.address, w.wallet.address]);
  assert.equal(release.content.nonce, request.tx.content.nonce, 'only one of the two transactions can land');
  assert.deepEqual(effects(), sent, 'the offer itself signs and sends nothing');
  // The payment is the one that lands: it settles its purchase, and no release is offered any more.
  w.node.set(p, { ...request.tx, mode: 'executed' });
  w.chainNonce = request.tx.content.nonce;
  assert.equal((await verifyDeal(w, p, request.hash)).operation.status, 'settled_verified');
  await assert.rejects(cancel(w, p), code('invalid_state'));
  assert.deepEqual(effects(), sent);
});

test('a sent Agreement payment that cost all the fees left is never offered a release and keeps the wallet held, also after a restart', async (t) => {
  const { w, p } = await issued(t), limitOs = BigInt(paymentFeeCeilingOs(w.operation(p), PAID_WRITE_FEE_CEILING_OS));
  const { effects } = await payAtCost(t, w, p, limitOs), sent = effects();
  assert.equal(w.operation(p).status, 'payment_uncertain');
  for (const restarted of [false, true]) {
    if (restarted) await w.restart();
    const answer = await cancel(w, p), why = `restarted: ${restarted}`;
    assert.deepEqual([answer.cancelled, answer.release, answer.operation.status], [false, undefined, 'payment_uncertain'], why);
    assert.match(answer.message, /^Not cancelled: the wallet had already started sending this payment/, why);
    assert.match(w.service.status(w.accountId, p.operationId, p.token).next, /The payment is unresolved\. Retry is blocked/, why);
    await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'), why);
    assert.deepEqual(effects(), sent, why);
  }
});

// ---- what the buyer is told ----

test('after a decline the help text says that no payment was sent and that the purchase can be cancelled', async (t) => {
  const { w, p } = await issued(t);
  const next = () => w.service.status(w.accountId, p.operationId, p.token).next;
  assert.match(next(), /Confirm it there/);
  await w.reportWalletError(p);
  assert.match(next(), /no payment was sent/i);
  assert.match(next(), /cancel/i);
  assert.doesNotMatch(next(), /Confirm it there/);
});

test('signed-only release reads the current unknown status with its checked height', async t => {
  const { w, p } = await issued(t);
  await SIGNED_ONLY(w, p);
  const check = checkedThroughBlock => {
    w.readNode = message => message === 'getTransactionStatus'
      ? Response.json({ result: 404, require_reply: false, extra: { reason: 'not_found' }, response: { state: 'unknown', checkedThroughBlock } })
      : message === 'getAddressNonce' ? Response.json({ result: 200, response: w.chainNonce }) : undefined;
    return decide(w, p);
  };
  await assert.rejects(check(-1), uncertain);
  assert.deepEqual(await check(7), { proof: 'signed-never-released', hash: (await signPayment(w, p)).hash });
});

const acceptedPayment = tx => ({ result: 200, response: { data: { valid: true, gas_operation: null, transaction: tx } } });

// An ordinary order follows its dispatch history alone, as in Phase 0: a payment that was never sent may be reopened, and a reopen that is not
// used changes nothing about its cancellation. A two-sided order needs its two wallet rows: wallet-release-two-sided.test.mjs runs these cases.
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
  test('a payment reopen that is not used needs independent proof to end the hold after ' + stop, async t => {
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
    const scope = { operationId, lane, hash };
    assert.equal((await relay.transport.reopenEligibility(scope)).status, 'never-transmitted');
    w.node.set(p, { hash, mode: 'not-found' });
    const result = await cancel(w, p);
    if (stop === 'signed') {
      assert.deepEqual([result.cancelled, w.operation(p).status], [true, 'cancelled']);
    } else {
      assert.deepEqual([result.cancelled, w.operation(p).status], [false, 'payment_uncertain']);
      // Only a separate, verified receipt can establish inclusion. Waiting creates no receipt.
      w.node.set(p, { ...tx, mode: 'executed' });
      w.chainNonce = p.expectedNonce;
      assert.equal((await verifyDeal(w, p, hash)).verification.outcome, 'verified');
      assert.equal(w.operation(p).status, 'settled_verified');
      assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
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
  const scope = { operationId: 'TEST-lease', lane, hash };
  assert.equal((await relay.transport.reopenEligibility(scope)).status, 'never-transmitted');
  // An ordinary reopen signs its login to the node before the cancellation is read, as in Phase 0. The node still receives nothing.
  await assert.rejects(relay.transport.reopenWithheldBroadcast({
    capability: grants.register(scope), signRpc: async message => w.wallet.signHex(message),
  }), { code: 'payment_cancelled' });
  assert.deepEqual([relay.confirms, relay.broadcasts, w.operation(p).status], [[], [], 'cancelled']);
});
