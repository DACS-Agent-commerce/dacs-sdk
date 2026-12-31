// A native payment that left the wallet before its process stopped: found again from the exact signed bytes the wallet's journal
// kept, and settled by a separate step that signs, sends and asks nothing. Through the real purchase service, protocol, stores,
// wallet journal and native transport. Keys, funds, the seller, the listing and the node are synthetic, and nothing leaves this
// process or the child processes it starts.
import { BOUND_PIN_VERSION, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';

import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { readbackService, savedTwoSidedHandoff } = await import('./helpers/saved-two-sided-handoff.mjs');
const { retainedLaneWorld, IDENTITY } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');

 // longer ago than any lease of this transport lasts
const OTHER_HASH = '8'.repeat(64), OTHER_ADDRESS = `0x${'6'.repeat(64)}`;

const CONFIRMING = [['p1', 'signed'], ['p1', 'confirm-started']];

const code = (expected) => (error) => error?.code === expected;

// ---- the world, the wallet's records and the node's answers ----

async function issued(t, options = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ...options });
  const p = savedTwoSidedHandoff(w, await w.issue('TEST-payment'));
  w.service = readbackService(w);
  return { w, p };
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

// Every purchase row and every journal entry.
const saved = async (w) => JSON.stringify([w.rows(), await w.durable.entries()]);

let purchases = 0;
const nextKey = () => `TEST-next-${purchases++}`;
const walletBlocked = (w, why) => assert.rejects(w.handOff(nextKey(), { createNonce: w.chainNonce }), code('unresolved_payment'), why);
const verifiedAnswer = (p, hash) => ({ status: 'verified', stage: 'payment', operationId: p.operationId, evidence: { txHash: hash, nonce: p.expectedNonce, chainIdentity: IDENTITY } });
const unavailableAnswer = (p) => ({ status: 'unavailable', stage: 'payment', operationId: p.operationId });
// The passive read says `verified` with this hash and saves nothing.

async function settlesNothing(w, p, why, answer = unavailableAnswer(p)) {
  const before = await saved(w), status = w.operation(p).status;
  assert.deepEqual(await passive(w, p), answer, why);
  const { operation, verification } = await settle(w, p);
  assert.deepEqual([operation.status, verification], [status, { outcome: 'chain_unavailable' }], why);
  assert.equal(await saved(w), before, `${why}: something was saved`);
}

// The next chain read after the save runs `act`.

// Seeds a hash as the recovery saves it, with its observation, and the purchase as settled unless `status` says otherwise.

// Both the portal and recheck use the source's passive reader to select a payment before settlement.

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
