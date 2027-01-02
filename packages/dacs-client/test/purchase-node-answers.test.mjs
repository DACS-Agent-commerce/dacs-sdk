import { withTransaction } from '../src/dacs/transfer-record.mjs';
// What a purchase does with a node answer that names no owner, or that does not agree with itself about the block: nothing is
// paid, no transaction number is recorded as used, and the reported hash stays until a complete answer. The purchase service, its
// stores, approval, handoff and wallet journal are the real ones; the node, the seller, the listing and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent } = await import('./helpers/retained-native-lane-world.mjs');
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');

const [A, B] = ['a1', 'b2'].map((byte) => byte.repeat(32));
const OTHER = `0x${'d4'.repeat(32)}`, OTHER_CHAIN = 'e5'.repeat(32), BLOCK = 7;
const conflict = (error) => error?.code === 'hash_conflict';
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
const saved = (w, p) => w.coordinates.get(p.operationId);
const usedNumbers = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash);

async function handedOff(t, options) {
  const w = await retainedLaneWorld(t, standIns, options);
  return { w, p: await w.issue('TEST-payment') };
}

// The answer for `hash` as the purchase's payment, with members replaced; one that is undefined is left out, as in JSON.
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
  // The chain reader answers `failed` only with a failed body, so a failed answer beside a confirmed body carries none.
  const bound = seen.status !== 'failed' || answer.body.status === 'failed';
  w.node.answer(hash, { observation: bound ? withTransaction(seen, answer.body) : seen, body: answer.body });
}
const NOT_A_TRANSFER = { status: 'invalid', reason: 'TEST not a transfer' };

// Nothing is paid or used, and `hash` is still the purchase's reported one.
function assertOpen(w, p, hash, status) {
  assert.equal(w.operation(p).status, status);
  assert.deepEqual([saved(w, p).reportedTxHash, saved(w, p).verifiedAt, saved(w, p).observation.slotConsumed], [hash, null, false]);
  assert.deepEqual(usedNumbers(w), []);
}
async function assertSettles(w, p, hash) {
  answers(w, p, hash);
  const { operation, verification } = await verify(w, p, hash);
  assert.deepEqual([operation.status, verification.outcome, saved(w, p).reportedTxHash], ['settled_verified', 'verified', hash]);
}

for (const [named, blockNumber] of [['no block number', undefined], ['a null block number', null], ['another block number', 9]]) {
  for (const [label, observation, outcome, status] of [
    ['an included transfer', {}, 'invalid_observation', 'broadcast_reported'],
    ['no transfer', NOT_A_TRANSFER, 'invalid_observation', 'broadcast_reported'],
    ['a failed one', { status: 'failed', reason: 'TEST failed' }, 'failed_unconfirmed', 'payment_uncertain'],
  ]) {
    test(`a confirmed body with ${named}, observed as ${label}, uses no number and keeps the hash; another hash then settles`, async (t) => {
      const { w, p } = await handedOff(t);
      answers(w, p, A, { observation, body: { blockNumber } });
      assert.equal((await verify(w, p, A)).verification.outcome, outcome);
      assertOpen(w, p, A, status);
      await assertSettles(w, p, B);
    });
  }
}

test('a confirmed body whose observation names no block uses no number', async (t) => {
  const { w, p } = await handedOff(t);
  answers(w, p, A, { observation: { ...NOT_A_TRANSFER, blockNumber: undefined } });
  assert.equal((await verify(w, p, A)).verification.outcome, 'invalid_observation');
  assertOpen(w, p, A, 'broadcast_reported');
});

test('a body in another block that also names another payer keeps the reported hash', async (t) => {
  const { w, p } = await handedOff(t);
  answers(w, p, A, { body: { blockNumber: 9 }, content: { from_ed25519_address: OTHER } });
  assert.equal((await verify(w, p, A)).verification.outcome, 'invalid_observation');
  assertOpen(w, p, A, 'broadcast_reported');
});

for (const [label, owner] of [['no owner', undefined], ['a null owner', null], ['an empty owner', '']]) {
  for (const reader of ['the chain reader and the service', 'the service alone']) {
    test(`a body with ${label}, read by ${reader}, leaves the payment open; the complete body then settles`, async (t) => {
      const { w, p } = await handedOff(t);
      const payment = w.signedTransfer(p);
      if (reader === 'the service alone') answers(w, p, payment.hash, { content: { from_ed25519_address: owner } });
      else {
        w.node.set(p, payment);
        w.native.transaction.content.from_ed25519_address = owner;
        if (owner === undefined) delete w.native.transaction.content.from_ed25519_address;
      }
      const { verification } = await verify(w, p, payment.hash);
      assert.deepEqual([verification.outcome, verification.rejectedReason], reader === 'the service alone'
        ? ['transaction_unconfirmed', 'canonical transaction payer is missing or unreadable'] : ['chain_unavailable', undefined]);
      assertOpen(w, p, payment.hash, 'broadcast_reported');
      await assertSettles(w, p, payment.hash);
    });
  }
}

for (const [signer, content] of [['the wallet', {}], ['another key of the account', { from: OTHER }]]) {
  test(`a payment signed by ${signer} settles through the chain reader`, async (t) => {
    const { w, p } = await handedOff(t);
    const payment = w.signedTransfer(p, content);
    w.node.set(p, payment);
    const { operation, verification } = await verify(w, p, payment.hash);
    assert.deepEqual([operation.status, verification.outcome, verification.slotBlockNumber], ['settled_verified', 'verified', BLOCK]);
    assert.deepEqual(usedNumbers(w), signer === 'the wallet' ? [payment.hash] : []);
  });
}

// A purchase row whose used number is stored without the block it was read in.
function storedWithoutBlock(w, p) {
  const { from, network, expectedNonce } = saved(w, p);
  assert.ok(w.coordinates.reportHash(p.operationId, A));
  w.coordinates.recordObservation(p.operationId, { txHash: A, slotConsumed: true, observation: { status: 'invalid', reason: 'transaction and status block numbers do not match' } }, false);
  w.coordinates.recordWalletNonceConsumption({ from, network, nonce: expectedNonce, txHash: A, operationId: p.operationId });
  w.ops.transition(p.operationId, 'payment_handoff', 'payment_uncertain', { data: {} });
}

for (const [when, prepare] of [
  ['', async () => {}],
  [' after a restart', async (w) => { await w.restart(); }],
  [' after a later read that found nothing', async (w, p) => { answers(w, p, A, { observation: { status: 'unavailable' } }); await verify(w, p); }],
]) {
  test(`a used number stored without its block gives way to a clean answer for another hash${when}`, async (t) => {
    const { w, p } = await handedOff(t, { fileBacked: true });
    storedWithoutBlock(w, p);
    await prepare(w, p);
    await assertSettles(w, p, B);
    assert.deepEqual(w.history(p).filter((event) => event.type === 'reported_hash_replaced').map((event) => event.data), [{ txHash: B, source: 'verify_deal' }]);
  });
}

for (const [label, answer] of [
  ['is pending', { observation: { status: 'pending' } }],
  ['is not a transfer', { observation: NOT_A_TRANSFER }],
  ['is in another block', { body: { blockNumber: 9 } }],
  ['is not confirmed', { body: { status: 'failed' } }],
  ['has another hash', { body: { hash: A } }],
  ['has another number', { content: { nonce: 40 } }],
  ['has no owner', { content: { from_ed25519_address: undefined } }],
  ['differs from the wallet\'s own record', { observation: { sourceDisposition: 'failed' } }],
  ['is on another chain', {}],
]) {
  test(`a used number stored without its block keeps its hash when the other one ${label}`, async (t) => {
    const { w, p } = await handedOff(t);
    storedWithoutBlock(w, p);
    answers(w, p, B, answer);
    if (label === 'is on another chain') w.observedIdentity = OTHER_CHAIN;
    const rows = w.rows();
    await assert.rejects(verify(w, p, B), conflict);
    assert.equal(w.rows(), rows);
  });
}

test('a used number stored with its block keeps its hash, also after a read that found nothing', async (t) => {
  const { w, p } = await handedOff(t);
  answers(w, p, A, { observation: NOT_A_TRANSFER });
  await verify(w, p, A);
  answers(w, p, B);
  for (const read of ['fresh', 'later']) {
    if (read === 'later') { answers(w, p, A, { observation: { status: 'unavailable' } }); await verify(w, p); }
    await assert.rejects(verify(w, p, B), conflict, read);
    assert.deepEqual([saved(w, p).reportedTxHash, saved(w, p).observation.slotConsumed, saved(w, p).observation.slotBlockNumber], [A, true, BLOCK], read);
  }
});

test('a settlement saved without its block stays paid after a restart, whatever the node answers now', async (t) => {
  const { w, p } = await handedOff(t, { fileBacked: true });
  await assertSettles(w, p, A);
  w.db.prepare("UPDATE write_coordinates SET observation = json_remove(observation, '$.slotBlockNumber')").run();
  await w.restart();
  answers(w, p, A, { body: { blockNumber: undefined }, content: { from_ed25519_address: undefined } });
  const rows = w.rows();
  assert.equal((await verify(w, p, A)).verification.outcome, 'verified');
  assert.equal(w.protocolStatus(p).payment.txHash, A);
  assert.equal(w.rows(), rows);
});

function otherTransferAtSlot(world, operation, blockNumber) {
  const { from, expectedNonce } = world.coordinates.get(operation.id);
  Object.assign(world.chain, { getAddressNonce: async () => expectedNonce, findTransferAtNonce: async () => ({ status: 'found', hash: B }),
    observeTransfer: async () => ({ status: 'included', txHash: B, payer: from, payee: OTHER, amountOs: '5', blockNumber: BLOCK }),
    getTransaction: async () => ({ hash: B, status: 'confirmed', ...(blockNumber === undefined ? {} : { blockNumber }), content: { from, from_ed25519_address: from, nonce: expectedNonce } }) });
}

for (const missing of ['profile', 'nativePayment']) {
  test(`A negotiated handoff with incomplete terms stays held at a used slot without ${missing}`, async t => {
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const world = await compositionWorld(t, { nonceSlotProof: 'account' });
    const { operation } = world.seed({ status: 'payment_handoff', key: 'TEST-range', handoff: true,
      protocolTerms: { ...world.nativeTerms, substrate: 'source-pinned-native-rfq' },
      state: { protocol: { listing: { pricing: { kind: 'negotiable' } } } } });
    world.db.prepare('UPDATE operations SET terms = json_remove(terms, ?) WHERE id = ?').run(`$.protocol.${missing}`, operation.id);
    otherTransferAtSlot(world, operation, BLOCK);
    const before = world.rows();
    const result = await world.service.cancel({ accountId: operation.accountId, operationId: operation.id });
    assert.deepEqual([result.cancelled, result.operation.status], [false, 'payment_handoff']);
    assert.equal(world.rows(), before);
  });
}

// Another confirmed transaction at the reserved number ends no purchase, also where the network counts one number per account.
for (const [label, blockNumber] of [['the observed block', BLOCK], ['another block', 9], ['no block', undefined]]) {
  test(`cancel keeps a purchase whose number is held by a transaction with ${label} in its body`, async (t) => {
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const world = await compositionWorld(t, { nonceSlotProof: 'account' }), { operation } = world.seed({ status: 'payment_handoff', key: 'TEST-cancel', handoff: true });
    otherTransferAtSlot(world, operation, blockNumber);
    const result = await world.service.cancel({ accountId: operation.accountId, operationId: operation.id });
    assert.deepEqual([result.cancelled, result.operation.status], [false, 'payment_uncertain']);
  });
}
