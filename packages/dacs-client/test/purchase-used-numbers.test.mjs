import { withTransaction } from '../src/dacs/transfer-record.mjs';
// When a confirmed transaction shows that a wallet transaction number (nonce) is used. A transaction of the wallet's own key uses
// it, also when its read is overtaken by another reported hash. Whoever used it, a purchase stays open for its own payment. The purchase service,
// its stores, approval, handoff and wallet journal are the real ones; the node, the seller, the listing and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createSqlitePurchaseStore, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');

const [A, B, C] = ['a1', 'b2', 'c3'].map((byte) => byte.repeat(32));
const OTHER_KEY = `0x${'d4'.repeat(32)}`, OTHER_CHAIN = 'e5'.repeat(32), BLOCK = 7;
const OLD_NONCE = 1, NUMBER = 2;
const verify = (w, p, txHash, service = w.service) => service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
const statusOf = (w, p) => w.operation(p).status;
const saved = (w, p) => w.coordinates.get(p.operationId);
const uses = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => [row.from_address, row.network, row.nonce, row.tx_hash, row.operation_id]);
const everythingElse = (w) => JSON.parse(w.rows()).filter(([name]) => name !== 'wallet_nonce_consumptions');

// The world with one approved purchase, whose own handoff has not run.
async function approvedPurchase(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  return { w, next: await w.seedCommitted('TEST-next', { status: 'approved', createNonce: OLD_NONCE }) };
}
// Another purchase of the wallet with `next`'s terms, whose payment was handed off at NUMBER.
function handedOff(w, next, key, { chainIdentity } = {}) {
  const like = w.operation(next), terms = structuredClone(like.terms), { network, seller: { payee }, price: { amountOs } } = terms;
  if (chainIdentity) terms.domain.chainIdentity = chainIdentity;
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'payment_handoff', terms, termsHash: 'f'.repeat(64), state: like.state, expiresAt: like.expiresAt });
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network, from: w.wallet.address, nonceFence: NUMBER - 1, expectedNonce: NUMBER, target: payee, amountOs, payload: {} });
  return { operationId: operation.id, token: w.ops.handoffTokenFor(operation.id) };
}
// The node's answer for `hash` as `p`'s confirmed payment, with members replaced; one that is undefined is left out, as in JSON.
function answers(w, p, hash, { observation, body, content } = {}) {
  const coords = saved(w, p);
  const answer = JSON.parse(JSON.stringify({
    observation: { status: 'included', txHash: hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: BLOCK, ...observation },
    body: { hash, status: 'confirmed', blockNumber: BLOCK, content: { ...transferContent(coords), ...content }, ...body },
  }));
  const seen = answer.observation;
  if (seen.status === 'included') {
    seen.execution = 'executed';
    seen.nonce = answer.body.content?.nonce ?? coords.expectedNonce;
  }
  w.node.answer(hash, { observation: withTransaction(seen, answer.body), body: answer.body });
}

// `second` is given the hash of the transaction, signed by `from`, that already paid `first`.
async function givenAPaidHash(t, from) {
  const { w, next } = await approvedPurchase(t), first = handedOff(w, next, 'TEST-first');
  answers(w, first, A, { content: from ? { from } : {} });
  assert.equal((await verify(w, first, A)).verification.outcome, 'verified');
  return { w, first, second: handedOff(w, next, 'TEST-second') };
}

for (const cancelled of [false, true]) {
  test(`a ${cancelled ? 'cancelled' : 'handed-off'} purchase given another key's transaction that paid another purchase stays as it was, and its own payment settles after a restart`, async (t) => {
    const { w, second } = await givenAPaidHash(t, OTHER_KEY), open = cancelled ? 'cancelled' : 'payment_uncertain';
    if (cancelled) w.ops.transition(second.operationId, 'payment_handoff', 'cancelled', { data: {} });
    const { verification } = await verify(w, second, A);
    assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', ['transaction already settled another purchase']]);
    assert.deepEqual([statusOf(w, second), saved(w, second).reportedTxHash, uses(w)], [open, null, []]);
    await w.restart();
    answers(w, second, B);
    assert.equal((await verify(w, second, B)).verification.outcome, 'verified');
    assert.deepEqual([statusOf(w, second), uses(w).map((use) => use[3])], ['settled_verified', [B]]);
  });
}

// The purchase `second` still waits for its own payment, which settles it once.
async function assertStillPayable(w, second, verification, service) {
  assert.deepEqual([verification.outcome, verification.supersededBy, statusOf(w, second), saved(w, second).reportedTxHash], ['mismatch_unproven', undefined, 'payment_uncertain', null]);
  answers(w, second, B);
  assert.equal((await verify(w, second, B, service)).verification.outcome, 'verified');
  assert.deepEqual([statusOf(w, second), saved(w, second).reportedTxHash, w.sends()], ['settled_verified', B, 0]);
}

test('a purchase given the wallet\'s own transaction that paid another purchase stays open, and its own payment settles it', async (t) => {
  const { w, second } = await givenAPaidHash(t);
  await assertStillPayable(w, second, (await verify(w, second, A)).verification);
});

test('a payment that settles its purchase leaves another purchase at the same number open, and that one\'s own payment settles it', async (t) => {
  const { w, next } = await approvedPurchase(t), first = handedOff(w, next, 'TEST-first'), second = handedOff(w, next, 'TEST-second');
  w.ops.transition(first.operationId, 'payment_handoff', 'cancelled', { data: {} });
  answers(w, first, A);
  assert.equal((await verify(w, first, A)).verification.outcome, 'verified');
  assert.deepEqual([statusOf(w, first), statusOf(w, second), saved(w, second).observation], ['settled_verified', 'payment_handoff', null]);
  await assertStillPayable(w, second, (await verify(w, second, A)).verification);
});

test('where the network counts one number per account, a purchase given another key\'s transaction that paid another purchase stays open too', async (t) => {
  const { w, second } = await givenAPaidHash(t, OTHER_KEY);
  const service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol: w.compose({ withStop: false }).protocol, verifier: w.verifier,
    store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, now: () => NOW, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, config: { nonceSlotProof: 'account' } });
  await assertStillPayable(w, second, (await verify(w, second, A, service)).verification, service);
});

// Reads A for `p`; while the node answers, `during` runs. Resolves the read's answer and the tables from just before it came back.
async function overtaken(w, p, during) {
  const observe = w.chain.observePurchaseTransfer;
  let asked, release;
  const reading = new Promise((resolve) => { asked = resolve; }), gate = new Promise((resolve) => { release = resolve; });
  w.chain.observePurchaseTransfer = async (hash) => { if (hash === A) { asked(); await gate; } return observe(hash); };
  const read = verify(w, p, A);
  await reading;
  try { await during(); } finally { w.chain.observePurchaseTransfer = observe; }
  const before = { uses: uses(w), rest: everythingElse(w) };
  release();
  return { ...await read, before };
}
// The usual case: an earlier, cancelled purchase whose A is replaced by the pending B while A is read.
async function cancelledEarlier(t, answer) {
  const { w, next } = await approvedPurchase(t), earlier = handedOff(w, next, 'TEST-earlier');
  w.ops.transition(earlier.operationId, 'payment_handoff', 'cancelled', { data: {} });
  answers(w, earlier, A, answer);
  answers(w, earlier, B, { observation: { status: 'pending' } });
  return { w, next, earlier, replaced: () => verify(w, earlier, B) };
}

for (const [label, answer, overtake] of [
  ['another reported hash', {}, 'replaced'],
  ['a detached hash', {}, 'detached'],
  ['another reported hash, for a transaction that is no transfer', { observation: { status: 'invalid', reason: 'TEST not a transfer' } }, 'replaced'],
]) {
  test(`a read of the wallet's confirmed transaction overtaken by ${label} records the used number and nothing else`, async (t) => {
    const { w, earlier, replaced } = await cancelledEarlier(t, answer);
    const { verification, before } = await overtaken(w, earlier, overtake === 'replaced' ? replaced : async () => w.coordinates.clearRejectedPointer(earlier.operationId, A));
    assert.deepEqual(verification, { outcome: 'stale_readback', txHash: A, retainedTxHash: overtake === 'replaced' ? B : null });
    assert.deepEqual(before.uses, []);
    assert.deepEqual(uses(w), [[w.wallet.address, 'testnet', NUMBER, A, earlier.operationId]]);
    assert.deepEqual(everythingElse(w), before.rest);
  });
}

for (const restart of [false, true]) {
  test(`the next handoff, at an older nonce answer, is refused after an overtaken read recorded the number${restart ? ' and a restart' : ''}`, async (t) => {
    const { w, next, earlier, replaced } = await cancelledEarlier(t);
    await overtaken(w, earlier, replaced);
    if (restart) await w.restart();
    w.chainNonce = OLD_NONCE;
    await assert.rejects(w.service.prepareHandoff({ operationId: next.operationId, token: next.token }), (error) => error?.code === 'nonce_readback_unavailable');
    assert.deepEqual([statusOf(w, next), saved(w, next), w.sends()], ['approved', null, 0]);
  });
}

for (const [label, answer] of [
  ['is signed by another key', { content: { from: OTHER_KEY } }],
  ['names no owner', { content: { from_ed25519_address: undefined } }],
  ['has another owner', { content: { from_ed25519_address: OTHER_KEY } }],
  ['has another number', { content: { nonce: NUMBER + 1 } }],
  ['has another hash', { body: { hash: C } }],
  ['failed', { body: { status: 'failed' } }],
  ['is in another block', { body: { blockNumber: BLOCK + 1 } }],
  ['names no block', { body: { blockNumber: undefined } }],
  ['differs from the wallet\'s own record', { observation: { sourceDisposition: 'failed' } }],
  ['is still pending', { observation: { status: 'pending' } }],
]) {
  test(`an overtaken read of a transaction that ${label} records nothing`, async (t) => {
    const { w, earlier, replaced } = await cancelledEarlier(t, answer);
    const { verification, before } = await overtaken(w, earlier, replaced);
    assert.equal(verification.outcome, 'stale_readback');
    assert.deepEqual([uses(w), everythingElse(w)], [[], before.rest]);
  });
}

for (const [label, options, kept] of [['this network', {}, true], ['another chain', { chainIdentity: OTHER_CHAIN }, false]]) {
  test(`an overtaken read with another transaction recorded for the number on ${label} ${kept ? 'changes nothing' : 'still records its own'}`, async (t) => {
    const { w, next, earlier, replaced } = await cancelledEarlier(t), owner = handedOff(w, next, 'TEST-owner', options);
    w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: NUMBER, txHash: C, operationId: owner.operationId });
    const { verification, before } = await overtaken(w, earlier, replaced);
    assert.equal(verification.outcome, 'stale_readback');
    assert.deepEqual(uses(w).map((use) => use[3]).sort(), kept ? [C] : [A, C]);
    assert.deepEqual(everythingElse(w), before.rest);
  });
}
