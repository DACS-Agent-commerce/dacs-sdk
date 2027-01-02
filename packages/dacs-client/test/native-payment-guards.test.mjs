import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import './helpers/effect-boundary-fixture.mjs';

const { nativeWorld, PINS } = await import('./helpers/native-effect-world.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const { timeForPayment } = await import('./helpers/payment-time.mjs');
const { clearPaymentTime } = await import('../src/wallet/payment-time.mjs');

async function payment(t, extra = {}) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const reads = [];
  w.open({}, { fetchImpl: (url, init) => {
    const call = JSON.parse(init.body).params[0];
    reads.push(call);
    return w.node.fetch(url, init);
  }, ...extra });
  const tx = w.signedTransfer(1), { content } = tx;
  const transfer = { nonce: 1, to: content.to, amountOs: String(content.amount), payloadDigest: await nativePayloadDigest(content) };
  return { w, tx, transfer, reads, lane: nativeWalletLaneKey(PINS, w.address), binding: await w.bind() };
}

test('an answer for a different pass cannot clear an unanswered dispatch of a saved two-sided transfer', async t => {
  const state = await payment(t), { w, tx, transfer, lane, binding } = state;
  await bindHandoff(t, state, true);
  const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = createHash('sha256').update(bytes).digest('hex');
  const record = { operationId: 'TEST-payment', kind: 'native', lane, artifactHash, passId: 'first' };
  await w.history.append({ ...record, state: 'signed', bytes: bytes.toString('base64') });
  await w.history.append({ ...record, state: 'dispatch-started' });
  await w.history.append({ ...record, passId: 'second', state: 'dispatch-started' });
  await w.history.append({ ...record, state: 'dispatch-withheld' });
  const held = await w.transport().cancelNativeTransfer({ address: w.address, operationId: record.operationId, payload: tx,
    unissued: () => assert.fail('an open dispatch prevents cancellation before any proof request') });
  assert.deepEqual(held, { cancelled: false, claimed: 'dispatch-started' });
  // Asked directly, the named lease is refused without setting a payment clock.
  await assert.rejects(w.transport().binding({ phase: 'signature', address: w.address, binding, transfer }), { code: 'outcome_unknown' });
  await assert.rejects(w.signature(binding, w.address, transfer), { code: 'outcome_unknown' });
  // The refused named lease set the payment clock, which refuses an unnamed lease earlier. Without it the confirmation's own check is reached.
  clearPaymentTime(w.journal(), w.address, transfer.payloadDigest);
  const { leaseId } = await w.lease();
  await assert.rejects(w.confirm(tx), { code: 'outcome_unknown' });
  await w.release(leaseId);
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
});

test('a malformed declared transfer cannot turn into an unnamed lease or reach the clock check', async t => {
  const { w, tx, transfer, binding } = await payment(t), before = w.fence.acquired;
  // Only a wallet with a two-sided payment clock refuses an unnamed lease. An ordinary one keeps the Phase 0 answer.
  await timeForPayment(w.journal(), tx);
  for (const bad of [null, {}, { ...transfer, extra: true }, { ...transfer, nonce: 0 },
    { ...transfer, amountOs: '0' }, { ...transfer, payloadDigest: [transfer.payloadDigest] }]) {
    await assert.rejects(w.transport().binding({ phase: 'signature', address: w.address, binding, transfer: bad }),
      { code: 'transfer_unreadable' });
  }
  assert.equal(w.fence.acquired, before);
  const { leaseId } = await w.signature(binding, w.address, transfer);
  await w.release(leaseId);
});

async function bindHandoff(t, { w, tx }, twoSided) {
  const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
  const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
  const nowMs = Date.now();
  const { openDatabase, createOperationStore } = await import('./helpers/composed-purchase-store.mjs');
  const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
  const { savePaymentApproval } = await import('./helpers/payment-approval.mjs');
  const { contentHash, generateCanonicalJobId } = await import('@kynesyslabs/dacs');
  const { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'payment-guard-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'store.sqlite'), { twoSided });
  t.after(() => db.close());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-marker-'.repeat(4), now: () => nowMs });
  const coordinates = createCoordinateStore({ db, now: () => nowMs });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'local', new Date(nowMs).toISOString());
  const jobId = generateCanonicalJobId();
  const terms = { network: 'testnet', domain: { network: 'testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity },
    buyer: { wallet: tx.content.from }, seller: { payee: tx.content.to }, price: { amountOs: String(tx.content.amount) },
    protocol: { jobId, ...(twoSided ? { partyCheck: 'two-sided' } : {}), wireProfile: { modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion } } };
  const { operation } = ops.createIdempotent({ accountId: 'local', kind: 'purchase', request: {}, idempotencyKey: 'payment-guard-1', status: 'approved',
    terms, termsHash: contentHash(terms), state: { protocol: { stage: 'seller-committed' } }, jobId, expiresAt: new Date(nowMs + 3600_000).toISOString() });
  savePaymentApproval(db, operation, nowMs);
  const { nonceFence, expectedNonce, payloadHash } = coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from: tx.content.from, nonceFence: tx.content.nonce - 1,
    expectedNonce: tx.content.nonce, target: tx.content.to, amountOs: String(tx.content.amount), payload: { content: tx.content } });
  ops.transition(operation.id, 'approved', 'payment_handoff', {
    data: { nonceFence, expectedNonce, payloadHash, ...(twoSided ? { proofStart: checkpoint(0) } : {}) },
  });
  bindPaymentLane({}, w.transport(), db);
}

async function retained(t, twoSided) {
  const state = await payment(t), { w, tx, lane, binding, reads } = state;
  await bindHandoff(t, state, twoSided);
  const intent = 'devnet/native-transfer/' + tx.hash;
  const row = { stage: 'broadcast-accepted', hash: tx.hash, nonce: tx.content.nonce, networkBinding: binding, signedTransaction: tx };
  await w.plant(intent, row);
  await w.plant(lane, row);
  w.node.applied.set(tx.hash, tx);
  const read = options => w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash, ...options });
  reads.length = 0;
  return { ...state, read, row, intent };
}

test('a competing hash is refused before node reads only for a two-sided payment', async t => {
  for (const twoSided of [true, false]) {
    const { w, read, reads, tx, row, lane, intent } = await retained(t, twoSided);
    const competing = read({ consumedByHash: 'e'.repeat(64) });
    if (twoSided) {
      await assert.rejects(competing, { code: 'readback_unverified', message: 'another transaction cannot resolve a payment' });
      assert.deepEqual(reads, []);
      assert.deepEqual(await w.journal().get(intent), row);
      assert.deepEqual(await w.journal().get(lane), row);
      assert.equal((await read({})).disposition, 'included');
      assert.deepEqual(await w.journal().get(lane), row);
    } else {
      assert.equal((await competing).disposition, 'included');
      assert.equal((await w.journal().get(lane)).stage, 'observed');
    }
    assert.deepEqual(reads.filter(r => r.message === 'getTxByHash').map(r => r.data.hash), [tx.hash]);
  }
});

test('a failed two-sided transfer records a used number before a later block read can fail', async t => {
  const { w, read, reads, tx, lane, intent, row } = await retained(t, true);
  const fetch = w.node.fetch, saved = [], atBlock = [];
  let unavailable = true;
  w.node.nonce = 3;
  w.node.fetch = async (url, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    if (message === 'getBlockByNumber' && data.blockNumber === 1) {
      atBlock.push([...saved]);
      if (unavailable) throw new Error('TEST no block');
    }
    const result = await fetch(url, init);
    if (!['getTransactionStatus', 'getTxByHash'].includes(message)) return result;
    const answer = await result.json();
    answer.response[message === 'getTransactionStatus' ? 'state' : 'status'] = 'failed';
    return Response.json(answer);
  };
  const ask = keepUsed => read({ failedNonceFence: 0, keepUsed });
  await assert.rejects(read({ failedNonceFence: 1, keepUsed: assert.fail }), { code: 'invalid_params' });
  assert.equal((await ask()).disposition, 'pending');
  assert.equal(reads.some(r => r.message === 'getAddressNonce'), false);
  await assert.rejects(ask(async () => { throw new Error('TEST save failed'); }), /TEST save failed/);
  assert.deepEqual(atBlock, []);
  const answer = await ask(async n => { await new Promise(resolve => setImmediate(resolve)); saved.push(n); });
  assert.equal(answer.disposition, 'pending');
  assert.deepEqual(atBlock, [[3]]);
  unavailable = false;
  w.node.nonce = 0;
  const failed = await ask(assert.fail);
  assert.deepEqual([failed.disposition, failed.resolved, saved], ['failed', false, [3]]);
  assert.deepEqual(await w.journal().get(intent), row);
  assert.deepEqual(await w.journal().get(lane), row);
  await assert.rejects(w.transport().walletBinding({ phase: 'readback', address: w.address, hash: tx.hash, keepUsed: null }),
    { code: 'invalid_params' });
});

test('a withheld reopen reports an unbound store before the fence and under the lease lock', async t => {
  const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
  const { requirePaymentStoreForReopen } = await import('../src/wallet/payment-proof-lane.mjs');
  const grants = createReopenGrants();
  const { w, tx, lane } = await payment(t, { reopenGrants: grants });
  const operationId = 'TEST-withheld', pinVersion = w.bound.binding.profile.pinVersion;
  const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = createHash('sha256').update(bytes).digest('hex');
  const record = { operationId, lane, pinVersion, kind: 'native', paidWrite: true, debitOs: '3000000000', artifactHash, passId: 'p1' };
  await w.history.append({ ...record, state: 'signed', bytes: bytes.toString('base64') });
  await w.history.append({ ...record, state: 'dispatch-started' });
  await w.history.append({ ...record, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash: tx.hash, nonce: 1, signedTransaction: tx, pinVersion, failure: { withheld: true } };
  await w.plant(lane, row);
  await w.plant('devnet/native-transfer/' + tx.hash, row);
  const reopen = () => w.transport().reopenWithheldBroadcast({
    capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc: assert.fail,
  });
  const reason = { code: 'outcome_unknown', message: 'not known yet: no purchase store is bound for this payment' };
  w.fence.onAcquire = () => requirePaymentStoreForReopen(w.transport());
  await assert.rejects(reopen(), reason);
  const before = w.fence.acquired;
  await assert.rejects(reopen(), reason);
  assert.equal(w.fence.acquired, before);
  assert.equal(w.node.confirms, 0);
  assert.deepEqual(w.node.broadcasts, []);
});
