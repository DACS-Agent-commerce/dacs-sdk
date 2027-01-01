import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open, start, store, seeded } from './helpers/restart-process.mjs';
import { world as restartWorld } from './helpers/restart-world.mjs';
import { unpaidProofOf } from './helpers/restart-readers.mjs';
import { nativeWorld, LANE_PREFIX, PINS } from './helpers/native-effect-world.mjs';
import { networkInfo } from './helpers/network-info.mjs';
import { cancelledPaymentsKey } from '../src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { createEffectHistory } from '../src/wallet/effect-history.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { bindPaymentLane, CANCELLED_UNISSUED, paymentLaneHeld } from '../src/wallet/payment-proof-lane.mjs';
import { bindingId } from '../src/dacs/network-binding.mjs';
import { matchesNativePayment, walletFacts, walletFactsSync } from '../src/dacs/unpaid-closing.mjs';
import { closedEnd, provenEnd } from '../src/wallet/native-dispatch-history.mjs';
import { openDatabase, createOperationStore } from './helpers/composed-purchase-store.mjs';
import { buildNativeTransferPayload, createCoordinateStore, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { savePaymentApproval } from './helpers/payment-approval.mjs';

const SHA = (text) => createHash('sha256').update(text).digest('hex');
const NOW_MS = Date.UTC(2026, 5, 1, 12, 0, 0);
const OTHER_HASH = SHA('other-tx');
const INTENT_KEY = (hash) => `devnet/native-transfer/${hash}`;

const MISSING_DETAILS = [
  ['coordinates', (db, id) => db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(id)],
  ['number', (db, id) => db.prepare('UPDATE write_coordinates SET nonce_fence = -1 WHERE operation_id = ?').run(id)],
  ['hash', (db, id) => db.prepare("UPDATE write_coordinates SET payload_hash = '' WHERE operation_id = ?").run(id)],
  ['wallet', (db, id) => db.prepare("UPDATE write_coordinates SET from_address = '' WHERE operation_id = ?").run(id)],
  ['network', (db, id) => db.prepare("UPDATE write_coordinates SET network = '' WHERE operation_id = ?").run(id)],
];

const FORMATS = [
  ['old', null, false],
  ['two-sided', null, true],
  ['operator-source', 'separate-start/v1', false],
];

function plantValidCoords(db, op) {
  const wallet = op.terms.buyer.wallet;
  const payload = { content: { from: wallet, to: op.terms.seller.payee, amount: op.terms.price.amountOs, nonce: 2, type: 'native' } };
  const payloadHash = SHA(JSON.stringify(payload));
  db.prepare(`INSERT OR REPLACE INTO write_coordinates
    (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
    VALUES (?, 'dem-transfer', ?, ?, 1, 2, ?, ?, ?, ?, ?)`)
    .run(op.id, op.terms.network, wallet, op.terms.seller.payee, op.terms.price.amountOs, JSON.stringify(payload), payloadHash, new Date().toISOString());
}

function makeTwoSided(db, id) {
  const row = db.prepare('SELECT terms FROM operations WHERE id = ?').get(id);
  const terms = JSON.parse(row.terms);
  terms.protocol.partyCheck = 'two-sided';
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), id);
}

function savedHandoff(t, twoSided = false, nonceFence = 10) {
  const path = store(t), first = open(t, path);
  const request = first.seed('payment', null);
  const { operationId, accountId } = request;
  if (twoSided) makeTwoSided(first.db, operationId);
  const { terms } = first.ops.get(accountId, operationId);
  const from = terms.buyer.wallet, target = terms.seller.payee, amountOs = terms.price.amountOs;
  const expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: NOW_MS, encoding: 'os-string' });
  const { payloadHash } = first.coordinates.save({ operationId, kind: 'dem-transfer', network: terms.network, from, nonceFence, expectedNonce, target, amountOs, payload });
  first.ops.transition(operationId, 'approved', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
  first.protocol.nativePaymentClaimed = async () => false;
  return { ...first, request, path };
}

for (const twoSided of [false, true]) {
  test(`cancel with missing network on a saved handoff (${twoSided ? 'two-sided' : 'ordinary'})`, async (t) => {
    const { request, db, ops, service, protocol } = savedHandoff(t, twoSided);
    db.prepare("UPDATE write_coordinates SET network = '' WHERE operation_id = ?").run(request.operationId);
    let calls = 0;
    protocol.cancelNativePayment = async () => { calls++; return { cancelled: true }; };
    const result = await service.cancel(request);
    assert.equal(calls, twoSided ? 0 : 1);
    assert.equal(result.cancelled, !twoSided);
    assert.equal(ops.get(request.accountId, request.operationId).status, twoSided ? 'payment_handoff' : 'cancelled');
    if (twoSided) assert.equal(result.message, 'This payment is still unresolved. The wallet remains held.');
    else assert.equal(ops.history(request.operationId).at(-1).data.reason,
      'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer');
  });
}

for (const [formatName, format, twoSided] of FORMATS) {
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    for (const [detail, corrupt] of MISSING_DETAILS) {
      test(`cancel stays held across restart: ${formatName} ${status} missing ${detail}`, async (t) => {
        const { path, request } = seeded(t, 'payment', {}, format);
        await start(t, path, 'kill-payment_handoff', format).kill(request);
        if (status === 'payment_uncertain') await start(t, path, 'kill-payment_uncertain', format).kill(request);
        const first = open(t, path);
        if (twoSided) makeTwoSided(first.db, request.operationId);
        const op = first.ops.get(request.accountId, request.operationId);
        if (detail !== 'coordinates') plantValidCoords(first.db, op);
        corrupt(first.db, request.operationId);
        // Check before restart: cancel is held and second purchase cannot be handed out.
        const beforeCancel = await first.service.cancel(request);
        assert.equal(beforeCancel.cancelled, false);
        const heldStatus = !twoSided && ['hash', 'wallet', 'network'].includes(detail) ? 'payment_uncertain' : status;
        assert.equal(first.ops.get(request.accountId, request.operationId).status, heldStatus);
        // Simulate process death and restart.
        await start(t, path, 'kill-close', format).kill(request);
        const next = open(t, path);
        const afterCancel = await next.service.cancel(request);
        assert.equal(afterCancel.cancelled, false);
        assert.equal(next.ops.get(request.accountId, request.operationId).status, heldStatus);
        const second = next.seed('payment', format, 'second-' + formatName + '-' + status + '-' + detail);
        await assert.rejects(() => next.service.prepareHandoff(second), { code: 'unresolved_payment' });
      });
    }
  }
}

test('handed-out two-sided purchase with missing coordinates and used chain number stays held and blocks the next purchase', async (t) => {
  const { path, request } = seeded(t, 'payment', {}, null);
  await start(t, path, 'kill-payment_handoff', null).kill(request);
  const current = open(t, path);
  makeTwoSided(current.db, request.operationId);
  assert.equal(current.status(request).operation.status, 'payment_handoff');
  assert.equal(current.status(request).coordinates, null);
  current.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(request.operationId);
  const result = await current.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(current.status(request).operation.status, 'payment_handoff');
  const second = current.seed('payment', null, 'second-used-number');
  await assert.rejects(() => current.service.prepareHandoff(second), { code: 'unresolved_payment' });
});

for (const twoSided of [false, true]) {
  test(`approved purchase stays valid when clock is behind approved_at (${twoSided ? 'two-sided' : 'old'})`, async (t) => {
    const { path, request } = seeded(t, 'payment', {}, null);
    const current = open(t, path, { start: -60_000 });
    if (twoSided) makeTwoSided(current.db, request.operationId);
    const future = new Date(Date.now() + 60_000).toISOString();
    current.db.prepare('UPDATE approvals SET approved_at = ? WHERE operation_id = ?').run(future, request.operationId);
    current.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + 30 * 60_000).toISOString(), request.operationId);
    assert.equal(current.status(request).operation.status, 'approved');
    const cancelled = await current.service.cancel(request);
    assert.notEqual(cancelled.operation.status, 'expired');
    if (!twoSided) assert.equal(cancelled.cancelled, true);
  });

  test(`approved purchase does not expire when saved approved_at is unreadable (${twoSided ? 'two-sided' : 'old'})`, async (t) => {
    const { path, request } = seeded(t, 'payment', {}, null);
    const current = open(t, path);
    if (twoSided) makeTwoSided(current.db, request.operationId);
    current.db.prepare("UPDATE approvals SET approved_at = 'not-a-date' WHERE operation_id = ?").run(request.operationId);
    assert.equal(current.status(request).operation.status, 'approved');
    const after = await current.service.cancel(request);
    assert.notEqual(after.operation.status, 'expired');
  });
}

test('only a two-sided approved purchase expires after 15 minutes of elapsed time', async (t) => {
  const { path, request } = seeded(t, 'payment', {}, null);
  const current = open(t, path, { start: 900_001, purchaseChecksFor: protocol => ({ provenUnpaid: unpaidProofOf(protocol) }) });
  current.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + 30 * 60_000).toISOString(), request.operationId);
  assert.equal(current.status(request).operation.status, 'approved', 'an ordinary purchase keeps its own deadline');
  makeTwoSided(current.db, request.operationId);
  await assert.rejects(() => current.service.cancel(request), { code: 'invalid_state', message: /expired/ });
  assert.equal(current.ops.get(request.accountId, request.operationId).status, 'expired');
});

async function seedWithheldNative(t) {
  const bound = await bindFixture();
  const w = nativeWorld(t, { bound, agreement: true });
  const grants = createReopenGrants();
  w.open({}, { reopenGrants: { consume: grants.consume } });
  const tx = w.signedTransfer(1);
  const lane = LANE_PREFIX + JSON.stringify(['testnet', 'c'.repeat(64), w.address]);
  await w.boundary.signPass({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion },
    async () => Buffer.from(JSON.stringify(tx)));
  const history = createEffectHistory({ journal: w.journal() });
  await history.append({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion,
    artifactHash: SHA(JSON.stringify(tx)), passId: 'p1', state: 'dispatch-started' });
  await history.append({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion,
    artifactHash: SHA(JSON.stringify(tx)), passId: 'p1', state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, pinVersion: bound.binding.profile.pinVersion, failure: { withheld: true } };
  await w.journal().put(lane, row);
  await w.journal().put(INTENT_KEY(tx.hash), row);
  return { w, grants, tx, lane, pinVersion: bound.binding.profile.pinVersion };
}

for (const [label, mutate] of [
  ['lane cleared', (w, _tx, lane) => w.journal().put(lane, null)],
  ['lane marked observed', (w, tx, lane, pinVersion) => w.journal().put(lane, { stage: 'observed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, pinVersion })],
  ['lane replaced by another hash', (w, tx, lane, pinVersion) => w.journal().put(lane, { stage: 'observed', hash: OTHER_HASH, nonce: tx.content.nonce + 1, signedTransaction: { ...tx, hash: OTHER_HASH }, pinVersion })],
]) {
  test(`reopenWithheldBroadcast refuses with zero node calls when ${label}`, async (t) => {
    const { w, grants, tx, lane, pinVersion } = await seedWithheldNative(t);
    await mutate(w, tx, lane, pinVersion);
    const confirmsBefore = w.node.confirms;
    const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
    await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), { code: 'outcome_unknown' });
    assert.equal(w.node.confirms, confirmsBefore);
    assert.deepEqual(w.node.broadcasts, []);
  });
}

for (const closedStatus of ['cancelled', 'expired', 'superseded']) {
  test(`reopenWithheldBroadcast refuses on bound store when a two-sided purchase is ${closedStatus}`, async (t) => {
    const { w, grants, tx, lane } = await seedWithheldNative(t);
    const { db, ops, coordinates } = openPurchaseFixture(t);
    seedPurchaseRow(db, ops, coordinates, { key: 'k1', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
      nonce: tx.content.nonce, payload: { content: tx.content }, status: closedStatus, twoSided: true });
    bindPaymentLane({}, w.transport(), db);
    const confirmsBefore = w.node.confirms;
    const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
    await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), { code: 'outcome_unknown' });
    assert.equal(w.node.confirms, confirmsBefore);
    assert.deepEqual(w.node.broadcasts, []);
  });
}

async function lateInclusion(t) {
  const { w, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  seedPurchaseRow(db, ops, coordinates, { key: 'late', wallet: w.address, payee: tx.content.to,
    amountOs: String(tx.content.amount), nonce: tx.content.nonce, payload: { content: tx.content },
    status: 'payment_handoff', twoSided: true });
  bindPaymentLane({}, w.transport(), db);
  const intent = INTENT_KEY(tx.hash);
  const prior = { stage: 'failed', signedTransaction: tx, hash: tx.hash, nonce: tx.content.nonce,
    networkBinding: await w.bind(), failure: { blockNumber: 7, nonceFence: tx.content.nonce - 1 } };
  await w.plant(intent, prior);
  await w.plant(lane, prior);
  w.node.applied.set(tx.hash, tx);
  const read = () => w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
  return { w, db, intent, lane, prior, read };
}

test('late inclusion records the intent but leaves the two-sided handoff lane held for proof', async t => {
  const { w, db, intent, lane, prior, read } = await lateInclusion(t);
  db.prepare("UPDATE operation_events SET data = ? WHERE type = 'payment_handoff'").run(JSON.stringify({ proofStart: {} }));
  assert.equal((await read()).disposition, 'included');
  const saved = await w.journal().get(intent);
  assert.equal(saved.stage, 'observed');
  assert.equal(Object.hasOwn(saved, 'failure'), false);
  assert.deepEqual(await w.journal().get(lane), prior);
});

test('late inclusion holds both rows if either retained payment conflicts with the receipt', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  for (const key of [lane, intent]) {
    await w.plant(key, { ...prior, nonce: prior.nonce + 1 });
    const before = await w.journalEntries();
    await assert.rejects(read(), { code: 'readback_unverified' });
    assert.deepEqual(await w.journalEntries(), before);
    await w.plant(key, prior);
  }
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion removes the failure and keeps the observed intent when finishing the lane', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  assert.equal((await read()).disposition, 'included');
  const saved = await w.journal().get(intent);
  assert.equal(saved.stage, 'observed');
  assert.equal(Object.hasOwn(saved, 'failure'), false);
  assert.equal(saved.receipt.hash, prior.hash);
  assert.deepEqual(await w.journal().get(lane), saved);
  await w.plant(lane, prior);
  assert.equal((await read()).disposition, 'included');
  assert.deepEqual(await w.journal().get(intent), saved);
  assert.equal((await w.journal().get(lane)).stage, 'observed');
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion settles honest closeUnrun, unissued, and releaseFailedPayment rows', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  const blockHash = SHA('block-7');
  const build = '1.0.0-rc.33';
  const proof = { blockNumber: 7, blockHash, nonceFence: prior.nonce - 1, usedByFailure: false };
  const shapes = [
    ['closeUnrun', { ...prior, closing: { block: { number: 7, hash: blockHash }, build, stage: 'broadcast-started' }, storageWriteReferenceBlock: 6 }],
    ['unissued', { ...prior, failure: { unsent: true } }],
    ['unissued-closing', { ...prior, failure: { unsent: true }, closing: { block: null } }],
    ['unanswered-first-head', { ...prior, failure: { unsent: true }, closing: { block: null, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['unanswered-closing-block', { ...prior, failure: { unsent: true }, closing: { block: { number: 7, hash: blockHash }, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['releaseFailedPayment', { ...prior, closing: { block: { number: 7, hash: blockHash }, build }, failure: proof }],
    ['releaseFailedPayment-superseded', { ...prior, closing: { block: { number: 7, hash: blockHash }, build, failure: proof }, failure: { blockNumber: 7, supersededByHash: OTHER_HASH } }],
  ];
  for (const [label, row] of shapes) {
    await w.plant(intent, row);
    await w.plant(lane, row);
    assert.equal((await read()).disposition, 'included', label);
    const saved = await w.journal().get(intent);
    assert.equal(saved.stage, 'observed', label);
    assert.equal(Object.hasOwn(saved, 'failure'), false, label);
    assert.deepEqual(saved.closing, row.closing, label);
    assert.deepEqual(await w.journal().get(lane), saved, label);
  }
  const rejected = [
    ['closing-extra', { ...prior, closing: { block: null, extra: true } }],
    ['head-above-block', { ...prior, failure: { unsent: true }, closing: { block: { number: 7, hash: blockHash }, head: 8, build } }],
    ['head-fraction', { ...prior, failure: { unsent: true }, closing: { block: null, head: 6.5, build } }],
    ['head-with-stage', { ...prior, failure: { unsent: true }, closing: { block: null, head: 6, build, stage: 'broadcast-started' } }],
    ['unsent-false', { ...prior, failure: { unsent: false } }],
    ['release-wrong-nonceFence', { ...prior, closing: { block: { number: 7, hash: blockHash }, build }, failure: { ...proof, nonceFence: prior.nonce } }],
  ];
  for (const [label, row] of rejected) {
    await w.plant(intent, row);
    await w.plant(lane, row);
    const before = await w.journalEntries();
    await assert.rejects(read(), { code: 'readback_unverified' }, label);
    assert.deepEqual(await w.journalEntries(), before, label);
  }
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion keeps closing fields and walletFacts stays readable across repeat, restart, and next check', async t => {
  const { w, db, intent, lane, prior, read } = await lateInclusion(t);
  const blockHash = SHA('block-7');
  const build = '1.0.0-rc.33';
  const proof = { blockNumber: 7, blockHash, nonceFence: prior.nonce - 1, usedByFailure: false };
  const factOpts = { wallet: w.address, claimsKey: `devnet/native-claims/${w.address}`, now: NOW_MS };
  const shapes = [
    ['reference-block-only', { ...prior, storageWriteReferenceBlock: 6 }],
    ['reference-block-null', { ...prior, storageWriteReferenceBlock: null }],
    ['closeUnrun', { ...prior, closing: { block: { number: 7, hash: blockHash }, build, stage: 'broadcast-started' }, storageWriteReferenceBlock: 6 }],
    ['unissued-closing', { ...prior, failure: { unsent: true }, closing: { block: null } }],
    ['unanswered-first-head', { ...prior, failure: { unsent: true }, closing: { block: null, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['unanswered-closing-block', { ...prior, failure: { unsent: true }, closing: { block: { number: 7, hash: blockHash }, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['releaseFailedPayment', { ...prior, closing: { block: { number: 7, hash: blockHash }, build }, failure: proof }],
    ['releaseFailedPayment-superseded', { ...prior, closing: { block: { number: 7, hash: blockHash }, build, failure: proof }, failure: { blockNumber: 7, supersededByHash: OTHER_HASH } }],
  ];
  for (const [label, row] of shapes) {
    await w.plant(intent, row);
    await w.plant(lane, row);
    assert.equal((await read()).disposition, 'included', label);
    const saved = await w.journal().get(intent);
    assert.equal(saved.stage, 'observed', label);
    assert.equal(Object.hasOwn(saved, 'failure'), false, label);
    for (const field of ['closing', 'storageWriteReferenceBlock']) {
      assert.equal(Object.hasOwn(saved, field), Object.hasOwn(row, field), label);
      assert.deepEqual(saved[field], row[field], label);
    }
    assert.deepEqual(await w.journal().get(lane), saved, label);
    assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, label);
    assert.deepEqual(await walletFacts(w.journal(), factOpts), { signed: 'none', claim: 'none' }, label);
    assert.equal((await read()).disposition, 'included', `${label} repeat`);
    assert.deepEqual(await w.journal().get(intent), saved, label);
    assert.deepEqual(await w.journal().get(lane), saved, label);
    assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, `${label} repeat facts`);
  }
  await w.restart();
  bindPaymentLane({}, w.transport(), db);
  assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, 'after restart');
  assert.deepEqual(await walletFacts(w.journal(), factOpts), { signed: 'none', claim: 'none' }, 'after restart async');
  assert.equal((await read()).disposition, 'included', 'repeat readback after restart');
  assert.equal(w.node.broadcasts.length, 0);
  // A next purchase on the same wallet can read walletFactsSync without hitting unknown.
  const nextTx = w.signedTransfer(prior.nonce + 1);
  assert.equal(nextTx.content.nonce, prior.nonce + 1);
  assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, 'before next purchase');
});

test('already-saved observed native rows with closing fields remain readable without losing the payment', async t => {
  const { w, db, intent, lane, prior, read } = await lateInclusion(t);
  const blockHash = SHA('block-7');
  const build = '1.0.0-rc.33';
  const proof = { blockNumber: 7, blockHash, nonceFence: prior.nonce - 1, usedByFailure: false };
  const factOpts = { wallet: w.address, claimsKey: `devnet/native-claims/${w.address}`, now: NOW_MS };
  assert.equal((await read()).disposition, 'included');
  const cleanObserved = await w.journal().get(intent);
  const legacyShapes = [
    ['closeUnrun', { ...cleanObserved, closing: { block: { number: 7, hash: blockHash }, build, stage: 'broadcast-started' }, storageWriteReferenceBlock: 6 }],
    ['unissued-closing', { ...cleanObserved, closing: { block: null } }],
    ['unanswered-first-head', { ...cleanObserved, closing: { block: null, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['unanswered-closing-block', { ...cleanObserved, closing: { block: { number: 7, hash: blockHash }, head: 6, build }, storageWriteReferenceBlock: 6 }],
    ['releaseFailedPayment', { ...cleanObserved, closing: { block: { number: 7, hash: blockHash }, build } }],
    ['releaseFailedPayment-superseded', { ...cleanObserved, closing: { block: { number: 7, hash: blockHash }, build, failure: proof } }],
    ['reference-block-only', { ...cleanObserved, storageWriteReferenceBlock: 6 }],
    ['reference-block-null', { ...cleanObserved, storageWriteReferenceBlock: null }],
  ];
  for (const [label, legacy] of legacyShapes) {
    await w.plant(intent, legacy);
    await w.plant(lane, legacy);
    assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, label);
    assert.deepEqual(await walletFacts(w.journal(), factOpts), { signed: 'none', claim: 'none' }, label);
    const saved = await w.journal().get(intent);
    assert.equal(saved.stage, 'observed', label);
    assert.equal(saved.receipt.hash, prior.hash, label);
    assert.equal(closedEnd(saved), null, label);
    assert.equal(provenEnd(saved, saved.signedTransaction, PINS, saved.nonce), false, label);
    assert.equal((await read()).disposition, 'included', `${label} repeat`);
    assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, `${label} repeat facts`);
  }
  await w.restart();
  bindPaymentLane({}, w.transport(), db);
  assert.deepEqual(walletFactsSync(w.journal(), factOpts), { signed: 'none', claim: 'none' }, 'after restart');
  assert.equal((await read()).disposition, 'included', 'repeat readback after restart');
  const badLegacy = [
    ['closing-extra', { ...cleanObserved, closing: { block: null, extra: true } }],
    ['head-above-block', { ...cleanObserved, closing: { block: { number: 7, hash: blockHash }, head: 8, build } }],
    ['head-fraction', { ...cleanObserved, closing: { block: null, head: 6.5, build } }],
    ['head-with-stage', { ...cleanObserved, closing: { block: null, head: 6, build, stage: 'broadcast-started' } }],
    ['closing-bad-stage', { ...cleanObserved, closing: { block: null, stage: 'observed' } }],
    ['ref-negative', { ...cleanObserved, storageWriteReferenceBlock: -1 }],
    ['ref-string', { ...cleanObserved, storageWriteReferenceBlock: '6' }],
    ['failure-on-observed', { ...cleanObserved, failure: { blockNumber: 7, nonceFence: prior.nonce - 1 } }],
  ];
  for (const [label, bad] of badLegacy) {
    await w.plant(intent, bad);
    await w.plant(lane, bad);
    assert.equal(walletFactsSync(w.journal(), factOpts).signed, 'unknown', label);
  }
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion loads the active signature domain after restart for untagged domain-signed rows', async t => {
  const { w, db, lane, prior } = await lateInclusion(t);
  const saveTransfer = ({ content }) => db.prepare('UPDATE write_coordinates SET payload = ?, payload_hash = ?')
    .run(JSON.stringify({ content }), payloadHash({ content }));
  const tx = w.signedTransfer(prior.nonce, String(prior.signedTransaction.content.amount), hash => `demos-tx:v1:0:${hash}`);
  saveTransfer(tx);
  const binding = await w.bind();
  const domainRow = { stage: 'failed', signedTransaction: tx, hash: tx.hash, nonce: tx.content.nonce, networkBinding: binding };
  w.node.applied.set(tx.hash, tx);
  w.node.networkInfo = networkInfo(true, 0);
  for (const [label, failure] of [['withheld', { withheld: true }], ['fenced', { blockNumber: 7, nonceFence: tx.content.nonce - 1 }]]) {
    const row = { ...domainRow, failure };
    const rowIntent = INTENT_KEY(tx.hash);
    await w.plant(rowIntent, row);
    await w.plant(lane, row);
    await w.restart();
    bindPaymentLane({}, w.transport(), db);
    const read = () => w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
    assert.equal((await read()).disposition, 'included', label);
    const saved = await w.journal().get(rowIntent);
    assert.equal(saved.stage, 'observed', label);
    assert.equal(Object.hasOwn(saved, 'failure'), false, label);
    assert.deepEqual(await w.journal().get(lane), saved, label);
  }
  const wrongTx = w.signedTransfer(prior.nonce, String(prior.signedTransaction.content.amount), hash => `demos-tx:v1:17:${hash}`);
  const wrongRow = { stage: 'failed', signedTransaction: wrongTx, hash: wrongTx.hash, nonce: wrongTx.content.nonce, networkBinding: binding, failure: { withheld: true } };
  w.node.applied.set(wrongTx.hash, wrongTx);
  await w.plant(INTENT_KEY(wrongTx.hash), wrongRow);
  await w.plant(lane, wrongRow);
  saveTransfer(wrongTx);
  await w.restart();
  bindPaymentLane({}, w.transport(), db);
  const before = await w.journalEntries();
  await assert.rejects(w.transport().binding({ phase: 'readback', address: w.address, hash: wrongTx.hash }), { code: 'readback_unverified' });
  assert.deepEqual(await w.journalEntries(), before);
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion preserves an existing observed lane row and verifies mismatched active rows', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  const active = { ...prior };
  delete active.failure;
  const { content } = prior.signedTransaction;
  const keptObserved = {
    ...active,
    stage: 'observed',
    receipt: {
      hash: prior.hash,
      nonce: prior.nonce,
      blockNumber: 1,
      blockHash: SHA('earlier-observed-block'),
      attribution: 'tuple-only',
      finality: 'not-established',
      commitmentOnChain: false,
      payer: content.from,
      payee: content.to,
      amount: content.amount,
      network: prior.networkBinding.network,
      chainIdentity: prior.networkBinding.chainIdentity,
    },
  };
  await w.plant(intent, prior);
  await w.plant(lane, keptObserved);
  assert.equal((await read()).disposition, 'included');
  const savedIntent = await w.journal().get(intent);
  assert.equal(savedIntent.stage, 'observed');
  assert.equal(Object.hasOwn(savedIntent, 'failure'), false);
  assert.deepEqual(await w.journal().get(lane), keptObserved);

  const started = { ...active, stage: 'broadcast-started' };
  const mismatched = { ...started, nonce: started.nonce + 1 };
  await w.plant(intent, started);
  await w.plant(lane, mismatched);
  const before = await w.journalEntries();
  await assert.rejects(read(), { code: 'readback_unverified' });
  assert.deepEqual(await w.journalEntries(), before);
  assert.deepEqual(w.node.broadcasts, []);
});

test('late inclusion accepts a rotated origin endpoint on a retained lane row and rejects malformed ones', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  const rotatedBase = { ...prior.networkBinding, endpoint: 'http://old-node.invalid/' };
  const rotatedBinding = { ...rotatedBase, bindingId: bindingId(rotatedBase) };
  const rotatedLane = { ...prior, networkBinding: rotatedBinding };
  const { content } = prior.signedTransaction;
  const receipt = {
    hash: prior.hash,
    nonce: prior.nonce,
    network: prior.networkBinding.network,
    chainIdentity: prior.networkBinding.chainIdentity,
    payer: content.from,
  };
  assert.equal(matchesNativePayment(rotatedLane, receipt, w.journal()), false);
  assert.equal(matchesNativePayment(rotatedLane, receipt, w.journal(), { allowRotatedEndpoint: true }), true);
  for (const badEndpoint of ['https://old-node.invalid/rpc', 'ftp://old-node.invalid/']) {
    const badBase = { ...prior.networkBinding, endpoint: badEndpoint };
    const badRow = { ...prior, networkBinding: { ...badBase, bindingId: bindingId(badBase) } };
    assert.equal(matchesNativePayment(badRow, receipt, w.journal(), { allowRotatedEndpoint: true }), false, badEndpoint);
  }
  const wrongIdRow = { ...prior, networkBinding: { ...rotatedBase, bindingId: SHA('wrong-binding-id') } };
  assert.equal(matchesNativePayment(wrongIdRow, receipt, w.journal(), { allowRotatedEndpoint: true }), false);

  await w.plant(intent, prior);
  await w.plant(lane, rotatedLane);
  assert.equal((await read()).disposition, 'included');
  const saved = await w.journal().get(intent);
  assert.equal(saved.stage, 'observed');
  assert.equal(saved.networkBinding.endpoint, prior.networkBinding.endpoint);
  assert.deepEqual(await w.journal().get(lane), saved);
  assert.deepEqual(w.node.broadcasts, []);
});

test('a readback_unverified hold ends once the retained row matches the confirmed payment', async t => {
  const { w, intent, lane, prior, read } = await lateInclusion(t);
  await w.plant(lane, { ...prior, nonce: prior.nonce + 1 });
  await assert.rejects(read(), { code: 'readback_unverified' });
  await w.plant(lane, prior);
  assert.equal((await read()).disposition, 'included');
  const saved = await w.journal().get(intent);
  assert.equal(saved.stage, 'observed');
  assert.deepEqual(await w.journal().get(lane), saved);
  assert.deepEqual(w.node.broadcasts, []);
});

test('a journal cancellation refuses a withheld two-sided payment at the signature gate, before RPC signing', async t => {
  const { w, grants, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const { nonce, to, amount } = tx.content;
  const operation = seedPurchaseRow(db, ops, coordinates, { key: 'open', wallet: w.address, payee: to,
    amountOs: String(amount), nonce, payload: { content: tx.content }, status: 'payment_handoff', twoSided: true });
  bindPaymentLane({}, w.transport(), db);
  await w.plant(cancelledPaymentsKey(PINS, w.address), {
    cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2',
    transfers: [{ nonce, to, amountOs: String(amount), payloadDigest: await nativePayloadDigest(tx.content),
      operationId: operation.id, cancelledAt: new Date(NOW_MS).toISOString() }],
  });
  const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
  let signs = 0;
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability, signRpc: message => {
    signs++;
    return w.signRpc(message);
  } }), { code: 'payment_cancelled' });
  assert.equal(signs, 0);
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
  const refusal = (await w.journalEntries()).find(([key]) => key.startsWith('devnet/refused-transfers/'));
  assert.equal(refusal[1].refusals[0].gate, 'signature');
});

test('reopenWithheldBroadcast claims the transfer before signRpc so concurrent cancel sees signature-lease', async t => {
  const { w, grants, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const { nonce, to, amount } = tx.content;
  const operation = seedPurchaseRow(db, ops, coordinates, { key: 'reopen-claim', wallet: w.address, payee: to,
    amountOs: String(amount), nonce, payload: { content: tx.content }, status: 'payment_handoff', twoSided: true });
  bindPaymentLane({}, w.transport(), db);
  const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
  let duringSign = null;
  let checked = false;
  await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: async message => {
    if (!checked) {
      checked = true;
      duringSign = await w.transport().cancelNativeTransfer({
        address: w.address,
        operationId: operation.id,
        payload: { content: tx.content },
        unissued: async () => true,
      });
    }
    return w.signRpc(message);
  } }), { code: 'eb_history_unavailable' });
  assert.equal(duringSign?.cancelled, false);
  assert.equal(duringSign?.claimed, 'signature-lease');
  assert.equal(await w.journal().get(cancelledPaymentsKey(PINS, w.address)), undefined);
  assert.deepEqual(w.node.broadcasts, []);
  const claims = (await w.journalEntries()).find(([key]) => key.startsWith('devnet/native-transfer-claims/'))?.[1]?.claims ?? [];
  assert.deepEqual(claims, []);
});

// Saves the terms hash and the handoff event as the product does. A two-sided payment is only taken from rows that agree.
function seedPurchaseRow(db, ops, coordinates, { key, wallet, payee, amountOs, nonce, payload, status, twoSided }) {
  const terms = { network: 'testnet', buyer: { wallet }, seller: { payee }, price: { amountOs },
    ...(twoSided ? { protocol: { partyCheck: 'two-sided' } } : {}) };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: key, status: 'approved',
    terms, termsHash: contentHash(terms), expiresAt: new Date(NOW_MS + 3600_000).toISOString() });
  savePaymentApproval(db, operation, NOW_MS);
  const { payloadHash } = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: wallet, nonceFence: nonce - 1,
    expectedNonce: nonce, target: payee, amountOs, payload });
  if (status !== 'approved') ops.transition(operation.id, 'approved', status,
    status === 'payment_handoff' ? { data: { nonceFence: nonce - 1, expectedNonce: nonce, payloadHash } } : undefined);
  return operation;
}

function openPurchaseFixture(t) {
  const db = openDatabase(store(t));
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => NOW_MS });
  const coordinates = createCoordinateStore({ db, now: () => NOW_MS });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date(NOW_MS).toISOString());
  return { db, ops, coordinates };
}

async function stampBuyerRow(path, id) {
  const db = openDatabase(path);
  try {
    const row = db.prepare('SELECT terms FROM operations WHERE id = ?').get(id);
    const terms = JSON.parse(row.terms);
    const jobId = generateCanonicalJobId();
    terms.protocol.jobId = jobId;
    terms.protocol.wireProfile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
      chainIdentity: terms.domain.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion };
    db.prepare('UPDATE operations SET job_id = ?, terms = ?, terms_hash = ? WHERE id = ?')
      .run(jobId, JSON.stringify(terms), contentHash(terms), id);
  } finally { db.close(); }
}

test('reopenWithheldBroadcast sends a handed-out purchase once even when an earlier purchase at the same nonce was cancelled, and matches a payee saved without 0x', async (t) => {
  const bound = await bindFixture();
  const w = nativeWorld(t, { bound, agreement: true });
  const grants = createReopenGrants();
  w.open({}, { reopenGrants: { consume: grants.consume } });
  const tx = w.signedTransfer(1);
  const lane = LANE_PREFIX + JSON.stringify(['testnet', 'c'.repeat(64), w.address]);
  const lease = await w.lease();
  await w.confirm(tx);
  await w.release(lease.leaseId);
  const history = createEffectHistory({ journal: w.journal() });
  const signed = (await history.readOperation({ lane, operationId: lease.leaseId })).find((r) => r.state === 'signed');
  await history.append({ operationId: signed.operationId, lane, kind: signed.kind, paidWrite: signed.paidWrite, debitOs: signed.debitOs, pinVersion: signed.pinVersion,
    artifactHash: signed.artifactHash, passId: 'p1', state: 'dispatch-started' });
  await history.append({ operationId: signed.operationId, lane, kind: signed.kind, paidWrite: signed.paidWrite, debitOs: signed.debitOs, pinVersion: signed.pinVersion,
    artifactHash: signed.artifactHash, passId: 'p1', state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, pinVersion: bound.binding.profile.pinVersion, failure: { withheld: true } };
  await w.journal().put(lane, row);
  await w.journal().put(INTENT_KEY(tx.hash), row);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const earlierTx = w.signedTransfer(tx.content.nonce, '1000000000');
  seedPurchaseRow(db, ops, coordinates, { key: 'earlier', wallet: w.address, payee: tx.content.to, amountOs: String(earlierTx.content.amount),
    nonce: tx.content.nonce, payload: { content: earlierTx.content }, status: 'cancelled' });
  seedPurchaseRow(db, ops, coordinates, { key: 'current', wallet: w.address, payee: tx.content.to.replace(/^0x/, ''), amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'payment_handoff' });
  bindPaymentLane({}, w.transport(), db);
  const capability = grants.register({ operationId: signed.operationId, lane, hash: tx.hash });
  await w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc });
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('reopenWithheldBroadcast refuses when two saved rows share the same payload digest at the nonce', async (t) => {
  const { w, grants, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  seedPurchaseRow(db, ops, coordinates, { key: 'first', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'payment_handoff', twoSided: true });
  seedPurchaseRow(db, ops, coordinates, { key: 'second', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'cancelled', twoSided: true });
  bindPaymentLane({}, w.transport(), db);
  const confirmsBefore = w.node.confirms;
  const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
  await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, confirmsBefore);
  assert.deepEqual(w.node.broadcasts, []);
});

test('reopenWithheldBroadcast refuses when a row at the same nonce has an unreadable saved sender', async (t) => {
  const { w, grants, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const unreadable = seedPurchaseRow(db, ops, coordinates, { key: 'corrupt-sender', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'cancelled', twoSided: true });
  seedPurchaseRow(db, ops, coordinates, { key: 'current', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'payment_handoff', twoSided: true });
  db.prepare('UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?').run('not-a-valid-address', unreadable.id);
  bindPaymentLane({}, w.transport(), db);
  const confirmsBefore = w.node.confirms;
  const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
  await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, confirmsBefore);
  assert.deepEqual(w.node.broadcasts, []);
});

test('reopenWithheldBroadcast refuses in grant when the intent row changes before the lane lock check', async (t) => {
  const bound = await bindFixture();
  const w = nativeWorld(t, { bound, agreement: true });
  const grants = createReopenGrants();
  let inLock = false;
  const base = { get: (k) => w.journal().get(k), put: (k, v) => w.journal().put(k, v), entries: () => w.journal().entries(),
    putPaymentPair: (...args) => w.journal().putPaymentPair(...args),
    withWalletLock: (k, work) => w.journal().withWalletLock(k, async () => { inLock = true; try { return await work(); } finally { inLock = false; } }) };
  let tx;
  const journal = { ...base, get: async (k) => {
    const value = await base.get(k);
    if (inLock && tx && k === INTENT_KEY(tx.hash) && value) return { ...value, stage: 'broadcast-accepted' };
    return value;
  } };
  w.open({}, { reopenGrants: { consume: grants.consume }, journal });
  tx = w.signedTransfer(1);
  const lane = LANE_PREFIX + JSON.stringify(['testnet', 'c'.repeat(64), w.address]);
  await w.boundary.signPass({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion },
    async () => Buffer.from(JSON.stringify(tx)));
  const history = createEffectHistory({ journal: w.journal() });
  await history.append({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion,
    artifactHash: SHA(JSON.stringify(tx)), passId: 'p1', state: 'dispatch-started' });
  await history.append({ operationId: 'TEST-op', lane, kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion,
    artifactHash: SHA(JSON.stringify(tx)), passId: 'p1', state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, pinVersion: bound.binding.profile.pinVersion, failure: { withheld: true } };
  await w.journal().put(lane, row);
  await w.journal().put(INTENT_KEY(tx.hash), row);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  // Only a two-sided payment is proven unsent again under the wallet lock before its lease is granted.
  seedPurchaseRow(db, ops, coordinates, { key: 'race', wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, payload: { content: tx.content }, status: 'payment_handoff', twoSided: true });
  bindPaymentLane({}, w.transport(), db);
  const confirmsBefore = w.node.confirms;
  const capability = grants.register({ operationId: 'TEST-op', lane, hash: tx.hash });
  await assert.rejects(() => w.transport().reopenWithheldBroadcast({ capability, signRpc: w.signRpc }), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, confirmsBefore);
  assert.deepEqual(w.node.broadcasts, []);
});

for (const closedStatus of ['cancelled', 'expired']) {
  test(`cancel returns the stored row when another program just closed a two-sided purchase as ${closedStatus}`, async (t) => {
    const path = store(t);
    const seedWorld = restartWorld(path);
    const request = seedWorld.seed('payment', null);
    makeTwoSided(seedWorld.db, request.operationId);
    seedWorld.close();
    await stampBuyerRow(path, request.operationId);
    const first = open(t, path), other = open(t, path);
    const realGet = first.coordinates.get.bind(first.coordinates);
    let closedOnce = false;
    first.coordinates.get = (id) => {
      if (!closedOnce) {
        closedOnce = true;
        other.ops.transition(request.operationId, 'approved', closedStatus);
      }
      return realGet(id);
    };
    const result = await first.service.cancel(request);
    assert.equal(result.operation.status, closedStatus);
    assert.equal(result.cancelled, closedStatus === 'cancelled');
  });
}

for (const twoSided of [false, true]) {
  test(`source cancellation retries against the updated purchase (${twoSided ? 'two-sided' : 'ordinary'})`, async (t) => {
    const { request, path, service, protocol } = savedHandoff(t, twoSided);
    const { operationId, accountId } = request;
    const other = open(t, path);
    let calls = 0;
    protocol.cancelNativePayment = async () => {
      if (++calls === 1) other.ops.transition(operationId, 'payment_handoff', 'payment_uncertain');
      return { cancelled: true };
    };
    const first = await service.cancel(request);
    assert.equal(first.cancelled, false);
    assert.deepEqual(first.operation, other.ops.get(accountId, operationId));
    assert.equal(first.operation.status, 'payment_uncertain');
    assert.equal((await service.cancel(request)).cancelled, true);
    assert.equal(calls, 2);
    assert.equal(other.ops.get(accountId, operationId).status, 'cancelled');
  });

  test(`a number recorded during source cancellation keeps the handoff (${twoSided ? 'two-sided' : 'ordinary'})`, async (t) => {
    const { request, path, service, protocol } = savedHandoff(t, twoSided);
    const other = open(t, path);
    protocol.cancelNativePayment = async () => {
      other.ops.record(request.operationId, 'cancel_deferred', { usedNonce: 11 });
      return { cancelled: true };
    };
    assert.equal((await service.cancel(request)).cancelled, false);
    assert.equal(other.ops.get(request.accountId, request.operationId).status, 'payment_handoff');
  });

  test(`refusedHandoff retries after the handoff count changes during proof (${twoSided ? 'two-sided' : 'ordinary'})`, async (t) => {
    const { request, path, service, protocol, ops } = savedHandoff(t, twoSided, 9);
    const other = open(t, path);
    const { operationId, accountId } = request;
    protocol.cancelNativePayment = async () => ({ cancelled: false, claimed: null });
    protocol.nativePaymentRefused = async () => ({ consumer: { hash: OTHER_HASH, sameTerms: false } });
    let reads = 0;
    protocol.nativeIntentsSupersededBy = async () => {
      if (++reads === 1) other.db.prepare('UPDATE write_coordinates SET handoffs = handoffs + 1 WHERE operation_id = ?').run(operationId);
      return [SHA('ended-payment')];
    };
    ops.record(operationId, 'payment_nonce_used', { nonce: 10 });
    const first = await service.cancel(request);
    assert.equal(first.cancelled, false);
    assert.deepEqual(first.operation, other.ops.get(accountId, operationId));
    assert.equal(first.operation.status, 'payment_handoff');
    assert.equal((await service.cancel(request)).cancelled, true);
    assert.equal(reads, 2);
    assert.equal(other.ops.get(accountId, operationId).status, 'cancelled');
    assert.equal(ops.history(operationId).filter(event => event.type === 'cancelled').length, 1);
  });
}

function refusedPayment(t, twoSided) {
  const first = savedHandoff(t, twoSided, 9);
  first.protocol.cancelNativePayment = async () => ({ cancelled: false, claimed: null });
  first.protocol.nativeIntentsSupersededBy = async () => [SHA('ended-payment')];
  return first;
}

for (const twoSided of [false, true]) for (const [label, evidence] of [
  ['only the cancellation note', null],
  ['a separate nonce warning', { reason: 'buyer nonce advanced; transaction hash unknown', nonce: 10 }],
  ['a named hash', { hashNamed: true }],
  ['a reported hash', { txHash: SHA('reported') }],
]) {
  const kept = twoSided && evidence !== null; // phase 0 ends an ordinary order on the proof alone
  test(`cancel after an unknown nonce consumer with ${label} (${twoSided ? 'two-sided' : 'ordinary'})`, async t => {
    const { request, service, protocol, ops } = refusedPayment(t, twoSided);
    const { operationId } = request;
    protocol.nativePaymentRefused = async () => ({ consumer: null });
    const first = await service.cancel(request);
    assert.deepEqual([first.cancelled, first.operation.status], [false, 'payment_uncertain']);
    assert.equal(ops.history(operationId).at(-1).data.nonce, 10);
    if (evidence) ops.record(operationId, 'payment_uncertain', evidence);
    protocol.nativePaymentRefused = async () => ({ consumer: { hash: OTHER_HASH, sameTerms: false } });
    const second = await service.cancel(request);
    assert.equal(second.cancelled, !kept);
    assert.equal(second.operation.status, kept ? 'payment_uncertain' : 'cancelled');
    assert.deepEqual(ops.history(operationId).filter(e => e.type === 'cancelled').map(e => e.data.consumedBy), kept ? [] : [OTHER_HASH]);
  });
}

for (const twoSided of [false, true]) for (const [label, evidence, known = false] of [
  ['pending consumer', null],
  ['pending retained payment', null, true],
  ['separate nonce read', { nonce: 10 }],
  ['separate used number', { usedNonce: 10 }],
  ['hash reported between calls', { txHash: SHA('other-report') }],
]) {
  const kept = twoSided && evidence !== null;
  test(`${twoSided ? 'two-sided' : 'ordinary'} deferred cancel retries once with a ${label}`, async t => {
    const { request, service, protocol, ops, path } = refusedPayment(t, twoSided);
    const { operationId } = request;
    const consumer = { hash: OTHER_HASH, sameTerms: false };
    let attempts = 0;
    protocol.nativePaymentRefused = async () => ({
      consumer: ++attempts === 1 && !known ? 'pending' : consumer,
    });
    protocol.nativeIntentsSupersededBy = async () => attempts === 1 ? [] : [SHA('ended-payment')];
    assert.equal((await service.cancel(request)).cancelled, false);
    assert.equal(ops.history(operationId).at(-1).type, 'cancel_deferred');
    if (evidence) open(t, path).ops.record(operationId, 'cancel_deferred', { reason: 'another check', ...evidence });
    const second = await service.cancel(request);
    assert.equal(attempts, 2);
    assert.deepEqual([second.cancelled, second.operation.status], kept ? [false, 'payment_handoff'] : [true, 'cancelled']);
    assert.equal(ops.history(operationId).filter(e => e.type === 'cancelled').length, kept ? 0 : 1);
  });
}

test('an ordinary cancel re-reads the saved payment inside the transaction and keeps a purchase that gained a reported hash', async (t) => {
  for (const reported of [false, true]) {
    const { request, path, service, protocol, ops } = refusedPayment(t, false), other = open(t, path);
    protocol.nativePaymentRefused = async () => {
      if (reported) other.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run(SHA('reported'), request.operationId);
      return { consumer: { hash: OTHER_HASH, sameTerms: false } };
    };
    const result = await service.cancel(request);
    assert.deepEqual([result.cancelled, ops.get(request.accountId, request.operationId).status], reported ? [false, 'payment_handoff'] : [true, 'cancelled']);
  }
});

test('an ordinary cancel without a saved payment keeps a purchase that gained one before it ends', async (t) => {
  for (const handed of [false, true]) {
    const path = store(t), first = open(t, path), other = open(t, path), request = first.seed('payment', null);
    const get = first.coordinates.get.bind(first.coordinates), current = () => other.ops.get(request.accountId, request.operationId);
    let reads = 0;
    // The third read is the last one before the transaction. The status alone would not show the change: only the saved payment is new.
    first.coordinates.get = (id) => {
      const saved = get(id);
      if (++reads === 3 && handed) plantValidCoords(other.db, current());
      return saved;
    };
    const held = current().status, result = await first.service.cancel(request);
    assert.equal(reads, 4);
    assert.deepEqual([result.cancelled, current().status], handed ? [false, held] : [true, 'cancelled']);
    assert.equal(first.ops.history(request.operationId).some(event => event.type === 'cancelled'), !handed);
  }
});

test('refusedHandoff re-reads the row inside the transaction and keeps a two-sided purchase that gained a reported hash', async (t) => {
  const path = store(t);
  const seedWorld = restartWorld(path);
  const request = seedWorld.seed('payment', null);
  seedWorld.close();
  await stampBuyerRow(path, request.operationId);
  await start(t, path, 'kill-payment_handoff', null).kill(request);
  const first = open(t, path), other = open(t, path);
  makeTwoSided(first.db, request.operationId);
  const op = first.ops.get(request.accountId, request.operationId);
  plantValidCoords(first.db, op);
  first.protocol.nativePaymentClaimed = async () => false;
  first.protocol.cancelNativePayment = async () => ({ cancelled: false, claimed: null });
  first.protocol.nativeIntentsSupersededBy = async () => [SHA('ended-payment')];
  first.protocol.nativePaymentRefused = async () => {
    other.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run(OTHER_HASH, request.operationId);
    return { consumer: { hash: OTHER_HASH, sameTerms: false } };
  };
  const result = await first.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(first.ops.get(request.accountId, request.operationId).status, 'payment_handoff');
});

test('a different two-sided order at the same nonce cannot clear an ordinary failure', async t => {
  const { w, tx, lane } = await seedWithheldNative(t);
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const terms = { wallet: w.address, payee: tx.content.to, amountOs: String(tx.content.amount),
    nonce: tx.content.nonce, status: 'payment_handoff' };
  const intent = INTENT_KEY(tx.hash);
  const failure = { blockNumber: 7, nonceFence: tx.content.nonce - 1 };
  const row = { stage: 'failed', signedTransaction: tx, hash: tx.hash, nonce: tx.content.nonce,
    networkBinding: await w.bind(), failure };
  seedPurchaseRow(db, ops, coordinates, { ...terms, key: 'other', twoSided: true,
    payload: { content: { ...tx.content, timestamp: tx.content.timestamp - 1 } } });
  w.node.applied.set(tx.hash, tx);
  for (const restart of [false, true]) {
    if (restart) {
      await w.restart();
      seedPurchaseRow(db, ops, coordinates, { ...terms, key: 'ordinary', payload: { content: tx.content } });
    }
    bindPaymentLane({}, w.transport(), db);
    await w.plant(intent, row);
    await w.plant(lane, row);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
      assert.equal(result.disposition, 'included');
      const observed = await w.journal().get(intent);
      assert.equal(observed.stage, 'observed');
      assert.deepEqual(observed.failure, failure);
      assert.deepEqual(await w.journal().get(lane), observed);
    }
  }
  assert.deepEqual(w.node.broadcasts, []);
});

async function reusedPayment(t, other) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open();
  const tx = w.signedTransfer(1), { content, hash } = tx;
  const { db, ops, coordinates } = openPurchaseFixture(t);
  const seed = options => seedPurchaseRow(db, ops, coordinates, { wallet: w.address, payee: content.to,
    amountOs: String(content.amount), nonce: 1, status: 'approved', payload: { content }, ...options });
  const old = seed({ key: 'first', twoSided: true, payload: { content: { ...content, timestamp: content.timestamp - 1 } } });
  const handoff = id => ops.transition(id, 'approved', 'payment_handoff', { data: {
    proofStart: { height: 1, hash: SHA('block-1') }, nonceFence: 0, expectedNonce: 1, payloadHash: coordinates.get(id).payloadHash,
  } });
  handoff(old.id);
  ops.transition(old.id, 'payment_handoff', 'cancelled', { data: { reason: CANCELLED_UNISSUED, nonceFence: 0 } });
  bindPaymentLane({}, w.transport(), db);
  assert.equal(paymentLaneHeld(w.transport(), w.address, 1), false);
  if (other !== 'cancelled') {
    const extra = seed({ key: 'extra' });
    if (other === 'network') db.prepare("UPDATE write_coordinates SET network = 'other' WHERE operation_id = ?").run(extra.id);
    if (other === 'chain') db.prepare("UPDATE operations SET terms = json_set(terms, '$.domain.chainIdentity', ?) WHERE id = ?").run(OTHER_HASH, extra.id);
  }
  const { id } = seed({ key: 'current', twoSided: true });
  handoff(id);
  const intent = INTENT_KEY(hash), lane = LANE_PREFIX + JSON.stringify([PINS.network, PINS.chainIdentity, w.address]);
  const issued = { stage: 'broadcast-accepted', signedTransaction: tx, hash, nonce: 1, networkBinding: await w.bind() };
  await w.plant(intent, issued);
  await w.plant(lane, issued);
  w.node.applied.set(hash, tx);
  w.node.nonce = 1;
  const read = () => w.transport().binding({ phase: 'readback', address: w.address, hash });
  return { w, db, ops, coordinates, id, hash, intent, lane, issued, read };
}

for (const other of ['cancelled', 'network', 'chain', 'duplicate']) {
  test(`reused payment nonce after ${other} row requires its own signed block before the next purchase`, async t => {
    const { w, db, ops, coordinates, id, hash, intent, lane, issued, read } = await reusedPayment(t, other);
    const held = () => paymentLaneHeld(w.transport(), w.address, 1);
    if (other === 'network') {
      db.prepare('UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?').run(w.address.slice(2).toUpperCase(), id);
    }
    for (const restart of [false, true]) {
      if (restart) {
        await w.restart();
        bindPaymentLane({}, w.transport(), db);
      }
      assert.equal(held(), true);
      if (other !== 'duplicate') {
        await w.plant(lane, { ...issued, nonce: 2 });
        const before = await w.journalEntries();
        await assert.rejects(read(), { code: 'readback_unverified' });
        assert.deepEqual(await w.journalEntries(), before);
        await w.plant(lane, issued);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const answer = await read();
        assert.equal(answer.disposition, 'included');
        assert.equal(answer.noResend, true);
        assert.deepEqual(await w.journal().get(lane), issued);
        if (other === 'duplicate') assert.deepEqual(await w.journal().get(intent), issued);
        else assert.equal((await w.journal().get(intent)).stage, 'observed');
        await assert.rejects(w.lease(), { code: 'outcome_unknown' });
      }
    }
    assert.deepEqual(w.node.broadcasts, []);
    if (other === 'duplicate') {
      // Correct the ambiguous saved coordinates before accepting the payment.
      const content = { ...issued.signedTransaction.content, timestamp: issued.signedTransaction.content.timestamp - 2 };
      db.prepare("UPDATE write_coordinates SET payload = ? WHERE operation_id != ? AND payload = ?")
        .run(JSON.stringify({ content }), id, db.prepare('SELECT payload FROM write_coordinates WHERE operation_id = ?').get(id).payload);
      assert.equal((await read()).disposition, 'included');
      assert.equal((await w.journal().get(intent)).stage, 'observed');
      assert.deepEqual(await w.journal().get(lane), issued);
    }
    coordinates.reportHash(id, hash);
    ops.transition(id, 'payment_handoff', 'settled_verified');
    assert.equal(held(), true);
    const { receipt } = await read();
    assert.deepEqual(await w.journal().get(lane), issued);
    ops.appendEvent(id, 'payment_in_signed_block', { txHash: hash, height: receipt.blockNumber, hash: receipt.blockHash });
    assert.equal(held(), false);
    await read();
    assert.equal((await w.journal().get(lane)).stage, 'observed');
    const next = await w.send(2);
    assert.deepEqual(w.node.broadcasts, [next.tx.hash]);
    const later = await w.journal().get(lane);
    assert.equal(later.hash, next.tx.hash);
    await read();
    assert.deepEqual(await w.journal().get(lane), later);
    assert.deepEqual(w.node.broadcasts, [next.tx.hash]);
  });
}

test('a two-sided payment read back later agrees with the lane that stays held for it', async t => {
  const { w, hash, intent, lane, issued, read } = await reusedPayment(t, 'cancelled');
  // The payment was sent under an earlier reading of the same network. Only the times of the two readings differ.
  const { observedAt, expiresAt } = issued.networkBinding;
  const sent = { ...issued, networkBinding: { ...issued.networkBinding, observedAt: observedAt - 5_000, expiresAt: expiresAt - 5_000 } };
  await w.plant(intent, sent);
  await w.plant(lane, sent);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await read()).disposition, 'included');
    const payment = await w.journal().get(intent);
    assert.equal(payment.stage, 'observed');
    assert.equal(payment.receipt.hash, hash);
    assert.deepEqual(await w.journal().get(lane), sent, 'the lane stays held and unchanged');
    // The purchase accepts the reported payment only while both rows name one binding (payment-attribution.mjs, sameBytes).
    assert.deepEqual(payment.networkBinding, sent.networkBinding);
  }
  assert.deepEqual(w.node.broadcasts, []);
});

test('a durable two-sided reopen checks its own retained payment clock and sends once after restart', async t => {
  const { bindPaymentStore, registerPaymentClock } = await import('../src/wallet/payment-time.mjs');
  const { confirmedWithheldTransfer } = await import('./helpers/confirmed-withheld-transfer.mjs');
  const { w, tx, reopen, restart } = await confirmedWithheldTransfer(t);
  const path = store(t);
  let db = openDatabase(path);
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => NOW_MS });
  const coordinates = createCoordinateStore({ db, now: () => NOW_MS });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('local', 'local', 'local', new Date(NOW_MS).toISOString());
  const op = seedPurchaseRow(db, ops, coordinates, { key: 'held', wallet: w.address, payee: tx.content.to,
    amountOs: String(tx.content.amount), nonce: tx.content.nonce, payload: { content: tx.content }, status: 'payment_handoff' });
  db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol', json('{}')) WHERE id = ?").run(op.id);
  makeTwoSided(db, op.id);
  const bind = () => {
    bindPaymentLane({}, w.transport(), db);
    bindPaymentStore(w.journal(), db);
  };
  bind();
  await assert.rejects(reopen(), { code: 'pay_time_over' }); // no reader
  registerPaymentClock(db, () => { throw new Error('unreadable'); });
  await assert.rejects(reopen(), { code: 'pay_time_over' });
  assert.deepEqual(w.node.broadcasts, []);
  db.close();
  db = openDatabase(path);
  await restart();
  bind();
  const reads = [];
  registerPaymentClock(db, (row, payment) => { reads.push([row.id, payment.nonce]); return 1000; });
  await reopen();
  assert.deepEqual(reads, [[op.id, tx.content.nonce]]);
  await assert.rejects(reopen(), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  assert.equal((await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash })).disposition, 'included');
  db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(op.id);
  const next = await w.lease();
  assert.equal(Object.hasOwn(next, 'signWithinMs'), false);
  await w.release(next.leaseId);
});
