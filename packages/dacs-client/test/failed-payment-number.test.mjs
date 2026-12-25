// A payment that failed in a block of a node that spends the number of a failed transaction: which proof ends the purchase, and what
// keeps it held. Everything runs through the real purchase service, protocol, stores, wallet journal and native transport. Keys, the
// seller and the node are synthetic, and nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { failureUsesNumber } from '../src/wallet/reference-block-window.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

const HASH = 'b2'.repeat(32), OTHER = 'c3'.repeat(32), PAID_BLOCK = 7;
const FORK = { activationHeight: 0, activated: true, currentHeight: 100 };
const node = (version, forks) => ({ ...networkInfo(), nodeVersion: { version }, forks: { ...networkInfo().forks, ...forks } });
const fork = (change) => node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceIntegrity: { ...FORK, ...change } });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });

// A payment that the wallet sent and the node reports as failed. Its number is the one after the number saved at the handoff.
async function failedPayment(t, key = 'TEST-failed') {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.handOff(key, { createNonce: 1 });
  await w.sendRecorded(p, { hash: HASH });
  w.node.set(p, { hash: HASH, mode: 'failed' });
  assert.equal((await w.reportPortal(p, HASH)).verification.outcome, 'execution_failed');
  return { w, p, number: w.coordinates.get(p.operationId).expectedNonce };
}
async function ends(w, p, why) {
  assert.equal((await cancel(w, p)).cancelled, true, why);
  assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled').length, (await w.durable.get(`devnet/native-transfer/${HASH}`)).stage], ['cancelled', 1, 'failed'], why);
  await assert.rejects(cancel(w, p), { code: 'invalid_state' }, why);
}
async function held(w, p, why) {
  const { cancelled, message } = await cancel(w, p);
  assert.equal(cancelled, false, why);
  assert.match(message, /^Not cancelled: .* No second payment is sent for this purchase\.$/, why);
  assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled')], ['payment_uncertain', []], why);
  await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
}
// Calls `then` once, right after the source's node answered the payer number.
function afterTheNumber(w, then) {
  const value = w.sourceNonce ?? w.chainNonce;
  Object.defineProperty(w, 'sourceNonce', { configurable: true, get() { Object.defineProperty(w, 'sourceNonce', { configurable: true, writable: true, value }); then(); return value; } });
}

test('a failed payment that used its own number ends the purchase, at once and after a restart, and the next purchase takes the next number', async (t) => {
  for (const when of ['at once', 'after a restart', 'after a check without proof and a restart']) {
    const { w, p, number } = await failedPayment(t);
    assert.equal(w.chainNonce, number);
    if (when === 'after a check without proof and a restart') {
      w.networkInfo = networkInfo();
      await held(w, p, when);
      w.networkInfo = releaseNetworkInfo();
    }
    if (when !== 'at once') await w.restart();
    await ends(w, p, when);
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
    await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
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

test('a failed payment whose number was used stays held while the journal keeps another signed write that could have used it, or paid the same', async (t) => {
  for (const [why, more, ended] of [
    ['another write at that number', { nonce: 0 }, false],
    ['a later payment of the same amount to the same payee', { nonce: 1 }, false],
    ['an earlier write', { nonce: -1 }, true],
  ]) {
    const { w, p, number } = await failedPayment(t), content = { ...(await w.durable.get(`devnet/native-transfer/${HASH}`)).signedTransaction.content, nonce: number + more.nonce };
    const { networkBinding } = await w.durable.get(`devnet/native-transfer/${HASH}`);
    await w.durable.put(`devnet/native-transfer/${OTHER}`, { stage: 'failed', hash: OTHER, nonce: content.nonce, signedTransaction: { hash: OTHER, content }, networkBinding });
    await (ended ? ends : held)(w, p, why);
  }
});

test('the source reads its payment back as failed when the node answers failed, and never when the body or the block says otherwise', async (t) => {
  const { w, p } = await failedPayment(t), { native } = w, address = w.wallet.address;
  const readback = () => native.source.binding({ phase: 'readback', address, hash: HASH });
  const row = async () => (await w.durable.get(`devnet/native-transfer/${HASH}`)).stage, sent = await row(), body = native.transaction;
  const { disposition, noResend, resolved } = await readback();
  assert.deepEqual([native.statusAnswer.state, disposition, noResend, resolved, await row()], ['failed', 'failed', true, false, sent]);
  for (const answer of [{ state: 'pending' }, { state: 'unknown' }, { state: 'dropped' }, { state: 'failed' }, { state: 'failed', blockNumber: String(PAID_BLOCK) }]) {
    native.statusAnswer = answer;
    assert.equal((await readback()).disposition, 'pending', JSON.stringify(answer));
  }
  native.statusAnswer = { state: 'failed', blockNumber: PAID_BLOCK };
  for (const change of [{ status: 'confirmed' }, { status: undefined }, { blockNumber: PAID_BLOCK + 1 }, { hash: OTHER }, { content: { ...body.content, amount: body.content.amount + 1 } }]) {
    native.transaction = { ...body, ...change };
    await assert.rejects(readback(), { code: 'readback_unverified' }, JSON.stringify(change));
  }
  assert.deepEqual([await row(), w.operation(p).status], [sent, 'payment_uncertain']);
});

test('a failed payment whose number is unchanged ends as before, and one whose status only says included stays held once the number was used', async (t) => {
  const unchanged = await failedPayment(t);
  unchanged.w.chainNonce = unchanged.number - 1;
  await ends(unchanged.w, unchanged.p, 'unchanged');
  // Only the source's node has seen the number used so far.
  const behind = await failedPayment(t);
  Object.assign(behind.w, { sourceNonce: behind.number, chainNonce: behind.number - 1 });
  await ends(behind.w, behind.p, 'the other node is behind');
  const included = await failedPayment(t);
  included.w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
  await held(included.w, included.p, 'included');
});
