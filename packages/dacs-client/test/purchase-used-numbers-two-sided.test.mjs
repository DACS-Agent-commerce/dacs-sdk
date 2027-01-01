import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { restartLater } from './helpers/used-number-start.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';
import { ordersForReview } from './helpers/order-review.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
// When a confirmed transaction shows that a wallet transaction number (nonce) is used. A transaction of the wallet's own key uses
// it, also when its read is overtaken by another reported hash. Whoever used it, a purchase stays open for its own payment. The purchase service,
// its stores, approval, handoff and wallet journal are the real ones; the node, the seller, the listing and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { issuedTransfer, intentFor, laneFor } = await import('./helpers/unpaid-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');
const { purchaseCommitment, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createSqlitePurchaseStore, PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const { unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs');
const { timedLane } = await import('./helpers/two-sided-order.mjs');

const [A, B] = ['a1', 'b2', 'c3'].map((byte) => byte.repeat(32));
const OTHER_KEY = `0x${'d4'.repeat(32)}`, BLOCK = 7;
const OLD_NONCE = 1, NUMBER = 2;
const verify = (w, p, txHash, service = w.service) => service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, token: p.token, ...(txHash ? { txHash } : {}) });
// The blocks of these tests come before the network's rule for signed results, so a two-sided payment needs no proof of its result.
const beforeResultRule = { finalResultFrom: 'not-active' };
const withResultRule = w => { w.service = w.serviceWith(w.protocol, { purchaseChecks: beforeResultRule }); };
const statusOf = (w, p) => w.operation(p).status;
const saved = (w, p) => w.coordinates.get(p.operationId);
const uses = (w) => JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => [row.from_address, row.network, row.nonce, row.tx_hash, row.operation_id]);
const everythingElse = (w) => JSON.parse(w.rows()).filter(([name]) => name !== 'wallet_nonce_consumptions');

// The world with one approved purchase, whose own handoff has not run.
// With `ownCreate`, the wallet's last Agreement CREATE before the handed-off payment is that payment's own, as in a real purchase:
// the wallet's store names a signed payment's order by it. `create` is the order that holds it.
async function approvedPurchase(t, { revision, nonceSlotProof, ownCreate = false } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, nonceSlotProof });
  const create = ownCreate ? await w.seedCommitted('TEST-own-create', { createNonce: OLD_NONCE }) : null;
  if (create) w.ops.transition(create.operationId, 'awaiting_approval', 'cancelled', { data: {} });
  const next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: OLD_NONCE });
  // This scripted chain needs the full profile. Save it before copying terms to the other handoffs.
  const terms = structuredClone(w.operation(next).terms);
  terms.protocol.wireProfile = { ...terms.protocol.wireProfile, revision: revision ?? w.binding.profile.revision, modules: TESTNET_PROFILE_TP1.tuple };
  const hash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), hash, next.operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(hash, next.operationId);
  return { w, next, create };
}
// Another purchase of the wallet with `next`'s terms, whose payment was handed off at NUMBER. It has the Agreement of `create`, or else `next`'s.
function handedOff(w, next, key, { chainIdentity, timestamp = NOW, twoSided, issued = twoSided, create = null } = {}) {
  const like = { ...w.operation(next), state: w.operation(create ?? next).state }, terms = structuredClone(like.terms), { network, seller: { payee }, price: { amountOs } } = terms;
  const jobId = generateCanonicalJobId(), from = w.wallet.address;
  terms.protocol.jobId = jobId;
  if (twoSided) terms.protocol.partyCheck = 'two-sided';
  if (chainIdentity) terms.domain.chainIdentity = terms.protocol.wireProfile.chainIdentity = chainIdentity;
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'approved', jobId, terms, termsHash: contentHash(terms), state: like.state, expiresAt: like.expiresAt });
  savePaymentApproval(w.db, operation, NOW);
  const payload = buildNativeTransferPayload({ from, to: payee, amountOs, nonce: NUMBER, timestamp, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network, from, nonceFence: OLD_NONCE, expectedNonce: NUMBER, target: payee, amountOs, payload });
  const handoff = w.ops.transition(operation.id, 'approved', 'payment_handoff', {
    state: { protocol: { ...like.state.protocol, paymentRequest: HANDED_TO_WALLET } },
    data: { nonceFence: OLD_NONCE, expectedNonce: NUMBER, payloadHash, recheck: like.state.preparedVerification.evidence.chainMode,
      commitment: purchaseCommitment(operation), sellerCommitmentWitness: sellerCommitmentWitness(like.state.protocol.commitment) },
  });
  if (issued) {
    const { protocol } = handoff.state, receipt = protocol.agreement.anchorReceipt;
    w.ops.transition(operation.id, 'payment_handoff', 'payment_handoff', {
      state: { protocol: { ...protocol, nativePaymentLaneIssued: true } }, event: 'protocol_native_wallet_guard_issued',
      data: { createHash: receipt.transactionRef.value, createNonce: Number(receipt.nonce) },
    });
  }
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

// The purchase `second` still waits for its own payment, which settles it once.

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
async function cancelledEarlier(t, answer, { sign = false, revision, twoSided } = {}) {
  const { w, next, create } = await approvedPurchase(t, { revision, ownCreate: sign }), earlier = handedOff(w, next, 'TEST-earlier', { issued: sign, twoSided, create });
  const tx = sign ? await recordPayment(w, earlier) : null, replacement = tx?.hash ?? B;
  w.ops.transition(earlier.operationId, 'payment_handoff', 'cancelled', { data: {} });
  answers(w, earlier, A, answer);
  answers(w, earlier, replacement, { observation: { status: 'pending' }, body: tx });
  return { w, next, earlier, replacement, replaced: () => verify(w, earlier, replacement) };
}

// Journal the same signed bytes in the intent and lane. No wallet request or broadcast.
async function recordPayment(w, purchase) {
  const tx = w.signedTransfer(purchase, { reference_block: BLOCK - 1 });
  // A journal entry retains the pre-inclusion fields. Only the node reports a confirmed block.
  const row = issuedTransfer('broadcast-accepted', { ...tx, status: '', blockNumber: null }, await w.native.source.observeBinding());
  await w.durable.put(laneFor(row), row);
  await w.durable.put(intentFor(row), row);
  return tx;
}

async function confirmPayment(w, purchase) {
  const tx = await recordPayment(w, purchase);
  w.node.set(purchase, tx);
  answers(w, purchase, tx.hash, { observation: { sourceDisposition: 'included', includedAt: NOW }, body: tx });
  return tx.hash;
}

// These orders require the signed handoff. The ordinary TP-1 cases above accept another signing key.
async function givenSignedHandoff(t, from, { timestamp, nonceSlotProof } = {}) {
  const { w, next } = await approvedPurchase(t, { nonceSlotProof });
  withResultRule(w);
  const first = handedOff(w, next, 'TEST-first', { twoSided: true });
  let hash;
  if (from) {
    const tx = w.signedTransfer(first, { from });
    hash = tx.hash;
    answers(w, first, hash, { body: tx });
  } else hash = await confirmPayment(w, first);
  const result = await verify(w, first, hash);
  assert.equal(result.verification.outcome, from ? 'mismatch_unproven' : 'verified');
  return { w, first, hash, second: handedOff(w, next, 'TEST-second', { timestamp, twoSided: true }) };
}

for (const cancelled of [false, true]) {
  test(`a ${cancelled ? 'cancelled' : 'handed-off'} purchase given another key's transaction stays held without saved bytes`, async (t) => {
    const { w, first, second } = await givenSignedHandoff(t, OTHER_KEY);
    assert.deepEqual([statusOf(w, first), saved(w, first).reportedTxHash, uses(w)], ['payment_uncertain', null, []]);
    assert.equal(statusOf(w, second), 'payment_handoff');
  });
  test(`a ${cancelled ? 'cancelled' : 'handed-off'} purchase given the exact saved bytes of another purchase stays held after a restart, also for its own payment at the same number`, async (t) => {
    const { w, first, hash, second } = await givenSignedHandoff(t, undefined, { timestamp: NOW + 1 }), open = cancelled ? 'cancelled' : 'payment_uncertain';
    if (cancelled) w.ops.transition(second.operationId, 'payment_handoff', 'cancelled', { data: {} });
    const { verification } = await verify(w, second, hash);
    assert.deepEqual([verification.outcome, verification.mismatches], ['mismatch_unproven', ['transaction already settled another purchase']]);
    assert.deepEqual([statusOf(w, second), saved(w, second).reportedTxHash, uses(w).map((use) => [use[3], use[4]])], [open, null, [[hash, first.operationId], [hash, second.operationId]]]);
    await w.restart();
    withResultRule(w);
    // Both purchases saved the same transfer at the same number, so either could own a signed payment: neither settles by it (Phase 0 rule).
    const own = await confirmPayment(w, second);
    await assert.rejects(verify(w, second, own), { code: 'payment_recovery_uncertain', message: /the retained handoff needs confirmation/ });
    // The report itself is saved; the payment is not.
    assert.deepEqual([statusOf(w, second), saved(w, second).verifiedAt, w.sends()], [cancelled ? 'cancelled' : 'broadcast_reported', null, 0]);
    assert.deepEqual(uses(w).map((use) => [use[3], use[4]]), [[hash, first.operationId], [hash, second.operationId]]);
  });
}

test('a purchase given the wallet\'s own transaction that paid another purchase stays open', async (t) => {
  const { w, first, second, hash } = await givenSignedHandoff(t);
  const { verification } = await verify(w, second, hash);
  assert.deepEqual([verification.outcome, verification.supersededBy, statusOf(w, second)], ['mismatch_unproven', undefined, 'payment_uncertain']);
  assert.deepEqual([statusOf(w, first), saved(w, second).reportedTxHash], ['settled_verified', null]);
});

test('another key\'s payment leaves the first purchase held with the account setting', async (t) => {
  const { w, first } = await givenSignedHandoff(t, OTHER_KEY, { nonceSlotProof: 'account' });
  assert.deepEqual([statusOf(w, first), saved(w, first).reportedTxHash, uses(w)], ['payment_uncertain', null, []]);
});

test('the exact saved payment of another purchase leaves this one open with the account setting', async (t) => {
  const { w, first, second, hash } = await givenSignedHandoff(t);
  const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, protocol: w.compose({ withStop: false }).protocol, verifier: w.verifier,
    store: createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'approve-purchase' }, now: () => NOW, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, config: { nonceSlotProof: 'account' }, purchaseChecks: beforeResultRule });
  const { verification } = await verify(w, second, hash, service);
  assert.deepEqual([verification.outcome, verification.supersededBy, statusOf(w, second)], ['mismatch_unproven', undefined, 'payment_uncertain']);
  assert.deepEqual([statusOf(w, first), saved(w, second).reportedTxHash], ['settled_verified', null]);
});

// Review the open orders through the service. This does not resolve any payment or change its nonce.
const acknowledge = (w, next, ...orders) => w.service.acknowledgePaidOrders({
  operationId: next.operationId, token: next.token, operationIds: orders.map(p => p.operationId),
}, ordersForReview(w, next.operationId));

// An ordinary order's next handoff follows Phase 0: the reviewed orders and the recorded numbers decide. A two-sided order also needs this
// proof that no signed payment of the wallet is open, read here for the same journal and stores.
const provenUnpaid = (w, p) => unpaidProofOf(w.protocol)(w.operation(p));
async function nextNumberHandedOut(w, next, earlier) {
  const { payload } = await w.service.prepareHandoff({ operationId: next.operationId, token: next.token });
  assert.equal(payload.content.nonce, NUMBER + 1);
  assert.deepEqual([statusOf(w, earlier), saved(w, earlier).verifiedAt, w.sends()], ['cancelled', null, 0]);
}

for (const restart of [false, true]) {
  test(`the next handoff, at an older nonce answer, is refused after a detached overtaken read recorded the number${restart ? ' and a restart' : ''}`, async (t) => {
    const { w, next, earlier } = await cancelledEarlier(t, undefined, { sign: false, revision: restart ? 'TP-2' : undefined });
    // Only the purchase's own saved signed payment can replace its pointer, so the overtaken course is a detached pointer.
    await overtaken(w, earlier, async () => w.coordinates.clearRejectedPointer(earlier.operationId, A));
    if (restart) await restartLater(w);
    w.chainNonce = OLD_NONCE;
    await assert.rejects(w.service.prepareHandoff({ operationId: next.operationId, token: next.token }), (error) => error?.code === 'nonce_readback_unavailable');
    assert.deepEqual([statusOf(w, next), saved(w, next), w.sends()], ['approved', null, 0]);
    // Group (c): after the earlier number is proven used, a fresh higher nonce lets the next handoff through.
    await acknowledge(w, next, earlier);
    w.chainNonce = NUMBER;
    const retried = await w.service.prepareHandoff({ operationId: next.operationId, token: next.token });
    assert.equal(retried.payload.content.nonce, NUMBER + 1);
  });
}

test('a replacement hash that the wallet never signed is refused and changes nothing', async (t) => {
  const { w, earlier, replaced } = await cancelledEarlier(t, undefined, { sign: false, twoSided: true });
  await overtaken(w, earlier, async () => {
    const before = { uses: uses(w), rest: everythingElse(w), sends: w.sends(), status: statusOf(w, earlier), pointer: saved(w, earlier).reportedTxHash };
    await assert.rejects(replaced(), (error) => error?.code === 'hash_conflict');
    assert.deepEqual({ uses: uses(w), rest: everythingElse(w), sends: w.sends(), status: statusOf(w, earlier), pointer: saved(w, earlier).reportedTxHash }, before);
  });
});

test('reopening with a purchase of the old profile revision is refused and changes nothing', async (t) => {
  const { w, earlier } = await cancelledEarlier(t, undefined, { sign: false, revision: 'TP-1' });
  await overtaken(w, earlier, async () => w.coordinates.clearRejectedPointer(earlier.operationId, A));
  const before = w.rows(), dbFile = join(w.directory, 'purchases.sqlite');
  // Only a program with the two-sided check reads the saved purchases at its start; an ordinary one goes on with them as before.
  const unused = () => assert.fail('the start check asks nobody');
  w.twoSidedVet = createTwoSidedVet({ accountId: w.accountId, ownList: { read: unused }, registry: unused, credentials: { read: unused },
    requirementFor: unused, write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused },
    clock: () => ({ now: NOW, uncertainty: 0 }), currentProfile: { ...w.binding.profile, modules: TESTNET_PROFILE_TP1.tuple } });
  await assert.rejects(restartLater(w), (error) => error?.code === 'previous_purchase_open');
  const check = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const after = JSON.stringify(['operations', 'operation_events', 'write_coordinates', 'approvals', 'challenges', 'wallet_nonce_consumptions']
      .map((name) => [name, check.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
    assert.equal(after, before);
  } finally { check.close(); }
});

test('a higher node nonce alone, with no saved settlement or number use, gives an ordinary order the next number and proves nothing for a two-sided one', async (t) => {
  const { w, next, earlier } = await cancelledEarlier(t, undefined, { sign: true });
  await acknowledge(w, next, earlier);
  w.chainNonce = NUMBER;
  assert.equal(provenUnpaid(w, next), false);
  await nextNumberHandedOut(w, next, earlier);
});

test('another transaction recorded at the same number does not free a cancelled purchase\'s signed payment', async (t) => {
  const { w, next, earlier } = await cancelledEarlier(t, undefined, { sign: true });
  // A saved number use counts only for the transfer whose own hash it names.
  w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: NUMBER, txHash: A, operationId: earlier.operationId });
  await acknowledge(w, next, earlier);
  w.chainNonce = OLD_NONCE;
  await assert.rejects(w.service.prepareHandoff({ operationId: next.operationId, token: next.token }), (error) => error?.code === 'nonce_readback_unavailable');
  assert.deepEqual([statusOf(w, next), saved(w, next), w.sends()], ['approved', null, 0]);
  w.chainNonce = NUMBER;
  assert.equal(provenUnpaid(w, next), false);
  await nextNumberHandedOut(w, next, earlier);
});

test('a saved number use naming the cancelled purchase\'s own signed payment lets the next handoff proceed at a higher nonce', async (t) => {
  const { w, next, earlier, replacement } = await cancelledEarlier(t, undefined, { sign: true });
  w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: NUMBER, txHash: replacement, operationId: earlier.operationId });
  await acknowledge(w, next, earlier);
  w.chainNonce = NUMBER;
  assert.equal(provenUnpaid(w, next), true);
  await nextNumberHandedOut(w, next, earlier);
});

test('a saved number use whose operation terms name another network does not free the signed payment', async (t) => {
  const { w, next, earlier, replacement } = await cancelledEarlier(t, undefined, { sign: true });
  // A saved number use must also match the network in the operation's terms.
  const other = handedOff(w, next, 'TEST-other-network');
  w.ops.transition(other.operationId, 'payment_handoff', 'cancelled', { data: {} });
  const row = w.db.prepare('SELECT terms FROM operations WHERE id = ?').get(other.operationId);
  const terms = JSON.parse(row.terms);
  terms.network = 'TEST-other-network';
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), other.operationId);
  w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: NUMBER, txHash: replacement, operationId: other.operationId });
  await acknowledge(w, next, earlier, other);
  w.chainNonce = NUMBER;
  assert.equal(provenUnpaid(w, next), false);
  await nextNumberHandedOut(w, next, earlier);
});

// The next order is two-sided too: it is refused with an answer, not an error, until the cancelled order's signed payment is proven used.
// The control case records exactly that use, so the refusals come from the missing proof and not from this world.
for (const [use, chainNonce, handedOut] of [
  ['no saved use', NUMBER, false],
  ['another transaction', OLD_NONCE, false],
  ['another transaction', NUMBER, false],
  ['the signed payment under an order of another network', NUMBER, false],
  ['the signed payment under its own order', NUMBER, true],
]) {
  test(`a two-sided handoff ${handedOut ? 'proceeds' : 'is refused without a payload'} after a cancelled signed payment: ${use}, node nonce ${chainNonce}`, async (t) => {
    const w = await timedLane(await retainedLaneWorld(t, standIns, { fileBacked: true }));
    const earlier = await w.handOff('TEST-earlier', { createNonce: OLD_NONCE });
    const { hash } = await recordPayment(w, earlier);
    w.ops.transition(earlier.operationId, 'payment_handoff', 'cancelled', { data: {} });
    const next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: OLD_NONCE });
    assert.deepEqual([earlier, next].map(p => w.operation(p).terms.protocol.partyCheck), ['two-sided', 'two-sided']);
    const open = [earlier];
    if (use !== 'no saved use') {
      let owner = earlier;
      if (use.endsWith('another network')) {
        owner = handedOff(w, next, 'TEST-other-network');
        w.ops.transition(owner.operationId, 'payment_handoff', 'cancelled', { data: {} });
        const terms = { ...w.operation(owner).terms, network: 'TEST-other-network' };
        w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), owner.operationId);
        open.push(owner);
      }
      w.coordinates.recordWalletNonceConsumption({ from: w.wallet.address, network: 'testnet', nonce: NUMBER,
        txHash: use === 'another transaction' ? A : hash, operationId: owner.operationId });
    }
    await acknowledge(w, next, ...open);
    w.chainNonce = chainNonce;
    assert.equal(provenUnpaid(w, next), handedOut);
    const rows = () => [earlier, next].map(p => [w.operation(p), saved(w, p)]), before = rows(), usesBefore = uses(w);
    const answer = await w.service.prepareHandoff({ operationId: next.operationId, token: next.token });
    if (handedOut) {
      assert.deepEqual([answer.refused, answer.payload?.content.nonce, statusOf(w, next)], [undefined, NUMBER + 1, 'payment_handoff']);
      assert.deepEqual(rows()[0], before[0]);
    } else {
      assert.deepEqual([answer.refused, answer.payload], ['payment_state_unknown', null]);
      assert.deepEqual([rows(), uses(w)], [before, usesBefore]);
    }
    assert.equal(w.sends(), 0);
  });
}

test('an ordinary cancelled purchase accepts a pending replacement while the first hash is being read', async (t) => {
  const { w, earlier, replaced } = await cancelledEarlier(t, undefined, { sign: false });
  assert.equal(w.operation(earlier).terms.protocol.partyCheck, undefined);
  const { verification, before } = await overtaken(w, earlier, async () => {
    assert.equal(saved(w, earlier).reportedTxHash, A);
    assert.equal((await replaced()).verification.outcome, 'awaiting_inclusion');
    assert.equal(saved(w, earlier).reportedTxHash, B);
    assert.deepEqual(w.history(earlier).filter(event => event.type === 'reported_hash_replaced').map(event => event.data),
      [{ txHash: B, source: 'verify_deal' }]);
  });
  assert.deepEqual(verification, { outcome: 'stale_readback', txHash: A, retainedTxHash: B });
  assert.deepEqual(everythingElse(w), before.rest);
  assert.deepEqual([statusOf(w, earlier), saved(w, earlier).verifiedAt, w.sends()], ['cancelled', null, 0]);
});

test('a pending signed payment cannot displace a reported hash on a two-sided purchase', async (t) => {
  const { w, earlier, replacement, replaced } = await cancelledEarlier(t, undefined, { sign: true, twoSided: true });
  w.node.set(earlier, { hash: replacement, mode: 'pending' });
  await overtaken(w, earlier, async () => {
    const before = w.rows();
    await assert.rejects(replaced(), { code: 'hash_conflict' });
    assert.equal(w.rows(), before);
    assert.equal(w.sends(), 0);
  });
});

test('a two-sided purchase can replace a pending report with its confirmed signed payment', async (t) => {
  const { w, next } = await approvedPurchase(t);
  withResultRule(w);
  const p = handedOff(w, next, 'TEST-correction', { twoSided: true });
  answers(w, p, A, { observation: { status: 'pending' } });
  assert.equal((await verify(w, p, A)).verification.outcome, 'awaiting_inclusion');
  const hash = await confirmPayment(w, p);
  assert.equal((await verify(w, p, hash)).verification.outcome, 'verified');
  assert.deepEqual([statusOf(w, p), saved(w, p).reportedTxHash, w.sends()], ['settled_verified', hash, 0]);
  assert.equal(w.history(p).filter(event => event.type === 'reported_hash_replaced').length, 1);
});

for (const conflict of ['named during readback', 'verified on different coordinates', 'detached and named', 'unique constraint']) {
  test(`two-sided correction keeps the old report on conflict: ${conflict}`, async t => {
    const { w, next } = await approvedPurchase(t);
    const p = handedOff(w, next, 'TEST-correction', { twoSided: true });
    answers(w, p, A, { observation: { status: 'pending' } });
    assert.equal((await verify(w, p, A)).verification.outcome, 'awaiting_inclusion');
    const hash = await confirmPayment(w, p);
    if (conflict === 'named during readback') {
      const read = w.chain.observePassiveTransfer;
      w.chain.observePassiveTransfer = async (...args) => {
        const answer = await read(...args);
        w.ops.record(next.operationId, 'broadcast_reported', { txHash: hash });
        return answer;
      };
    } else if (conflict === 'verified on different coordinates') {
      const other = handedOff(w, next, 'TEST-owner');
      w.db.prepare("UPDATE write_coordinates SET amount_os = '1', reported_tx_hash = ?, verified_at = ? WHERE operation_id = ?")
        .run(hash, new Date(NOW).toISOString(), other.operationId);
    } else if (conflict === 'detached and named') {
      w.db.prepare('UPDATE write_coordinates SET reported_tx_hash = NULL, observation = ? WHERE operation_id = ?')
        .run(JSON.stringify({ txHash: A }), p.operationId);
      w.ops.record(next.operationId, 'broadcast_reported', { txHash: hash });
    } else {
      // The verified-only index does not constrain a pending pointer. Force a real UNIQUE failure after its update.
      w.db.exec(`CREATE TEMP TABLE taken (n INTEGER UNIQUE);
        INSERT INTO taken VALUES (1);
        CREATE TEMP TRIGGER fail_correction AFTER UPDATE OF reported_tx_hash ON write_coordinates
        BEGIN INSERT INTO taken VALUES (1); END;`);
    }
    const before = saved(w, p), history = w.history(p);
    await assert.rejects(verify(w, p, hash), { code: 'hash_conflict' });
    if (conflict === 'named during readback') assert.equal(w.history(next).at(-1).data.txHash, hash);
    assert.deepEqual(saved(w, p), before);
    assert.deepEqual(w.history(p), history);
    assert.equal(w.sends(), 0);
  });
}
