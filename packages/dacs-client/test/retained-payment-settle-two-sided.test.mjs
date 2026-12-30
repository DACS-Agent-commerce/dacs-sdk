// A native payment that left the wallet before its process stopped: found again from the exact signed bytes the wallet's journal
// kept, and settled by a separate step that signs, sends and asks nothing. Through the real purchase service, protocol, stores,
// wallet journal and native transport. Keys, funds, the seller, the listing and the node are synthetic, and nothing leaves this
// process or the child processes it starts.
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { nativePaymentContent, nodeInclusionAnswer, nodeTransactionAnswer, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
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

// Seeds a hash as the recovery saves it, with its observation, and the purchase as settled unless `status` says otherwise.
function seedRecovered(w, p, hash, { verified = true, status = 'settled_verified' } = {}) {
  assert.equal(w.coordinates.reportHash(p.operationId, hash), true);
  w.ops.transition(p.operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash: hash, source: RECOVERED } });
  assert.equal(w.coordinates.recordObservation(p.operationId, { txHash: hash }, verified), true);
  if (status !== 'broadcast_reported') w.ops.transition(p.operationId, 'broadcast_reported', status, { data: { txHash: hash } });
  assert.equal(Boolean(coordsOf(w, p).verifiedAt), verified);
}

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

async function readOnlyHandoff(w, p) {
  const again = await w.service.prepareHandoff({ operationId: p.operationId, token: p.token });
  assert.deepEqual([again.refused, again.payload], ['native_payment_already_issued', null]);
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key), code('native_payment_already_issued'));
  assert.deepEqual([w.operation(p).status, reportsOf(w, p), coordsOf(w, p).verifiedAt, w.sends()], ['payment_handoff', [], null, 0]);
}




for (const [why, laneRow] of [
  ['is from another pin version', (w, _p, request) => putRows(w, request, { laneOnly: true, pinVersion: 'TEST-earlier-pin' })],
  ['holds another native transfer', async (w, p, request) => {
    await w.recordPasses(request.tx, CONFIRMING);
    await putRows(w, await signPayment(w, p, { change: { nonce: p.expectedNonce + 1 } }), { laneOnly: true });
  }],
]) {
  test(`a lane row that ${why} stays intact and only a payment clear of that claim can settle`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await laneRow(w, p, request);
    includes(w, p, request);
    const row = await w.durable.get(laneOf(w));
    const { operation, verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: request.hash });
    const held = row.hash === request.hash;
    assert.deepEqual([operation.status, verification.outcome, verification.txHash], held
      ? ['broadcast_reported', 'transaction_unconfirmed', request.hash] : ['settled_verified', 'verified', request.hash]);
    if (held) await walletBlocked(w);
    assert.deepEqual(await w.durable.get(laneOf(w)), row);
    assert.equal(w.sends(), 0);
  });
}

test('a transfer with the exact saved signed payment bytes settles', async (t) => {
  const { w, p, request } = await leftBeforeStop(t);
  await putRows(w, request);
  includes(w, p, request);
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
  assert.deepEqual(await passive(w, p), verifiedAnswer(p, request.hash));
});

test('a competing transfer settles nothing and frees nothing', async (t) => {
  const { w, p, request } = await leftBeforeStop(t, { nonceSlotProof: 'account' }), { amountOs } = coordsOf(w, p);
  w.node.set(p, { hash: OTHER_HASH, content: { ...request.tx.content, to: OTHER_ADDRESS, data: ['native', { nativeOperation: 'send', args: [OTHER_ADDRESS, amountOs] }] } });
  await settlesNothing(w, p, 'competing transfer', unavailableAnswer(p));
  await walletBlocked(w);
});
