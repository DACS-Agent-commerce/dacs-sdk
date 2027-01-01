import { journalHolders, registerWalletBinding } from '../src/wallet/journal-identity.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
import { registerDurableJournal, registeredJournal } from '../src/wallet/journal-identity.mjs';
// Purchases that meet other transactions at their transaction number, older payment references, and a permission about to end. The service,
// protocol, stores, journal and transport are real; the node, the seller and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { nativeSendEdits, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
const standIns = installRetainedReadbackStandIns();
const { overtakenWorld, intentKey, NUMBER } = await import('./helpers/overtaken-purchase-world-two-sided.mjs');
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');

const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { purchaseCommitment } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

const [, OTHER] = ['b2', 'c3'].map((byte) => byte.repeat(32)), OTHER_CHAIN = 'e5'.repeat(32);
const FENCED = { blockNumber: 5, nonceFence: NUMBER - 1 };
const code = (expected) => (error) => error?.code === expected;
const blocking = (s, one) => one.coordinates.unresolvedForSender(s.w.wallet.address, '', BLOCKS_PURCHASE).map(({ operationId }) => operationId);
const transferWrites = (one) => one.writes.filter((key) => /^devnet\/native-(wallet|transfer)\//.test(key)).map((key) => key.split('/')[1]);
const assertLaneHeld = (s, one) => assert.rejects(one.lease(s.p.payload), code('outcome_unknown'), 'the wallet signs nothing');
// No purchase blocks the wallet, and its lane gives a signature for the next payment.
async function assertWalletFree(s, one) {
  assert.deepEqual(blocking(s, one), []);
  await one.release(await one.lease((await s.reserve('TEST-next', { nonce: NUMBER + 1 })).payload));
}
// An earlier ordinary purchase, cancelled, and the two-sided purchase that took its number after it. The earlier payment lands at that number.
async function overtaken(t) {
  const s = await overtakenWorld(t, standIns);
  s.node.notFoundMode = '404';
  s.earlier = await s.reserve('TEST-earlier', { status: 'cancelled', amountOs: '1500000000' });
  s.p = await s.reserve('TEST-overtaken', { twoSided: true });
  s.one = await s.open();
  s.lands = (hash, content) => { s.node.lands(hash, content); s.node.nonce = NUMBER; };
  return s;
}
// The blocks pass the last one that can run the purchase's payment, and then the margin after it; the purchase is read at both.

// The purchase ended once and unpaid. Its own transfer, if one was sent, is closed with its signed bytes kept; nothing goes out.

// The other transaction at its number ends nothing: the purchase is open and blocks the wallet, and its own kept transfer has its signed bytes
// and only the `failure` it was saved with.
async function assertOpen(s, one, failure, status = 'payment_handoff') {
  const { observation, verifiedAt } = one.coordinates.get(s.p.operationId);
  assert.deepEqual([one.operation(s.p).status, blocking(s, one).includes(s.p.operationId)], [status, true]);
  if (status === 'payment_handoff') assert.equal(observation, null);
  assert.deepEqual([observation?.supersededBy, observation?.nativeLaneResolved, verifiedAt], [undefined, undefined, null]);
  assert.deepEqual([one.events(s.p, 'superseded'), one.events(s.p, 'native_supersession_resolved'), s.node.broadcasts], [[], [], []]);
  const row = await one.journal.get(intentKey(s.p.hash));
  if (row) assert.deepEqual([row.failure, row.signedTransaction], [failure, { hash: s.p.hash, content: s.p.content, signature: s.p.signature, status: '', blockNumber: null }]);
}
const mayBroadcast = (s, lease, tx) => s.one.source.binding({ phase: 'broadcast', address: s.w.wallet.address, leaseId: lease.leaseId, hash: tx.hash });
// A purchase whose payment the wallet's source refuses, as another purchase's payment with the same terms was cancelled. The
// refusal is met in another process, and a later cancellation prunes the record it was made for.
async function refused(t) {
  const s = await overtakenWorld(t, standIns), twin = await s.reserve('TEST-twin', { status: 'cancelled' });
  s.p = await s.reserve('TEST-refused');
  s.one = await s.open();
  await s.one.keepCancelled(twin);
  await assert.rejects((await s.open()).lease(s.p.payload), code('payment_cancelled'));
  await s.one.keepCancelled(await s.reserve('TEST-later', { status: 'cancelled', amountOs: '9', nonce: NUMBER + 1 }));
  assert.equal((await s.one.reportRefused(s.p)).operation.status, 'payment_handoff');
  s.other = { ...s.p.content, amount: '7', data: ['native', { nativeOperation: 'send', args: [s.p.content.to, '7'] }],
    gcr_edits: nativeSendEdits({ payer: s.p.content.from, payee: s.p.content.to, amount: '7' }) };
  return s;
}
// The other write that used the refused payment's number, really signed: the node confirms only a hash that is its content's own.
const signedOther = ({ w, other }) => signedTransaction(other, w.wallet.signHex);

// Gives a seeded purchase the saved times of a seller session: its permission, its capability, and the approval it began under, on this program's connection or another.
const seedSession = (w, p, { permission = NOW + 1_800_000, session = NOW + 1_800_000, bindingDigest = sha256Hex(canonicalize(w.binding)) }) => {
  const approvalSnapshot = { purchaseId: p.operationId, buyer: w.wallet.address, bindingDigest, originalDeadline: NOW + 1_800_000, currentDeadline: NOW + 1_800_000, expiresAt: NOW + 1_800_000, signedRev: null, approved: null };
  w.db.prepare(`UPDATE operations SET terms = json_set(terms, '$.protocol.sellerTransport', json('{"delegation":{}}')), state = json_set(state, '$.protocol.sessionDelegation', json(?), '$.protocol.sessionCommandCapability', json(?), '$.protocol.sessionBegin', json(?)) WHERE id = ?`)
    .run(...[{ payload: { expiresAt: permission } }, { expiresAt: session }, { scope: { expiresAt: session }, approvalSnapshot }].map((value) => JSON.stringify(value)), p.operationId);
};
// Gives a purchase with a seller session the saved marks of a two-sided one: the party check in the terms that its approval names, the begin request,
// and at a handoff the start of the payment proof.
function saveTwoSided(w, p) {
  const { terms, state } = w.operation(p), handoff = w.history(p).find(({ type }) => type === 'payment_handoff'), requestId = 'TEST-begin';
  terms.protocol.partyCheck = 'two-sided';
  state.protocol.sessionBegin.requestId = requestId;
  state.protocol.sellerRequests = { [sessionRequestKey(requestId)]: {} };
  if (handoff) state.protocol.paymentRequest = HANDED_TO_WALLET;
  const termsHash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?').run(JSON.stringify(terms), termsHash, JSON.stringify(state), p.operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(termsHash, p.operationId);
  if (handoff) {
    w.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_handoff'")
      .run(JSON.stringify({ ...handoff.data, commitment: purchaseCommitment(w.operation(p)), proofStart: checkpoint(0) }), p.operationId);
  }
}

// The read below moves the clock from eight minutes before the end to one millisecond too late, so only the check after it can refuse.

const { bindHostStop, hostStopSourceOf } = await import('../src/host-stop.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
// Runs one step of `p` in a process of its own, over the files of `w`, that is killed at the point the worker names for that step.
function killedAfter(step, w, p, more = {}) {
  const worker = fileURLToPath(new URL('./helpers/purchase-step-worker.mjs', import.meta.url));
  const { signal, stderr } = spawnSync(process.execPath, [worker, JSON.stringify({ step, directory: w.directory, address: w.wallet.address, payee: w.seller.address, operationId: p.operationId, key: p.key, chainNonce: NUMBER - 1, clock: w.clock, ...more })], { encoding: 'utf8' });
  assert.equal(signal, 'SIGKILL', stderr);
}
async function assertUnresolved(s, one, lane) {
  assert.ok(blocking(s, one).includes(s.p.operationId));
  assert.deepEqual([await one.lane(), one.events(s.p, 'native_supersession_resolved'), s.node.broadcasts], [lane, [], []]);
}

// Only a two-sided purchase has a separate approval.
async function separateApproval(t) {
  const w = await timedLane(await retainedLaneWorld(t, standIns, { fileBacked: true })), p = await w.seedCommitted(['TEST', 'separate'].join('-'));
  seedSession(w, p, {});
  saveTwoSided(w, p);
  const { terms, state } = structuredClone(w.operation(p)), buyer = w.wallet.claim;
  terms.protocol.approvalFormat = 'separate-start/v1';
  const digest = value => sha256Hex(canonicalize(value)), termsHash = digest(terms);
  const { profile, recordDigest, local: { endpoint, transportAuthority } } = w.binding;
  const { scope, approvalSnapshot } = state.protocol.sessionBegin;
  const feeLimits = { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, ...FIXTURE_RECEIPT_LIMITS };
  scope.buyer = buyer;
  Object.assign(approvalSnapshot, {
    buyer, holder: journalHolders.get(w.durable).holder, valuesDigest: digest({ terms, termsHash, feeLimits }),
    recoveryDigest: digest({ journalId: w.journal.journalId, buyer, profile, recordDigest, endpoint, transportAuthority }),
  });
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
    .run(JSON.stringify(terms), termsHash, JSON.stringify(state), p.operationId);
  registerDurableJournal(w.journal, registeredJournal(w.durable));
  registerWalletBinding(w.binding, w.journal, buyer);
  journalHolders.set(w.journal, journalHolders.get(w.durable));
  const request = { operationId: p.operationId, token: p.token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  return { w, p, request, answer: { challengeId, signature: w.wallet.signHex(message) } };
}

for (const [label, rows, { writes = ['native-transfer', 'native-wallet'], failure, late = false } = {}] of [
  ['was never sent', null, { writes: [] }],
  ['was being sent', { stage: 'broadcast-started' }],
  ['was accepted by the node', { stage: 'broadcast-accepted' }],
  ['was accepted by the node after the earlier one had settled', { stage: 'broadcast-accepted' }, { late: true }],
  ['had failed with its number unused', { stage: 'failed', failure: FENCED }, { writes: [], failure: FENCED }],
  ['had failed with its number unused, which its lane had not recorded', { stage: 'failed', lane: 'broadcast-accepted', failure: FENCED }, { writes: ['native-wallet'], failure: FENCED }],
]) {
  test(`a purchase whose payment ${label} stays open when another payment took its number`, async (t) => {
    const s = await overtaken(t);
    if (late) {
      s.w.ops.transition(s.p.operationId, 'payment_handoff', 'cancelled');
      s.lands(s.earlier.hash, s.earlier.content);
      await s.one.verify(s.earlier, s.earlier.hash);
      s.p = await s.reserve('TEST-late', { status: 'payment_uncertain', twoSided: true });
    }
    if (rows) await s.retain(s.p.hash, s.p.content, rows);
    if (writes.length > 0) await assertLaneHeld(s, s.one);
    const lane = await s.one.lane(), status = late ? 'payment_uncertain' : 'payment_handoff';
    s.lands(s.earlier.hash, s.earlier.content);
    await s.one.verify(late ? s.p : s.earlier, s.earlier.hash);
    await assertOpen(s, s.one, failure, status);
    // Group (a): s.earlier settles on its own confirmed signed bytes while s.p stays open.
    assert.deepEqual([s.one.operation(s.earlier).status, transferWrites(s.one)], ['settled_verified', []]);
    assert.ok(s.one.coordinates.get(s.earlier.operationId).verifiedAt);
    const second = await s.open();
    for (const p of [s.earlier, s.p, s.earlier]) await second.verify(p);
    // Its number is used and no hash is known, so reading the purchase itself leaves it uncertain, as phase 0 does. That ends nothing.
    await assertOpen(s, second, failure, 'payment_uncertain');
    assert.deepEqual([transferWrites(second), await second.lane()], [[], lane], 'another process releases nothing again');
    assert.ok(blocking(s, second).includes(s.p.operationId));
  });
}
test('reading another payment leaves a newer payment on the lane, and another chain\'s transfer, as they were', async (t) => {
  const s = await overtaken(t), newer = await s.reserve('TEST-newer', { nonce: NUMBER + 1 });
  await s.retain(s.p.hash, s.p.content, { lane: null });
  await s.retain(OTHER, s.p.content, { lane: null, chainIdentity: OTHER_CHAIN });
  await s.retain(newer.hash, newer.content);
  const kept = async () => [await s.one.lane(), await s.one.journal.get(intentKey(newer.hash)), await s.one.journal.get(intentKey(OTHER))], before = await kept();
  s.lands(s.earlier.hash, s.earlier.content);
  await s.one.verify(s.earlier, s.earlier.hash);
  await assertOpen(s, s.one);
  assert.deepEqual([await kept(), s.one.operation(newer).status, transferWrites(s.one)], [before, 'payment_handoff', []]);
  await assertLaneHeld(s, s.one);
});
for (const [label, interrupt, repaired] of [
  ['the node stops answering after the earlier payment was saved', (s) => s.one.ops.onTransition(({ status }) => { s.node.down ||= status === 'settled_verified'; }), ['native-transfer', 'native-wallet']],
  ['the write that frees the lane is interrupted', (s) => { s.one.faults.put = (key) => key.startsWith('devnet/native-wallet/'); }, ['native-wallet']],
  ['a third transaction had already closed its transfer', (s) => s.retain(s.p.hash, s.p.content, { stage: 'failed', lane: 'broadcast-accepted', failure: { supersededByHash: OTHER, blockNumber: 5 } })],
]) {
  test(`when ${label}, an overtaken purchase's lane stays held after restart`, async (t) => {
    const s = await overtaken(t);
    await s.retain(s.p.hash, s.p.content);
    const lane = await s.one.lane();
    s.lands(s.earlier.hash, s.earlier.content);
    await interrupt(s);
    await s.one.verify(s.earlier, s.earlier.hash);
    await assertUnresolved(s, s.one, lane);
    await s.one.close();
    s.node.down = false;
    const restarted = await s.open();
    await assertLaneHeld(s, restarted);
    const reads = s.node.calls.length;
    await restarted.verify(s.earlier);
    if (!repaired) {
      await assert.rejects(restarted.source.binding({ phase: 'readback', address: s.w.wallet.address, hash: s.p.hash, consumedByHash: s.earlier.hash }), code('readback_unverified'));
      assert.deepEqual([transferWrites(s.one), transferWrites(restarted)], [[], []]);
      return assertUnresolved(s, restarted, lane);
    }
    await assertUnresolved(s, restarted, lane);
    assert.deepEqual([transferWrites(restarted), s.node.calls.length], [[], reads]);
    await assertLaneHeld(s, restarted);
  });
}
test('a different hash for the same payment terms leaves the retained payment held', async (t) => {
  const s = await overtaken(t), replacement = signedTransaction({ ...s.p.content, timestamp: NOW + 1 }, s.w.wallet.signHex);
  await s.retain(s.p.hash, s.p.content);
  s.lands(replacement.hash, replacement.content);
  const { operation, verification } = await s.one.verify(s.p, replacement.hash), second = await s.open();
  assert.deepEqual([operation.status, verification.nativeNonceResolved, transferWrites(s.one)], ['broadcast_reported', undefined, []]);
  await second.verify(s.p);
  assert.deepEqual([(await second.lane()).failure, transferWrites(second), s.node.broadcasts], [undefined, [], []]);
  await assertLaneHeld(s, second);
});
test('a claimed payment whose observation carries no source verdict stays held until the verdict arrives', async (t) => {
  const s = await overtaken(t);
  await s.retain(s.p.hash, s.p.content);
  s.lands(s.p.hash, s.p.content);
  s.node.observe = async (hash) => ({ status: 'included', txHash: hash, payer: s.p.content.from, payee: s.p.content.to, amountOs: s.p.content.amount, blockNumber: 7 });
  const held = await s.one.verify(s.p, s.p.hash), second = await s.open();
  assert.deepEqual([held.operation.status, held.verification.nativeNonceResolved, transferWrites(s.one), s.node.broadcasts], ['broadcast_reported', undefined, [], []]);
  assert.deepEqual(blocking(s, second), [s.p.operationId]);
  s.node.observe = s.node.defaultObserve;
  // The wallet reads its own payment back, as it does after each one it sent. Only then does the settled two-sided payment count as proven.
  assert.equal((await second.source.binding({ phase: 'readback', address: s.w.wallet.address, hash: s.p.hash })).disposition, 'included');
  const settled = await second.verify(s.p);
  assert.deepEqual([settled.operation.status, settled.verification.outcome, s.node.broadcasts], ['settled_verified', 'verified', []]);
});
test('an open earlier payment whose observation carries no source verdict stays held while a competing payment stays open', async (t) => {
  const s = await overtakenWorld(t, standIns);
  s.earlier = await s.reserve('TEST-earlier-open', { amountOs: '1500000000' });
  await s.retain(s.earlier.hash, s.earlier.content);
  s.p = await s.reserve('TEST-overtaken-open', { twoSided: true });
  s.one = await s.open();
  const lane = await s.one.lane();
  s.node.lands(s.earlier.hash, s.earlier.content);
  s.node.nonce = NUMBER;
  s.node.observe = async (hash) => ({ status: 'included', txHash: hash, payer: s.earlier.content.from, payee: s.earlier.content.to, amountOs: s.earlier.content.amount, blockNumber: 7 });
  const held = await s.one.verify(s.earlier, s.earlier.hash);
  assert.deepEqual([held.operation.status, held.verification.outcome, s.one.coordinates.get(s.earlier.operationId).verifiedAt, transferWrites(s.one)], ['broadcast_reported', 'transaction_unconfirmed', null, []]);
  await assertOpen(s, s.one);
  assert.deepEqual(await s.one.lane(), lane);
  s.node.observe = s.node.defaultObserve;
  const settled = await s.one.verify(s.earlier);
  assert.deepEqual([settled.operation.status, settled.verification.outcome], ['settled_verified', 'verified']);
  await assertOpen(s, s.one);
  assert.deepEqual(await s.one.lane(), lane);
});
for (const [label, end, held] of [
  ['the wallet gives its lease back', (s, lease) => s.one.release(lease)],
  ['its broadcast was refused', async (s, lease, tx, confirming) => {
    await mayBroadcast(s, lease, tx);
    await assert.rejects(s.one.rpc('broadcastTx', await confirming), code('nonce_consumed'));
  }],
  ['its lease expired', async (s, lease, tx) => {
    s.one.clock.ms = lease.expiresAt - 1;
    await s.one.verify(s.earlier);
    await assertUnresolved(s, s.one, undefined);
    s.one.clock.ms = lease.expiresAt;
    await assert.rejects(mayBroadcast(s, lease, tx), code('network_binding_required'));
  }],
  ['a confirmation that outlived its lease returned', async (s, lease, tx, confirming, letGo) => {
    s.one.clock.ms = lease.expiresAt + 1;
    await s.one.verify(s.earlier);
    await assertUnresolved(s, s.one, undefined);
    letGo();
    await confirming;
  }, true],
]) {
  test(`an overtaken purchase the wallet may still sign for stays held after ${label}, and its payment is never sent`, async (t) => {
    const s = await overtaken(t), lease = await s.one.lease(s.p.payload), tx = s.sign(s.p.payload);
    let letGo;
    const released = new Promise((resolve) => { letGo = resolve; });
    if (held) s.node.before = (message) => (message === 'confirmTx' ? released : undefined);
    const confirming = s.one.rpc('confirmTx', tx);
    if (!held) await confirming;
    s.lands(s.earlier.hash, s.earlier.content);
    const { operation, verification } = await s.one.verify(s.earlier, s.earlier.hash);
    assert.deepEqual([operation.status, verification.nativeNonceResolved], ['settled_verified', false]);
    await assertUnresolved(s, s.one, undefined);
    await end(s, lease, tx, confirming, letGo);
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one);
    assert.deepEqual([await s.one.journal.get(intentKey(tx.hash)), await s.one.lane(), transferWrites(s.one)], [undefined, undefined, []]);
    assert.ok(blocking(s, s.one).includes(s.p.operationId));
  });
}
for (const [label, doubt] of [
  ['the journal holds a signature of its payment', (s) => s.w.recordPasses({ hash: s.p.hash, content: s.p.content, signature: s.p.signature }, [['TEST-pass', 'signed']])],
  ['the journal cannot be read for it', (s) => { const { entries } = s.one.journal; s.one.journal.entries = async () => { s.one.journal.entries = entries; throw new Error('TEST the journal read failed'); }; }],
]) {
  test(`a refused purchase whose number another write used stays open when ${label}`, async (t) => {
    const s = await refused(t);
    await s.retain(OTHER, s.other, { stage: 'observed' });
    s.node.nonce = NUMBER;
    await doubt(s);
    const { cancelled, operation } = await s.one.cancel(s.p);
    assert.deepEqual([cancelled, operation.status, s.one.events(s.p, 'cancelled'), s.node.broadcasts], [false, 'payment_handoff', [], []]);
    assert.deepEqual(blocking(s, s.one), [s.p.operationId], 'it still blocks the wallet');
  });
}
// The number decides before anything is asked about the refused transfer, and the answer names it.
const BEHIND = 'The node is behind the saved buyer account number.', UNREADABLE = 'The buyer account number cannot be read.';
for (const [label, nonce, signed, why] of [
  ['an older number and a signature', NUMBER - 2, true, BEHIND],
  ['no number and a signature', undefined, true, UNREADABLE],
  ['an older number and no signature', NUMBER - 2, false, BEHIND],
  ['no number and no signature', null, false, UNREADABLE],
]) {
  test(`a refused purchase stays open with ${label} and no recorded use`, async t => {
    const s = await refused(t);
    await s.retain(OTHER, s.other, { stage: 'observed' });
    s.node.nonce = nonce;
    if (signed) await s.w.recordPasses({ hash: s.p.hash, content: s.p.content, signature: s.p.signature }, [['TEST-pass', 'signed']]);
    killedAfter('held', s.w, s.p, { chainNonce: nonce });
    const next = await s.open(), { cancelled, operation, message } = await next.cancel(s.p);
    assert.deepEqual([cancelled, operation.status, next.events(s.p, 'payment_nonce_used'), next.events(s.p, 'cancelled')], [false, 'payment_handoff', [], []]);
    assert.equal(message, `${why} The payment remains unresolved. Do not pay again.`);
    assert.deepEqual([blocking(s, next), transferWrites(next), s.node.broadcasts], [[s.p.operationId], [], []]);
  });
}
test('a signed transfer without a hash gives no unsigned proof after restart', async t => {
  const s = await refused(t);
  await s.retain(OTHER, s.other, { stage: 'observed' });
  s.node.nonce = NUMBER;
  await s.w.recordPasses({ content: s.p.content, signature: s.p.signature }, [['TEST-pass', 'signed']]);
  killedAfter('cancel', s.w, s.p, { chainNonce: NUMBER });
  const next = await s.open(), coords = next.coordinates.get(s.p.operationId);
  assert.equal(next.events(s.p, 'payment_nonce_used').length, 1);
  const refusal = await next.protocol.nativePaymentRefused(next.operation(s.p), coords, { consumer: true });
  assert.deepEqual([refusal.consumer.sameTerms, refusal.unsigned], [false, false]);
  const { cancelled, operation, message } = await next.cancel(s.p);
  assert.deepEqual([cancelled, operation.status, next.events(s.p, 'cancelled')], [false, 'payment_handoff', []]);
  assert.match(message, /stays open/);
  assert.deepEqual([blocking(s, next), transferWrites(next), s.node.broadcasts], [[s.p.operationId], [], []]);
});
test('a cancel killed after it saved the used number is finished by the next program, once', async (t) => {
  const s = await refused(t), other = signedOther(s);
  await s.retain(other.hash, other.content, { stage: 'observed' });
  s.node.lands(other.hash, other.content);
  s.node.nonce = NUMBER;
  killedAfter('cancel', s.w, s.p, { chainNonce: NUMBER, landed: other });
  const next = await s.open(), saved = () => ['payment_nonce_used', 'cancelled'].map((type) => next.events(s.p, type).length);
  assert.deepEqual([next.operation(s.p).status, saved()], ['payment_handoff', [1, 0]]);
  const { cancelled, operation } = await next.cancel(s.p);
  assert.deepEqual([cancelled, operation.status, saved(), s.node.broadcasts], [true, 'cancelled', [1, 1], []]);
  assert.deepEqual(next.events(s.p, 'cancelled').map(({ data }) => data.consumedBy), [other.hash]);
  await assert.rejects((await s.open()).cancel(s.p), code('invalid_state'));
  await assertWalletFree(s, next);
});
test('a refusal at the handoff hands out no payload: another connection with nothing saved to compare leaves an approved purchase approved', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-approved-elsewhere', { status: 'approved' }), request = { operationId: p.operationId, token: p.token };
  seedSession(w, p, { bindingDigest: '1'.repeat(64) });
  const { state } = w.operation(p), { refused: why, refusal, payload } = await w.service.prepareHandoff(request);
  assert.deepEqual([why, payload], ['approval_scope_changed', null]);
  assert.match(refusal, /nothing was signed or sent\. Cancel it and prepare a new purchase$/);
  assert.deepEqual([w.operation(p).status, w.operation(p).state, w.coordinates.get(p.operationId), w.sends()], ['approved', state, null, 0]);
  seedSession(w, p, {});
  assert.equal((await w.service.prepareHandoff(request)).payload.content.nonce, NUMBER);
});
test('a purchase that still waits for the seller asks the wallet for no approval without the approved values', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-waiting', { status: 'agreement_pending' });
  seedSession(w, p, { bindingDigest: '1'.repeat(64) });
  await assert.rejects(w.service.issueApprovalChallenge({ operationId: p.operationId, token: p.token, address: w.wallet.address }),
    { code: 'approval_scope_changed', message: 'The approved values differ or are missing. No payment was started. This purchase can continue only with the approved values.' });
  assert.deepEqual([w.table('challenges'), w.operation(p).status, w.sends()], ['[]', 'agreement_pending', 0]);
});
test('while the approved values are compared, a second use of the same answer or a stop of the host leaves one approval at most', async (t) => {
  const asked = async (key) => {
    const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted(key), request = { operationId: p.operationId, token: p.token };
    seedSession(w, p, {});
    const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
    return { w, p, approve: () => w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) }) };
  };
  const twice = await asked('TEST-twice'), results = await Promise.allSettled([twice.approve(), twice.approve()]);
  assert.deepEqual(results.map(({ status, value, reason }) => [status, value?.operation.status ?? reason.code]), [['fulfilled', 'payment_handoff'], ['rejected', 'invalid_state']]);
  assert.deepEqual([JSON.parse(twice.w.table('approvals')).length, twice.w.history(twice.p).filter(({ type }) => type === 'payment_handoff').length], [1, 1]);
  const { w, p, approve } = await asked('TEST-stopped'), unused = w.table('challenges');
  let reads = 0; // the admission reads the stop twice and the approval once before the values are compared
  Object.defineProperty(w, 'stop', { get: () => ++reads > 3 });
  await assert.rejects(approve(), code('writes_stopped'));
  assert.deepEqual([w.table('challenges'), w.table('approvals'), w.operation(p).status, w.sends()], [unused, '[]', 'awaiting_approval', 0]);
});
test('a program killed after the handoff gives the wallet guard only with the approved values, once, also when it is killed after that', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted('TEST-killed'), request = { operationId: p.operationId, token: p.token };
  seedSession(w, p, {});
  // A program that opens the files again checks the hash of the saved terms.
  w.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(sha256Hex(canonicalize(w.operation(p).terms)), p.operationId);
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  killedAfter('approve', w, p, { answer: { challengeId, signature: w.wallet.signHex(message) } });
  w.clock = NOW + 60_000; // a program that starts later reads a later time than the one that ended
  const guards = () => w.history(p).filter(({ type }) => type === 'protocol_native_wallet_guard_issued').length, read = () => w.service.nativePaymentLane({ ...request, key: p.key });
  const refusal = { code: 'approval_scope_changed', message: "The approved values differ or are missing. This payment was already handed out and may have been sent: do not pay again. The purchase can continue only with the approved values. If they were not saved or the approval has ended, cancel the purchase. This ends the hold only when the wallet's records prove that nothing was sent." };
  seedSession(w, p, { bindingDigest: '1'.repeat(64) });
  const coords = w.coordinates.get(p.operationId), { state } = w.operation(p);
  for (let start = 1; start <= 2; start++) {
    await w.restart();
    await assert.rejects(read(), refusal, `start ${start}`);
    // The protocol compares the row that it reads under the wallet's locks.
    await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key, () => 1), refusal, `start ${start}`);
    assert.deepEqual([w.operation(p).status, w.operation(p).state, w.coordinates.get(p.operationId), guards(), w.sends()], ['payment_handoff', state, coords, 0, 0]);
  }
  seedSession(w, p, {});
  killedAfter('guard', w, p);
  await w.restart();
  assert.deepEqual([w.operation(p).state.protocol.nativePaymentLaneIssued, guards()], [true, 1]);
  for (const session of [{}, { bindingDigest: '1'.repeat(64) }]) {
    seedSession(w, p, session);
    await assert.rejects(read(), code('native_payment_already_issued'));
  }
  assert.deepEqual([w.operation(p).status, guards(), w.sends()], ['payment_handoff', 1, 0]);
});
test('a payment that was handed out is read while the permission lasts, and after its end the purchase stays held, recoverable and ready for its payment', async (t) => {
  const handedOut = async (key) => {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff(key, { createNonce: 1 }), request = { operationId: p.operationId, token: p.token, key: p.key };
    seedSession(w, p, { permission: NOW + 600_000 });
    saveTwoSided(w, p);
    w.service = w.serviceWith(w.protocol, { purchaseChecks: { finalResultFrom: 'not-active' } });
    return { w, p, end: NOW + 600_000, read: () => w.service.nativePaymentLane(request), saved: () => canonicalize([w.operation(p).status, w.operation(p).state, w.coordinates.get(p.operationId)]) };
  };
  for (const left of [240_000, 180_001, 180_000, 1]) {
    const { w, p, end, read } = await handedOut('TEST-permission-open');
    w.clock = end - left;
    if (left > 180_000) assert.equal((await read()).record.hash, p.txHash, `${left} ms left`);
    else {
      // Phase 0's two-minute minimum is checked first, for every kind of order (e796241cd8ec protocol-purchases.mjs:3755).
      await assert.rejects(read(), code(left < 120_000 ? 'payment_time_too_short' : 'pay_time_over'));
      assert.deepEqual([w.operation(p).status, w.sends()], ['payment_handoff', 0]);
    }
  }
  const MAY_BE_SENT = { code: 'session_key_expired', message: "The seller session has ended, or the wallet's permission for it. This payment was already handed out and may have been sent: do not pay again. Cancelling the purchase ends it only when the wallet's records prove that nothing was sent." };
  for (const [when, late] of [['before the read', false], ['during the chain reads', true]]) {
    const { w, p, end, read, saved } = await handedOut('TEST-permission-ended'), before = saved();
    if (late) standIns.commitments.get = (jobId) => { w.clock = end; delete standIns.commitments.get; return standIns.commitments.get(jobId); };
    else w.clock = end;
    await assert.rejects(read(), MAY_BE_SENT, when);
    await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), code('unresolved_payment'), when);
    assert.deepEqual([w.operation(p).status, saved(), w.sends()], ['payment_handoff', before, 0], when);
    // The wallet had signed and sent it after all: the purchase is not cancelled, and its payment counts once it is read.
    const { hash: sentHash } = await w.sendRecorded(p);
    w.node.set(p, { hash: sentHash, mode: 'pending' });
    assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, false, when);
    w.node.set(p, { hash: sentHash, mode: 'executed' });
    await w.reportPortal(p, sentHash).catch(() => { /* the seller of this world answers no payment command */ });
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.history(p).filter(({ type }) => type === 'settled_verified').length], ['settled_verified', sentHash, 1], when);
  }
});

test('the guard needs the saved begin request through the final lane read', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted(['TEST', 'begin'].join('-'));
  seedSession(w, p, {});
  w.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(sha256Hex(canonicalize(w.operation(p).terms)), p.operationId);
  const { challengeId, message } = await w.service.issueApprovalChallenge({ operationId: p.operationId, token: p.token, address: w.wallet.address });
  killedAfter('approve', w, p, { answer: { challengeId, signature: w.wallet.signHex(message) } });
  saveTwoSided(w, p);
  w.clock = NOW + 60_000;
  killedAfter('begin', w, p);
  await w.restart();
  assert.equal(w.operation(p).state.protocol.sellerRequests, undefined);
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key, () => 1),
    { code: 'approval_scope_changed', message: /already handed out/ });
  assert.deepEqual([w.operation(p).status, w.operation(p).state.protocol.nativePaymentLaneIssued, w.sends()], ['payment_handoff', undefined, 0]);
});

test('expiry during the listing read survives restart with no challenge or payment', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted(['TEST', 'expiry'].join('-'));
  killedAfter('expiry', w, p);
  await w.restart();
  assert.equal(w.operation(p).status, 'expired');
  await assert.rejects(w.service.issueApprovalChallenge({ operationId: p.operationId, token: p.token, address: w.wallet.address }), code('invalid_state'));
  assert.equal(w.history(p).filter(event => event.type === 'expired').length, 1);
  assert.deepEqual([w.table('challenges'), w.coordinates.get(p.operationId), w.sends()], ['[]', null, 0]);
});

test('withdrawal during the account read leaves no payment to hand out on restart', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted(['TEST', 'listing'].join('-'));
  const request = { operationId: p.operationId, token: p.token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  killedAfter('listing', w, p, { answer: { challengeId, signature: w.wallet.signHex(message) } });
  await w.restart();
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId), w.sends()], ['terms_changed', null, 0]);
  assert.equal(w.history(p).filter(event => event.type === 'payment_handoff').length, 0);
  await assert.rejects(w.service.prepareHandoff(request), code('invalid_state'));
});

test('stopping during a fee read leaves one wallet guard available after restart', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted(['TEST', 'guard'].join('-'));
  const request = { operationId: p.operationId, token: p.token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  killedAfter('approve', w, p, { answer: { challengeId, signature: w.wallet.signHex(message) } });
  w.clock = NOW + 60_000;
  const guards = () => w.history(p).filter(event => event.type === 'protocol_native_wallet_guard_issued').length;
  killedAfter('stop', w, p);
  await w.restart();
  assert.deepEqual([w.operation(p).state.protocol.nativePaymentLaneIssued, guards(), w.sends()], [undefined, 0, 0]);
  killedAfter('guard', w, p);
  await w.restart();
  await assert.rejects(w.service.nativePaymentLane({ ...request, key: p.key }), code('native_payment_already_issued'));
  assert.deepEqual([guards(), w.sends()], [1, 0]);
});

for (const stage of ['commitment', 'stop refusal', 'receipt', 'cancellation', 'readback']) {
  test(`a host stop at ${stage} records only the seller suspension`, async t => {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
    const p = await w.seedCommitted(['TEST', stage].join('-'), { status: stage === 'readback' ? 'awaiting_approval' : 'approved' });
    const request = { operationId: p.operationId, token: p.token };
    const overrides = {};
    if (stage === 'readback') {
      const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
      killedAfter('approve', w, p, { answer: { challengeId, signature: w.wallet.signHex(message) } });
      await w.restart();
      overrides.withNativePaymentLane = (_row, work) => { w.stop = true; return work(); };
    } else if (stage === 'cancellation') {
      overrides.nativePaymentTermsCancelled = async () => { w.stop = true; return true; };
    } else if (stage === 'stop refusal') {
      overrides.recheckCommitment = async () => { throw new OperationError('writes_stopped', 'TEST'); };
    } else {
      const refuse = () => { w.stop = true; throw new OperationError('commitment_required', 'TEST'); };
      if (stage === 'receipt') overrides.assertSellerReceiptReservation = refuse;
      else overrides.recheckCommitment = refuse;
    }
    const before = w.history(p);
    const service = w.serviceWith(bindHostStop({ ...w.protocol, ...overrides }, hostStopSourceOf(w.protocol)));
    await assert.rejects(service.prepareHandoff(request), code('writes_stopped'));
    assert.deepEqual(w.history(p).slice(0, before.length), before);
    assert.deepEqual(w.history(p).slice(before.length).map(e => [e.type, e.data.cause]), [['seller_suspended', 'writes_stopped']]);
    assert.equal(w.sends(), 0);
  });
}

test('a delegated approval needs its reader and the same saved values through consumption', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.seedCommitted(['TEST', 'reader'].join('-'));
  seedSession(w, p, {});
  w.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(sha256Hex(canonicalize(w.operation(p).terms)), p.operationId);
  const request = { operationId: p.operationId, token: p.token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  const answer = { challengeId, signature: w.wallet.signHex(message) }, unused = w.table('challenges');
  killedAfter('reader', w, p, { answer });
  await w.restart();
  assert.equal(w.table('challenges'), unused);
  // Admission reads the stop twice, then approval reads it before and after the comparison.
  let reads = 0;
  Object.defineProperty(w, 'stop', { configurable: true, get() {
    if (++reads === 4) seedSession(w, p, { bindingDigest: '1'.repeat(64) });
    return false;
  } });
  await assert.rejects(w.service.approve({ ...request, ...answer }), code('approval_scope_changed'));
  Object.defineProperty(w, 'stop', { value: false, writable: true });
  assert.deepEqual([w.table('challenges'), w.table('approvals'), w.coordinates.get(p.operationId), w.sends()], [unused, '[]', null, 0]);
  seedSession(w, p, {});
  killedAfter('approve', w, p, { answer });
  await w.restart();
  await assert.rejects(w.service.approve({ ...request, ...answer }), code('invalid_state'));
  assert.deepEqual(JSON.parse(w.table('approvals')).map(row => row.challenge_id), [challengeId]);
});

for (const reason of ['a changed journal', 'a missing reader']) {
  test(`a separate approval stays unused with ${reason} through restart`, async t => {
    const { w, p, request, answer } = await separateApproval(t), unused = w.table('challenges');
    if (reason === 'a changed journal') {
      // The approval is checked and used in one synchronous transaction, so a change comes before it or after it, never between.
      registerWalletBinding(w.binding, w.durable, w.wallet.claim);
      await assert.rejects(w.service.approve({ ...request, ...answer }), code('approval_scope_changed'));
    } else {
      killedAfter('reader', w, p, { answer });
    }
    await w.restart();
    assert.deepEqual([w.operation(p).status, w.table('challenges'), w.table('approvals')], ['awaiting_approval', unused, '[]']);
    await assert.rejects(w.service.approve({ ...request, ...answer }), code('approval_scope_changed'));
    assert.deepEqual([w.table('challenges'), w.coordinates.get(p.operationId), w.sends()], [unused, null, 0]);
  });
}

test('a journal that changes right after a separate approval was checked hands out no payment, also after restart', async t => {
  const { w, p, request, answer } = await separateApproval(t), owner = journalHolders.get(w.durable);
  journalHolders.set(w.journal, { ...owner, holderState(saved) {
    const status = owner.holderState(saved);
    registerWalletBinding(w.binding, w.durable, w.wallet.claim);
    return status;
  } });
  const { operation, payload, refused: why } = await w.service.approve({ ...request, ...answer });
  assert.deepEqual([operation.status, payload, why], ['approved', null, 'payment_state_unknown']);
  await w.restart();
  assert.equal((await w.service.prepareHandoff(request)).payload, null);
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId), w.sends()], ['approved', null, 0]);
});

test('a deferred relay cancellation needs the same answer when it ends after restart', async t => {
  // Another write at its number ends a purchase only once the payment that the wallet signed for it is proven over.
  for (const step of ['taken', 'close']) {
    const s = await refused(t), options = { chainNonce: NUMBER, relay: true, provenOver: s.p.hash };
    await s.w.recordPasses({ hash: s.p.hash, content: s.p.content, signature: s.p.signature }, [['TEST-pass', 'signed']]);
    await s.retain(OTHER, s.other);
    killedAfter('defer', s.w, s.p, options);
    const pending = await s.open();
    assert.deepEqual(pending.events(s.p, 'cancel_deferred').map(e => e.data.usedNonce), [NUMBER, NUMBER]);
    assert.deepEqual(blocking(s, pending), [s.p.operationId]);
    await s.retain(OTHER, s.other, { stage: 'observed' });
    killedAfter(step, s.w, s.p, options);
    const next = await s.open();
    assert.deepEqual(next.events(s.p, 'cancelled').map(e => e.data.consumedBy), step === 'close' ? [OTHER] : []);
    assert.deepEqual(blocking(s, next), step === 'close' ? [] : [s.p.operationId]);
    assert.deepEqual([transferWrites(next), s.node.broadcasts], [[], []]);
  }
});

for (const signed of [false, true]) {
  test(`a deferred cancellation after restart ${signed ? 'holds a signed payment' : 'ends an unsigned payment once'}`, async t => {
    const s = await refused(t), other = signedOther(s);
    await s.retain(other.hash, other.content);
    s.node.nonce = NUMBER;
    killedAfter('defer', s.w, s.p, { chainNonce: NUMBER });
    const reopened = await s.open();
    assert.deepEqual(reopened.events(s.p, 'cancel_deferred').map(e => e.data.nonce), [NUMBER]);
    assert.deepEqual(blocking(s, reopened), [s.p.operationId]);
    await s.retain(other.hash, other.content, { stage: 'observed' });
    s.node.lands(other.hash, other.content);
    if (signed) {
      await s.w.recordPasses({ hash: s.p.hash, content: s.p.content, signature: s.p.signature }, [['TEST-pass', 'signed']]);
      assert.equal((await reopened.cancel(s.p)).cancelled, false);
      assert.deepEqual(blocking(s, reopened), [s.p.operationId]);
      assert.equal(reopened.operation(s.p).status, 'payment_handoff');
    } else {
      killedAfter('close', s.w, s.p, { chainNonce: NUMBER, landed: other });
      const closed = await s.open();
      await assert.rejects(closed.cancel(s.p), code('invalid_state'));
      assert.deepEqual(closed.events(s.p, 'cancelled').map(e => e.data.consumedBy), [other.hash]);
      assert.deepEqual(blocking(s, closed), []);
    }
    assert.deepEqual(s.node.broadcasts, []);
  });
}
