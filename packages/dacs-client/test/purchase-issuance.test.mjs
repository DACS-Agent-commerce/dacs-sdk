import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import assert from 'node:assert/strict';
import * as client from '@kynesyslabs/dacs-client';
import { issuanceWorld } from './helpers/purchase-issuance-world.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { purchaseCommitment, sellerCommitmentWitness } from '../src/dacs/retained-native-lane-proof.mjs';
import { paymentLane, REFUSED } from '../src/wallet/payment-key-end.mjs';

test('root issuance is bound to the issued protocol, including the passive wrapper after reconstruction', async t => {
  const w = await issuanceWorld(t), before = structuredClone(w.rows);
  assert.deepEqual(await w.read(), w.proof);
  const passive = client.createProtocolPurchases({ ...w.config, passiveOnly: true });
  assert.deepEqual(await w.read({ protocol: passive }), w.proof);
  assert.deepEqual(await passive.readIssued(w.operation, { forPayment: true }), w.gate);
  for (const change of [{ protocol: { ...passive } }, { operationId: 'other' }, { accountId: 'other' }]) assert.equal(await w.read(change), null);
  w.denied = true;
  assert.equal(await w.read(), null);
  assert.equal(await w.pay(), null);
  assert.deepEqual(w.rows, before);
  assert.deepEqual(w.writes, []);
  assert.equal(w.node.broadcasts, 0);
});

test('Pay projects exactly one independently verified CREATE while unresolved reads retain their behavior', async t => {
  const w = await issuanceWorld(t), stale = structuredClone(w.operation);
  assert.equal(await w.protocol.readIssued(w.operation), null);
  assert.equal(await w.protocol.readIssued(w.operation, { forPayment: false }), null);
  assert.deepEqual(await w.pay(), w.gate);
  w.operation.status = 'approved';
  assert.equal(await w.pay(stale), null);
  assert.equal(await w.pay(), null);
  w.approval = { signer_address: stale.terms.buyer.wallet, terms_hash: stale.termsHash };
  addEvent(w, 'approved', { signer: stale.terms.buyer.wallet });
  assert.deepEqual(await w.pay(), w.gate);
  w.events.pop();
  w.approval = undefined;
  w.operation.status = 'awaiting_approval';
  w.rows.get(w.nativeKey).stage = 'broadcast-started';
  assert.equal((await w.protocol.readIssued(w.operation)).records.length, 1);
  assert.equal(await w.pay(), null);
  assert.deepEqual(w.writes, []);
});

test('missing or contradictory retained order, CREATE, receipt, source or payment history stays held', async t => {
  const w = await issuanceWorld(t);
  assert.deepEqual(await w.pay(), w.gate);
  assert.deepEqual(await w.read(), w.proof);
  const original = structuredClone({ operation: w.operation, events: w.events, rows: w.rows });
  const bad = '0'.repeat(64);
  for (const alter of [
    () => w.operation.id = 'other', () => w.operation.accountId = 'other', () => w.operation.terms.buyer.accountId = 'other',
    () => w.operation.terms.buyer.wallet = w.operation.terms.seller.payee, () => w.operation.terms.protocol.jobId = 'other',
    () => w.operation.terms.domain.chainIdentity = bad, () => w.events.splice(2, 1), () => w.events.push(w.events[2]),
    () => w.events[2].data.nonce++, () => w.events[2].data.agreementHash = bad, () => w.events[2].data.requestHash = bad,
    () => w.operation.termsHash = bad, p => p.commitment.ref.contentHash = bad, p => p.planned.anchorAddress = 'other',
    p => p.agreement.hash = bad, p => p.agreement.artifact.jobId = 'other', p => p.agreement.signedProjection.content.nonce++,
    p => p.agreement.anchorReceipt.transactionRef.value = bad, p => p.agreement.anchorReceipt.nonce = '2',
    p => p.agreement.anchorReceipt.state = 'pending', p => p.agreement.anchorReceipt.observationDisposition = 'unknown',
    p => p.agreement.anchorReceipt.blockRef.id = bad, p => p.sellerReceipt.agreementHash = bad, p => p.commitment.signer = 'other',
    () => w.rows.delete(w.intentKey), () => w.rows.delete(w.walletKey), () => w.rows.delete('sr2/adapter/' + w.planId),
    () => w.rows.get(w.intentKey).receipt.blockHash = bad, () => w.rows.get(w.nativeKey).nonce++,
    () => w.rows.get(w.walletKey).observation = 'unknown', () => w.rows.get(w.intentKey).signedTransaction.signature.data = bad,
    () => w.rows.get(w.intentKey).networkBinding.pinVersion = 'other', () => w.rows.set('devnet/native-transfer/' + bad, w.rows.get(w.intentKey)),
    () => w.rows.set('devnet/native-transfer/' + bad, {}), () => w.rows.delete([...w.rows.keys()].find(k => k.startsWith('eb/'))),
    () => w.coords = { operationId: w.operation.id }, () => w.events.push({ type: 'payment_handoff', data: {} }),
    p => p.nativePaymentLaneIssued = true, p => p.transfer = {}, () => w.relay = 'signed',
  ]) {
    w.rows.clear();
    const snapshot = structuredClone(original);
    for (const [k,v] of snapshot.rows) w.rows.set(k,v);
    w.operation = snapshot.operation;
    w.events = snapshot.events;
    w.coords = null;
    alter(w.operation.state.protocol);
    assert.equal(await w.pay(), null, String(alter));
    assert.equal(await w.read(), null, String(alter));
  }
  assert.deepEqual(w.writes, []);
});

test('a changing or unreadable snapshot and an unconfirmed source cannot answer either read', async t => {
  const w = await issuanceWorld(t);
  assert.deepEqual(await w.read(), w.proof);
  w.onRead = () => { w.operation.updatedAt = 'changed'; };
  assert.equal(await w.read(), null);
  delete w.operation.updatedAt;
  assert.equal(await w.pay(), null);
  w.onRead = () => { throw Error('unreadable'); };
  assert.equal(await w.read(), null);
  assert.equal(await w.pay(), null);
  w.onRead = null;
  w.node.created.length = 0;
  assert.equal(await w.pay(), null);
  assert.equal(await w.read(), null);
  assert.deepEqual(w.writes, []);
});

test('before seller commitment the issuance check can read the anchored Agreement while payment stays blocked', async t => {
  const w = await issuanceWorld(t), p = w.operation.state.protocol;
  w.operation.status = 'agreement_pending';
  p.stage = 'agreement-anchored';
  delete p.commitment;
  delete p.sellerReceipt;
  w.events.pop();
  assert.deepEqual(await w.read(), w.proof);
  assert.equal(await w.pay(), null);
});

function addEvent(w, type, data) {
  w.events.push({ type, data, at: new Date().toISOString(), seq: w.events.length + 1 });
}

function approve(w) {
  const { operation: op } = w, signer = op.terms.buyer.wallet;
  op.status = 'approved';
  w.approval = { signer_address: signer, terms_hash: op.termsHash };
  addEvent(w, 'approved', { signer });
}

function handoff(w, guarded) {
  approve(w);
  const op = w.operation, p = op.state.protocol, { buyer, seller, price, network } = op.terms;
  const from = buyer.wallet, nonceFence = w.proof.agreementCreate.nonce, expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from, to: seller.payee, nonce: expectedNonce, amountOs: price.amountOs, timestamp: Date.now(), encoding: 'os-string' });
  const data = { nonceFence, expectedNonce, payloadHash: payloadHash(payload) };
  op.status = 'payment_handoff';
  op.state.preparedVerification = { evidence: { chainMode: 'public-chain-read' } };
  w.coords = { ...data, payload, operationId: op.id, network, from, target: seller.payee, amountOs: price.amountOs, handoffs: 1, kind: 'dem-transfer' };
  addEvent(w, 'payment_handoff', { ...data, recheck: 'public-chain-read', commitment: purchaseCommitment(op), sellerCommitmentWitness: sellerCommitmentWitness(p.commitment) });
  const { key } = paymentLane(w.config.dacsProtocol.nativeAgreementPayment, payload.content);
  if (!guarded) return { key };
  p.nativePaymentLaneIssued = true;
  p.nativePaymentRequestHash = data.payloadHash;
  const createHash = w.proof.agreementCreate.txHash;
  addEvent(w, 'protocol_native_wallet_guard_issued', { createHash, createNonce: nonceFence });
  addEvent(w, 'handoff_not_issued', { code: REFUSED });
  const closed = { stage: 'key-closed', code: REFUSED, causeCode: 'TEST-declined', operationId: op.id, createHash, requestHash: data.payloadHash, nonce: expectedNonce };
  w.rows.set(key, closed);
  return { key, closed, createHash, expectedNonce };
}

test('the exact uncalled, closed key and unpaid handoff can prove unsent but never reopen Pay', async t => {
  const w = await issuanceWorld(t);
  const { key, closed, createHash, expectedNonce } = handoff(w, true);
  assert.deepEqual(await w.read(), { ...w.proof, payment: { status: 'proven-unsent' } });
  assert.equal(await w.pay(), null);
  w.rows.delete(key);
  assert.equal(await w.read(), null);
  w.rows.set(key, { ...closed, stage: 'key-called' });
  assert.equal(await w.read(), null);
  w.rows.set(key, closed);
  addEvent(w, 'payment_nonce_used', { usedNonce: expectedNonce });
  assert.equal(await w.read(), null);
  w.events.pop();
  w.coords.reportedTxHash = createHash;
  assert.equal(await w.read(), null);
  assert.deepEqual(w.writes, []);
});

async function held(w) {
  assert.equal(await w.read(), null);
  assert.equal(await w.pay(), null);
}

async function readable(w, status = 'never-issued') {
  assert.deepEqual(await w.read(), { ...w.proof, payment: { status } });
  assert.deepEqual(await w.pay(), w.gate);
  assert.deepEqual(w.writes, []);
  assert.equal(w.node.broadcasts, 0);
}

test('the issuance check still proves an unpaid CREATE during the last minutes, after approval expiry and without a seller receipt', async t => {
  const w = await issuanceWorld(t, { restored: true });
  const end = Date.parse(w.operation.expiresAt);
  for (const approved of [false, true]) {
    if (approved) approve(w);
    for (w.now of [end - 419999, end - 300000, end + 1]) {
      assert.equal(await w.pay(), null);
      assert.deepEqual(await w.read(), w.proof);
    }
  }
  w.now = Date.now();
  delete w.operation.state.protocol.sellerReceipt;
  assert.equal(await w.pay(), null);
  assert.deepEqual(await w.read(), w.proof);
});

test('Pay needs only the signing margin after a proven unsent handoff', async t => {
  const w = await issuanceWorld(t, { restored: true });
  handoff(w, false);
  const end = Date.parse(w.operation.expiresAt);
  for (const [left, pay] of [[300000, true], [120000, true], [119999, false], [60000, false]]) {
    w.now = end - left;
    assert.deepEqual(await w.pay(), pay ? w.gate : null);
    assert.deepEqual(await w.read(), { ...w.proof, payment: { status: 'proven-unsent' } });
  }
  assert.equal(w.coords.handoffs, 1);
  assert.deepEqual(w.writes, []);
  assert.equal(w.node.broadcasts, 0);
});

test('the earliest saved session limit also bounds Pay after handoff', async t => {
  const w = await issuanceWorld(t, { restored: true });
  const p = w.operation.state.protocol, end = Date.parse(w.operation.expiresAt);
  p.sessionBegin = { scope: { expiresAt: end }, approvalSnapshot: { originalDeadline: end, currentDeadline: end, expiresAt: end } };
  p.sessionDelegation = { payload: { expiresAt: end } };
  handoff(w, false);
  w.now = end - 300000;
  await readable(w, 'proven-unsent');
  p.sessionBegin.approvalSnapshot.currentDeadline = w.now + 60000;
  assert.equal(await w.pay(), null);
});

test('a refused listing recheck before handoff permits both reads, never with coordinates or a guard', async t => {
  const w = await issuanceWorld(t, { restored: true });
  approve(w);
  addEvent(w, 'handoff_refused', { reason: 'listing_recheck_unavailable' });
  await readable(w);
  w.coords = { operationId: w.operation.id };
  await held(w);
  w.coords = null;
  addEvent(w, 'protocol_native_wallet_guard_issued', {});
  await held(w);
  w.events.pop();
  addEvent(w, 'payment_handoff', {});
  await held(w);
});

test('a saved handoff needs a matching approval and positive nothing-signed proof before Pay can resume', async t => {
  const w = await issuanceWorld(t, { restored: true });
  const { key } = handoff(w, false);
  await readable(w, 'proven-unsent');
  const op = w.operation, p = op.state.protocol, event = w.events.at(-1), coords = w.coords;
  for (const nonce of [coords.expectedNonce, coords.nonceFence - 1, null]) {
    w.node.nonce = nonce;
    await held(w);
  }
  w.node.nonce = coords.nonceFence;
  w.relay = 'signed';
  await held(w);
  w.relay = 'unsigned';
  w.rows.set(key, { stage: 'prepared', operationId: op.id, createHash: w.proof.agreementCreate.txHash,
    nonce: coords.expectedNonce, requestHash: coords.payloadHash });
  await readable(w, 'proven-unsent');
  w.rows.delete(key);
  p.nativePaymentRequestHash = coords.payloadHash;
  await held(w);
  delete p.nativePaymentRequestHash;
  event.data.expectedNonce++;
  await held(w);
  event.data.expectedNonce--;
  coords.target = coords.from;
  await held(w);
  coords.target = op.terms.seller.payee;
  addEvent(w, 'protocol_native_wallet_guard_issued', {});
  await held(w);
  w.events.pop();
  addEvent(w, 'payment_nonce_used', { usedNonce: coords.expectedNonce });
  await held(w);
  w.events.pop();
  w.now = Date.parse(op.expiresAt) + 1;
  assert.deepEqual(await w.read(), { ...w.proof, payment: { status: 'proven-unsent' } });
  assert.equal(await w.pay(), null);
  assert.deepEqual(w.writes, []);
});

for (const type of ['protocol_native_transfer_observed', 'reported_hash_replaced']) {
  test(type + ' contradicts non-issuance even without a hash or nonce', async t => {
    const w = await issuanceWorld(t, { restored: true });
    addEvent(w, type, {});
    await held(w);
    w.events.pop();
    handoff(w, true);
    addEvent(w, type, {});
    await held(w);
  });
}

test('the wallet approval binds the request projection, storage plan and signed debit', async t => {
  const w = await issuanceWorld(t, { called: false });
  await readable(w);
  const row = w.rows.get(w.walletKey), saved = row.approved;
  for (const patch of [{ jobId: 'other' }, { transaction: {} }, { extra: true }, { nonce: saved.nonce + 1 },
    { storageAddress: 'other' }, { exactCreate: '{}' }, { debit: { ...saved.debit, totalOs: '1' } }]) {
    row.approved = { ...saved, ...patch };
    await held(w);
  }
});

async function twoBuyers(t) {
  const a = await issuanceWorld(t);
  const b = await issuanceWorld(t, { shared: a, jobId: '01M5YKPJG0248H248H248H248J' });
  return { a, b };
}

for (const marker of ['unsent', 'withheld']) {
  test('an earlier ' + marker + ' payment needs its own complete window before the next order reads', async t => {
    const w = await issuanceWorld(t);
    const { buyer, seller, price } = w.operation.terms;
    const { nonce, networkBinding } = w.rows.get(w.intentKey);
    const { content } = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, nonce,
      amountOs: price.amountOs, timestamp: Date.now(), encoding: 'os-string' });
    content.reference_block = 1;
    const hash = sha256Hex(JSON.stringify(content)), block = { number: 20, hash: w.node.blockHash(20) };
    const row = { hash, nonce, networkBinding, stage: 'failed',
      signedTransaction: { content, hash, signature: { type: 'ed25519', data: 'fixture' } },
      closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block }, failure: { [marker]: true, nonceFence: nonce - 1 } };
    w.rows.set('devnet/native-transfer/' + hash, row);
    await held(w);
    row.failure.blockNumber = block.number;
    const before = structuredClone(w.rows);
    await readable(w);
    assert.deepEqual(w.rows, before);
    for (const change of [{ nonceFence: nonce }, { blockNumber: 19 }, { supersededByHash: hash },
      { withheld: true, unsent: true }]) {
      const saved = row.failure;
      row.failure = { ...saved, ...change };
      await held(w);
      row.failure = saved;
    }
    row.closing.block.number = row.failure.blockNumber = 1;
    await held(w);
    assert.deepEqual(w.writes, []);
  });
}

test('each buyer reads an order with another buyer on the same journal', async t => {
  const { a, b } = await twoBuyers(t);
  await readable(a);
  await readable(b);
  const { requestHash, requestId, nonce } = a.rows.get(a.callKey);
  for (const row of [{ stage: 'request-taken', requestHash, requestId, nonce }, { stage: 'key-closed', requestHash }]) {
    a.rows.set(a.callKey, row);
    await held(a);
    await readable(b);
  }
});

test('only an exact null on another wallet lane leaves both reads open', async t => {
  const { a, b } = await twoBuyers(t);
  for (const row of [undefined, {}, false, '', { stage: 'unknown' }]) {
    a.rows.set(a.walletKey, row);
    await held(b);
  }
  a.rows.set(a.walletKey, null);
  await readable(b);
  await held(a);
  for (const key of [a.walletKey + 'extra', a.walletKey.replace(a.operation.terms.buyer.wallet, 'invalid'),
    b.walletKey.replace(b.operation.terms.buyer.wallet, b.operation.terms.buyer.wallet.toUpperCase())]) {
    a.rows.set(key, null);
    await held(b);
    a.rows.delete(key);
  }
  b.rows.set(b.callKey.slice('sr2/wallet/'.length), b.rows.get(b.callKey));
  await held(b);
});

test('a malformed scoped call from another buyer holds both reads', async t => {
  const { a, b } = await twoBuyers(t), called = a.rows.get(a.callKey);
  const closed = { stage: 'key-closed', requestHash: called.requestHash };
  for (const row of [{ ...called, requestId: '' }, { ...called, contentJson: '{}' }, { ...called, nonce: called.nonce + 1 },
    { ...called, requestHash: b.rows.get(b.callKey).requestHash }, { ...closed, requestHash: 'invalid' }, { ...closed, hash: called.hash },
    { stage: 'request-taken', nonce: called.nonce, requestHash: called.requestHash }]) {
    a.rows.set(a.callKey, row);
    await held(b);
  }
  a.rows.delete(a.callKey);
  for (const address of ['invalid', b.operation.terms.buyer.wallet.toUpperCase()]) {
    const key = a.callKey.replace(a.operation.terms.buyer.wallet, address);
    a.rows.set(key, closed);
    await held(b);
    a.rows.delete(key);
  }
  await readable(b);
});

test('a bare payment call holds its own handoff but not a different order before or after handoff', async t => {
  const { a, b } = await twoBuyers(t);
  const { key } = handoff(a, false), bare = { stage: 'key-called' };
  a.rows.set(key, bare);
  await held(a);
  await readable(b);
  const pending = handoff(b, false);
  await readable(b, 'proven-unsent');
  b.rows.set(pending.key, bare);
  await held(b);
  b.rows.delete(pending.key);
  for (const row of [{ ...bare, nonce: b.coords.expectedNonce }, { ...bare, operationId: '' }, { stage: 'prepared' }]) {
    a.rows.set(key, row);
    await held(b);
  }
  a.rows.delete(key);
  a.rows.set(key + '-invalid', bare);
  await held(b);
});

test('a different bare payment call leaves the exact closed key necessary and never reopens Pay', async t => {
  const w = await issuanceWorld(t), { key } = handoff(w, true);
  const content = w.coords.payload.content;
  const other = paymentLane(w.config.dacsProtocol.nativeAgreementPayment, { ...content, nonce: content.nonce + 1 });
  assert.notEqual(other.key, key);
  w.rows.set(other.key, { stage: 'key-called' });
  assert.deepEqual(await w.read(), { ...w.proof, payment: { status: 'proven-unsent' } });
  assert.equal(await w.pay(), null);
  w.rows.set(key, { stage: 'key-called' });
  await held(w);
  assert.deepEqual(w.writes, []);
});

test('the scoped key call must match this CREATE exactly and other requests must have ended', async t => {
  const w = await issuanceWorld(t, { restored: true, called: true });
  await readable(w);
  const row = w.rows.get(w.callKey);
  for (const patch of [{ requestHash: '0'.repeat(64) }, { nonce: row.nonce + 1 }, { hash: '0'.repeat(64) },
    { contentJson: '{}' }, { referenceBlock: 0 }, { closing: {} }, { requestId: '' }]) {
    w.rows.set(w.callKey, { ...row, ...patch });
    await held(w);
  }
  w.rows.set(w.callKey, row);
  const { callKey, historyKey, key, old } = await w.earlier({ withCall: true });
  const other = w.rows.get(callKey), { requestHash, requestId, nonce } = other;
  await readable(w);
  w.rows.delete(historyKey);
  w.rows.delete(key);
  await held(w);
  w.rows.set(callKey, { stage: 'request-taken', requestHash, nonce, requestId });
  await held(w);
  w.rows.set(callKey, { stage: 'key-closed', requestHash });
  await readable(w);
  w.rows.set(callKey, { stage: 'key-closed', requestHash: [requestHash] });
  await held(w);
  w.rows.set(callKey, { stage: 'key-closed', requestHash, hash: other.hash });
  await held(w);
  other.closing = { ...old.closing, proof: { numberUsedBy: null, sameLogicalAddress: false } };
  w.rows.set(callKey, other);
  await readable(w);
  other.closing.build = 'unknown';
  await held(w);
  other.closing.build = old.closing.build;
  other.closing.proof.numberUsedBy = row.hash;
  await held(w);
});

for (const used of [true, false]) {
  test(used ? 'an earlier failed CREATE needs its own confirmed failure' : 'same-number history needs the exact never-run CREATE and full window', async t => {
    const w = await issuanceWorld(t, { restored: true });
    const { old, key, historyKey } = await w.earlier({ used });
    assert.equal(old.nonce, w.proof.agreementCreate.nonce - Number(used));
    await readable(w);
    const saved = structuredClone(old);
    for (const alter of [r => delete r.failure, r => r.failure.nonceFence++, r => r.failure.supersededByHash = w.proof.agreementCreate.txHash,
      r => r.closing.build = 'unknown', r => r.networkBinding.pinVersion = 'unknown', r => r.signedTransaction.content.timestamp++,
      used ? r => delete r.failure.blockHash : r => r.closing.block.number = r.failure.blockNumber = 7]) {
      const bad = structuredClone(saved);
      alter(bad);
      w.rows.set(key, bad);
      await held(w);
    }
    w.rows.delete(key);
    await held(w);
    w.rows.set(key, saved);
    w.rows.get(historyKey).pinVersion = 'other';
    await held(w);
    assert.deepEqual(w.writes, []);
  });
}

// Replaces the CREATE's single signed record with the records of these passes, in commit order.
function dispatched(w, passes) {
  const [first, { bytes, ...base }] = [...w.rows].find(([key, row]) => key.startsWith('eb/') && row.state === 'signed');
  const transaction = w.rows.get(w.intentKey).signedTransaction;
  w.rows.delete(first);
  for (const [passId, state, fields] of passes) {
    const row = { ...base, passId, state, ...(state === 'signed' && { bytes }),
      ...(state === 'confirm-acknowledged' && { confirmation: { result: 200, response: { data: { valid: true, transaction } } } }), ...fields };
    w.rows.set(['eb', encodeURIComponent(row.lane), row.artifactHash, passId, state].join('/'), row);
  }
}
const confirmed = [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged']];
const started = [...confirmed, ['p2', 'signed'], ['p2', 'dispatch-started']];
const sent = [...started, ['p2', 'dispatch-acknowledged']];

test('an included CREATE stays readable after every ordinary end of its send', async t => {
  for (const [name, passes] of Object.entries({
    acknowledged: sent,
    'answer lost': [...started, ['p2', 'dispatch-unknown']],
    'stopped before its answer was saved': started,
    'confirmation unknown, then repeated': [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-unknown'],
      ['p2', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged'], ['p3', 'signed'], ['p3', 'dispatch-started']],
    'withheld, then sent': [...started, ['p2', 'dispatch-withheld'], ['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']],
    'held after signing, then sent': [['p1', 'signed'], ['p1', 'signed-held'], ['p2', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged'],
      ['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']],
    'sent again by recovery': [...started, ['p2', 'dispatch-withheld'], ['p3', 'signed'], ['p3', 'recovery-confirm-started'],
      ['p3', 'recovery-confirm-acknowledged'], ['p4', 'signed'], ['p4', 'recovery-dispatch-started'], ['p4', 'recovery-dispatch-acknowledged']],
  })) await t.test(name, async t => {
    const w = await issuanceWorld(t);
    dispatched(w, passes);
    await readable(w);
  });
});

test('damaged or contradictory records of the CREATE hold both reads although the chain shows it included', async t => {
  const answer = change => confirmed.map(([pass, state]) => [pass, state, state === 'confirm-acknowledged' ? change : {}]);
  const end = started.length - confirmed.length;
  for (const [name, passes] of Object.entries({
    'held after signing and never sent': [['p1', 'signed'], ['p1', 'signed-held']],
    'confirmation withheld and never sent': [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-withheld']],
    'broadcast withheld and never sent': [...started, ['p2', 'dispatch-withheld']],
    'refused confirmation': [...answer({ confirmation: { result: 200, response: { data: { valid: false } } } }), ...sent.slice(-end - 1)],
    'confirmation of other bytes': [...answer({ confirmation: { result: 200, response: { data: { valid: true, transaction: {} } } } }), ...sent.slice(-end - 1)],
    'confirmation without its answer': [...answer({ confirmation: undefined }), ...sent.slice(-end - 1)],
    'answer of another operation': [...started, ['p2', 'dispatch-acknowledged', { operationId: 'other' }]],
    'answer without a start': [...confirmed, ['p2', 'signed'], ['p2', 'dispatch-acknowledged']],
    'start without its signed pass': [...confirmed, ['p2', 'dispatch-started']],
    'unknown kind of record': [...sent, ['p2', 'dispatch-other']],
    'records without an operation': sent.map(([pass, state]) => [pass, state, { operationId: '' }]),
  })) await t.test(name, async t => {
    const w = await issuanceWorld(t);
    dispatched(w, passes);
    await held(w);
    assert.deepEqual(w.writes, []);
  });
});

test('a finished never-run proof or a second plan at the same address contradicts the included CREATE', async t => {
  const w = await issuanceWorld(t), planId = 'c'.repeat(64), { nonce } = w.proof.agreementCreate;
  const block = { number: 20, hash: w.node.blockHash(20) };
  for (const key of [w.intentKey, w.nativeKey]) {
    const row = w.rows.get(key);
    // An unfinished closing proves nothing, so the inclusion decides.
    w.rows.set(key, { ...row, closing: { block: null }, failure: { unsent: true } });
    await readable(w);
    w.rows.set(key, { ...row, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block }, failure: { blockNumber: block.number, nonceFence: nonce - 1 } });
    await held(w);
    w.rows.set(key, row);
  }
  const plan = { ...w.rows.get('sr2/adapter/' + w.planId) };
  delete plan.transactionHash;
  delete plan.authorizedTransaction;
  w.rows.set('sr2/adapter/' + planId, { ...plan, planId, stage: 'handoff-issued', logicalAddress: 'dacs3:agreement:other' });
  await held(w);
  w.rows.delete('sr2/adapter/' + planId);
  await readable(w);
});

test('a transport copy still in flight is reported as unresolved and Pay waits for its own readback', async t => {
  const w = await issuanceWorld(t);
  for (const key of [w.intentKey, w.nativeKey]) for (const stage of ['broadcast-started', 'broadcast-accepted', 'broadcast-answered']) {
    w.rows.get(key).stage = stage;
    assert.deepEqual((await w.protocol.readIssued(w.operation)).records.map(({ hash }) => hash), [w.proof.agreementCreate.txHash]);
    await held(w);
    w.rows.get(key).stage = 'observed';
    assert.equal(await w.protocol.readIssued(w.operation), null);
    await readable(w);
  }
});

test('a real keyless purchase source requires the plugin relay reader even before handoff', async t => {
  const w = await issuanceWorld(t, { keyless: true });
  const without = { ...w.config.dacsProtocol };
  delete without.signedLane;
  assert.equal(without.walletAgreement.sourceCapability.rpc, undefined);
  const missing = client.createProtocolPurchases({ ...w.config, dacsProtocol: without });
  assert.equal(await w.read({ protocol: missing }), null);
  assert.equal(await missing.readIssued(w.operation, { forPayment: true }), null);
  await readable(w);
  w.relay = 'signed';
  await held(w);
  w.relay = 'unsigned';
  handoff(w, false);
  await readable(w, 'proven-unsent');
  assert.equal(await w.read({ protocol: missing }), null);
  assert.equal(await missing.readIssued(w.operation, { forPayment: true }), null);
  w.relay = Promise.resolve('unsigned');
  await held(w);
});
