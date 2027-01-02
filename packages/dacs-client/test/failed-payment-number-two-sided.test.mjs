// Ordinary cancellations use the proof of the failed hash. The two-sided cases also check the payer number.
// The service, stores and wallet transport are real. The seller, node and keys are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { failureUsesNumber } from '../src/wallet/reference-block-window.mjs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction as signDemosTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { checkEndedPayment, checkEndedPaymentCopyTable } from './helpers/ended-payment-cancel.mjs';

const standIns = installRetainedReadbackStandIns();
const { readbackService, savedTwoSidedHandoff } = await import('./helpers/saved-two-sided-handoff.mjs');
const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const  OTHER = 'c3'.repeat(32), PAID_BLOCK = 7;
const FORK = { activationHeight: 0, activated: true, currentHeight: 100 };
// A listed transaction never runs again under this fork, which version 1.0.0-rc.33 reports beside the other two.
const listed = (info) => ({ ...info, forks: { ...info.forks, nonceEnforcement: FORK } });
const node = (version, forks) => ({ ...networkInfo(), nodeVersion: { version }, forks: { ...networkInfo().forks, l2psSettlement: FORK, ...forks } });
const fork = (change) => node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceEnforcement: FORK, nonceIntegrity: { ...FORK, ...change } });

// The two-sided service names its rule for the final result, also after a restart.
const cancel = (w, p) => (w.twoSided ? readbackService(w) : w.service).cancel({ accountId: w.accountId, operationId: p.operationId });

// Record and report the same payment under the hash of its signed content.
async function failedPayment(t, key = 'TEST-failed', { twoSided = false, ...options } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, ...options });
  if (twoSided === 'host') await timedLane(w); // the host's own two-sided composition, without a restart
  const p = await w.handOff(key, { createNonce: 1 });
  if (twoSided === true) savedTwoSidedHandoff(w, p, { proofStart: checkpoint(0) });
  w.twoSided = twoSided === true;
  const signed = w.signedTransfer(p);
  w.networkInfo = listed(w.networkInfo);
  w.failedHash = signed.hash;
  await w.sendRecorded(p, { hash: signed.hash });
  w.node.set(p, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'execution_failed');
  return { w, p, number: w.coordinates.get(p.operationId).expectedNonce };
}

async function held(w, p, why) {
  const { cancelled, message } = await cancel(w, p);
  assert.equal(cancelled, false, why);
  assert.match(message, new RegExp(`^Not cancelled: this payment, transaction ${w.failedHash}, .* No second payment is sent for this purchase\\.$`), why);
  assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled')], ['payment_uncertain', []], why);
  await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
}
// Calls `then` once after the first network rule read.

// The payer lane's dispatch history after the wallet signed another transfer of `content`, which has no row of its own.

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

// Calls `then` once, right after the source's node answered the payer number.
function afterTheNumber(w, then) {
  const value = w.sourceNonce ?? w.chainNonce;
  Object.defineProperty(w, 'sourceNonce', { configurable: true, get() { Object.defineProperty(w, 'sourceNonce', { configurable: true, writable: true, value }); then(); return value; } });
}

// Without these rules nothing proves the end of the payment or explains its number. The order stays held until the node reports them.
const unexplained = () => networkInfo(), explained = () => listed(releaseNetworkInfo());

test('a failed payment holds the wallet at its number through a restart until its own proof explains that number', async (t) => {
  for (const when of ['at once', 'after a restart']) {
    for (const end of ['included after all', 'failed for good']) {
      const why = `${when}, ${end}`, { w, p, number } = await failedPayment(t, 'TEST-failed', { twoSided: true });
      assert.equal(w.chainNonce, number);
      w.networkInfo = unexplained();
      await held(w, p, why);
      if (when === 'after a restart') { await w.restart(); await held(w, p, `${why}, again`); }
      if (end === 'included after all') w.node.set(p, { hash: w.failedHash });
      else w.networkInfo = explained();
      const ended = await cancel(w, p);
      assert.deepEqual([ended.operation.status, ended.cancelled], end === 'failed for good' ? ['cancelled', true] : ['settled_verified', false], why);
      w.chainNonce = number;
      // An included payment frees the wallet only once the signed block names it, which this node does not show.
      if (end === 'included after all') {
        await assert.rejects(w.handOff('TEST-next', { createNonce: number }), { code: 'unresolved_payment' }, why);
        continue;
      }
      const next = await w.handOff('TEST-next', { createNonce: number });
      assert.equal(w.coordinates.get(next.operationId).expectedNonce, number + 1, why);
    }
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
    const { w, p } = await failedPayment(t, 'TEST-failed', { twoSided: true });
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
    const { w, p } = await failedPayment(t, 'TEST-failed', { twoSided: true });
    w.networkInfo = info;
    await held(w, p, why);
    assert.equal(failureUsesNumber(info, PAID_BLOCK), false, why);
  }
  assert.deepEqual([failureUsesNumber(fork({ activationHeight: PAID_BLOCK - 1 }), PAID_BLOCK), failureUsesNumber(fork(), undefined)], [true, false]);
});

test('a failed payment ends on its proof at an unchanged number, and stays held without it or when its status only says included', async (t) => {
  const unchanged = await failedPayment(t, 'TEST-failed', { twoSided: true });
  unchanged.w.chainNonce = unchanged.number - 1;
  unchanged.w.networkInfo = networkInfo();
  await held(unchanged.w, unchanged.p, 'unchanged, nothing says that it never runs again');
  unchanged.w.networkInfo = explained();
  assert.equal((await cancel(unchanged.w, unchanged.p)).cancelled, true);
  // Only the source's node has seen the number used so far.
  const behind = await failedPayment(t, 'TEST-failed', { twoSided: true });
  Object.assign(behind.w, { sourceNonce: behind.number, chainNonce: behind.number - 1, networkInfo: unexplained() });
  await held(behind.w, behind.p, 'the other node is behind');
  behind.w.networkInfo = explained();
  assert.equal((await cancel(behind.w, behind.p)).cancelled, true);
  const included = await failedPayment(t, 'TEST-failed', { twoSided: true });
  included.w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
  assert.deepEqual([(await cancel(included.w, included.p)).cancelled, included.w.operation(included.p).status], [false, 'payment_uncertain']);
  await assert.rejects(included.w.handOff('TEST-blocked-included', { createNonce: included.w.chainNonce }), { code: 'unresolved_payment' });
});

test('a number that the source read as used is kept when the next read fails, and an older answer frees nothing after it', async (t) => {
  for (const [why, fails] of [
    ['the network answer', (w) => { Object.defineProperty(w, 'networkInfo', { configurable: true, get() { throw new Error('TEST no answer'); } });
      return () => Object.defineProperty(w, 'networkInfo', { configurable: true, writable: true, value: unexplained() }); }],
    ['the block that lists it', (w) => { w.native.block.content.ordered_transactions = [OTHER]; return () => { w.native.block.content.ordered_transactions = [w.failedHash]; w.networkInfo = unexplained(); }; }],
  ]) {
    const { w, p, number } = await failedPayment(t, 'TEST-failed', { twoSided: true });
    Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
    let answersAgain = null;
    afterTheNumber(w, () => { answersAgain = fails(w); });
    const first = await cancel(w, p).catch((error) => { assert.ok(['readback_unverified', 'upstream_unavailable'].includes(error.code) || error.message === 'request failed', `${why}: ${error.code} ${error.message}`); return { cancelled: false }; });
    assert.deepEqual([first.cancelled, w.operation(p).status], [false, 'payment_uncertain'], why);
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1, why);
    answersAgain();
    w.sourceNonce = number - 1;
    await held(w, p, why);
    await w.restart();
    await held(w, p, `${why}, after a restart`);
    w.networkInfo = explained();
    assert.equal((await cancel(w, p)).cancelled, true, `${why}, with the proof`);
  }
});

test('a failed payment stays held when any check read a number beyond its own, also after a restart, or read none', async (t) => {
  const further = await failedPayment(t, 'TEST-failed', { twoSided: true });
  further.w.chainNonce = further.number + 1;
  await held(further.w, further.p, 'one further');
  further.w.chainNonce = further.number;
  await held(further.w, further.p, 'read as one further before');
  const source = await failedPayment(t, 'TEST-failed', { twoSided: true });
  Object.assign(source.w, { sourceNonce: source.number + 1 });
  await held(source.w, source.p, 'only the source reads one further');
  source.w.sourceNonce = source.number;
  await source.w.restart();
  await held(source.w, source.p, 'the source read one further before');
  // The source's own reading of the number is one of the two proofs. Without a reading the proven failure alone frees nothing.
  const none = await failedPayment(t, 'TEST-failed', { twoSided: true });
  Object.assign(none.w, { sourceNonce: undefined, chainNonce: undefined });
  const unread = await cancel(none.w, none.p).catch((error) => ({ cancelled: false, code: error.code, message: error.message }));
  assert.deepEqual([unread.cancelled, none.w.operation(none.p).status], [false, 'payment_uncertain']);
});

test('a row of the journal that cannot be judged, or an open write of the wallet, keeps a failed payment held and its used number on record', async (t) => {
  for (const [why, row] of [
    ['an intent without its transaction', () => ({ stage: 'failed', hash: OTHER })],
    ['a write at that number without a network', ({ content }) => ({ stage: 'failed', hash: OTHER, nonce: content.nonce, signedTransaction: { hash: OTHER, content } })],
    ['a later write that is not read back', ({ content, networkBinding }) => ({ stage: 'broadcast-accepted', hash: OTHER, nonce: content.nonce + 1, networkBinding,
      signedTransaction: { hash: OTHER, content: { ...content, type: 'storageProgram', nonce: content.nonce + 1 } } })],
  ]) {
    const { w, p, number } = await failedPayment(t, 'TEST-failed', { twoSided: 'host' }), { signedTransaction: { content }, networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
    await w.durable.put(`devnet/native-transfer/${OTHER}`, row({ content, networkBinding }));
    await held(w, p, why);
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1, why);
  }
});

test('the source checks the saved number, keeps a used one and ends the failed payment only with the proof that explains it', async (t) => {
  const { w, number } = await failedPayment(t, 'TEST-failed', { twoSided: true }), kept = [];
  const ask = (failedNonceFence) => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence, keepUsed: (nonce) => kept.push(nonce) });
  for (const fence of [number, number - 2, -1, null]) await assert.rejects(ask(fence), { code: 'invalid_params' }, String(fence));
  for (const [info, expected] of [[fork({ activated: false }), [false, undefined]], [explained(), [true, true]]]) {
    w.networkInfo = info;
    const { resolved, usedByFailure } = await ask(number - 1);
    assert.deepEqual([resolved, usedByFailure, kept.splice(0)], [...expected, [number]]);
  }
});

test('a failed payment stays held when another process saves a higher number during readback', async (t) => {
  const closes = { signedLane: () => 'signed', closePayment: () => { throw new Error('TEST a failed payment is not closed here'); } };
  for (const [host, options] of [['a host that closes payments', closes], ['a host that does not', {}]]) {
    for (const further of [1, 0]) {
      const { w, p, number } = await failedPayment(t, 'TEST-failed', { ...options, twoSided: true }), why = `${host}, ${further} further`;
      if (further === 0) w.networkInfo = fork({ activated: false }); // its own number: held only while nothing explains it
      afterTheNumber(w, () => w.ops.record(p.operationId, 'cancel_deferred', { usedNonce: number + further }));
      await held(w, p, why);
    }
  }
});

test('a number that the source reads as used is on record before the source reads anything more, and nothing ends when it cannot be saved', async (t) => {
  const { w, p, number } = await failedPayment(t, 'TEST-failed', { twoSided: true }), saved = [], info = w.networkInfo;
  Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
  Object.defineProperty(w, 'networkInfo', { configurable: true, get() { saved.push(w.history(p).filter(({ data }) => data?.usedNonce === number).length); return info; } });
  const stage = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await stage();
  const binding = w.native.source.binding, ask = (keepUsed) => binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence: number - 1, keepUsed });
  await assert.rejects(ask(() => { throw new Error('TEST not saved'); }), { message: 'TEST not saved' });
  assert.deepEqual([await stage(), saved, w.operation(p).status], [sent, [], 'payment_uncertain']);
  afterTheNumber(w, () => saved.splice(0));
  assert.equal((await cancel(w, p)).cancelled, true, 'saved first');
  assert.ok(saved.length > 0 && saved.every((count) => count === 1), `every read of the network rules follows the saved number: ${saved}`);
  assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1);
});
