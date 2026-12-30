// What frees a buyer's wallet once a native payment was handed to it, and what keeps the purchase open: through the real
// purchase service, protocol, stores, wallet journal, native transport and effect boundary. Keys, funds, the seller, the listing
// and the node are synthetic, and nothing leaves this process or the child processes it starts.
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
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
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
  const next = await w.issue(nextKey(), { createNonce: p.expectedNonce }, p);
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

// ---- one doubt at a time about bytes that were only signed ----

const nodeAnswers = (statusAnswer) => (w) => { w.native.statusAnswer = statusAnswer; };

// ---- a source that does not send ----

const NEVER_SIGNED = async () => {};
const SIGNED_ONLY = async (w, p) => { const request = await signPayment(w, p); await w.recordPasses(request.tx, SIGNED); w.node.set(p, { hash: request.hash, mode: 'not-found' }); };
const BEFORE = [['declined', NEVER_SIGNED, false], ['declined with a reported error', NEVER_SIGNED, true], ['signed', SIGNED_ONLY, false], ['signed with a reported error', SIGNED_ONLY, true]];
const rejecting = () => Promise.reject(new Error('TEST-late-reader'));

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
// As staysOpen; a hash that is still attached is answered by the ordinary settlement path.
async function staysOpenForGood(w, p) {
  const refused = await cancel(w, p).then((result) => result.cancelled, (error) => { assert.equal(error.code, 'invalid_state'); return false; });
  assert.equal(refused, false);
  assert.ok(['payment_uncertain', 'broadcast_reported'].includes(w.operation(p).status), w.operation(p).status);
  await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
}

// ---- the decision itself ----

const decide = (w, p, options) => decideWalletRelease({ sourceCapability: w.native.source, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId), events: w.history(p), ...options });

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




// The failed payment used its number. Only its own hash, reported or found in the wallet's journal, can show that.
for (const [name, report, own] of [
  ['a recheck finds its hash in the wallet journal', ({ w, p }) => w.recheck(p), true],
  ['its own hash is reported', ({ w, p, request }) => verifyDeal(w, p, request.hash), true],
  ['a hash is reported that the node does not know', ({ w, p }) => verifyDeal(w, p, OTHER), false],
  ['the hash of another failed transaction of the same terms is reported', ({ w, p, request }) => {
    w.node.set(p, { hash: OTHER, mode: 'failed', content: request.tx.content });
    return verifyDeal(w, p, OTHER);
  }, false],
]) {
  test(`a failed payment that used its number saves that reading, is not paid and blocks the wallet, and stays held when ${name}`, async (t) => {
    const { w, p, request } = await confirmedThenWithheld(t);
    w.node.set(p, { hash: request.hash, mode: 'failed', content: request.tx.content });
    assert.equal(w.chainNonce, p.expectedNonce);
    await staysOpen(w, p, 'no hash is known');
    assert.ok(w.history(p).some(({ data }) => data?.nonce === p.expectedNonce || data?.usedNonce === p.expectedNonce), 'the used number is saved');
    assert.notEqual((await report({ w, p, request })).verification.outcome, 'verified');
    if (own) {
      assert.deepEqual([w.operation(p).status, (await cancel(w, p)).cancelled, w.operation(p).status], ['payment_uncertain', false, 'payment_uncertain']);
      assert.deepEqual(eventsOf(w, p, 'cancelled'), []);
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
    } else {
      assert.equal(await cancel(w, p).then(({ cancelled }) => cancelled, (error) => { assert.notEqual(error.code, undefined); return false; }), false);
      assert.deepEqual([w.operation(p).status === 'cancelled', eventsOf(w, p, 'cancelled')], [false, []]);
      await assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'));
    }
    assert.equal(w.table('wallet_nonce_consumptions'), '[]', 'nothing counts as paid');
  });
}

test('a payment at the per-write limit stays held without another transfer', async (t) => {
  const limitOs = BigInt(PAID_WRITE_FEE_CEILING_OS);
  assert.equal(limitOs, 18_000_000_000n);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION }), p = await storedHandoff(w);
  const { request, effects } = await payAtCost(t, w, p, limitOs), sent = effects();
  assert.equal(w.operation(p).status, 'payment_handoff');
  w.chain.getTransactionFees = async () => limitOs + 1n;
  const held = await cancel(w, p);
  assert.deepEqual([held.cancelled, held.release, held.operation.status], [false, undefined, 'payment_uncertain']);
  assert.deepEqual(effects(), sent, 'one OS over the limit signs and sends nothing');
  w.chain.getTransactionFees = async () => limitOs;
  const { release, cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status], [false, 'payment_uncertain']);
  assert.equal(release, undefined);
  assert.deepEqual(effects(), sent);
  // The payment is the one that lands: it settles its purchase, and no release is offered any more.
  w.node.set(p, { hash: request.hash, mode: 'executed', content: request.tx.content });
  w.chainNonce = request.tx.content.nonce;
  assert.equal((await verifyDeal(w, p, request.hash)).operation.status, 'settled_verified');
  await assert.rejects(cancel(w, p), code('invalid_state'));
  assert.deepEqual(effects(), sent);
});
