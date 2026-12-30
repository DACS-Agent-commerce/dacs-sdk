// A native payment that left the wallet before its process stopped: found again from the exact signed bytes the wallet's journal
// kept, and settled by a separate step that signs, sends and asks nothing. Through the real purchase service, protocol, stores,
// wallet journal and native transport. Keys, funds, the seller, the listing and the node are synthetic, and nothing leaves this
// process or the child processes it starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installPurchaseAdmissionHook } from './helpers/purchase-admission-hook.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { nativePaymentContent, nodeInclusionAnswer, nodeTransactionAnswer, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

// Both fixtures reach the admission state through the wallet before their own hooks run.
installPurchaseAdmissionHook();
const { BOUND_PIN_VERSION, NOW, openPaymentRelay, signPayment } = await import('./helpers/native-payment-relay.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { createLocalPurchaseAccount, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');

const { readIssuedRows } = await import('../src/devnet-demo/payment-attribution.mjs');
const selectIssued = async (...args) => (await readIssuedRows(...args)).verify();

const CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const LEASE_AGE_MS = 60_000; // longer ago than any lease of this transport lasts
const OTHER_HASH = '8'.repeat(64), OTHER_ADDRESS = `0x${'6'.repeat(64)}`;
const RECOVERED = 'retained-native-journal';
const CONFIRMING = [['p1', 'signed'], ['p1', 'confirm-started']];
const SENDING = [...CONFIRMING, ['p1', 'confirm-acknowledged'], ['p2', 'signed'], ['p2', 'dispatch-started']];
const code = (expected) => (error) => error?.code === expected;
const typeError = (message) => (error) => error instanceof TypeError && error.message === message;

// ---- the world, the wallet's records and the node's answers ----

async function issued(t, options = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ...options });
  return { w, p: await w.issue('TEST-payment') };
}
// A payment whose confirmation was asked: only the dispatch history names it, and the node now includes it.
async function leftBeforeStop(t, options) {
  const { w, p } = await issued(t, options), request = await signPayment(w, p);
  await w.recordPasses(request.tx, CONFIRMING);
  includes(w, p, request);
  return { w, p, request };
}
function includes(w, p, request, mode = 'executed') {
  w.node.set(p, { hash: request.hash, mode, content: request.tx.content });
  w.chainNonce = p.expectedNonce;
}
const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const intentOf = (request) => `devnet/native-transfer/${request.hash}`;
// The rows the transport leaves for these exact signed bytes, under the source's own pin version unless one is given.
async function putRows(w, request, { stage = 'broadcast-accepted', laneOnly = false, pinVersion = BOUND_PIN_VERSION } = {}) {
  const row = { stage, hash: request.hash, nonce: request.tx.content.nonce, signedTransaction: request.tx, networkBinding: { ...await w.native.source.observeBinding(), pinVersion } };
  await w.durable.put(laneOf(w), row);
  if (!laneOnly) await w.durable.put(intentOf(request), row);
}
const passive = (w, p) => w.service.verifyDealPassive({ accountId: w.accountId, operationId: p.operationId, stage: 'payment' });
const settle = (w, p, extra = {}) => w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId, ...extra });
const coordsOf = (w, p) => w.coordinates.get(p.operationId);
const reportsOf = (w, p) => w.history(p).filter((event) => event.type === 'broadcast_reported').map((event) => event.data);
const changeApproval = (w, p, termsHash) => w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(termsHash, p.operationId);
// Every purchase row and every journal entry.
const saved = async (w) => JSON.stringify([w.rows(), await w.durable.entries()]);
const reads = (w) => [w.counters.identityReads, w.native.calls.length];

let purchases = 0;
const nextKey = () => `TEST-next-${purchases++}`;
const walletBlocked = (w, why) => assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'), why);
const verifiedAnswer = (p, hash) => ({ status: 'verified', stage: 'payment', operationId: p.operationId, evidence: { txHash: hash, nonce: p.expectedNonce, chainIdentity: IDENTITY } });
const unavailableAnswer = (p) => ({ status: 'unavailable', stage: 'payment', operationId: p.operationId });
// The passive read says `verified` with this hash and saves nothing.
async function readsVerified(w, p, hash, why) {
  const before = await saved(w);
  assert.deepEqual(await passive(w, p), verifiedAnswer(p, hash), why);
  assert.equal(await saved(w), before, `${why}: the passive read saved something`);
}
async function settlesNothing(w, p, why, answer = unavailableAnswer(p)) {
  const before = await saved(w), status = w.operation(p).status;
  assert.deepEqual(await passive(w, p), answer, why);
  const { operation, verification } = await settle(w, p);
  assert.deepEqual([operation.status, verification], [status, { outcome: 'chain_unavailable' }], why);
  assert.equal(await saved(w), before, `${why}: something was saved`);
}
async function settlesAs(w, p, hash, why) {
  const { operation, verification } = await settle(w, p);
  assert.deepEqual([operation.status, verification.outcome, verification.txHash, verification.nativeNonceResolved], ['settled_verified', 'verified', hash, true], why);
  assert.deepEqual([w.operation(p).status, coordsOf(w, p).reportedTxHash], ['settled_verified', hash], why);
  return verification;
}
function relayChild(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, CHILD, JSON.stringify(input)], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: '' } });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (_code, signal) => resolve({ signal, stderr }));
  });
}

// ---- found and settled ----

for (const [killAt, hasRows] of [['confirm-started', false], ['dispatch-started', false], ['dispatch-acknowledged', true]]) {
  test(`a payment that left before a stop at ${killAt} is found and settled after two restarts, and the next purchase starts`, async (t) => {
    const { w, p } = await issued(t), clock = NOW - LEASE_AGE_MS, request = await signPayment(w, p, { clock });
    const { signal, stderr } = await relayChild({ journalPath: w.journalPath, clock, request, killAt });
    assert.equal(signal, 'SIGKILL', stderr);
    await w.restart();
    assert.equal(Boolean(await w.durable.get(intentOf(request))), hasRows);
    includes(w, p, request);
    if (killAt === 'confirm-started') assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
    await w.restart();
    await readsVerified(w, p, request.hash, 'before settling');
    assert.equal(coordsOf(w, p).reportedTxHash, null);

    const lookups = w.counters.sellerLookups;
    await settlesAs(w, p, request.hash);
    // The seller's work is left where it was: only the buyer's recheck continues it.
    assert.equal(w.operation(p).state.protocol.stage, 'seller-committed');
    assert.equal(w.counters.sellerLookups, lookups);
    assert.deepEqual(reportsOf(w, p), [{ txHash: request.hash, source: RECOVERED }]);
    const signed = (await w.durable.entries()).filter(([key, record]) => key.startsWith('eb/') && record.state === 'signed');
    assert.equal(new Set(signed.map(([, record]) => record.artifactHash)).size, 1);
    assert.equal(w.sends(), 0);

    await w.restart();
    await readsVerified(w, p, request.hash, 'after settling and a restart');
    await w.recheck(p);
    assert.equal(w.operation(p).state.protocol.stage, 'payment-observed');
    await readsVerified(w, p, request.hash, 'after the recheck moved the stage');
    const next = await w.issue(nextKey(), { createNonce: p.expectedNonce }, p);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  });
}

test('a late link after restart reads the recorded payment and only matching recovery proof settles it', async t => {
  const week = 7 * 86400000;
  const { w, p, request } = await leftBeforeStop(t, { handoffTtlMs: week, nonceSlotProof: 'account' });
  seedRecovered(w, p, request.hash, { status: 'broadcast_reported', verified: false });
  w.clock += 3 * week;
  await w.restart();
  const blocked = () => {
    assert.equal(w.service.portalOperation(p.operationId, p.token).status, 'broadcast_reported');
    assert.equal(w.service.portalEvidence(p.operationId, p.token).reportedTxHash, request.hash);
    assert.equal(w.coordinates.unresolvedForSender(w.wallet.address, '', ['broadcast_reported']).length, 1);
    assert.equal(Boolean(coordsOf(w, p).verifiedAt), false);
  };
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  await settlesNothing(w, p, 'no transaction read back despite the used account number');
  blocked();
  w.node.set(p, nodeTransactionAnswer(signedTransaction(nativePaymentContent({ ...request.tx.content, to: OTHER_ADDRESS }), w.wallet.signHex)));
  await settlesNothing(w, p, 'another transaction at that number');
  blocked();
  includes(w, p, request);
  await readsVerified(w, p, request.hash, 'passive proof');
  blocked();
  const first = await settlesAs(w, p, request.hash);
  assert.equal((await settlesAs(w, p, request.hash)).verifiedAt, first.verifiedAt);
  assert.equal(w.history(p).filter(event => event.type === 'settled_verified').length, 1);
  assert.equal(w.service.portalOperation(p.operationId, p.token).status, 'settled_verified');
  await assert.rejects(w.service.prepareHandoff({ operationId: p.operationId, token: p.token }), code('not_found'));
  assert.throws(() => w.service.portalOperation(p.operationId, 'TEST-wrong-token'), code('not_found'));
});

test('a repeated settling changes nothing', async (t) => {
  const { w, p, request } = await leftBeforeStop(t);
  const first = await settlesAs(w, p, request.hash), before = await saved(w);
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    assert.equal((await settlesAs(w, p, request.hash)).verifiedAt, first.verifiedAt);
    assert.equal(await saved(w), before);
  }
});

test('a retained payment waits for a second confirmed body before reporting its hash', async t => {
  const { w, p, request } = await leftBeforeStop(t);
  await w.restart();
  w.chain.getTransaction = async () => null;
  await settlesNothing(w, p, 'missing body');
  w.chain.getTransaction = async () => { throw new Error('TEST-unavailable'); };
  await settlesNothing(w, p, 'unreadable body');
  assert.deepEqual([coordsOf(w, p).reportedTxHash, reportsOf(w, p), w.sends()], [null, [], 0]);
  await w.restart();
  await settlesAs(w, p, request.hash);
  assert.deepEqual(reportsOf(w, p), [{ txHash: request.hash, source: RECOVERED }]);
  assert.equal(w.sends(), 0);
});

test('a reported payment keeps its hash and nonce until both reads agree after restart', async t => {
  const { w, p, request } = await leftBeforeStop(t);
  seedRecovered(w, p, request.hash, { verified: false, status: 'broadcast_reported' });
  const consumed = () => w.db.prepare('SELECT count(*) AS n FROM wallet_nonce_consumptions WHERE operation_id = ?').get(p.operationId).n;
  const held = async why => {
    await settlesNothing(w, p, why);
    const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(verification.outcome, 'transaction_unconfirmed', why);
    assert.deepEqual([operation.status, coordsOf(w, p).reportedTxHash, consumed(), w.sends()], ['broadcast_reported', request.hash, 0, 0]);
  };
  const read = w.chain.getTransaction;
  w.chain.getTransaction = async (...args) => {
    const body = await read(...args);
    return { ...body, content: { ...body.content, nonce: p.expectedNonce + 1 } };
  };
  await held('same hash and block, different nonce');
  w.chain.getTransaction = async () => null;
  await held('missing second body');
  w.chain.getTransaction = read;
  for (const name of ['observeRetainedTransfer', 'observePurchaseTransfer']) {
    const observe = w.chain[name];
    w.chain[name] = async (...args) => ({ ...await observe(...args), execution: undefined });
  }
  await held('missing execution');
  await w.restart();
  const first = await settlesAs(w, p, request.hash);
  assert.equal((await settlesAs(w, p, request.hash)).verifiedAt, first.verifiedAt);
  assert.deepEqual([reportsOf(w, p).length, consumed(), w.sends()], [1, 1, 0]);
});

test('a confirmed body cannot substitute for execution on the observation itself', async t => {
  const { observedTransaction, withTransaction } = await import('../src/dacs/transfer-record.mjs');
  const { w, p, request } = await leftBeforeStop(t);
  seedRecovered(w, p, request.hash, { verified: false, status: 'broadcast_reported' });
  // Check the second read with valid execution, then supply a confirmed body with inherited execution.
  const read = w.chain.getTransaction;
  w.chain.getTransaction = async () => null;
  await settlesNothing(w, p, 'execution without a corroborating body');
  w.chain.getTransaction = read;
  const checked = new Set();
  for (const name of ['observeRetainedTransfer', 'observePurchaseTransfer']) {
    const observe = w.chain[name];
    w.chain[name] = async (...args) => {
      const answer = await observe(...args), body = observedTransaction(answer);
      // The attachment helper can see an inherited value. The purchase needs an own data field.
      const { execution, ...fields } = answer;
      const older = Object.assign(Object.create({ execution }), fields);
      withTransaction(older, body);
      if (body && observedTransaction(older) === body) checked.add(name);
      return older;
    };
  }
  await settlesNothing(w, p, 'no execution field on the observation');
  const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
  assert.equal(checked.size, 2);
  assert.equal(verification.outcome, 'invalid_observation');
  assert.deepEqual([operation.status, coordsOf(w, p).reportedTxHash, w.sends()], ['broadcast_reported', request.hash, 0]);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM wallet_nonce_consumptions WHERE operation_id = ?').get(p.operationId).n, 0);
});

for (const [label, fields] of [
  ['closing', { closing: { block: null, stage: 'broadcast-started' }, storageWriteReferenceBlock: 6 }],
  ['reference block only', { storageWriteReferenceBlock: 6 }],
]) {
  test(`a reported payment included late from the lane alone (${label}) settles once and admits the next purchase`, async t => {
    const { w, p } = await issued(t, { useProfileIdentity: true }), request = await signPayment(w, p);
    await w.recordPasses(request.tx, SENDING);
    await putRows(w, request, { stage: 'broadcast-started', laneOnly: true });
    const lane = laneOf(w), intent = intentOf(request);
    await w.durable.put(lane, { ...await w.durable.get(lane), ...fields });
    assert.equal(await w.durable.get(intent), undefined);
    includes(w, p, request);
    const result = await w.reportPortal(p, request.hash);
    assert.equal(result.verification.outcome, 'verified');
    const observed = await w.durable.get(intent);
    assert.equal(observed.stage, 'observed');
    assert.equal(observed.receipt.hash, request.hash);
    assert.deepEqual(observed.closing, fields.closing);
    assert.equal(observed.storageWriteReferenceBlock, fields.storageWriteReferenceBlock);
    assert.deepEqual(await w.durable.get(lane), observed);
    const before = await saved(w);
    for (const restart of [false, true]) {
      if (restart) await w.restart();
      assert.equal(w.service.status(w.accountId, p.operationId, p.token).operation.status, 'settled_verified');
      await settlesAs(w, p, request.hash);
      assert.equal(await saved(w), before);
      assert.equal(w.sends(), 0);
    }
    const next = await w.issue(nextKey(), { createNonce: p.expectedNonce + 1 }, p);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(next.expectedNonce, next.createNonce + 1);
    const payment = await signPayment(w, next);
    await w.recordPasses(payment.tx, SENDING);
    await putRows(w, payment);
    includes(w, next, payment);
    assert.equal((await w.reportPortal(next, payment.hash)).verification.outcome, 'verified');
    assert.equal(coordsOf(w, next).reportedTxHash, payment.hash);
    assert.equal(coordsOf(w, p).reportedTxHash, request.hash);
    assert.deepEqual(await w.durable.get(intent), observed);
    assert.equal(w.sends(), 0);
  });
}

for (const kind of ['failed unsent', 'failed with proof', 'only the lane failed']) {
  test(`ordinary late inclusion: ${kind} across repeat, restart and the next purchase`, async t => {
    const { w, p } = await issued(t, { useProfileIdentity: true }), request = await signPayment(w, p);
    await w.recordPasses(request.tx, SENDING);
    await putRows(w, request);
    const intent = intentOf(request), lane = laneOf(w);
    const active = await w.durable.get(intent);
    const proof = { blockNumber: 7, nonceFence: active.nonce - 1 };
    const failure = kind === 'failed unsent' ? { unsent: true } : proof;
    const failed = { ...active, stage: 'failed', failure };
    const expected = kind === 'failed with proof' ? proof : undefined;
    assert.notEqual(w.operation(p).terms.protocol.partyCheck, 'two-sided');
    if (kind !== 'only the lane failed') await w.durable.put(intent, failed);
    await w.durable.put(lane, failed);
    for (const restart of [false, true]) {
      if (restart) await w.restart();
      includes(w, p, request);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash: request.hash });
        assert.equal(result.disposition, 'included');
        assert.equal(result.noResend, true);
        const row = await w.durable.get(intent);
        assert.equal(row.stage, 'observed');
        assert.equal(row.receipt.hash, request.hash);
        assert.deepEqual(row.signedTransaction, request.tx);
        assert.equal(Object.hasOwn(row, 'failure'), expected !== undefined);
        assert.deepEqual(row.failure, expected);
        assert.deepEqual(await w.durable.get(lane), row);
        // Model a stop after saving the intent and before replacing the failed lane.
        if (!attempt) await w.durable.put(lane, failed);
      }
    }
    assert.equal((await w.reportPortal(p, request.hash)).verification.outcome, 'verified');
    const before = await w.durable.get(intent);
    const next = await w.issue(nextKey(), { createNonce: p.expectedNonce + 1 }, p);
    assert.equal(w.operation(next).status, 'payment_handoff');
    const payment = await signPayment(w, next);
    await w.recordPasses(payment.tx, SENDING);
    await putRows(w, payment);
    includes(w, next, payment);
    assert.equal((await w.reportPortal(next, payment.hash)).verification.outcome, 'verified');
    assert.equal(coordsOf(w, next).reportedTxHash, payment.hash);
    assert.equal(coordsOf(w, p).reportedTxHash, request.hash);
    assert.deepEqual(await w.durable.get(intent), before);
    assert.equal(w.sends(), 0);
  });
}

test('a lane row without its intent row is released by settling', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, SENDING);
  await putRows(w, request, { stage: 'broadcast-started', laneOnly: true });
  includes(w, p, request);
  const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  t.after(() => relay.transport.close());
  const pending = async () => (await relay.transport.binding({ phase: 'bind', address: request.address })).pending;
  assert.notEqual(await pending(), null);
  await settlesAs(w, p, request.hash);
  assert.equal((await w.durable.get(laneOf(w))).stage, 'observed');
  assert.equal(await pending(), null);
});

for (const [why, laneRow] of [
  ['is from another pin version', (w, _p, request) => putRows(w, request, { laneOnly: true, pinVersion: 'TEST-earlier-pin' })],
  ['holds another native transfer', async (w, p) => putRows(w, await signPayment(w, p, { change: { nonce: p.expectedNonce + 1 } }), { laneOnly: true })],
]) {
  test(`a lane row that ${why} is not taken: verify_deal settles the payment by its hash and leaves the row as it is`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await laneRow(w, p, request);
    includes(w, p, request);
    const row = await w.durable.get(laneOf(w));
    const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: request.hash });
    assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', request.hash]);
    assert.deepEqual(await w.durable.get(laneOf(w)), row);
    assert.equal(w.sends(), 0);
  });
}

test('a saved hash whose status never moved is settled, and its source is saved once', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, SENDING);
  await putRows(w, request);
  includes(w, p, request);
  assert.equal(w.coordinates.reportHash(p.operationId, request.hash), true);
  assert.deepEqual([w.operation(p).status, reportsOf(w, p)], ['payment_handoff', []]);
  await readsVerified(w, p, request.hash, 'the saved hash');
  await settlesAs(w, p, request.hash);
  assert.deepEqual(reportsOf(w, p), [{ txHash: request.hash, source: RECOVERED }]);
});

for (const [rows, { kept, laneOnly }] of Object.entries({ 'no rows': {}, 'its lane row only': { kept: true, laneOnly: true }, 'both rows': { kept: true } })) {
  test(`a payment with ${rows} whose reference block the node gives in attrs is found and settled, and stays unread with another block there`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p, { change: { reference_block: 40 } });
    await w.recordPasses(request.tx, SENDING);
    if (kept) await putRows(w, request, { laneOnly });
    includes(w, p, request);
    const { blockNumber } = w.native.statusAnswer;
    const nodeGives = (attrs) => { w.native.transaction = nodeTransactionAnswer(request.tx, { blockNumber, attrs }); };
    for (const attrs of [{ reference_block: 41 }, {}]) {
      nodeGives(attrs);
      assert.equal(Object.hasOwn(w.native.transaction.content, 'reference_block'), false, 'the content has no block');
      await settlesNothing(w, p, JSON.stringify(attrs));
    }
    nodeGives({ reference_block: 40 });
    await readsVerified(w, p, request.hash, 'the signed block in attrs');
    await settlesAs(w, p, request.hash);
    await readsVerified(w, p, request.hash, 'after settling');
  });
}

// The next chain read after the save runs `act`.
function atSettlementRead(w, act) {
  const read = w.chain.observePurchaseTransfer;
  w.chain.observePurchaseTransfer = (...args) => { w.chain.observePurchaseTransfer = read; return act(() => read(...args)); };
}
const failLaneWriteOnce = (w) => {
  const { journal } = w.native, put = journal.put;
  journal.put = async (key, value) => {
    if (key === laneOf(w)) { journal.put = put; throw new Error('TEST-stopped-before-the-lane-row'); }
    return put(key, value);
  };
};
for (const [stop, { arm, wait = (settling) => settling, status, rows = null }] of [
  ['the chain read after the save fails', { arm: (w) => atSettlementRead(w, async () => { throw new Error('TEST-chain-down'); }), status: 'broadcast_reported' }],
  ['the process stops right after the save', { arm: (w) => new Promise((reached) => { atSettlementRead(w, () => { reached(); return new Promise(() => {}); }); }),
    wait: (_settling, reached) => reached, status: 'broadcast_reported' }],
  ['the intent row is observed and the lane row is not', { arm: failLaneWriteOnce, status: 'broadcast_reported', rows: ['observed', 'broadcast-started'] }],
  ['the purchase is settled and its nonce work is not done', { arm: (w, p) => {
    const { journal } = w.native, { entries } = journal;
    journal.entries = async () => {
      if (w.operation(p).status === 'settled_verified') { journal.entries = entries; w.failEntries(); }
      return entries();
    };
  }, status: 'settled_verified' }],
]) {
  test(`a settling that ends when ${stop} is finished by the next call`, async (t) => {
    const { w, p, request } = await leftBeforeStop(t);
    if (rows) await putRows(w, request, { stage: 'broadcast-started' });
    const reached = arm(w, p);
    await wait(settle(w, p), reached);
    assert.deepEqual([w.operation(p).status, coordsOf(w, p).reportedTxHash], [status, request.hash]);
    if (rows) assert.deepEqual([(await w.durable.get(intentOf(request))).stage, (await w.durable.get(laneOf(w))).stage], rows);
    assert.notEqual(coordsOf(w, p).observation?.nativeNonceResolved, true);
    await w.restart();
    await readsVerified(w, p, request.hash, 'after the stop');
    await settlesAs(w, p, request.hash);
    if (rows) assert.equal((await w.durable.get(laneOf(w))).stage, 'observed');
    assert.deepEqual(reportsOf(w, p), [{ txHash: request.hash, source: RECOVERED }], 'the hash is saved once');
    assert.equal(w.sends(), 0);
  });
}

test('records that change between the read and the save are refused, and the unchanged ones settle later', async (t) => {
  const { w, p, request } = await leftBeforeStop(t), termsHash = w.operation(p).termsHash;
  const hold = w.holdJournalGet(), settling = settle(w, p);
  await hold.reached;
  changeApproval(w, p, 'c'.repeat(64));
  const before = await saved(w);
  hold.release();
  await assert.rejects(settling, code('native_payment_lane_unverified'));
  assert.equal(await saved(w), before);
  assert.deepEqual([w.operation(p).status, coordsOf(w, p).reportedTxHash], ['payment_handoff', null]);
  changeApproval(w, p, termsHash);
  await settlesAs(w, p, request.hash);
});

test('a save that fails halfway leaves neither the hash nor the status', async (t) => {
  const { w, p, request } = await leftBeforeStop(t), before = await saved(w);
  w.db.exec(`CREATE TEMP TRIGGER test_failing_move BEFORE UPDATE ON operations WHEN NEW.status = 'broadcast_reported' BEGIN SELECT RAISE(ABORT, 'TEST-failing-move'); END`);
  await assert.rejects(settle(w, p), /TEST-failing-move/);
  assert.equal(await saved(w), before);
  w.db.exec('DROP TRIGGER test_failing_move');
  await settlesAs(w, p, request.hash);
});

test('a passive read whose approval changes meanwhile says nothing', async (t) => {
  const { w, p } = await leftBeforeStop(t), hold = w.holdNodeRead(), reading = passive(w, p);
  await hold.reached;
  changeApproval(w, p, 'c'.repeat(64));
  hold.release();
  assert.deepEqual(await reading, unavailableAnswer(p));
});

test('two settling calls at once save the hash once, and the refused one settles when repeated', async (t) => {
  const { w, p, request } = await leftBeforeStop(t);
  const outcomes = await Promise.allSettled([settle(w, p), settle(w, p)]);
  const [won, refused] = [outcomes.find(({ status }) => status === 'fulfilled'), outcomes.find(({ status }) => status === 'rejected')];
  assert.equal(won?.value.verification.outcome, 'verified');
  assert.ok(['native_payment_lane_unverified', 'journal-busy'].includes(refused?.reason.code), refused?.reason.code);
  assert.deepEqual(reportsOf(w, p), [{ txHash: request.hash, source: RECOVERED }]);
  await settlesAs(w, p, request.hash);
});

// ---- everything else stays as it was ----

test('a transfer with the same nonce, amount and payee but another timestamp stays unknown', async (t) => {
  for (const recovered of [false, true]) {
    const { w, p } = await issued(t), other = await signPayment(w, p, { change: { timestamp: NOW + 1 } });
    await w.recordPasses(other.tx, SENDING);
    await putRows(w, other);
    if (recovered) {
      includes(w, p, other, 'pending');
      await assert.rejects(w.recheck(p), waitsForPayment(other));
      assert.deepEqual(reportsOf(w, p), []);
      seedRecovered(w, p, other.hash, { status: 'broadcast_reported', verified: false });
      assert.deepEqual(reportsOf(w, p), [{ txHash: other.hash, source: RECOVERED }]);
    }
    includes(w, p, other);
    await settlesNothing(w, p, `hash saved by the recheck: ${recovered}`);
    await walletBlocked(w);
    includes(w, p, other);
    await assert.rejects(w.recheck(p), waitsForPayment(other));
    assert.deepEqual(await passive(w, p), unavailableAnswer(p));
    assert.equal(coordsOf(w, p).verifiedAt, null);
    assert.equal(w.sends(), 0);
  }
});

const DOUBTS = [
  ['the node does not know it', (w, p, request) => includes(w, p, request, 'not-found')],
  ['the node holds it pending', (w, p, request) => includes(w, p, request, 'pending')],
  ['its execution failed', (w, p, request) => includes(w, p, request, 'failed')],
  ['the node\'s answer cannot be read', (w) => { w.native.statusAnswer = null; }],
  ['the node includes other bytes under its hash', (w, p, request) => w.node.set(p, { hash: request.hash, content: { ...request.tx.content, timestamp: NOW + 1 } })],
  ['the chain is another one', (w) => { w.observedIdentity = 'e'.repeat(64); }],
  ['the chain reader has no such read', (w) => { delete w.chain.observeRetainedTransfer; }],
  ['two signed transactions carry its payload', async (w, p, request) => w.recordPasses((await signPayment(w, p, { change: { transaction_fee: { ...request.tx.content.transaction_fee, rpc_fee: '1000000001' } } })).tx, CONFIRMING)],
  ['the history cannot be read', (w) => w.durable.put(`eb/${encodeURIComponent(laneOf(w))}/TEST-not-a-record`, {})],
];
for (const [doubt, spoil] of DOUBTS) {
  test(`a payment stays unknown when ${doubt}`, async (t) => {
    const { w, p, request } = await leftBeforeStop(t);
    await spoil(w, p, request);
    await settlesNothing(w, p, doubt);
    w.observedIdentity = IDENTITY;
    await walletBlocked(w, doubt);
  });
}
for (const [doubt, record] of [
  ['the wallet kept no signed bytes', async () => {}],
  ['the bytes were signed under another pin version', (w, request) => w.recordPasses(request.tx, CONFIRMING, { signedUnder: 'TEST-earlier-pin' })],
]) {
  test(`a payment stays unknown when ${doubt}`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await record(w, request);
    includes(w, p, request);
    await settlesNothing(w, p, doubt);
    await walletBlocked(w, doubt);
  });
}

test('another transaction at the reserved number settles nothing and frees nothing, also where the network counts one number per account', async (t) => {
  const { w, p, request } = await leftBeforeStop(t, { nonceSlotProof: 'account' });
  w.node.set(p, nodeTransactionAnswer(signedTransaction(nativePaymentContent({ ...request.tx.content, to: OTHER_ADDRESS }), w.wallet.signHex)));
  await settlesNothing(w, p, 'another transaction');
  await walletBlocked(w);
});

test('a cancelled purchase whose saved hash the node includes is not settled', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, SENDING);
  await putRows(w, request);
  includes(w, p, request);
  w.coordinates.reportHash(p.operationId, request.hash);
  w.ops.transition(p.operationId, 'payment_handoff', 'cancelled', { data: { reason: 'TEST' } });
  await settlesNothing(w, p, 'cancelled', verifiedAnswer(p, request.hash));
});

// Seeds a hash as the recovery saves it, with its observation, and the purchase as settled unless `status` says otherwise.
function seedRecovered(w, p, hash, { verified = true, status = 'settled_verified' } = {}) {
  assert.equal(w.coordinates.reportHash(p.operationId, hash), true);
  w.ops.transition(p.operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash: hash, source: RECOVERED } });
  assert.equal(w.coordinates.recordObservation(p.operationId, { txHash: hash }, verified), true);
  if (status !== 'broadcast_reported') w.ops.transition(p.operationId, 'broadcast_reported', status, { data: { txHash: hash } });
  assert.equal(Boolean(coordsOf(w, p).verifiedAt), verified);
}
for (const [why, seed] of [
  ['unsettled, with a saved verification and a changed approval', (w, p, request) => { seedRecovered(w, p, request.hash, { status: 'broadcast_reported' }); changeApproval(w, p, 'c'.repeat(64)); }],
  ['settled from the hash the wallet reported', async (w, p, request) => {
    assert.equal((await w.reportPortal(p, request.hash)).verification.outcome, 'verified');
    assert.deepEqual(reportsOf(w, p).map(({ source }) => source), ['portal']);
  }],
  ['settled from the journal under another hash', (w, p) => seedRecovered(w, p, OTHER_HASH)],
  ['settled with no saved verification', (w, p, request) => seedRecovered(w, p, request.hash, { verified: false })],
]) {
  test(`without the proof only a purchase settled from the wallet's journal is read again: ${why}`, async (t) => {
    const { w, p, request } = await leftBeforeStop(t);
    await seed(w, p, request);
    const before = await saved(w);
    assert.deepEqual(await passive(w, p), unavailableAnswer(p));
    assert.equal(await saved(w), before);
  });
}

test('a purchase with nothing signed stays unknown beside a settled one of the same wallet', async (t) => {
  const { w, p, request } = await leftBeforeStop(t);
  await settlesAs(w, p, request.hash);
  const next = await w.issue(nextKey(), { createNonce: p.expectedNonce }, p);
  await settlesNothing(w, next, 'nothing signed');
});

// ---- who may ask, and when ----

test('a caller cannot name a transaction, another purchase or a bad signal, and an aborted signal ends the read only', async (t) => {
  const { w, p, request } = await leftBeforeStop(t), before = await saved(w), readsBefore = reads(w);
  const asked = { accountId: w.accountId, operationId: p.operationId }, ask = (value) => w.service.settleRetainedPayment(value);
  for (const malformed of [undefined, null, 'TEST-request', [asked], { ...asked, txHash: request.hash }, { ...asked, txHash: undefined }, { ...asked, stage: 'payment' }, { ...asked, token: p.token },
    { ...asked, signal: null }, { ...asked, signal: {} }, { ...asked, signal: 'TEST-signal' }]) {
    await assert.rejects(ask(malformed), typeError('passive_request_invalid'), JSON.stringify(malformed));
  }
  for (const ids of [{ accountId: undefined }, { accountId: '' }, { accountId: `local:${OTHER_ADDRESS}` }, { operationId: undefined }, { operationId: 7 }, { operationId: 'pur_AAAAAAAAAAAAAAAA' }]) {
    await assert.rejects(ask({ ...asked, ...ids }), code('not_found'), JSON.stringify(ids));
  }
  assert.deepEqual(reads(w), readsBefore, 'no chain read');
  assert.deepEqual((await ask({ ...asked, signal: AbortSignal.abort(new Error('TEST-abort')) })).verification, { outcome: 'chain_unavailable' });
  assert.equal(await saved(w), before);
  await settlesAs(w, p, request.hash, 'the same purchase, asked as it should be');
});

test('a held or stopped service settles nothing', async (t) => {
  const { w, p, request } = await leftBeforeStop(t), store = createSqlitePurchaseStore(), now = () => NOW;
  let stopped = false;
  // The service itself, without the package's admission wrapper, which refuses both before the method runs.
  const inner = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, store, now, chain: w.chain, verifier: w.verifier, challenges: {}, protocol: null, stopped: () => stopped,
    accounts: createLocalPurchaseAccount({ db: w.db, store, wallet: w.wallet.address, now }), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, config: { demAmountEncoding: 'os-string' } });
  const before = await saved(w), readsBefore = reads(w);
  const refuses = async (expected) => {
    for (const service of [w.service, inner]) {
      await assert.rejects(async () => service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId }), code(expected));
      await assert.rejects(async () => service.settleRetainedPayment({ txHash: request.hash }), code(expected), 'before the request is checked');
    }
  };
  setPurchaseAdmission('held');
  await refuses('profile_not_admitted');
  setPurchaseAdmission('testnet-tp1');
  w.stop = stopped = true;
  await refuses('writes_stopped');
  w.stop = stopped = false;
  assert.deepEqual(reads(w), readsBefore, 'no chain read');
  assert.equal(await saved(w), before);
  await settlesAs(w, p, request.hash, 'open again');
});

// Both the portal and recheck use the source's passive reader to select a payment before settlement.
async function paymentRecords(t, otherChange = { timestamp: NOW - 1 }) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const p = await w.issue('TEST-readback', { deadline: NOW + 1_800_000 });
  const other = await signPayment(w, p, { change: { reference_block: 5, ...otherChange } });
  const own = await signPayment(w, p, { change: { reference_block: 6 } });
  await putRows(w, other);
  await putRows(w, own);
  const transactions = new Map([other, own].map(({ hash, tx }) => [hash, nodeTransactionAnswer(tx, { blockNumber: 7 })]));
  w.native.block.content.ordered_transactions = [...transactions.keys()];
  w.readNode = (message, { hash } = {}) => {
    const tx = transactions.get(hash);
    if (message === 'getTransactionStatus') return Response.json({ result: 200, response: nodeInclusionAnswer(tx) });
    if (message === 'getTxByHash') return Response.json({ result: 200, response: tx });
  };
  return { w, p, own, other, transactions };
}

const waitsForPayment = (...payments) => (error) => {
  assert.equal(error.code, 'payment_recovery_uncertain');
  assert.match(error.message, /do not pay again/i);
  for (const payment of payments) assert.ok(error.message.includes(payment.hash));
  return true;
};

test('the commitment time for matching transfers names an instant in milliseconds or with a zone', async t => {
  const { sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
  const { w, p, own, other } = await paymentRecords(t);
  const operation = structuredClone(w.operation(p)), events = structuredClone(w.history(p));
  const { commitment } = operation.state.protocol, instant = Date.parse(commitment.committedAt);
  const read = value => {
    commitment.committedAt = value;
    events.find(event => event.type === 'payment_handoff').data.sellerCommitmentWitness = sellerCommitmentWitness(commitment);
    return selectIssued(w.native.source, operation, coordsOf(w, p), events);
  };
  const local = new Date(instant).toISOString().slice(0, -1);
  await assert.rejects(read(local), error => {
    assert.match(error.message, /saved handoff and payment time/);
    return waitsForPayment(own, other)(error);
  });
  for (const value of [instant, local + 'Z', local + '+00:00']) assert.equal((await read(value)).match.issued.hash, own.hash);
  for (const value of [local + 'z', '2026-02-30T00:00:00Z', '2026-02-28T24:00:00Z']) {
    await assert.rejects(read(value), waitsForPayment(own, other));
  }
});

test('selection checks the handoff, any prepared reference and the hash of each signed record', async t => {
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { w, p, own, other } = await paymentRecords(t);
  const coords = structuredClone(coordsOf(w, p)), events = structuredClone(w.history(p));
  const handoff = events.find(event => event.type === 'payment_handoff');
  const read = () => selectIssued(w.native.source, w.operation(p), coords, events);
  const prepare = reference => {
    coords.payload.content.reference_block = reference;
    coords.payloadHash = sha256Hex(canonicalize(coords.payload));
    handoff.data.payloadHash = coords.payloadHash;
  };
  prepare(5);
  await assert.rejects(read(), /signed reference block/);
  prepare(6);
  assert.equal((await read()).match.issued.hash, own.hash);
  handoff.data.payloadHash = OTHER_HASH;
  await assert.rejects(read(), /saved handoff and payment time/);
  handoff.data.payloadHash = coords.payloadHash;
  const row = await w.durable.get(intentOf(other));
  row.signedTransaction.content.timestamp--;
  await w.durable.put(intentOf(other), row);
  await assert.rejects(read(), /signed hash needs confirmation/);
  assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
});

test('the final body and observation confirm the selected reference, block and inclusion time', async t => {
  const { w, p, own, other, transactions } = await paymentRecords(t);
  const { match } = await selectIssued(w.native.source, w.operation(p), coordsOf(w, p), w.history(p));
  const observation = await w.native.source.chainReader().observePassiveTransfer(own.hash);
  const body = transactions.get(own.hash);
  await match.check({ observation, body });
  for (const change of [
    tx => { tx.body.content.reference_block = null; },
    tx => { tx.body.content.reference_block = 5; },
    tx => { tx.body.content.reference_block = 6; tx.body.attrs.reference_block = 5; },
    tx => { tx.body.attrs.reference_block = 5; },
    tx => { tx.body.blockNumber++; },
    tx => { tx.observation.includedAt++; },
    tx => { tx.observation.blockNumber++; },
  ]) {
    const tx = structuredClone({ observation, body });
    change(tx);
    await assert.rejects(match.check(tx), waitsForPayment(own, other));
  }
  assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
});

test('a failed transaction body read leaves the reported payment awaiting chain availability', async t => {
  const { w, p, own } = await paymentRecords(t);
  w.chain.getTransaction = async () => { throw new Error('TEST-body-unavailable'); };
  const answer = await w.reportPortal(p, own.hash);
  assert.equal(answer.verification.outcome, 'chain_unavailable');
  assert.match(answer.verification.reason, /transaction body unavailable/);
  assert.deepEqual([coordsOf(w, p).verifiedAt, w.sends()], [null, 0]);
  await walletBlocked(w);
});

test('the reported transfer keeps the intent set from before its chain read', async t => {
  const { paymentWindow } = await import('../src/dacs/retained-payment-end.mjs');
  const { w, p, own, other, transactions } = await paymentRecords(t, {});
  const coords = { ...coordsOf(w, p), reportedTxHash: own.hash }, source = w.native.source;
  const observation = await source.chainReader().observePassiveTransfer(own.hash);
  let rows = await w.durable.entries();
  const sourceCapability = { ...source, journal: { entries: async () => rows } };
  const window = paymentWindow({ nativePayment: true, walletConfig: { sourceCapability } }, {
    ops: w.ops, coordinates: { get: () => coords }, retainedRows: () => ({ proof: 'approved' }),
    namedElsewhere: { get: () => false }, sameTransferElsewhere: { get: () => false },
  });
  await assert.rejects(window.observe(w.operation(p), coords, async () => {
    rows = rows.filter(([key]) => key !== intentOf(other));
    return { observation, body: transactions.get(own.hash) };
  }), waitsForPayment(own, other));
});

test('the lane must still agree with the selected payment at the final read', async t => {
  const { w, p, own, other } = await paymentRecords(t);
  const key = laneOf(w), lane = await w.durable.get(key);
  const later = await signPayment(w, p, { change: { nonce: p.expectedNonce + 1 } });
  await putRows(w, later, { laneOnly: true });
  const { match } = await selectIssued(w.native.source, w.operation(p), coordsOf(w, p), w.history(p));
  assert.equal(match.issued.hash, own.hash);
  for (const hash of [own.hash, OTHER_HASH]) {
    const changed = structuredClone(lane);
    changed.hash = changed.signedTransaction.hash = hash;
    const { content } = changed.signedTransaction;
    content.to = content.data[1].args[0] = OTHER_ADDRESS;
    await w.durable.put(key, changed);
    await assert.rejects(match.check(), waitsForPayment(own, other));
  }
  assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
});

test('a reported payment is checked by hash beside one journal entry', async t => {
  for (const earlierPin of [false, true]) {
    const { w, p } = await issued(t);
    const own = await signPayment(w, p);
    const other = await signPayment(w, p, { change: earlierPin ? { reference_block: 5 } : { timestamp: NOW - 1 } });
    await putRows(w, other, earlierPin ? { pinVersion: 'TEST-earlier-pin' } : {});
    const row = await w.durable.get(intentOf(other));
    await assert.rejects(w.recheck(p), waitsForPayment(other));
    assert.deepEqual(reportsOf(w, p), []);
    includes(w, p, own);
    const answer = await w.reportPortal(p, own.hash);
    assert.deepEqual([answer.verification.outcome, w.operation(p).status, coordsOf(w, p).reportedTxHash, w.sends()],
      ['verified', 'settled_verified', own.hash, 0]);
    assert.deepEqual(await w.durable.get(intentOf(other)), row);
  }
});

test('a reported payment waits for its single retained intent and lane to agree', async t => {
  for (const sameHash of [false, true]) {
    const { w, p } = await issued(t);
    const own = await signPayment(w, p), other = await signPayment(w, p, { change: { reference_block: 5 } });
    await putRows(w, other);
    await putRows(w, own, { laneOnly: true });
    includes(w, p, own);
    if (sameHash) {
      const lane = await w.durable.get(intentOf(other));
      lane.signedTransaction.signature = own.tx.signature;
      await w.durable.put(laneOf(w), lane);
    }
    await assert.rejects(w.reportPortal(p, own.hash), waitsForPayment(other));
    assert.deepEqual([coordsOf(w, p).verifiedAt, w.sends()], [null, 0]);
  }
});

test('one retained intent stays the same throughout the reported payment read', async t => {
  const { w, p, own, other } = await paymentRecords(t);
  const all = await w.durable.entries();
  let rows = all.filter(([key]) => key === intentOf(other));
  const source = { ...w.native.source, journal: { entries: async () => rows } };
  const saved = await readIssuedRows(source, w.operation(p), { ...coordsOf(w, p), reportedTxHash: own.hash }, w.history(p));
  rows = all.filter(([key]) => key === intentOf(own));
  await assert.rejects(saved.reportedMatch(), waitsForPayment(other));
});

test('payment guidance names each retained hash seen during the read', async t => {
  const { w, p, own, other } = await paymentRecords(t);
  const all = await w.durable.entries();
  let rows = all.filter(([key]) => key !== intentOf(other));
  const source = { ...w.native.source, journal: { entries: async () => rows } };
  const saved = await readIssuedRows(source, w.operation(p), { ...coordsOf(w, p), reportedTxHash: own.hash }, w.history(p));
  rows = all;
  await assert.rejects(saved.reportedMatch(), waitsForPayment(own, other));
});

test('a withheld payment needs its own completed dispatch history and any closing proof', async t => {
  const { w, p, own, other } = await paymentRecords(t, {});
  const key = intentOf(other), row = await w.durable.get(key);
  row.stage = 'failed';
  row.failure = { withheld: true };
  await w.durable.put(key, row);
  const reader = w.native.source.chainReader();
  const source = { ...w.native.source, chainReader: () => ({
    observePassiveTransfer: hash => hash === other.hash ? { status: 'not-found' } : reader.observePassiveTransfer(hash),
  }) };
  const read = () => selectIssued(source, w.operation(p), coordsOf(w, p), w.history(p));
  const waits = waitsForPayment(own, other);
  await assert.rejects(read(), waits);
  await w.recordPasses(other.tx, SENDING);
  await assert.rejects(read(), waits);
  await w.recordPasses(other.tx, [['p2', 'dispatch-withheld']]);
  const { match } = await read();
  assert.equal(match.issued.hash, own.hash);
  await w.durable.put(key, { ...row, closing: { block: null } });
  await assert.rejects(match.check(), waits);
  await assert.rejects(read(), waits);
  await w.durable.put(key, row);
  await w.recordPasses(other.tx, [['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']]);
  await assert.rejects(match.check(), waits);
  await assert.rejects(read(), waits);
  assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
});

test('a withheld payment still waits on pending, unavailable or multiple inclusion results', async t => {
  const { w, p, own, other } = await paymentRecords(t, {});
  const key = intentOf(other), reader = w.native.source.chainReader();
  await w.durable.put(key, { ...await w.durable.get(key), stage: 'failed', failure: { withheld: true } });
  await w.recordPasses(other.tx, [...SENDING, ['p2', 'dispatch-withheld']]);
  for (const status of ['pending', 'unavailable', 'included']) {
    const source = { ...w.native.source, chainReader: () => ({
      observePassiveTransfer: hash => hash === other.hash && status !== 'included' ? { status } : reader.observePassiveTransfer(hash),
    }) };
    await assert.rejects(selectIssued(source, w.operation(p), coordsOf(w, p), w.history(p)), error => {
      assert.match(error.message, status === 'included' ? /more than one transfer/ : /need confirmation/);
      return waitsForPayment(own, other)(error);
    });
  }
  assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
});

test('a withheld signature leaves the one included payment available to report and recheck', async t => {
  for (const report of [true, false]) {
    const { w, p, own, other } = await paymentRecords(t, {});
    const key = intentOf(other), row = await w.durable.get(key), read = w.readNode;
    row.stage = 'failed';
    await w.durable.put(key, row);
    w.native.block.content.ordered_transactions = [own.hash];
    w.readNode = (message, data) => message === 'getTransactionStatus' && data.hash === other.hash
      ? Response.json({ result: 200, response: { state: 'unknown' }, extra: null }) : read(message, data);
    await assert.rejects(w.recheck(p), waitsForPayment(own, other));
    row.failure = { withheld: true };
    await w.recordPasses(other.tx, [...SENDING, ['p2', 'dispatch-withheld']]);
    await w.durable.put(key, row);
    const answer = await (report ? w.reportPortal(p, own.hash) : w.recheck(p));
    assert.deepEqual([answer.verification.outcome, w.operation(p).status, coordsOf(w, p).reportedTxHash, w.sends()],
      ['verified', 'settled_verified', own.hash, 0]);
    assert.deepEqual(await w.durable.get(key), row);
  }
});

test('a recheck selects the included transaction for the full saved payment and verifies only its hash', async t => {
  const { w, p, own } = await paymentRecords(t);
  const answer = await w.recheck(p);
  assert.equal(answer.verification.outcome, 'verified');
  assert.equal(w.operation(p).status, 'settled_verified');
  assert.deepEqual(reportsOf(w, p), [{ txHash: own.hash, source: RECOVERED }]);
  assert.equal(w.sends(), 0);
});

test('the buyer sees the matching hash when the wallet reports a different transaction', async t => {
  const { w, p, other, own } = await paymentRecords(t);
  await assert.rejects(w.reportPortal(p, other.hash), error => {
    assert.ok(error.message.includes(`matching transaction ${own.hash}`));
    return waitsForPayment(own)(error);
  });
  assert.equal(coordsOf(w, p).verifiedAt, null);
  const answer = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: own.hash });
  assert.equal(answer.verification.outcome, 'verified');
  assert.equal(coordsOf(w, p).reportedTxHash, own.hash);
  assert.equal(w.sends(), 0);
});

test('a reported hash waits while two complete records fit the payment', async t => {
  const { w, p, other, own } = await paymentRecords(t, {});
  await assert.rejects(w.reportPortal(p, own.hash), waitsForPayment(own, other));
  await assert.rejects(w.recheck(p), waitsForPayment(own, other));
  assert.deepEqual([w.operation(p).status, coordsOf(w, p).verifiedAt, w.sends()], ['broadcast_reported', null, 0]);
  await walletBlocked(w);
});

test('the signed reference and an inclusion block within the payment time are required for attribution', async t => {
  const { w, p, other, own, transactions } = await paymentRecords(t);
  const body = transactions.get(own.hash);
  for (const [reference, time] of [[5, NOW], [6, NOW - 3_600_000], [6, NOW + 1_800_001]]) {
    body.attrs.reference_block = reference;
    w.native.block.content.timestamp = time;
    await assert.rejects(w.recheck(p), waitsForPayment(own, other));
    assert.deepEqual([w.operation(p).status, reportsOf(w, p), w.sends()], ['payment_handoff', [], 0]);
  }
});

test('every retained candidate needs its own hash, payer, recipient, amount and network', async t => {
  const { w, p, own, other } = await paymentRecords(t);
  const key = intentOf(other), retained = await w.durable.get(key);
  for (const change of [
    row => { row.signedTransaction.hash = own.hash; },
    row => { row.signedTransaction.content.from_ed25519_address = OTHER_ADDRESS; },
    row => { row.signedTransaction.content.to = OTHER_ADDRESS; },
    row => { row.signedTransaction.content.amount = '2'; },
    row => { row.networkBinding.chainIdentity = OTHER_HASH; },
  ]) {
    const row = structuredClone(retained);
    change(row);
    await w.durable.put(key, row);
    await assert.rejects(w.recheck(p), waitsForPayment(own, other));
    assert.deepEqual([reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], [[], null, 0]);
  }
});

async function readOnlyHandoff(w, p) {
  const again = await w.service.prepareHandoff({ operationId: p.operationId, token: p.token });
  assert.deepEqual([again.refused, again.payload], ['native_payment_already_issued', null]);
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key), code('native_payment_already_issued'));
  assert.deepEqual([w.operation(p).status, reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], ['payment_handoff', [], null, 0]);
}

test('a payment waiting for one match stays read-only across a restart', async t => {
  const { w, p, own, other, transactions } = await paymentRecords(t, {});
  const entries = await w.durable.entries();
  await assert.rejects(w.recheck(p), waitsForPayment(own, other));
  await readOnlyHandoff(w, p);
  await w.restart();
  w.native.block.content.ordered_transactions = [...transactions.keys()];
  w.failEntries();
  await assert.rejects(w.recheck(p), code('payment_recovery_uncertain'));
  await assert.rejects(w.recheck(p), waitsForPayment(own, other));
  await readOnlyHandoff(w, p);
  assert.deepEqual(await w.durable.entries(), entries);
  await walletBlocked(w);
});

test('two processes reading the same unresolved payment keep its one handoff', async t => {
  const { w, p, own, other } = await paymentRecords(t, {});
  const hold = w.holdEntries(), before = await w.durable.entries();
  const reading = assert.rejects(w.recheck(p), waitsForPayment(own, other));
  try {
    await hold.reached;
    const script = fileURLToPath(new URL('./fixtures/retained-payment-reader.mjs', import.meta.url));
    const input = { directory: w.directory, address: w.wallet.address, operationId: p.operationId, hashes: [own.hash, other.hash] };
    const child = spawnSync(process.execPath, [...process.execArgv, script, JSON.stringify(input)], {
      env: { ...process.env, NODE_TEST_CONTEXT: '' }, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    hold.release();
    await reading;
  }
  await readOnlyHandoff(w, p);
  assert.deepEqual(await w.durable.entries(), before);
  assert.equal(w.history(p).filter(event => event.type === 'payment_handoff').length, 1);
  await walletBlocked(w);
});
