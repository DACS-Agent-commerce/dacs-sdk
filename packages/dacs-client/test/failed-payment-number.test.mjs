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

const OTHER = 'c3'.repeat(32), PAID_BLOCK = 7;
const FORK = { activationHeight: 0, activated: true, currentHeight: 100 };
const node = (version, forks) => ({ ...networkInfo(), nodeVersion: { version }, forks: { ...networkInfo().forks, ...forks } });
const fork = (change) => node('1.0.0-rc.33', { referenceBlockRoom10: FORK, nonceIntegrity: { ...FORK, ...change } });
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

  test(`failed payment cancellation reads buyer nonce ${nonce} against a handoff at 5`, async t => {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-cancel-number', { createNonce: 5 }), { hash } = w.signedTransfer(p);
    assert.equal(w.coordinates.get(p.operationId).nonceFence, 5);
    await w.sendRecorded(p, { hash });
    w.node.set(p, { hash, mode: 'failed' });
    assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'execution_failed');
    w.chainNonce = nonce;
    // Inclusion alone does not establish that the failure used the number.
    if (nonce === 6) w.native.statusAnswer = { state: 'included', blockNumber: PAID_BLOCK };
    const transfer = () => w.durable.get(`devnet/native-transfer/${hash}`), sent = await transfer();
    const result = await cancel(w, p);
    assert.equal(result.cancelled, nonce === 5);
    assert.equal(w.operation(p).status, nonce === 5 ? 'cancelled' : 'payment_uncertain');
    const refused = w.history(p).filter(({ type }) => type === 'cancel_refused');
    if (nonce === 5) {
      assert.equal(refused.length, 0);
      assert.equal((await transfer()).stage, 'failed');
    } else {
      assert.deepEqual(refused.map(({ data }) => data), [{
        reason: nonce === 4 ? 'cancel refused: node is behind the buyer nonce at handoff' : 'cancel refused: buyer nonce advanced since handoff', nonce,
      }]);
      if (nonce === 4) {
        assert.deepEqual(await transfer(), sent);
        assert.equal(w.history(p).some(({ data }) => data?.usedNonce !== undefined), false);
      }
    }
  });
}

// The node lists the wallet's signed payment in a confirmed block.
async function failedPayment(t, key = 'TEST-failed', options = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, ...options }), p = await w.handOff(key, { createNonce: 1 });
  const signed = w.signedTransfer(p);
  w.failedHash = signed.hash;
  await w.sendRecorded(p, signed);
  w.node.set(p, { ...signed, mode: 'failed' });
  assert.equal((await w.reportPortal(p, w.failedHash)).verification.outcome, 'execution_failed');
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
    const { w, p, number } = await failedPayment(t), content = { ...(await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).signedTransaction.content, nonce: number + more.nonce };
    const { networkBinding } = await w.durable.get(`devnet/native-transfer/${w.failedHash}`);
    await w.durable.put(`devnet/native-transfer/${OTHER}`, { stage: 'failed', hash: OTHER, nonce: content.nonce, signedTransaction: { hash: OTHER, content }, networkBinding });
    await (ended ? ends : held)(w, p, why);
  }
});

test('the source reads its payment back as failed when the node answers failed, and never when the body or the block says otherwise', async (t) => {
  const { w, p } = await failedPayment(t), { native } = w, address = w.wallet.address;
  const readback = () => native.source.binding({ phase: 'readback', address, hash: w.failedHash });
  const row = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await row(), body = native.transaction, failedStatus = native.statusAnswer;
  const { disposition, noResend, resolved } = await readback();
  assert.deepEqual([native.statusAnswer.state, disposition, noResend, resolved, await row()], ['failed', 'failed', true, false, sent]);
  for (const answer of [{ state: 'pending' }, { state: 'unknown' }, { state: 'dropped' }, { state: 'failed' }, { state: 'failed', blockNumber: String(PAID_BLOCK) }]) {
    native.statusAnswer = answer;
    assert.equal((await readback()).disposition, 'pending', JSON.stringify(answer));
  }
  native.statusAnswer = failedStatus;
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

// The payer lane's dispatch history after the wallet signed another transfer of `content`, which has no row of its own.
const alsoSigned = async (w, change, hash = OTHER) => {
  const { content } = (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).signedTransaction;
  await w.recordPasses({ hash, content: { ...content, ...change } }, [['TEST-pass', 'signed'], ['TEST-pass', 'confirm-started']]);
};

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
    await assert.rejects(cancel(w, p), Error, why);
    assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === number).length, 1, why);
    answersAgain();
    w.sourceNonce = number - 1;
    await held(w, p, why);
    await w.restart();
    await held(w, p, `${why}, after a restart`);
    w.sourceNonce = number;
    await ends(w, p, `${why}, with the proof`);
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

test('the source ends a failed payment only for the number right after the saved one', async (t) => {
  const { w, number } = await failedPayment(t), kept = [];
  const ask = (failedNonceFence) => w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence, keepUsed: (nonce) => kept.push(nonce) });
  for (const fence of [number, number - 2, -1, null]) await assert.rejects(ask(fence), { code: 'invalid_params' }, String(fence));
  const { resolved, usedByFailure } = await ask(number - 1);
  assert.deepEqual([resolved, usedByFailure, kept], [true, true, [number]]);
});

test('a failed payment stays held when another process saves a higher number while this check ends the purchase', async (t) => {
  const closes = { signedLane: () => 'signed', closePayment: () => { throw new Error('TEST a failed payment is not closed here'); } };
  for (const [host, options] of [['a host that closes payments', closes], ['a host that does not', {}]]) {
    for (const [further, end] of [[1, held], [0, ends]]) {
      const { w, p, number } = await failedPayment(t, 'TEST-failed', options), why = `${host}, ${further} further`;
      afterTheNumber(w, () => w.ops.record(p.operationId, 'cancel_deferred', { usedNonce: number + further }));
      await end(w, p, why);
    }
  }
});

test('a number that the source reads as used is on record before the source reads anything more, and nothing ends when it cannot be saved', async (t) => {
  const { w, p, number } = await failedPayment(t), saved = [], info = w.networkInfo;
  Object.assign(w, { sourceNonce: number, chainNonce: number - 1 });
  const watchReads = () => {
    let numberRead = false;
    afterTheNumber(w, () => { numberRead = true; });
    Object.defineProperty(w, 'networkInfo', { configurable: true, get() { if (numberRead) saved.push(w.history(p).filter(({ data }) => data?.usedNonce === number).length); return info; } });
  };
  watchReads();
  const stage = async () => (await w.durable.get(`devnet/native-transfer/${w.failedHash}`)).stage, sent = await stage();
  const binding = w.native.source.binding, ask = (keepUsed) => binding({ phase: 'readback', address: w.wallet.address, hash: w.failedHash, failedNonceFence: number - 1, keepUsed });
  await assert.rejects(ask(() => { throw new Error('TEST not saved'); }), { message: 'TEST not saved' });
  assert.deepEqual([await stage(), saved, w.operation(p).status], [sent, [], 'payment_uncertain']);
  watchReads();
  await ends(w, p, 'saved first');
  assert.ok(saved.length > 0 && saved.every((count) => count === 1), 'saved before the next read');
});

test('a failed payment keeps the highest number across reads from different node heights', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), kept = [];
  const p = await w.handOff('TEST-heights', { createNonce: 1 });
  const signed = w.signedTransfer(p);
  await w.sendRecorded(p, signed);
  w.node.set(p, { ...signed, mode: 'failed' });
  const number = w.coordinates.get(p.operationId).expectedNonce;
  const stage = async () => (await w.durable.get(`devnet/native-transfer/${signed.hash}`)).stage;
  const before = await stage();
  const ask = numberUsed => w.native.source.binding({ phase: 'readback', address: w.wallet.address,
    hash: signed.hash, failedNonceFence: number - 1, numberUsed, keepUsed: nonce => kept.push(nonce) });
  w.sourceNonce = number + 1;
  const high = await ask();
  w.sourceNonce = number - 1;
  const lagging = await ask(number + 1);
  assert.deepEqual([high.resolved, kept, lagging.resolved, await stage()], [false, [number + 1], false, before]);
});
