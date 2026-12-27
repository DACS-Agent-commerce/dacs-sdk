// A native payment that left the wallet before its process stopped: found again from the exact signed bytes the wallet's journal
// kept, and settled by a separate step that signs, sends and asks nothing. Through the real purchase service, protocol, stores,
// wallet journal and native transport. Keys, funds, the seller, the listing and the node are synthetic, and nothing leaves this
// process or the child processes it starts.
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world.mjs');
const { createLocalPurchaseAccount, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');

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
// The passive read gives `answer`, settling answers chain_unavailable, and neither saves anything.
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

test('a repeated settling changes nothing', async (t) => {
  const { w, p, request } = await leftBeforeStop(t);
  const first = await settlesAs(w, p, request.hash), before = await saved(w);
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    assert.equal((await settlesAs(w, p, request.hash)).verifiedAt, first.verifiedAt);
    assert.equal(await saved(w), before);
  }
});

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

// ---- a stop or a failure inside the settling step ----

// The next read of the service's own chain, which is the first act after the save, runs `act` instead.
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
  ['the purchase is settled and its nonce work is not done', { arm: (w) => atSettlementRead(w, async (read) => {
    const observation = await read();
    w.failEntries(); // The next journal scan reconciles the saved settlement's nonce.
    return observation;
  }), status: 'settled_verified' }],
]) {
  test(`a settling that ends when ${stop} is finished by the next call`, async (t) => {
    const { w, p, request } = await leftBeforeStop(t);
    if (rows) await putRows(w, request, { stage: 'broadcast-started' });
    const reached = arm(w);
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
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      assert.deepEqual(reportsOf(w, p), [{ txHash: other.hash, source: RECOVERED }]);
    }
    includes(w, p, other);
    await settlesNothing(w, p, `hash saved by the recheck: ${recovered}`);
    await walletBlocked(w);
    if (!recovered) continue;
    // The recheck settles equal terms by itself; the passive read then says so.
    includes(w, p, other);
    assert.equal((await w.recheck(p)).verification.outcome, 'verified');
    assert.deepEqual(await passive(w, p), verifiedAnswer(p, other.hash));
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

test('an unused answer settles nothing and frees nothing', async (t) => {
  const { w, p, request } = await leftBeforeStop(t, { nonceSlotProof: 'account' });
  const other = signedTransaction(nativePaymentContent({ ...request.tx.content, to: OTHER_ADDRESS }), w.wallet.signHex);
  w.node.set(p, nodeTransactionAnswer(other));
  await settlesNothing(w, p, 'unused', { status: 'unused', stage: 'payment', operationId: p.operationId,
    evidence: { reservedNonce: p.expectedNonce, consumingTxHash: other.hash, chainIdentity: IDENTITY } });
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
