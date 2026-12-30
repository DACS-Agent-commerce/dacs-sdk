const X = 'c3'.repeat(32);
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// A purchase whose payment outcome is unknown blocks its wallet. These tests show which proof frees the wallet, which reads do
// not, and that a payment proven later is still counted once. Native purchases run through the real purchase service, protocol,
// stores, wallet journal and native source of retained-native-lane-world-two-sided.mjs; only the node, the seller and the clock are
// stand-ins. "Another key" signs for the buyer's account: the node may count that key's nonce apart from the wallet's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { networkInfoBeforeNonceFork, networkInfoWithoutHashRule } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { decideWalletRelease, paymentToClose } = await import('../src/devnet-demo/issued-readback.mjs');
const { rejectedPaymentReport } = await import('../src/devnet-demo/rejected-payment-report.mjs');

const B = 'b2'.repeat(32), OTHER_KEY = `0x${'d4'.repeat(32)}`, OTHER_PRICE_OS = '3000000000';
const code = (expected) => (error) => error?.code === expected;
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const statusOf = (w, p) => w.operation(p).status;
const times = (w, p, type) => w.history(p).filter((event) => event.type === type).length;
const pointer = (w, p) => w.coordinates.get(p.operationId).reportedTxHash;
const paid = (w, p) => w.coordinates.get(p.operationId).verifiedAt !== null;
// The transactions recorded as having used a nonce of the wallet's own key; each purchase that read one keeps its own row.
const usedByWallet = (w) => [...new Set(JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash))];

// The service's chain reads of `hash` answer the payment of `p` with these members replaced; without a change the node answers.
function chainAnswers(w, p, hash, change) {
  if (!change) return w.node.answer(hash, {});
  const coords = w.coordinates.get(p.operationId);
  const { content, ...fields } = change.body ?? {};
  const body = { hash, status: 'confirmed', blockNumber: 7, content: { ...transferContent(coords), ...content }, ...fields };
  const observation = change.observation ?? { status: 'included', execution: 'executed', nonce: body.content.nonce,
    txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7 };
  w.node.answer(hash, { observation: withTransaction(observation, change.body === null ? null : body), body });
}
// Holds the next call of one chain read until `release`, after `passed` calls that run; with `answered` the read was answered before the hold.
function holdNext(chain, name, { answered = false, passed = 0 } = {}) {
  const read = chain[name];
  let enter, release, left = passed;
  const reached = new Promise((resolve) => { enter = resolve; }), released = new Promise((resolve) => { release = resolve; });
  chain[name] = async (...args) => {
    if (left-- > 0) return read(...args);
    chain[name] = read;
    const early = answered ? await read(...args) : null;
    enter();
    await released;
    return answered ? early : read(...args);
  };
  return { reached, release };
}

const blocked = (w, p) => assert.rejects(w.handOff('TEST-too-early', { createNonce: p.createNonce }), code('unresolved_payment'));
// The wallet's next purchase, whose own Agreement took a later nonce, is approved and handed to the wallet.
async function nextPurchaseIsHandedOut(w, p, review = false) {
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce + 1 }, review ? p : undefined);
  assert.deepEqual([statusOf(w, next), next.expectedNonce], ['payment_handoff', p.expectedNonce + 2]);
}
function assertPaidOnce(w, p, hash) {
  assert.deepEqual([statusOf(w, p), paid(w, p), pointer(w, p), times(w, p, 'settled_verified')], ['settled_verified', true, hash, 1]);
  assert.deepEqual(usedByWallet(w), [hash]);
  assert.equal(w.sends(), 0, 'reading back sends nothing');
}

// The portal reports the payment the journal holds and the node lists as failed.
async function failedPayment(t) {
  const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-failed'), payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  w.node.set(p, { ...payment, mode: 'failed' });
  const { operation, verification } = await w.reportPortal(p, payment.hash);
  assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'execution_failed']);
  return { w, p, payment };
}
async function cancelledPayment(t) {
  const result = await failedPayment(t);
  assert.equal((await cancel(result.w, result.p)).cancelled, true);
  return result;
}
// Another purchase of this wallet, at another price, handed off at the nonce the cancelled payment of `p` was to use.
async function handedOffAtSameNonce(w, p) {
  const { operationId, token } = await w.seedCommitted('TEST-replacement', { status: 'approved', createNonce: p.createNonce });
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.price.amount', '3', '$.price.amountOs', ?) WHERE id = ?").run(OTHER_PRICE_OS, operationId);
  const { network, from, target, nonceFence, expectedNonce } = w.coordinates.get(p.operationId);
  w.coordinates.save({ operationId, kind: 'dem-transfer', network, from, nonceFence, expectedNonce, target, amountOs: OTHER_PRICE_OS,
    payload: buildNativeTransferPayload({ from, to: target, amountOs: OTHER_PRICE_OS, nonce: expectedNonce, timestamp: NOW, encoding: 'os-string' }) });
  w.ops.transition(operationId, 'approved', 'payment_handoff', { data: { nonceFence, expectedNonce } });
  return { operationId, token, createNonce: p.createNonce, expectedNonce };
}
// Purchases whose Agreements all landed before the first payment, so each payment is handed off at the same next nonce.
async function committedPurchases(t, count) {
  const w = await retainedLaneWorld(t, standIns), purchases = [];
  for (let nonce = 1; nonce <= count; nonce++) purchases.push(await w.seedCommitted(`TEST-committed-${nonce}`, { createNonce: nonce }));
  return { w, purchases };
}
async function approve(w, { operationId, token }) {
  const request = { operationId, token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  return w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
}

const node = (options) => (w, p, payment) => w.node.set(p, { ...payment, ...options });
const chain = (change) => (w, p, payment) => chainAnswers(w, p, payment.hash, change);

// The node confirms another key's storage write on a cancelled purchase.
async function otherKeyUsedTheNonce(t) {
  const { w, p, payment } = await cancelledPayment(t);
  const other = w.signedTransfer(p, { from: OTHER_KEY, type: 'storageProgram', data: ['storageProgram', {}] });
  w.node.set(p, other);
  const { operation, verification } = await verify(w, p, other.hash);
  assert.deepEqual([operation.status, verification.outcome, verification.slotConsumed, verification.signedByAlternateKey], ['cancelled', 'invalid_observation', true, true]);
  assert.equal(pointer(w, p), other.hash);
  return { w, p, payment, other };
}

async function reportedPayment(t, { begin = true, committed, refused = false, intervening = false, walletError = false } = {}) {
  const { beginPayment, closePayment, signedLane } = await import('./helpers/closing-relay.mjs');
  const w = await retainedLaneWorld(t, standIns, { ownRpc: false,
    signedLane: question => signedLane(w.db, question),
    closePayment: question => closePayment(w.db, question, () => committed?.(w, question)) });
  const owner = await w.issue('TEST-owner'), signed = w.signedTransfer(owner);
  beginPayment(w.db, owner.operationId);
  w.networkInfo = networkInfoBeforeNonceFork();
  await w.sendRecorded(owner, signed);
  w.node.set(owner, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(owner, signed.hash)).verification.outcome, 'execution_failed');
  assert.equal((await cancel(w, owner)).cancelled, true);
  w.price = { amount: '3', amountOs: OTHER_PRICE_OS };
  const p = await w.issue('TEST-report', { createNonce: owner.createNonce });
  if (begin) beginPayment(w.db, p.operationId);
  if (refused) {
    const { observedIdentity } = w;
    w.observedIdentity = B;
    assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'network_identity_mismatch');
    if (intervening) w.ops.record(p.operationId, 'wallet_error', { message: 'TEST' });
    w.observedIdentity = observedIdentity;
    assert.equal((await verify(w, p)).verification.outcome, 'pointer_rejected');
  } else if (walletError) {
    assert.equal((await w.reportWalletError(p, signed.hash)).verification.outcome, 'pointer_rejected');
  } else {
    assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'pointer_rejected');
  }
  return { w, p, owner, hash: signed.hash };
}

function reportRows(w, p) {
  const operation = w.operation(p), coordinates = w.coordinates.get(p.operationId);
  const approval = w.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(p.operationId);
  return { sourceCapability: w.native.source, operation, coordinates, events: w.history(p), original: coordinates, approval };
}

function checkReport(w, { operation, coordinates }) {
  return rejectedPaymentReport({ db: w.db, ops: w.ops, coordinates: w.coordinates, assertBuyerAccess: () => {}, operation, coords: coordinates });
}


const { intentFor, laneFor } = await import('./helpers/unpaid-world.mjs');

// The node reports `hash` as the payment of `p`, signed by `signer` for the buyer's account.
function nodeReports(w, p, hash, { mode = 'executed', signer = w.wallet.address, content = {} } = {}) {
  w.node.set(p, { hash, mode });
  Object.assign(w.native.transaction.content, { from: signer, ...content });
}

async function restartAtSettlement(w, p, hash, at) {
  const path = fileURLToPath(new URL('./fixtures/late-settlement-child.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [...process.execArgv, path, JSON.stringify({
    at, directory: w.directory, operationId: p.operationId, hash, address: w.wallet.address,
  })], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await w.restart();
}


test('a failed payment with an unused nonce stays held through cancellation', async (t) => {
  const { w, p } = await failedPayment(t);
  await blocked(w, p);
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, paid(w, p)], [false, 'payment_uncertain', false]);
  const { from, payload } = w.coordinates.get(p.operationId);
  assert.equal(await w.native.source.nativeTransferCancelled(from, payload), false, 'the source retains the payment');
  await blocked(w, p);
  assert.equal(w.sends(), 0);
});

test('while the fork is not active a failed payment is not cancelled and keeps the wallet blocked once the wallet nonce has moved', async (t) => {
  const { w, p } = await failedPayment(t);
  w.networkInfo = networkInfoBeforeNonceFork();
  w.chainNonce = p.expectedNonce;
  const { cancelled, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, operation.status, times(w, p, 'cancel_refused')], [false, 'payment_uncertain', 1]);
  await blocked(w, p);
});

test('a late receipt requires the same sender, hash and number and a complete block reference', async t => {
  const { w, p, hash } = await cancelledPayment(t);
  const intent = intentFor({ hash }), row = await w.durable.get(intent), lane = laneFor(row);
  assert.equal(row.stage, 'broadcast-accepted');
  const read = () => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash });
  const failed = await read();
  assert.deepEqual([failed.disposition, failed.resolved], ['failed', false]);
  assert.deepEqual(await w.durable.get(intent), row);
  nodeReports(w, p, hash);
  const blockHash = w.native.block.hash;
  const prior = { ...row, stage: 'failed', failure: { blockNumber: 7, nonceFence: row.nonce - 1 } };
  await w.durable.put(intent, prior);
  await w.durable.put(lane, prior);
  for (const change of [
    () => { w.native.block.hash = 'TEST-incomplete'; },
    () => w.durable.put(intent, { ...prior, nonce: prior.nonce + 1 }),
    () => w.durable.put(lane, { ...prior, nonce: prior.nonce + 1 }),
    () => w.durable.put(intent, { ...prior, signedTransaction: { ...prior.signedTransaction, hash: X } }),
    () => w.durable.put(lane, { ...prior, signedTransaction: { ...prior.signedTransaction, content: { ...prior.signedTransaction.content, from: OTHER_KEY } } }),
  ]) {
    await change();
    const before = await w.durable.entries();
    await assert.rejects(read(), code('readback_unverified'));
    assert.deepEqual(await w.durable.entries(), before);
    w.native.block.hash = blockHash;
    await w.durable.put(intent, prior);
    await w.durable.put(lane, prior);
  }
  assert.equal((await read()).disposition, 'included');
  assert.equal(w.sends(), 0);
});

test('ordinary settlement keeps the purchase held across a stop after recording payment and settles once', async t => {
  for (const at of ['lane', 'intent', 'settled_verified']) {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.issue('TEST-ordinary');
    const sent = await w.sendRecorded(p), { hash } = sent;
    assert.equal(statusOf(w, p), 'payment_handoff');
    await restartAtSettlement(w, p, hash, at);
    const saved = await w.durable.get(intentFor(sent));
    assert.equal(saved.stage, 'observed', at);
    assert.equal(saved.receipt.hash, hash);
    assert.deepEqual(saved.signedTransaction, sent.signedTransaction);
    assert.deepEqual(await w.durable.get(laneFor(sent)), at === 'intent' ? sent : saved);
    const settled = at === 'settled_verified';
    assert.equal(statusOf(w, p), settled ? at : 'broadcast_reported');
    assert.equal(paid(w, p), settled);
    assert.equal(times(w, p, 'settled_verified'), Number(settled));
    if (!settled) await blocked(w, p);
    nodeReports(w, p, hash);
    for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    assert.deepEqual(await w.durable.get(laneFor(sent)), saved);
    await nextPurchaseIsHandedOut(w, p);
  }
});

for (const at of ['intent', 'lane', 'settled_verified']) {
  test(`late settlement survives a stop after saving the ${at} record`, async t => {
    const { w, p, hash } = await cancelledPayment(t, { fileBacked: true });
    const intent = intentFor({ hash }), failed = await w.durable.get(intent), lane = laneFor(failed);
    assert.equal(failed.stage, 'broadcast-accepted');
    await restartAtSettlement(w, p, hash, at);
    const saved = await w.durable.get(intent);
    assert.equal(saved.stage, 'observed');
    assert.equal(Object.hasOwn(saved, 'failure'), false);
    assert.equal(saved.receipt.hash, hash);
    assert.deepEqual(await w.durable.get(lane), at === 'intent' ? failed : saved);
    assert.equal(paid(w, p), at === 'settled_verified');
    nodeReports(w, p, hash);
    for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    assert.deepEqual(await w.durable.get(lane), await w.durable.get(intent));
    await nextPurchaseIsHandedOut(w, p);
  });
}

test('a late receipt replaces a failed row saved by an earlier version', async t => {
  const { w, p, hash } = await cancelledPayment(t);
  const intent = intentFor({ hash }), row = await w.durable.get(intent), lane = laneFor(row);
  const prior = { ...row, stage: 'failed', failure: { blockNumber: 7, nonceFence: row.nonce - 1 } };
  await w.durable.put(intent, prior);
  await w.durable.put(lane, prior);
  nodeReports(w, p, hash);
  for (let read = 0; read < 2; read++) assert.equal((await verify(w, p)).verification.outcome, 'verified');
  const saved = await w.durable.get(intent);
  assert.equal(saved.stage, 'observed');
  assert.equal(Object.hasOwn(saved, 'failure'), false);
  assert.equal(saved.receipt.hash, hash);
  assert.deepEqual(await w.durable.get(lane), saved);
  assertPaidOnce(w, p, hash);
  await nextPurchaseIsHandedOut(w, p);
});

for (const replacementState of ['payment_handoff', 'payment_uncertain']) {
  test(`a cancelled payment that lands late is paid once and leaves the ${replacementState} purchase at its nonce open`, async (t) => {
    const { w, p, hash } = await cancelledPayment(t), replacement = await w.parallelHandoff(p, '3', OTHER_PRICE_OS);
    if (replacementState === 'payment_uncertain') {
      const { hash: own } = await w.sendRecorded(replacement);
      nodeReports(w, replacement, own, { mode: 'failed' });
      await w.reportPortal(replacement, own);
    }
    assert.equal(statusOf(w, replacement), replacementState);
    nodeReports(w, p, hash);
    assert.equal((await verify(w, p)).verification.outcome, 'verified');
    assertPaidOnce(w, p, hash);
    const { operation, verification } = await verify(w, replacement);
    assert.deepEqual([operation.status, verification.supersededBy, verification.nativeLaneResolved, paid(w, replacement)], [replacementState, undefined, undefined, false]);
    await blocked(w, p);
  });
}
for (const [label, arrange, outcome, thenConfirmed = false] of [
  ['the payment failed', node({ mode: 'failed' }), 'execution_failed'],
  ['the payment is pending', node({ mode: 'pending' }), 'awaiting_inclusion'],
  ['the transaction has no status', chain({ body: { status: undefined } }), 'transaction_unconfirmed'],
  ['the transaction has an unknown status', chain({ body: { status: 'unknown' } }), 'transaction_unconfirmed'],
  ['the transaction names another block', chain({ body: { blockNumber: 8 } }), 'invalid_observation'],
  ['the observation is invalid', chain({ observation: { status: 'invalid', reason: 'TEST-invalid' } }), 'invalid_observation'],
  ['only the observer says failed', chain({ observation: { status: 'failed', reason: 'TEST-failed' } }), 'failed_unconfirmed'],
  ['only the observer says pending', chain({ observation: { status: 'pending' } }), 'awaiting_inclusion'],
  ['the chain is unavailable', chain({ observation: { status: 'unavailable', reason: 'TEST-down' } }), 'chain_unavailable'],
  ['the payment failed, and is confirmed later', node({ mode: 'failed' }), 'execution_failed', true],
  ['the transaction has another hash, and is confirmed later', chain({ body: { hash: B } }), 'transaction_unconfirmed', true],
  ['the transaction has no hash, and is confirmed later', chain({ body: { hash: undefined } }), 'transaction_unconfirmed', true],
]) {
  test(`a cancelled payment keeps its transfer evidence when a later read says ${label}`, async (t) => {
    const { w, p } = await cancelledPayment(t);
    arrange(w, p);
    for (const txHash of [undefined, p.paymentHash]) {
      const { operation, verification } = await verify(w, p, txHash);
      assert.deepEqual([verification.outcome, operation.status, statusOf(w, p), paid(w, p)], [outcome, 'cancelled', 'cancelled', false]);
    }
    if (thenConfirmed) {
      chainAnswers(w, p, p.paymentHash, null);
      nodeReports(w, p, p.paymentHash);
      assert.equal((await verify(w, p)).verification.outcome, 'verified');
      assertPaidOnce(w, p, p.paymentHash);
      await nextPurchaseIsHandedOut(w, p);
    } else await blocked(w, p);
  });
}

test('a transfer with another signature leaves the wallet held and an own payment records the nonce', async (t) => {
  for (const [signer, refusal] of [[OTHER_KEY, 'unresolved_payment'], [undefined, 'nonce_readback_unavailable']]) {
    const { w, purchases: [first, second] } = await committedPurchases(t, 2);
    await approve(w, first);
    const hash = signer ? X : (await w.sendRecorded(first)).hash;
    nodeReports(w, first, hash, { signer });
    assert.equal((await w.reportPortal(first, hash)).operation.status, signer ? 'payment_uncertain' : 'settled_verified');
    const handoff = await approve(w, second).catch((error) => error);
    assert.deepEqual([handoff.code, statusOf(w, second), w.coordinates.get(second.operationId)], [refusal, signer ? 'awaiting_approval' : 'approved', null]);
  }
});
