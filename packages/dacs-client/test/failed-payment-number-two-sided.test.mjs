// A payment that failed in a block: which proof of its own hash ends the purchase, and what keeps it held. The number is no part of it. Everything runs through the real purchase service, protocol, stores, wallet journal and native transport. Keys, the
// seller and the node are synthetic, and nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { failureUsesNumber, neverAppliesAgain } from '../src/wallet/reference-block-window.mjs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction as signDemosTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { checkEndedPayment, checkEndedPaymentCopyTable } from './helpers/ended-payment-cancel.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const HASH = 'b2'.repeat(32), OTHER = 'c3'.repeat(32), PAID_BLOCK = 7;
const FORK = { activationHeight: 0, activated: true, currentHeight: 100 };
// A listed transaction never runs again under this fork, which version 1.0.0-rc.33 reports beside the other two.
const listed = (info) => ({ ...info, forks: { ...info.forks, nonceEnforcement: FORK } });
const node = (version, forks) => ({ ...networkInfo(), nodeVersion: { version }, forks: { ...networkInfo().forks, ...forks } });
const fork = (change) => node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceEnforcement: FORK, nonceIntegrity: { ...FORK, ...change } });
const rule = (change) => node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceIntegrity: FORK, nonceEnforcement: { ...FORK, ...change } });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });

// Record and report the same payment under the hash of its signed content.
async function failedPayment(t, key = 'TEST-failed', options = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, ...options }), p = await w.handOff(key, { createNonce: 1 });
  const signed = w.signedTransfer(p);
  w.networkInfo = listed(w.networkInfo);
  w.failedHash = signed.hash;
  await w.sendRecorded(p, { hash: signed.hash });
  w.node.set(p, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'execution_failed');
  return { w, p, number: w.coordinates.get(p.operationId).expectedNonce };
}
async function ends(w, p, why) {
  assert.equal((await cancel(w, p)).cancelled, true, why);
  assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled').length, (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage], ['cancelled', 1, 'failed'], why);
  await assert.rejects(cancel(w, p), { code: 'invalid_state' }, why);
}
async function held(w, p, why) {
  const { cancelled, message } = await cancel(w, p);
  assert.equal(cancelled, false, why);
  assert.match(message, new RegExp(`^Not cancelled: this payment, transaction ${w.failedHash}, .* No second payment is sent for this purchase\\.$`), why);
  assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled')], ['payment_uncertain', []], why);
  await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
}
// Calls `then` once after the first network rule read.
function afterTheForks(w, then) {
  const value = w.networkInfo;
  Object.defineProperty(w, 'networkInfo', { configurable: true, get() { Object.defineProperty(w, 'networkInfo', { configurable: true, writable: true, value }); then(); return value; } });
}

// The payer lane's dispatch history after the wallet signed another transfer of `content`, which has no row of its own.
const alsoSigned = async (w, change, hash = OTHER) => {
  const { content } = (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).signedTransaction;
  await w.recordPasses({ hash, content: { ...content, ...change } }, [['TEST-pass', 'signed'], ['TEST-pass', 'confirm-started']]);
};

function serveConfirmed(w, tx, { status = 'confirmed', blockNumber = PAID_BLOCK, state = 'included', ordered = [tx.hash] } = {}) {
  w.readNode = (message, data) => {
    if (message === 'getNetworkInfo') return Response.json({ result: 200, response: w.networkInfo });
    if (message === 'getAddressNonce') return Response.json({ result: 200, response: w.sourceNonce ?? w.chainNonce });
    if (message === 'getTransactionStatus' && data.hash === tx.hash) return Response.json({ result: 200, response: { state, blockNumber } });
    if (message === 'getTxByHash' && data.hash === tx.hash) return Response.json({ result: 200, response: nodeTransactionAnswer(tx, { status, blockNumber }) });
    if (message === 'getBlockByNumber' && data.blockNumber === blockNumber) return Response.json({ result: 200, response: { number: blockNumber, status: 'confirmed', content: { timestamp: Math.floor(w.clock / 1000), ordered_transactions: ordered } } });
    return undefined;
  };
}

const prepareFailed = async (t, options, used) => {
  const { w, p, number } = await failedPayment(t, 'TEST-failed', options);
  if (!used) w.chainNonce = number - 1;
  const { signedTransaction } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
  await w.recordPasses(signedTransaction, [['p1', 'signed'], ['p1', 'confirm-started']], { operationId: 'TEST-original' });
  return { w, p };
};
const prepareFailedNonPaying = async (t) => {
  let consumerHash;
  const { w, p, number } = await failedPayment(t, 'TEST-failed-nonpaying', { ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: w.failedHash, resolved: true, neverExecuted: true, consumedByHash: consumerHash },
  }) });
  const coords = w.coordinates.get(p.operationId);
  const nonPaying = signDemosTransaction(nativePaymentContent({ from: coords.from, to: `0x${'5'.repeat(64)}`, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
  consumerHash = nonPaying.hash;
  const key = `devnet/native-transfer/${w.failedHash}`, row = await w.durable.get(key);
  const closed = { ...row, stage: 'failed', closing: { build: '1.0.0-rc.33', block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: nonPaying.hash, blockNumber: PAID_BLOCK } };
  await w.durable.put(key, closed);
  await w.durable.put(nativeWalletLaneKey(w.native.source.pins, coords.from), closed);
  await w.recordPasses(row.signedTransaction, [['p1', 'signed'], ['p1', 'confirm-started']], { operationId: 'TEST-original' });
  w.chainNonce = number - 1;
  serveConfirmed(w, nonPaying, { blockNumber: PAID_BLOCK + 1 });
  return { w, p, consumerHash };
};
checkEndedPayment('Failed payment', prepareFailed, 'a second copy needs its own proof after a confirmed failure');
checkEndedPaymentCopyTable('Failed payment', prepareFailed, 'number used by failure', { usedWithoutEndFrees: false, prepareNonPaying: prepareFailedNonPaying });

async function earlierCancellation(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const earlier = await w.handOff('TEST-earlier', { createNonce: 1 });
  const kept = w.signedTransfer(earlier);
  await w.recordPasses(kept, [['one', 'signed'], ['one', 'signed-held']], { operationId: earlier.operationId });
  w.native.statusAnswer = { state: 'unknown' };
  assert.equal((await cancel(w, earlier)).cancelled, true);
  w.price = { amount: '3.5', amountOs: '3500000000' };
  const p = await w.handOff('TEST-later', { createNonce: 1 }, earlier);
  const signed = w.signedTransfer(p);
  assert.equal(signed.content.nonce, kept.content.nonce);
  w.failedHash = signed.hash;
  await w.sendRecorded(p, signed);
  w.node.set(p, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'execution_failed');
  return { w, earlier, kept, p, signed };
}


// Calls `then` once, right after the source's node answered the payer number.
function afterTheNumber(w, then) {
  const value = w.sourceNonce ?? w.chainNonce;
  Object.defineProperty(w, 'sourceNonce', { configurable: true, get() { Object.defineProperty(w, 'sourceNonce', { configurable: true, writable: true, value }); then(); return value; } });
}


test('a failed payment holds the wallet at its number through a restart', async (t) => {
  for (const when of ['at once', 'after a restart', 'after a check without proof and a restart']) {
    const { w, p, number } = await failedPayment(t);
    assert.equal(w.chainNonce, number);
    if (when === 'after a check without proof and a restart') {
      w.networkInfo = networkInfo();
      await held(w, p, when);
      w.networkInfo = releaseNetworkInfo();
    }
    if (when !== 'at once') await w.restart();
    await held(w, p, when);
    w.node.set(p, { hash: w.failedHash });
    assert.equal((await cancel(w, p)).operation.status, 'settled_verified');
    w.chainNonce = number;
    const next = await w.handOff('TEST-next', { createNonce: number });
    assert.equal(w.coordinates.get(next.operationId).expectedNonce, number + 1, when);
  }
});

test('a failed payment stays held when it does not read as failed in the same block again after its number was read as used', async (t) => {
  for (const [why, change] of [
    ['included', (n) => { n.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK }; }],
    ['pending', (n) => { n.statusAnswer = { state: 'pending' }; }],
    ['unknown', (n) => { n.statusAnswer = { state: 'unknown' }; }],
    ['another block', (n) => { n.statusAnswer = { state: 'failed', blockNumber: PAID_BLOCK + 1 }; n.transaction.blockNumber = PAID_BLOCK + 1; }],
    ['no block', (n) => { n.statusAnswer = { state: 'failed' }; }],
    ['a body in another block', (n) => { n.transaction.blockNumber = PAID_BLOCK + 1; }],
    ['a body that did not fail', (n) => { n.transaction.status = 'confirmed'; }],
    ['another body', (n) => { n.transaction.hash = OTHER; }],
  ]) {
    const { w, p } = await failedPayment(t);
    let changed = false;
    afterTheNumber(w, () => { changed = true; change(w.native); });
    const answer = await cancel(w, p).catch((error) => { assert.ok(['readback_unverified', 'upstream_unavailable', 'payment_recovery_uncertain'].includes(error.code), `${why}: ${error.code}`); return { cancelled: false }; });
    assert.deepEqual([changed, answer.cancelled, w.operation(p).status], [true, false, 'payment_uncertain'], why);
    await assert.rejects(w.handOff(`TEST-blocked-${why}-${w.history(p).length}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
  }
});

test('a failed payment whose number was used stays held when the node and the table of versions do not both say that the failure used it', async (t) => {
  for (const [why, info] of [
    ['the fork is inactive', fork({ activated: false })],
    ['the fork is active from the payment\'s block on', fork({ activationHeight: PAID_BLOCK })],
    ['the fork is active from a later block on', fork({ activationHeight: PAID_BLOCK + 1 })],
    ['the fork is not listed', node('1.0.0-rc.33', { referenceBlockRoom10: FORK })],
    ['the fork has no height', fork({ activationHeight: null })],
    ['an unknown version', node('1.0.0-rc.34', { referenceBlockRoom10: FORK, nonceIntegrity: FORK })],
    ['no version', { ...fork(), nodeVersion: undefined }],
    ['a version that reports no failures', node('0.9.8', { nonceIntegrity: FORK })],
    ['a version without its other fork', node('1.0.0-rc.33', { nonceIntegrity: FORK })],
  ]) {
    const { w, p } = await failedPayment(t);
    w.networkInfo = info;
    await held(w, p, why);
    assert.equal(failureUsesNumber(info, PAID_BLOCK), false, why);
  }
  assert.deepEqual([failureUsesNumber(fork({ activationHeight: PAID_BLOCK - 1 }), PAID_BLOCK), failureUsesNumber(fork(), undefined)], [true, false]);
});

test('a failed payment stays held at an unchanged number and when its status only says included', async (t) => {
  const unchanged = await failedPayment(t);
  unchanged.w.chainNonce = unchanged.number - 1;
  await held(unchanged.w, unchanged.p, 'unchanged');
  // Only the source's node has seen the number used so far.
  const behind = await failedPayment(t);
  Object.assign(behind.w, { sourceNonce: behind.number, chainNonce: behind.number - 1 });
  await held(behind.w, behind.p, 'the other node is behind');
  const included = await failedPayment(t);
  included.w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
  await held(included.w, included.p, 'included');
});

test('a number that the source read as used is kept when the next read fails, and an older answer frees nothing after it', async (t) => {
  for (const [why, fails] of [
    ['the network answer', (w) => { const value = w.networkInfo; Object.defineProperty(w, 'networkInfo', { configurable: true, get() { throw new Error('TEST no answer'); } });
      return () => Object.defineProperty(w, 'networkInfo', { configurable: true, writable: true, value }); }],
    ['the block that lists it', (w) => { w.native.block.content.ordered_transactions = [OTHER]; return () => { w.native.block.content.ordered_transactions = [w.failedHash]; }; }],
  ]) {
    const { w, p, number } = await failedPayment(t);
    Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
    let answersAgain = null;
    afterTheNumber(w, () => { answersAgain = fails(w); });
    assert.equal((await cancel(w, p)).cancelled, false, why);
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1, why);
    answersAgain();
    w.sourceNonce = number - 1;
    await held(w, p, why);
    await w.restart();
    await held(w, p, `${why}, after a restart`);
    w.sourceNonce = number;
    await held(w, p, `${why}, with the proof`);
  }
});

test('a failed payment stays held when any check read a number beyond its own, or read none', async (t) => {
  const further = await failedPayment(t);
  further.w.chainNonce = further.number + 1;
  await held(further.w, further.p, 'one further');
  further.w.chainNonce = further.number;
  await held(further.w, further.p, 'read as one further before');
  const source = await failedPayment(t);
  Object.assign(source.w, { sourceNonce: source.number + 1 });
  await held(source.w, source.p, 'only the source reads one further');
  source.w.sourceNonce = source.number;
  await held(source.w, source.p, 'the source read one further before');
  const none = await failedPayment(t);
  Object.assign(none.w, { sourceNonce: none.number - 1, chainNonce: undefined });
  assert.deepEqual([(await cancel(none.w, none.p)).cancelled, none.w.operation(none.p).status], [false, 'payment_uncertain']);
});

test('a row of the journal that cannot be judged, or an open write of the wallet, keeps a failed payment held and its used number on record', async (t) => {
  for (const [why, row] of [
    ['an intent without its transaction', () => ({ stage: 'failed', hash: OTHER })],
    ['a write at that number without a network', ({ content }) => ({ stage: 'failed', hash: OTHER, nonce: content.nonce, signedTransaction: { hash: OTHER, content } })],
    ['a later write that is not read back', ({ content, networkBinding }) => ({ stage: 'broadcast-accepted', hash: OTHER, nonce: content.nonce + 1, networkBinding,
      signedTransaction: { hash: OTHER, content: { ...content, type: 'storageProgram', nonce: content.nonce + 1 } } })],
  ]) {
    const { w, p, number } = await failedPayment(t), { signedTransaction: { content }, networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
    await w.durable.put(`devnet/native-transfer/${OTHER}`, row({ content, networkBinding }));
    await held(w, p, why);
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1, why);
  }
});

test('the source checks the saved number and leaves the failed payment held', async (t) => {
  const { w, number } = await failedPayment(t), kept = [];
  const ask = (failedNonceFence) => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence, keepUsed: (nonce) => kept.push(nonce) });
  for (const fence of [number, number - 2, -1, null]) await assert.rejects(ask(fence), { code: 'invalid_params' }, String(fence));
  const { resolved, usedByFailure } = await ask(number - 1);
  assert.deepEqual([resolved, usedByFailure, kept], [false, undefined, [number]]);
});

test('a failed payment stays held when another process saves a higher number during readback', async (t) => {
  const closes = { signedLane: () => 'signed', closePayment: () => { throw new Error('TEST a failed payment is not closed here'); } };
  for (const [host, options] of [['a host that closes payments', closes], ['a host that does not', {}]]) {
    for (const further of [1, 0]) {
      const { w, p, number } = await failedPayment(t, 'TEST-failed', options), why = `${host}, ${further} further`;
      afterTheNumber(w, () => w.ops.record(p.operationId, 'cancel_deferred', { usedNonce: number + further }));
      await held(w, p, why);
    }
  }
});

test('a number that the source reads as used is on record before the source reads anything more, and nothing ends when it cannot be saved', async (t) => {
  const { w, p, number } = await failedPayment(t), saved = [], info = w.networkInfo;
  Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
  Object.defineProperty(w, 'networkInfo', { configurable: true, get() { saved.push(w.history(p).filter(({ data }) => data?.usedNonce === number).length); return info; } });
  const stage = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await stage();
  const binding = w.native.source.binding, ask = (keepUsed) => binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence: number - 1, keepUsed });
  await assert.rejects(ask(() => { throw new Error('TEST not saved'); }), { message: 'TEST not saved' });
  assert.deepEqual([await stage(), saved, w.operation(p).status], [sent, [], 'payment_uncertain']);
  await held(w, p, 'saved first');
  assert.deepEqual(saved, [], 'no fork lookup can release a failed payment');
  assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1);
});
