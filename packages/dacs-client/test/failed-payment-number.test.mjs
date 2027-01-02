// A payment that failed in a block: which proof of its own hash ends the purchase, and what keeps it held. The number is no part of it. Everything runs through the real purchase service, protocol, stores, wallet journal and native transport. Keys, the
// seller and the node are synthetic, and nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import './helpers/wire-client-fixture.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { failureUsesNumber, neverAppliesAgain } from '../src/wallet/reference-block-window.mjs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction as signDemosTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { isPurchaseStoreFailure } from '../src/dacs/purchase-store-failure.mjs';
import { checkEndedPayment, checkEndedPaymentCopyTable } from './helpers/ended-payment-cancel.mjs';
import { proveNeverExecuted } from '../src/wallet/storage-write-fate.mjs';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { windowProfiles } from '../../../test/rig/client-profile.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

const HASH = 'b2'.repeat(32), OTHER = 'c3'.repeat(32), PAID_BLOCK = 7;
const FORK = { activationHeight: 0, activated: true, currentHeight: 100 };
// A listed transaction never runs again under this fork, which the reviewed build reports beside the others.
const listed = (info) => ({ ...info, forks: { ...info.forks, nonceEnforcement: FORK } });
const node = (version, forks) => ({ ...networkInfo(), nodeVersion: version === '1.0.0-rc.35' ? { ...scanBuild } : { version }, forks: { ...networkInfo().forks, l2psSettlement: FORK, ...forks } });
const fork = (change) => node('1.0.0-rc.35', { referenceBlockRoom10: FORK, nonceEnforcement: FORK, nonceIntegrity: { ...FORK, ...change } });
const rule = (change) => node('1.0.0-rc.35', { referenceBlockRoom10: FORK, nonceIntegrity: FORK, nonceEnforcement: { ...FORK, ...change } });
// The same answer of a node that also settles L2PS payments only through signed transactions.
const settled = (info) => ({ ...info, forks: { ...info.forks, l2psSettlement: FORK } });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });

for (const nonce of [4, 5, 6]) {
  test(`verification reads buyer nonce ${nonce} against a handoff at 5`, async t => {
    const w = await retainedLaneWorld(t, standIns, { signedLane: () => 'signed', closePayment: () => assert.fail('payment stays held') });
    const p = await w.handOff('TEST-verify-number', { createNonce: 5 });
    const coords = w.coordinates.get(p.operationId), history = w.history(p), rows = await w.durable.entries();
    assert.equal(coords.nonceFence, 5);
    w.chainNonce = nonce;
    const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(operation.status, nonce === 6 ? 'payment_uncertain' : 'payment_handoff');
    assert.equal(w.operation(p).status, operation.status);
    assert.deepEqual(w.coordinates.get(p.operationId), coords);
    assert.deepEqual(await w.durable.entries(), rows);
    if (nonce === 6) {
      assert.equal(verification.outcome, 'hash_required');
      assert.ok(w.history(p).some(({ data }) => data?.usedNonce === 6));
    } else {
      assert.deepEqual(w.history(p), history);
      assert.equal(verification.outcome, nonce === 4 ? 'chain_unavailable' : 'not_broadcast');
      if (nonce === 4) assert.match(verification.reason, /node is behind.*do not pay again/i);
      const again = await w.service.prepareHandoff({ operationId: p.operationId, token: p.token });
      assert.equal(again.payload, null);
    }
  });

  test(`failed payment cancellation requires confirmed failure with buyer nonce ${nonce} and handoff at 5`, async t => {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-cancel-number', { createNonce: 5 }), { hash } = w.signedTransfer(p);
    w.networkInfo = listed(releaseNetworkInfo());
    assert.equal(w.coordinates.get(p.operationId).nonceFence, 5);
    await w.sendRecorded(p, { hash });
    w.node.set(p, { hash, mode: 'failed' });
    assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'execution_failed');
    w.chainNonce = nonce;
    // Inclusion alone leaves the payment held.
    if (nonce === 6) w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
    const transfer = () => w.durable.get(`devnet/native-transfer/${hash}`), sent = await transfer();
    const result = await cancel(w, p);
    assert.equal(result.cancelled, nonce !== 6);
    assert.equal(w.operation(p).status, nonce === 6 ? 'payment_uncertain' : 'cancelled');
    assert.deepEqual(w.history(p).filter(({ type }) => type === 'cancel_refused'), []);
    assert.equal(w.history(p).some(({ data }) => data?.usedNonce !== undefined), false);
    if (nonce === 6) {
      assert.deepEqual(await transfer(), sent);
      assert.ok(result.message.includes(hash));
    } else {
      assert.equal((await transfer()).stage, 'failed');
      assert.equal(w.history(p).filter(({ type }) => type === 'cancelled').length, 1);
    }
  });
}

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

test('without a relay close callback, cancel reports unreadable purchase and payment records and can be retried', async t => {
  const { w, p } = await failedPayment(t);
  const rows = w.rows(), journal = await w.durable.entries();
  const unreadable = (name, store, matches) => t.test(name, async t => {
    const proofRead = w.counters.identityReads + 2;
    const cause = new Error(name), get = store.get;
    const read = t.mock.method(store, 'get', function (...args) {
      if (matches(this, w.counters.identityReads >= proofRead)) throw cause;
      return get.apply(this, args);
    });
    try {
      await assert.rejects(cancel(w, p), error => isPurchaseStoreFailure(error) && error.code === 'purchase_store_failed'
        && error.cause === cause && /wallet remain held/.test(error.message), name);
    } finally { read.mock.restore(); }
    assert.equal(w.rows(), rows, name);
    assert.deepEqual(await w.durable.entries(), journal, name);
    assert.deepEqual([w.operation(p).status, w.sends()], ['payment_uncertain', 0], name);
  });
  await unreadable('first purchase read', StatementSync.prototype, row => row.sourceSQL.includes('FROM operations WHERE id = ? AND account_id = ?'));
  await unreadable('first payment read', w.coordinates, () => true);
  // The failure proof reads the saved failure and checks for a competing owner after settlement.
  await unreadable('saved failure', w.coordinates, (_, proof) => proof);
  await unreadable('failure owner', StatementSync.prototype, (row, proof) => proof && row.sourceSQL.includes('WITH named (id)'));
  await ends(w, p, 'the records are readable again');
  await w.handOff('TEST-next-after-cancel', { createNonce: w.chainNonce });
  assert.equal(w.sends(), 0);
});

test('cancel keeps a failed payment held if settlement or its domain check cannot read the coordinates', async t => {
  const { w, p } = await failedPayment(t);
  const rows = w.rows(), cause = new Error('TEST coordinates read failed');
  // The initial cancel read succeeds. Fail the next read, then the domain check's read.
  for (const index of [1, 2]) {
    const read = t.mock.method(w.coordinates, 'get');
    read.mock.mockImplementationOnce(() => { throw cause; }, index);
    try {
      await assert.rejects(cancel(w, p), error => error.code === 'purchase_store_failed' && error.cause === cause);
    } finally { read.mock.restore(); }
    assert.equal(w.rows(), rows);
    assert.equal(w.sends(), 0);
  }
});

test('a failed payment stays held across restart for another signed copy of the same purchase without its own end', async t => {
  const { w, p, number } = await failedPayment(t);
  const { signedTransaction } = await w.durable.get('devnet/native-transfer/' + w.failedHash);
  const copy = w.signedTransfer(p, { timestamp: signedTransaction.content.timestamp + 1 });
  assert.notEqual(copy.hash, w.failedHash);
  assert.equal(copy.content.nonce, number);
  assert.equal(w.chainNonce, number);
  await w.recordPasses(copy, [['copy', 'signed']], { operationId: p.operationId });
  await held(w, p, 'same purchase before restart');
  await w.restart();
  await held(w, p, 'same purchase after restart');
  assert.equal(w.effects().broadcasts, 0);
});

test('a failed payment that used its own number ends the purchase, at once and after a restart, and the next purchase takes the next number', async (t) => {
  for (const when of ['at once', 'after a restart', 'after a check without proof and a restart']) {
    const { w, p, number } = await failedPayment(t);
    assert.equal(w.chainNonce, number);
    if (when === 'after a check without proof and a restart') {
      w.networkInfo = networkInfo();
      await held(w, p, when);
      w.networkInfo = listed(releaseNetworkInfo());
    }
    if (when !== 'at once') await w.restart();
    await ends(w, p, when);
    const next = await w.handOff('TEST-next', { createNonce: number });
    assert.equal(w.coordinates.get(next.operationId).expectedNonce, number + 1, when);
  }
});

test('a failed payment stays held when it does not read as failed in the same block again after the node named its forks', async (t) => {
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
    afterTheForks(w, () => { changed = true; change(w.native); });
    const answer = await cancel(w, p).catch((error) => { assert.ok(['readback_unverified', 'upstream_unavailable', 'payment_recovery_uncertain'].includes(error.code), `${why}: ${error.code}`); return { cancelled: false }; });
    assert.deepEqual([changed, answer.cancelled, w.operation(p).status], [true, false, 'payment_uncertain'], why);
    await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
  }
});

test('a failed payment stays held when the node and the table of versions do not both say that a hash of its block is never applied again', async (t) => {
  for (const [why, info] of [
    ['the fork is inactive', rule({ activated: false })],
    ['the fork is active from a later block on', rule({ activationHeight: PAID_BLOCK + 1 })],
    ['the fork is not listed', node('1.0.0-rc.35', { referenceBlockRoom10: FORK, nonceIntegrity: FORK })],
    ['the fork has no height', rule({ activationHeight: null })],
    ['an unknown version', node('1.0.0-rc.34', { referenceBlockRoom10: FORK, nonceIntegrity: FORK, nonceEnforcement: FORK })],
    ['no version', { ...rule(), nodeVersion: undefined }],
    ['a version that reports no failures', node('0.9.8', { nonceIntegrity: FORK, nonceEnforcement: FORK })],
    ['a version without its other fork', node('1.0.0-rc.35', { nonceIntegrity: FORK, nonceEnforcement: FORK })],
  ]) {
    const { w, p } = await failedPayment(t);
    w.networkInfo = settled(info);
    await held(w, p, why);
    assert.deepEqual([neverAppliesAgain(info, PAID_BLOCK), neverAppliesAgain(info, undefined)], [false, false], why);
  }
});

test('a failed payment stays held on rc.33 without l2psSettlement, and nothing is freed', async t => {
  const { w, p } = await failedPayment(t), key = `devnet/native-transfer/${w.failedHash}`, row = await w.durable.get(key);
  w.networkInfo = node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceEnforcement: FORK, nonceIntegrity: FORK, l2psSettlement: undefined });
  assert.deepEqual([w.networkInfo.nodeVersion.version, w.networkInfo.forks.l2psSettlement], ['1.0.0-rc.33', undefined]);
  for (const when of ['at once', 'after a restart']) {
    await held(w, p, when);
    assert.deepEqual([await w.durable.get(key), w.sends()], [row, 0], when);
    await w.restart();
  }
  w.networkInfo = fork();
  await ends(w, p, 'the reviewed clean build names both fork facts');
});

test('a failed payment ends whether or not the node says that the failure used its number', async (t) => {
  for (const [why, info, uses] of [
    ['both forks are active', fork(), true],
    ['the rule is active from the payment\'s block on', rule({ activationHeight: PAID_BLOCK }), true],
    ['the number fork is inactive', fork({ activated: false }), false],
    ['the number fork is active from the payment\'s block on', fork({ activationHeight: PAID_BLOCK }), false],
    ['the number fork is active from a later block on', fork({ activationHeight: PAID_BLOCK + 1 }), false],
    ['the number fork is not listed', node('1.0.0-rc.35', { referenceBlockRoom10: FORK, nonceEnforcement: FORK }), false],
    ['the number fork has no height', fork({ activationHeight: null }), false],
  ]) {
    const { w, p } = await failedPayment(t);
    w.networkInfo = settled(info);
    await ends(w, p, why);
    assert.deepEqual([neverAppliesAgain(info, PAID_BLOCK), failureUsesNumber(info, PAID_BLOCK)], [true, uses], why);
  }
  for (const info of [node('1.0.0-rc.34', { referenceBlockRoom10: FORK, nonceIntegrity: FORK }), { ...fork(), nodeVersion: undefined }, node('0.9.8', { nonceIntegrity: FORK }), node('1.0.0-rc.35', { nonceIntegrity: FORK })]) {
    assert.equal(failureUsesNumber(info, PAID_BLOCK), false);
  }
  assert.deepEqual([failureUsesNumber(fork({ activationHeight: PAID_BLOCK - 1 }), PAID_BLOCK), failureUsesNumber(fork(), undefined)], [true, false]);
});

test('a failed payment whose number was used stays held while the journal keeps another signed write that could have used it, or paid the same', async (t) => {
  for (const [why, more, ended] of [
    ['another write at that number', { nonce: 0 }, false],
    ['a later payment of the same amount to the same payee', { nonce: 1 }, false],
    ['an earlier write', { nonce: -1 }, true],
  ]) {
    const { w, p, number } = await failedPayment(t), content = { ...(await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).signedTransaction.content, nonce: number + more.nonce };
    const { networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    await w.durable.put(`devnet/native-transfer/${OTHER}`, { stage: 'failed', hash: OTHER, nonce: content.nonce, signedTransaction: { hash: OTHER, content }, networkBinding });
    await (ended ? ends : held)(w, p, why);
  }
});

test('the source reads its payment back as failed when the node answers failed, and never when the body or the block says otherwise', async (t) => {
  const { w, p } = await failedPayment(t), { native } = w, address = w.wallet.address;
  const readback = () => native.source.binding({ phase: 'readback', address, hash: w.failedHash });
  const row = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await row(), body = native.transaction;
  const { disposition, noResend, resolved } = await readback();
  assert.deepEqual([native.statusAnswer.state, disposition, noResend, resolved, await row()], ['failed', 'failed', true, false, sent]);
  for (const answer of [{ state: 'pending' }, { state: 'unknown' }, { state: 'dropped' }, { state: 'failed' }, { state: 'failed', blockNumber: String(PAID_BLOCK) }]) {
    native.statusAnswer = answer;
    assert.equal((await readback()).disposition, 'pending', JSON.stringify(answer));
  }
  native.statusAnswer = { state: 'failed', blockNumber: PAID_BLOCK };
  for (const change of [{ status: 'confirmed' }, { status: undefined }]) {
    native.transaction = { ...body, ...change };
    assert.equal((await readback()).disposition, 'pending', JSON.stringify(change));
  }
  for (const change of [{ blockNumber: PAID_BLOCK + 1 }, { hash: OTHER }, { content: { ...body.content, amount: body.content.amount + 1 } }]) {
    native.transaction = { ...body, ...change };
    await assert.rejects(readback(), { code: 'readback_unverified' }, JSON.stringify(change));
  }
  assert.deepEqual([await row(), w.operation(p).status], [sent, 'payment_uncertain']);
});

test('a failed payment whose number is unchanged ends as before, and one whose status only says included stays held', async (t) => {
  const unchanged = await failedPayment(t);
  unchanged.w.chainNonce = unchanged.number - 1;
  await ends(unchanged.w, unchanged.p, 'unchanged');
  // Only the source's node has seen the number used so far.
  const behind = await failedPayment(t);
  Object.assign(behind.w, { sourceNonce: behind.number, chainNonce: behind.number - 1 });
  await ends(behind.w, behind.p, 'the other node is behind');
  for (const less of [0, 1]) {
    const included = await failedPayment(t);
    included.w.chainNonce -= less;
    included.w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
    await held(included.w, included.p, `included, ${less} below its number`);
  }
});

// The payer lane's dispatch history after the wallet signed another transfer of `content`, which has no row of its own.
const alsoSigned = async (w, change, hash = OTHER) => {
  const { content } = (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).signedTransaction;
  await w.recordPasses({ hash, content: { ...content, ...change } }, [['TEST-pass', 'signed'], ['TEST-pass', 'confirm-started']]);
};

test('only signed transfers for this handoff count toward the end of its payment', async t => {
  const { endedKeptPayments } = await import('../src/devnet-demo/issued-readback.mjs');
  const { w, p, number } = await failedPayment(t);
  await alsoSigned(w, { nonce: number - 1 });
  const { journal, pins } = w.native.source, reads = [];
  const sourceCapability = { journal, pins, binding: async ({ hash }) => {
    reads.push(hash);
    return { hash, disposition: 'failed', resolved: true, neverExecuted: true };
  } };
  const args = { sourceCapability, operation: w.operation(p), coordinates: w.coordinates.get(p.operationId) };
  assert.equal(await endedKeptPayments({ ...args, other: w.failedHash }), null);
  assert.deepEqual(await endedKeptPayments(args), [w.failedHash]);
  assert.deepEqual(reads, [w.failedHash]);
});

test('a failed payment stays held while the history of the wallet names another signed write at its number, or a later one that may pay the same', async (t) => {
  for (const used of [true, false]) {
    for (const [why, change, ended] of [
      ['the same payment signed again', () => ({ timestamp: 1 }), false],
      ['the same payment signed at the next number', (n) => ({ nonce: n + 1 }), false],
      ['a later payment whose amount cannot be read', (n) => ({ nonce: n + 1, amount: 'TEST' }), false],
      ['a write whose number cannot be read', () => ({ nonce: 'TEST' }), false],
      ['the same payment signed at an earlier number', (n) => ({ nonce: n - 1 }), true],
      ['a later write of another kind', (n) => ({ nonce: n + 1, type: 'storageProgram' }), true],
    ]) {
      const { w, p, number } = await failedPayment(t), name = `${why}, ${used ? 'number used' : 'number unchanged'}`;
      if (!used) w.chainNonce = number - 1;
      await alsoSigned(w, change(number));
      if (ended) await ends(w, p, name);
      else {
        assert.deepEqual([(await cancel(w, p)).cancelled, w.operation(p).status], [false, 'payment_uncertain'], name);
        await assert.rejects(w.handOff(`TEST-blocked-${name}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, name);
      }
    }
  }
  const { w, p } = await failedPayment(t);
  await w.recordPasses('TEST-unreadable', [['TEST-pass', 'signed']]);
  await held(w, p, 'signed bytes that are no transaction');
});

test('a failed payment stays held while a read of its proof fails, and ends with the proof whatever number the node answers', async (t) => {
  for (const [why, fails] of [
    ['the network answer', (w) => { const value = w.networkInfo; Object.defineProperty(w, 'networkInfo', { configurable: true, get() { throw new Error('TEST no answer'); } });
      return () => Object.defineProperty(w, 'networkInfo', { configurable: true, writable: true, value }); }],
    ['the block that lists it', (w) => { w.native.block.content.ordered_transactions = [OTHER]; return () => { w.native.block.content.ordered_transactions = [w.failedHash]; }; }],
  ]) {
    for (const further of [-1, 0, 1]) {
      const { w, p, number } = await failedPayment(t), name = `${why}, ${further} further`, stage = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await stage();
      Object.assign(w, { sourceNonce: number + further, chainNonce: number - 1 });
      let answersAgain;
      afterTheForks(w, () => { answersAgain = fails(w); });
      await assert.rejects(cancel(w, p), Error, name);
      assert.deepEqual([w.operation(p).status, w.history(p).filter(({ type }) => type === 'cancelled').length, await stage()], ['payment_uncertain', 0, sent], name);
      answersAgain();
      await w.restart();
      await ends(w, p, `${name}, with the proof`);
    }
  }
});

test('a failed payment ends whether the chain and the source read its own number, one beyond it, or none', async (t) => {
  for (const [why, chainFurther, sourceFurther] of [['one further', 1, 1], ['only the source reads one further', 0, 1], ['only the chain reads one further', 1, 0], ['the chain reads none', null, -1]]) {
    const { w, p, number } = await failedPayment(t);
    Object.assign(w, { chainNonce: chainFurther === null ? undefined : number + chainFurther, sourceNonce: number + sourceFurther });
    await ends(w, p, why);
  }
});

test('a row of the journal that cannot be judged, or an open write of the wallet, keeps a failed payment held, and no used number is put on record for it', async (t) => {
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
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 0, why);
  }
});

test('the source ends a failed payment only for the number right after the saved one, and never reads the account number', async (t) => {
  const { w, number } = await failedPayment(t);
  const ask = (failedNonceFence) => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence });
  w.native.calls.length = 0;
  for (const fence of [number, number - 2, -1, null]) await assert.rejects(ask(fence), { code: 'invalid_params' }, String(fence));
  const { resolved, usedByFailure } = await ask(number - 1);
  assert.deepEqual([resolved, usedByFailure, w.native.calls.includes('getAddressNonce')], [true, true, false]);
});

test('a failed payment ends also when another process saves a higher number while this check ends the purchase', async (t) => {
  const closes = { signedLane: () => 'signed', closePayment: () => { throw new Error('TEST a failed payment is not closed here'); } };
  for (const [host, options] of [['a host that closes payments', closes], ['a host that does not', {}]]) {
    for (const further of [1, 0]) {
      const { w, p, number } = await failedPayment(t, 'TEST-failed', options), why = `${host}, ${further} further`;
      afterTheForks(w, () => w.ops.record(p.operationId, 'cancel_deferred', { usedNonce: number + further }));
      await ends(w, p, why);
    }
  }
});

test('a failed payment whose end cannot be saved stays held, and ends later without any read of the account number', async (t) => {
  const { w, p, number } = await failedPayment(t), { journal } = w.native, { put } = journal, stage = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await stage();
  let reads = 0;
  w.chain.getAddressNonce = async () => { reads++; return number; };
  journal.put = async () => { throw new Error('TEST not saved'); };
  await assert.rejects(cancel(w, p), Error);
  assert.deepEqual([await stage(), w.operation(p).status], [sent, 'payment_uncertain']);
  journal.put = put;
  w.native.calls.length = 0;
  await ends(w, p, 'saved');
  assert.deepEqual([reads, w.native.calls.includes('getAddressNonce')], [0, false]);
});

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

test('an ordinary failed payment returns success without reading the journal after cancellation', async t => {
  let cancelled = false;
  const { w, p } = await failedPayment(t, 'TEST-ordinary-end', { ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: w.failedHash, resolved: true, neverExecuted: true },
    cancelNativeTransfer: async () => { cancelled = true; return { cancelled: true }; },
    journal: { ...source.journal, async get(key) {
      if (cancelled) throw new Error('TEST-journal-after-cancel');
      return source.journal.get(key);
    } },
  }) });
  const why = {};
  assert.equal(await w.protocol.nativePaymentFailed(w.operation(p), w.coordinates.get(p.operationId), why), true);
  assert.equal(cancelled, true);
  assert.deepEqual(why, {});
});

test('an ordinary failed payment stays cancelled across a journal fault and restart', async t => {
  let cancellations = 0, faults = 0;
  const journal = {};
  const fault = new Error('TEST-journal-after-cancel');
  const { w, p } = await failedPayment(t, 'TEST-ordinary-end', { ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: w.failedHash, resolved: true, neverExecuted: true },
    async cancelNativeTransfer() { cancellations++; return { cancelled: true }; },
    journal: Object.assign(journal, source.journal, { async get(key) {
      if (cancellations && !faults) { faults++; throw fault; }
      return source.journal.get(key);
    } }),
  }) });
  const sign = t.mock.method(w.wallet, 'signHex', () => assert.fail('new signature'));
  const bytes = t.mock.method(w.wallet, 'signBytes', () => assert.fail('new signature'));
  const pay = t.mock.method(w, 'sendRecorded', () => assert.fail('new payment'));
  const answer = await cancel(w, p).catch(error => {
    if (error !== fault && error.cause !== fault) throw error;
    return { message: error.message };
  });
  const state = () => [w.operation(p).status, w.history(p).filter(e => e.type === 'cancelled').length];
  assert.equal(faults, 0);
  await assert.rejects(journal.get(`devnet/native-transfer/${w.failedHash}`), fault);
  const saved = state(), sends = w.sends();
  await w.restart();
  const reopened = state();
  assert.equal(cancellations, 1);
  assert.equal(faults, 1);
  assert.deepEqual([pay.mock.callCount(), sign.mock.callCount(), bytes.mock.callCount(), sends, w.sends()], [0, 0, 0, 0, 0]);
  assert.notEqual(answer.cancelled, false, answer.message);
  for (const text of [answer.message, answer.next, answer.nextStep]) {
    assert.doesNotMatch(text ?? '', /not cancelled|pay again|still pay|can be paid|can pay|send (?:the |a )?payment/i);
  }
  if (answer.cancelled !== true) assert.match(answer.message, /TEST-journal-after-cancel|unknown|unclear|uncertain|not known/i);
  assert.deepEqual([saved, reopened], [['cancelled', 1], ['cancelled', 1]], answer.message);
});

test('a failed payment stays held until its source names the proof for this hash', async (t) => {
  let proof, cancellations = 0;
  const { w, p } = await failedPayment(t, 'TEST-proof', { ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: w.failedHash, resolved: true, ...proof },
    cancelNativeTransfer: async () => { cancellations++; return { cancelled: true }; },
  }) });
  for (proof of [{}, { consumedByHash: 'invalid' }, { consumedByHash: w.failedHash }, { consumedByHash: OTHER }, { hash: OTHER, neverExecuted: true }]) {
    const { cancelled, message } = await cancel(w, p);
    assert.deepEqual([cancelled, cancellations, w.operation(p).status], [false, 0, 'payment_uncertain']);
    assert.match(message, new RegExp(`^Not cancelled: this payment, transaction ${w.failedHash}, `));
  }
  const coords = w.coordinates.get(p.operationId);
  const other = signDemosTransaction(nativePaymentContent({ from: coords.from, to: `0x${'5'.repeat(64)}`, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
  serveConfirmed(w, other);
  proof = { consumedByHash: other.hash };
  assert.equal(await w.protocol.nativePaymentFailed(w.operation(p), coords), false);
  assert.equal(cancellations, 0);
  proof = { neverExecuted: true };
  assert.equal(await w.protocol.nativePaymentFailed(w.operation(p), w.coordinates.get(p.operationId)), true);
  assert.equal(cancellations, 1);
});

test('a closed failure whose consumer pays this order keeps the wallet held, while one that used its own number ends beside a consumer that does not pay it', async (t) => {
  const { w, p, number } = await failedPayment(t, 'TEST-paying-consumer');
  const coords = w.coordinates.get(p.operationId);
  const paying = signDemosTransaction(nativePaymentContent({ from: coords.from, to: coords.target, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
  const key = `devnet/native-transfer/${w.failedHash}`, row = await w.durable.get(key);
  const closed = { ...row, stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: paying.hash, blockNumber: PAID_BLOCK } };
  await w.durable.put(key, closed);
  await w.durable.put(nativeWalletLaneKey(w.native.source.pins, coords.from), closed);
  await w.recordPasses(paying, [['p1', 'signed'], ['p1', 'confirm-started']]);
  w.chainNonce = number;
  serveConfirmed(w, paying);
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  assert.equal(await w.protocol.nativePaymentFailed(w.operation(p), coords), false);
  // A mixed claim naming a paying consumer still keeps the wallet held.
  const { unissuedAfterPaymentEnd } = await import('../src/devnet-demo/issued-readback.mjs');
  assert.equal(await unissuedAfterPaymentEnd(w.native.source, w.operation(p), coords, { consumedByHash: paying.hash }), false);
  assert.equal(await unissuedAfterPaymentEnd(w.native.source, w.operation(p), coords, { neverExecuted: true, consumedByHash: paying.hash }), false);
  // An unconfirmed or missing-block consumer keeps the wallet held.
  serveConfirmed(w, paying, { status: 'failed' });
  assert.equal(await unissuedAfterPaymentEnd(w.native.source, w.operation(p), coords, { consumedByHash: paying.hash }), false);
  // Verifying the paying copy reads the purchase as paid.
  serveConfirmed(w, paying);
  const paid = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: paying.hash });
  assert.equal(paid.operation.status, 'settled_verified');

  const other = await failedPayment(t, 'TEST-nonpaying-consumer');
  const otherCoords = other.w.coordinates.get(other.p.operationId);
  const nonPaying = signDemosTransaction(nativePaymentContent({ from: otherCoords.from, to: `0x${'5'.repeat(64)}`, amount: otherCoords.amountOs, nonce: otherCoords.expectedNonce, timestamp: otherCoords.payload.content.timestamp + 1 }), other.w.wallet.signHex);
  const otherKey = `devnet/native-transfer/${other.w.failedHash}`, otherRow = await other.w.durable.get(otherKey);
  const otherClosed = { ...otherRow, stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: nonPaying.hash, blockNumber: PAID_BLOCK } };
  await other.w.durable.put(otherKey, otherClosed);
  await other.w.durable.put(nativeWalletLaneKey(other.w.native.source.pins, otherCoords.from), otherClosed);
  other.w.chainNonce = other.number;
  serveConfirmed(other.w, nonPaying, { blockNumber: PAID_BLOCK + 1 });
  assert.equal(await unissuedAfterPaymentEnd(other.w.native.source, other.w.operation(other.p), otherCoords, { consumedByHash: nonPaying.hash }), false);
  assert.equal(await unissuedAfterPaymentEnd(other.w.native.source, other.w.operation(other.p), otherCoords,
    { usedByFailure: true, consumedByHash: nonPaying.hash, provenConsumer: nonPaying.hash }), true);
  await ends(other.w, other.p, 'the failure used the number, and the consumer does not pay this order');
});

test('a failed payment whose own row names the transaction that used its number keeps that name, and ends only when that transaction is proven not to pay this order', async (t) => {
  const block = PAID_BLOCK + 1;
  for (const [why, { pays = false, served = { blockNumber: block }, used = true, free = false }] of [
    ['it pays this order', { pays: true }],
    ['it pays this order, after a restart', { pays: true, restart: true }],
    ['it pays this order, number unchanged', { pays: true, used: false }],
    ['it is listed as failed', { served: { blockNumber: block, status: 'failed' } }],
    ['its block does not list it', { served: { blockNumber: block, ordered: [] } }],
    ['the node does not know it', { served: null }],
    ['it pays another payee', { free: true }],
    ['it pays another payee, number unchanged', { used: false, free: true }],
  ]) {
    const { w, p, number } = await failedPayment(t, 'TEST-named-user'), coords = w.coordinates.get(p.operationId);
    const user = signDemosTransaction(nativePaymentContent({ from: coords.from, to: pays ? coords.target : `0x${'5'.repeat(64)}`, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
    const keys = [`devnet/native-transfer/${w.failedHash}`, nativeWalletLaneKey(w.native.source.pins, coords.from)], failure = { supersededByHash: user.hash, blockNumber: block };
    const row = { ...await w.durable.get(keys[0]), stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: block, hash: 'a'.repeat(64) } }, failure };
    for (const key of keys) await w.durable.put(key, row);
    if (!used) w.chainNonce = number - 1;
    if (why.endsWith('restart')) await w.restart();
    if (served) serveConfirmed(w, user, served);
    if (free) await ends(w, p, why);
    else {
      assert.deepEqual([(await cancel(w, p)).cancelled, w.operation(p).status], [false, 'payment_uncertain'], why);
      await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), { code: 'unresolved_payment' }, why);
    }
    for (const key of keys) assert.deepEqual((await w.durable.get(key)).failure, failure, `${why}: ${key}`);
    if (!pays) continue;
    const paid = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: user.hash });
    assert.equal(paid.operation.status, 'settled_verified', why);
  }
});

test('a failed row withheld before broadcast needs a proof even when the node lists a failed body', async (t) => {
  const { w } = await failedPayment(t), key = `devnet/native-transfer/${w.failedHash}`;
  const lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
  const row = { ...await w.durable.get(key), stage: 'failed', failure: { withheld: true } };
  const read = () => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash });
  await w.durable.put(key, row);
  let result = await read();
  assert.deepEqual([result.disposition, result.resolved], ['pending', undefined], 'the wallet lane still says that the payment was sent');
  assert.deepEqual(await w.durable.get(key), row);
  // A refusal before the send finishes both rows alike.
  await w.durable.put(lane, row);
  result = await read();
  assert.deepEqual([result.disposition, result.resolved], ['failed', false]);
});

test('the reported failure needs proof for the reported hash beside an observed payment', async t => {
  let cancellations = 0;
  const { w, p, number } = await failedPayment(t, 'TEST-exact', { ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: OTHER, resolved: true, usedByFailure: true },
    cancelNativeTransfer: async () => { cancellations++; return { cancelled: true }; },
  }) });
  const { signedTransaction, networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
  const row = { stage: 'observed', hash: OTHER, nonce: number, networkBinding, signedTransaction: { ...signedTransaction, hash: OTHER } };
  await w.durable.put(`devnet/native-transfer/${OTHER}`, row);
  await held(w, p, 'proof names another hash');
  assert.equal(cancellations, 0);
  assert.deepEqual(await w.durable.get(`devnet/native-transfer/${OTHER}`), row);
});

test('a failed payment can end beside an observed or closed payment at its number', async t => {
  for (const stage of ['observed', 'observed payment', 'failed', 'broadcast-accepted', 'different bytes']) {
    const { w, p, number } = await failedPayment(t);
    const { signedTransaction, networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    const signed = structuredClone({ ...signedTransaction, hash: OTHER });
    if (stage === 'observed' || stage === 'different bytes') {
      const other = `0x${'5'.repeat(64)}`;
      signed.content.to = other;
      signed.content.data[1].args[0] = other;
    }
    const row = { stage, hash: OTHER, nonce: number, networkBinding, signedTransaction: signed };
    if (stage === 'failed') {
      row.closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 31, hash: 'd'.repeat(64) } };
      row.failure = { blockNumber: 31, nonceFence: number - 1 };
    }
    if (stage === 'different bytes' || stage === 'observed payment') row.stage = 'observed';
    await w.durable.put(`devnet/native-transfer/${OTHER}`, row);
    const history = stage === 'different bytes' ? { ...signed, content: { ...signed.content, timestamp: 1 } } : signed;
    await w.recordPasses(history, [['TEST-neighbour', 'signed']]);
    await (['observed', 'failed'].includes(stage) ? ends : held)(w, p, stage);
    assert.deepEqual(await w.durable.get(`devnet/native-transfer/${OTHER}`), row);
  }
});

test('a failed payment waits for matching rules and the same connection after reading its block', async t => {
  for (const change of ['version', 'activation', 'connection', 'chain']) {
    const { w, number } = await failedPayment(t);
    const key = `devnet/native-transfer/${w.failedHash}`, original = await w.durable.get(key);
    let read = false;
    w.networkInfo = settled(rule());
    w.readNode = (message, data) => {
      if (message === 'getNetworkInfo') return Response.json({ result: 200, response: w.networkInfo });
      if (message === 'getBlockByNumber' && data.blockNumber === PAID_BLOCK) {
        read = true;
        if (change === 'version') w.networkInfo.nodeVersion.version = '0.9.8';
        if (change === 'activation') w.networkInfo = settled(rule({ activationHeight: 1 }));
        if (change === 'connection') w.native.context.connectionId = 'TEST-next';
      }
      if (read && change === 'chain' && message === 'getBlockByNumber' && data.blockNumber === 0) {
        return Response.json({ result: 200, response: { number: 0, status: 'confirmed', hash: OTHER } });
      }
    };
    const result = await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence: number - 1 })
      .catch(error => ({ error }));
    assert.equal(read, true, change);
    assert.notEqual(result.resolved, true, change);
    assert.deepEqual(await w.durable.get(key), original, change);
  }
});

test('plain readback sees the saved failure and its block after restart', async t => {
  for (const usedByFailure of [true, false]) {
    const { w, p, number } = await failedPayment(t);
    w.networkInfo = settled(fork({ activated: usedByFailure }));
    await ends(w, p, 'saved failure');
    await w.restart();
    const row = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    const blockHash = w.native.block.hash;
    assert.deepEqual(row.closing.block, { number: PAID_BLOCK, hash: blockHash });
    assert.deepEqual(row.failure, { blockNumber: PAID_BLOCK, blockHash, nonceFence: number - 1, usedByFailure });
    const read = () => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash });
    assert.deepEqual(await read(), { disposition: 'failed', hash: w.failedHash, nonce: number, noResend: true, resolved: true, neverExecuted: true });
    w.native.block.hash = OTHER;
    assert.equal((await read()).disposition, 'pending');
    assert.deepEqual(await w.durable.get(`devnet/native-transfer/${w.failedHash}`), row);
  }
});

test('a signed transfer with an unreadable amount blocks only at this number, not at an earlier one', async () => {
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const { signedTransfersEnded } = await import('../src/devnet-demo/ended-payment-history.mjs');
  const from = `0x${'1'.repeat(64)}`, to = `0x${'2'.repeat(64)}`, pins = { network: 'testnet', chainIdentity: 'TEST-chain' };
  const check = (nonce) => {
    const content = { type: 'native', from, to, amount: 'not-a-number', nonce, data: ['native', { nativeOperation: 'send', args: [to, 'not-a-number'] }] };
    const transaction = { content, hash: sha256Hex(JSON.stringify(content)) };
    const bytes = Buffer.from(JSON.stringify(transaction)).toString('base64');
    const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
    const record = { artifactHash, passId: 'p1', state: 'signed', operationId: 'TEST-old', bytes };
    return signedTransfersEnded({ records: [record], signed: [{ record, transaction }] }, [], pins, { from, expectedNonce: 2, reportedTxHash: HASH }, false);
  };
  assert.equal(check(1), true);
  assert.equal(check(2), false);
});

test('a second signed transfer needs its own end, ordered records and matching bytes', async () => {
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const { signedTransfersEnded } = await import('../src/devnet-demo/ended-payment-history.mjs');
  const from = `0x${'1'.repeat(64)}`, to = `0x${'2'.repeat(64)}`, pins = { network: 'testnet', chainIdentity: 'TEST-chain', pinVersion: 'TEST-pin' };
  const content = { type: 'native', from, to, amount: '5', nonce: 2, data: ['native', { nativeOperation: 'send', args: [to, '5'] }] };
  const transaction = { content, hash: sha256Hex(JSON.stringify(content)) }, bytes = Buffer.from(JSON.stringify(transaction)).toString('base64');
  const signed = { pinVersion: pins.pinVersion, artifactHash: sha256Hex(Buffer.from(bytes, 'base64')), passId: 'p1', state: 'signed', operationId: 'TEST-old', bytes }, started = { ...signed, state: 'confirm-started', bytes: undefined };
  const closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'd'.repeat(64) } };
  const row = (failure, extra) => [[`devnet/native-transfer/${transaction.hash}`, { stage: 'failed', hash: transaction.hash, nonce: 2, signedTransaction: transaction, networkBinding: pins, failure: { blockNumber: PAID_BLOCK, ...failure }, closing, ...extra }]];
  const check = ({ rows = [], records = [signed, started], record = signed } = {}) => signedTransfersEnded({ records, signed: [{ record, transaction }] }, rows, pins, { from, expectedNonce: 2, reportedTxHash: HASH }, true);
  const other = { ...signed, artifactHash: OTHER };
  assert.deepEqual([check(), check({ rows: row({ nonceFence: 1 }) })], [false, true]);
  for (const extra of [{ closing: undefined }, { closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK } } },
    { networkBinding: { ...pins, pinVersion: 'other' } }]) {
    assert.equal(check({ rows: row({ nonceFence: 1 }, extra) }), false);
  }
  assert.equal(check({ rows: row({ supersededByHash: OTHER }) }), false, 'a row that names another user');
  assert.equal(check({ records: [started, signed] }), false, 'a record before its signed bytes');
  assert.equal(check({ records: [other], record: other }), false, 'another digest');
});

test('the look-up of a payment accepts the wallet lane row of a second copy only when that copy has its own proven end', async () => {
  const { findIssuedNativeTransfer } = await import('../src/devnet-demo/issued-readback.mjs');
  const from = `0x${'1'.repeat(64)}`, to = `0x${'2'.repeat(64)}`, pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'TEST-pin' };
  const row = (hash, timestamp, more) => ({ stage: 'broadcast-accepted', hash, nonce: 2, networkBinding: pins, signedTransaction: { hash, content: nativePaymentContent({ from, to, amount: '5', nonce: 2, timestamp }) }, ...more });
  const own = row(HASH, 1), ended = row(OTHER, 2, { stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'd'.repeat(64) } }, failure: { blockNumber: PAID_BLOCK, nonceFence: 1 } });
  const find = (lane) => findIssuedNativeTransfer({ operation: { id: 'TEST-purchase' }, coordinates: { from, expectedNonce: 2, reportedTxHash: HASH, payload: { content: own.signedTransaction.content } },
    sourceCapability: { pins, journal: { entries: async () => [[`devnet/native-transfer/${HASH}`, own], [`devnet/native-transfer/${OTHER}`, ended], [nativeWalletLaneKey(pins, from), lane]] } } });
  assert.deepEqual([(await find(ended)).status, (await find(ended)).hash], ['issued', HASH]);
  await assert.rejects(find(row(OTHER, 2)), { code: 'payment_recovery_uncertain' });
  const closing = { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { ...ended.closing.block, hash: 'e'.repeat(64) } };
  await assert.rejects(find({ ...ended, closing }), { code: 'payment_recovery_uncertain' });
});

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
  const closed = { ...row, stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: nonPaying.hash, blockNumber: PAID_BLOCK } };
  await w.durable.put(key, closed);
  await w.durable.put(nativeWalletLaneKey(w.native.source.pins, coords.from), closed);
  await w.recordPasses(row.signedTransaction, [['p1', 'signed'], ['p1', 'confirm-started']], { operationId: 'TEST-original' });
  w.chainNonce = number - 1;
  serveConfirmed(w, nonPaying, { blockNumber: PAID_BLOCK + 1 });
  return { w, p, consumerHash };
};
checkEndedPayment('Failed payment', prepareFailed, 'a second copy needs its own proof after a confirmed failure');
checkEndedPaymentCopyTable('Failed payment', prepareFailed, 'number used by failure', { usedWithoutEndFrees: false, prepareNonPaying: prepareFailedNonPaying });

test('cancelling a superseded failed payment proves the consumer before the lane lock and holds if the row changes before the lock', async (t) => {
  for (const changeRow of [false, true]) {
    let consumerHash, inLock = false, readsBeforeLock = 0, readsUnderLock = 0;
    const { w, p, number } = await failedPayment(t, `TEST-lock-order-${changeRow}`, { ownRpc: false, sourceMembers: source => ({
      binding: request => request.failedNonceFence === undefined ? source.binding(request)
        : { disposition: 'failed', hash: w.failedHash, resolved: true, neverExecuted: true, consumedByHash: consumerHash },
      readRpc: (...args) => { if (inLock) readsUnderLock++; else readsBeforeLock++; return source.readRpc(...args); },
      async cancelNativeTransfer(input) {
        if (changeRow) {
          const key = `devnet/native-transfer/${w.failedHash}`, current = await w.durable.get(key);
          const changed = { ...current, failure: { supersededByHash: OTHER, blockNumber: PAID_BLOCK } };
          await w.durable.put(key, changed);
          await w.durable.put(nativeWalletLaneKey(source.pins, input.address), changed);
        }
        return source.cancelNativeTransfer({ ...input, async unissued() {
          inLock = true;
          try { return await input.unissued(); } finally { inLock = false; }
        } });
      },
    }) });
    const coords = w.coordinates.get(p.operationId);
    const nonPaying = signDemosTransaction(nativePaymentContent({ from: coords.from, to: `0x${'5'.repeat(64)}`, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
    consumerHash = nonPaying.hash;
    const key = `devnet/native-transfer/${w.failedHash}`, row = await w.durable.get(key);
    const closed = { ...row, stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: nonPaying.hash, blockNumber: PAID_BLOCK } };
    await w.durable.put(key, closed);
    await w.durable.put(nativeWalletLaneKey(w.native.source.pins, coords.from), closed);
    w.chainNonce = number - 1;
    serveConfirmed(w, nonPaying, { blockNumber: PAID_BLOCK + 1 });
    const result = await cancel(w, p);
    assert.ok(readsBeforeLock > 0);
    assert.equal(readsUnderLock, 0);
    if (changeRow) {
      assert.equal(result.cancelled, false);
      assert.equal(w.operation(p).status, 'payment_uncertain');
      await assert.rejects(w.handOff('TEST-held-after-row-change', { createNonce: w.chainNonce }), { code: 'unresolved_payment' });
    } else {
      assert.equal(result.cancelled, true);
      assert.equal(w.operation(p).status, 'cancelled');
    }
  }
});

test('cancelling a superseded failed payment finishes while an open lease holds the connection and the lease confirmation completes without journal-busy', async (t) => {
  const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
  const { BOUND_PIN_VERSION, writingBoundary } = await import('./helpers/transport-boundary.mjs');
  const { createDevnetAgreementTransport } = await import('../src/wallet/devnet-native-transport.mjs');
  const { confirmPayment, releasePayment, signPayment } = await import('./helpers/native-payment-relay.mjs');
  let consumerHash, leaseHolds = false, confirmPromise = null, leaseId = null, relayTransport = null, other = null;
  const { w, p, number } = await failedPayment(t, 'TEST-lease-connection', { pinVersion: BOUND_PIN_VERSION, ownRpc: false, sourceMembers: source => ({
    binding: request => request.failedNonceFence === undefined ? source.binding(request)
      : { disposition: 'failed', hash: w.failedHash, resolved: true, neverExecuted: true, consumedByHash: consumerHash },
    readRpc: (...args) => {
      if (leaseHolds) throw Object.assign(new Error('TEST readRpc waited on held connection'), { code: 'journal-busy' });
      return source.readRpc(...args);
    },
    async cancelNativeTransfer(input) {
      // Open an unnamed lease on the same wallet right after consumer proof, so it holds the connection fence while cancel runs.
      const { binding } = await relayTransport.binding({ phase: 'bind', address: input.address });
      leaseId = (await relayTransport.binding({ phase: 'signature', address: input.address, binding })).leaseId;
      return source.cancelNativeTransfer({ ...input, async unissued() {
        // Start confirmation while cancel holds the lane lock and the lease holds the connection fence.
        confirmPromise ??= confirmPayment({ transport: relayTransport }, other);
        return input.unissued();
      } });
    },
  }) });
  const coords = w.coordinates.get(p.operationId);
  const nonPaying = signDemosTransaction(nativePaymentContent({ from: coords.from, to: `0x${'5'.repeat(64)}`, amount: coords.amountOs, nonce: coords.expectedNonce, timestamp: coords.payload.content.timestamp + 1 }), w.wallet.signHex);
  consumerHash = nonPaying.hash;
  const key = `devnet/native-transfer/${w.failedHash}`, row = await w.durable.get(key);
  const closed = { ...row, stage: 'failed', closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: PAID_BLOCK, hash: 'a'.repeat(64) } }, failure: { supersededByHash: nonPaying.hash, blockNumber: PAID_BLOCK } };
  await w.durable.put(key, closed);
  await w.durable.put(nativeWalletLaneKey(w.native.source.pins, coords.from), closed);
  w.chainNonce = number - 1;
  serveConfirmed(w, nonPaying, { blockNumber: PAID_BLOCK + 1 });
  const relayJournal = openDurableWalletJournal({ path: w.journalPath, mode: 'open', lockTimeoutMs: 2_000 });
  const context = { network: 'testnet', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner', connectionId: 'TEST-lease-conn' };
  const owner = { getContext: async () => ({ ...context }), acquireConnectionFence: async () => {
    leaseHolds = true;
    return { context: { ...context }, release() { leaseHolds = false; } };
  } };
  const relayFetch = async (_url, { body }) => {
    const call = JSON.parse(body).params[0];
    if (call.extra === 'confirmTx') {
      return Response.json({ result: 200, response: { data: { valid: true, gas_operation: null, transaction: call.data } }, require_reply: false, extra: null });
    }
    const resp = call.message === 'getNetworkInfo' ? w.networkInfo : call.message === 'getAddressNonce' ? w.chainNonce : { number: 0, status: 'confirmed', hash: w.observedIdentity, content: {} };
    return Response.json({ result: 200, response: resp, require_reply: false, extra: null });
  };
  relayTransport = createDevnetAgreementTransport({ expected: w.native.source.pins, journal: relayJournal, fetchImpl: relayFetch, now: () => w.clock,
    timeoutMs: 2_000, inclusionWaitMs: 0, boundary: writingBoundary({ owner, journal: relayJournal }), transportOwner: owner });
  t.after(async () => { await relayTransport.close(); relayJournal.close(); });
  const otherTo = `0x${'6'.repeat(64)}`;
  other = await signPayment(w, p, { clock: w.clock, change: { to: otherTo, data: ['native', { nativeOperation: 'send', args: [otherTo, coords.amountOs] }], timestamp: coords.payload.content.timestamp + 2 } });
  const cancelResult = await cancel(w, p);
  assert.ok(confirmPromise);
  const confirmResult = await confirmPromise;
  await releasePayment({ transport: relayTransport }, other, leaseId);
  assert.equal(cancelResult.cancelled, true);
  assert.equal(confirmResult.result, 200);
  assert.equal(leaseHolds, false);
});

test('a rejected portal report waits for its own handoff to close and both records to agree', async t => {
  const { beginPayment, closePayment, signedLane } = await import('./helpers/closing-relay.mjs');
  let finish = false;
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, ownRpc: false,
    signedLane: question => signedLane(w.db, question),
    closePayment: question => question.step === 'finish' && !finish ? 'pending' : closePayment(w.db, question) });
  const first = await w.issue('TEST-first'), signed = w.signedTransfer(first);
  beginPayment(w.db, first.operationId);
  w.networkInfo = settled(fork({ activated: false }));
  await w.sendRecorded(first, signed);
  w.node.set(first, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(first, signed.hash)).verification.outcome, 'execution_failed');
  assert.equal((await cancel(w, first)).cancelled, true);
  w.price = { amount: '3.5', amountOs: '3500000000' };
  const p = await w.issue('TEST-second', { createNonce: first.createNonce });
  beginPayment(w.db, p.operationId);
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'pointer_rejected');
  const owner = w.coordinates.get(first.operationId);
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.db.prepare('SELECT closed FROM TEST_relay WHERE operation_id = ?').get(p.operationId).closed, 1);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  assert.equal(w.history(p).some(e => e.type === 'payment_close_checked'), false);
  await assert.rejects(w.handOff('TEST-waiting', { createNonce: first.createNonce }), { code: 'unresolved_payment' });
  await w.restart();
  finish = true;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual(w.history(p).slice(-2).map(e => e.type), ['payment_close_checked', 'cancelled']);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.deepEqual(w.coordinates.get(first.operationId), owner);
  assert.equal(w.effects().broadcasts, 0);
});

async function earlierCancellation(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const earlier = await w.handOff('TEST-earlier', { createNonce: 1 });
  const kept = w.signedTransfer(earlier);
  await w.recordPasses(kept, [['one', 'signed'], ['one', 'signed-held']], { operationId: earlier.operationId });
  w.native.statusAnswer = { state: 'unknown' };
  assert.equal((await cancel(w, earlier)).cancelled, true);
  w.price = { amount: '3.5', amountOs: '3500000000' };
  const p = await w.handOff('TEST-later', { createNonce: 1 });
  const signed = w.signedTransfer(p);
  assert.equal(signed.content.nonce, kept.content.nonce);
  w.failedHash = signed.hash;
  await w.sendRecorded(p, signed);
  w.node.set(p, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'execution_failed');
  return { w, earlier, kept, p, signed };
}

test('a dispatch record for an earlier cancellation holds the failed payment even with confirmed number use', async t => {
  const { w, earlier, kept, p } = await earlierCancellation(t);
  w.networkInfo = releaseNetworkInfo();
  assert.equal(w.chainNonce, kept.content.nonce);
  await w.recordPasses(kept, [['one', 'dispatch-started']], { operationId: earlier.operationId });
  await held(w, p, 'dispatch of the kept signature');
  await w.restart();
  await held(w, p, 'dispatch of the kept signature after restart');
  assert.equal(w.operation(earlier).status, 'cancelled');
  assert.equal(w.effects().broadcasts, 0);
});

test('a kept signature of an earlier cancellation waits for confirmed use of its number', async t => {
  const { w, earlier, p, signed } = await earlierCancellation(t);
  w.networkInfo = settled(fork({ activated: false }));
  await held(w, p, 'before confirmed use');
  await w.restart();
  w.networkInfo = releaseNetworkInfo();
  const [key, list] = (await w.durable.entries()).find(([name]) => name.startsWith('devnet/cancelled-payments/'));
  const other = structuredClone(list);
  other.transfers[0].payloadDigest = OTHER;
  await w.durable.put(key, other);
  await held(w, p, 'the earlier cancellation needs its own payload');
  const intent = `devnet/native-transfer/${signed.hash}`, before = await w.durable.get(intent);
  const different = structuredClone(list);
  different.transfers[0].operationId = 'TEST-other-purchase';
  await w.durable.put(key, different);
  await held(w, p, 'the earlier cancellation needs its own operation');
  assert.deepEqual(await w.durable.get(intent), before);
  await w.durable.put(key, list);
  await ends(w, p, 'after confirmed use');
  assert.equal(w.operation(earlier).status, 'cancelled');
  assert.equal(w.effects().broadcasts, 0);
});

test('failed payment readback explains a saved closing block without a node build', async t => {
  const { w, number } = await failedPayment(t);
  const hash = w.failedHash, key = `devnet/native-transfer/${hash}`;
  const saved = { ...await w.durable.get(key), closing: { block: { number: 10, hash: 'a'.repeat(64) } } };
  await w.durable.put(key, saved);
  w.native.calls.length = 0;
  const answer = await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash, failedNonceFence: number - 1 });
  assert.equal(w.native.calls.includes('getAddressNonce'), false);
  assert.equal(answer.disposition, 'pending');
  assert.equal(answer.noResend, true);
  assert.match(answer.reason, /saved closing record has no node build.*kept.*nothing is sent/i);
  assert.deepEqual(await w.durable.get(key), saved);
});

const scanBuild = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
async function paymentScan(previous, gap, { endpoint = 'https://node.invalid/', chainIdentity = 'cd'.repeat(32), nodeVersion = scanBuild, commit, dirty, credit = 119, budget = Infinity } = {}, locked = false, refused = false) {
  const local = { endpoint, connectionId: crypto.randomUUID() };
  const info = { nodeVersion: { ...nodeVersion }, forks: { l2psSettlement: FORK, referenceBlockRoom10: FORK, nonceEnforcement: FORK, l2psGate: FORK } };
  if (commit !== undefined) Object.assign(info.nodeVersion, { commit, dirty });
  const owner = bindProofRoute(() => local, chainIdentity, async () => info);
  const id = n => n.toString(16).padStart(64, '0');
  const blocks = [], saves = [], writes = [], head = 216;
  const effects = { signatures: 0, sends: 0, payments: 0 };
  const forbidden = effect => () => { effects[effect]++; writes.push(effect); assert.fail(effect); };
  let row = previous && JSON.parse(previous);
  const key = 'dacs/block-progress/v1/' + HASH;
  const progressJournal = {
    async get(k) { assert.equal(k, key); return row; },
    async put(k, value) { assert.equal(k, key); saves.push(value?.checked?.number); row = value; },
  };
  const reads = {
    sign: forbidden('signatures'), send: forbidden('sends'), pay: forbidden('payments'),
    endpoint, connection: async () => local.connectionId, failedMatches: () => false,
    checkRoute: (answer, signal) => owner.checkRoute({ chainIdentity, signal }, answer),
    async call(message, data) {
      const ok = response => ({ result: 200, response, extra: null, require_reply: false });
      switch (message) {
        case 'signTx': return reads.sign();
        case 'confirmTx':
        case 'broadcastTx': return reads.send();
        case 'transfer': return reads.pay();
        case 'getNetworkInfo': return ok(info);
        case 'getLastBlockNumber': return ok(head);
        case 'getBlockByNumber': {
          const n = data.blockNumber;
          blocks.push(n);
          if (blocks.length > budget) return ok(null);
          if (n === gap && locked) throw Object.assign(new Error('deadline'), { kind: 'timeout' });
          return ok(n === gap ? null : { number: n, hash: id(n), status: 'confirmed',
            content: { previousHash: id(n - 1), ordered_transactions: [] } });
        }
        case 'getTransactionStatus': return { ...ok({ state: 'unknown', checkedThroughBlock: head }), result: 404, extra: { reason: 'not_found' } };
        case 'getTxByHash': return { ...ok(null), result: 404, extra: { reason: 'not_found', checkedThroughBlock: head } };
        case 'getAddressNonce': return ok(4);
        case 'getTransactionHistory': return ok([]);
        default: writes.push(message); assert.fail(message);
      }
    },
  };
  const closingBlock = { number: 200, hash: id(200) };
  const timeoutProgress = { close: closingBlock, previous: row, context: 'locked', isTimeout: error => error?.kind === 'timeout',
    async remember() { assert.fail('no listing'); }, async save(value) { row = value; } };
  const result = proveNeverExecuted({ buyerPayment: true, hash: HASH, signedReference: 100, nonce: 5, address: '0x' + id(600),
    closingBlock, pins: { network: 'testnet', chainIdentity }, signal: new AbortController().signal, reads,
    ...(locked ? { fresh: true, timeoutProgress } : { progressJournal }) });
  if (refused) {
    // A caller can release this write only on a fulfilled proof.
    let held = true;
    await assert.rejects(result.then(() => { held = false; }), { code: 'storage_write_fate_unproven', cause: new Error('the saved seller scan belongs to a different proof context') });
    assert.deepEqual(blocks, []);
    assert.deepEqual(row, {});
    assert.equal(held, true);
  } else if (gap) {
    await assert.rejects(result, locked ? { kind: 'timeout' } : { code: 'storage_write_fate_unproven' });
    if (locked) assert.equal(row.prefix.last.number, gap - 6);
    else if (credit === null) assert.equal(JSON.stringify(row), previous);
    else assert.equal(row.checked.number, credit);
  } else assert.deepEqual(await result, { numberUsedBy: null, sameLogicalAddress: false });
  assert.deepEqual(effects, { signatures: 0, sends: 0, payments: 0 });
  assert.ok(!JSON.stringify(row).includes(local.connectionId));
  return { blocks, saves, writes, saved: JSON.stringify(row) };
}

const paymentRange = from => Array.from({ length: 217 - from }, (_, i) => from + i);
test('the seller\'s saved scan resumes a serialized window with a new connection', async () => {
  const { saved } = await paymentScan(undefined, 135);
  assert.deepEqual((await paymentScan(saved)).blocks, paymentRange(119));
});

test('the seller reads the block journal written by e796241c', async () => {
  const saved = JSON.stringify({ checked: { build: 'referenceBlockRoom10:[true,0]:[true,0]', head: 216,
    number: 119, hash: '77'.padStart(64, '0'), listed: null,
    binding: '19d87ad59b80f71e3a505ea85fb0f14d00f2247145fdbefb288590e4f3419866' } });
  // The journal of an older build holds the payment and is cleared. The next read accounts for every block.
  const refused = await paymentScan(saved, undefined, {}, false, true);
  const { blocks } = await paymentScan(refused.saved);
  assert.deepEqual(blocks, paymentRange(100));
});

test('the block journal of e796241c gives no credit to a reread that stops before or after its first saved block', async () => {
  const saved = JSON.stringify({ checked: { build: 'referenceBlockRoom10:[true,0]:[true,0]', head: 216,
    number: 119, hash: '77'.padStart(64, '0'), listed: null,
    binding: '19d87ad59b80f71e3a505ea85fb0f14d00f2247145fdbefb288590e4f3419866' } });
  const refused = await paymentScan(saved, 103, {}, false, true);
  const early = await paymentScan(refused.saved, 103, { credit: null });
  assert.deepEqual(early.blocks.slice(0, 2), [100, 101]);
  const later = await paymentScan(early.saved, 135);
  assert.deepEqual(later.blocks.slice(0, 2), [100, 101]);
  assert.notEqual(later.saved, saved);
  assert.deepEqual((await paymentScan(later.saved)).blocks, paymentRange(119));
  const advanced = await paymentScan(early.saved, 155, { credit: 139 });
  assert.deepEqual((await paymentScan(advanced.saved)).blocks, paymentRange(139));
});

async function changeAndReturn(saved, scan) {
  const refused = await scan(saved, true, true);
  const retry = await scan(refused.saved, true, false);
  assert.deepEqual(retry.blocks, paymentRange(100));
  const back = await scan(retry.saved, false, true);
  assert.deepEqual((await scan(back.saved, false, false)).blocks, paymentRange(100));
  return refused.saved;
}

test('the seller rescans every block after a change of node build', async () => {
  const nodeVersion = { ...scanBuild, builtAt: '2026-12-30T12:00:00Z' };
  const { saved } = await paymentScan(undefined, 135);
  const reset = await changeAndReturn(saved, (row, changed, refused) =>
    paymentScan(row, undefined, changed ? { nodeVersion } : {}, false, refused));
  // Also interrupt the retry. Only its new prefix is resumable.
  const interrupted = await paymentScan(reset, 135, { nodeVersion });
  assert.equal(interrupted.blocks[0], 100);
  assert.deepEqual((await paymentScan(interrupted.saved, undefined, { nodeVersion })).blocks, paymentRange(119));
  const back = await paymentScan(interrupted.saved, undefined, {}, false, true);
  assert.deepEqual((await paymentScan(back.saved)).blocks, paymentRange(100));
});

test('a different seller endpoint or chain requires all blocks', async () => {
  const { saved } = await paymentScan(undefined, 135);
  for (const pins of [{ endpoint: 'https://other.invalid/' }, { chainIdentity: 'ab'.repeat(32) }]) {
    await changeAndReturn(saved, (row, changed, refused) => paymentScan(row, undefined, changed ? pins : {}, false, refused));
  }
});

for (const locked of [false, true]) test(`seller resumes only under the same signed profile (locked=${locked})`, async t => {
  const profile = await windowProfiles(t, 'cd'.repeat(32), { reportedVersion: scanBuild.version, commit: scanBuild.commit });
  const scan = (saved, gap, alternate, refused) => profile(rig => paymentScan(saved, gap, rig.deployment.payload, locked, refused), alternate);
  const { saved } = await scan(undefined, 135);
  assert.deepEqual((await scan(saved)).blocks, paymentRange(locked ? 129 : 119));
  if (locked) assert.deepEqual((await scan(saved, undefined, true)).blocks, paymentRange(100));
  else await changeAndReturn(saved, (row, changed, refused) => scan(row, undefined, changed, refused));
});

test('the legacy block journal can finish in two short scans at the predecessor of closing', async () => {
  const saved = JSON.stringify({ checked: { build: 'referenceBlockRoom10:[true,0]:[true,0]', head: 216,
    number: 199, hash: 'c7'.padStart(64, '0'), listed: null,
    binding: 'd55f1e3e2771432d5f5e18eb6d8886b92a4862a1ec535efc7afb27b190dcc7d2' } });
  // The legacy journal gives no credit and is cleared. The next 101 replies reach closing but no margin block.
  const refused = await paymentScan(saved, 201, {}, false, true);
  const repeated = await paymentScan(refused.saved, 201, { credit: 199, budget: 101 });
  assert.deepEqual(repeated.blocks, paymentRange(100));
  assert.deepEqual(repeated.saves, [109, 119, 139, 159, 179, 199]);
  assert.deepEqual(repeated.writes, []);
  const { checked } = JSON.parse(repeated.saved);
  assert.equal(checked.hash, JSON.parse(saved).checked.hash);
  assert.equal(JSON.parse(checked.build)[0], 'referenceBlockRoom10');
  assert.match(checked.route, /^[a-f0-9]{64}$/);
  const resumed = await paymentScan(repeated.saved, undefined, { budget: 102 });
  assert.deepEqual(resumed.blocks, paymentRange(199));
  assert.deepEqual(resumed.saves, []);
  assert.deepEqual(resumed.writes, []);
});

test('an ordinary buyer window on rc.33 cannot close the payment', async () => {
  await assert.rejects(paymentScan(undefined, undefined, { nodeVersion: { version: '1.0.0-rc.33' } }), { code: 'storage_write_fate_unproven' });
});
