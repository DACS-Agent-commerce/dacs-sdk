import assert from 'node:assert/strict';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { registerPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { purchaseDeal } = await import('@kynesyslabs/dacs/wire');
const { expected, payment: plainPayment, unused } = await import('./helpers/negotiation-payment.mjs');
const { digest, end, generatedAt, iso, jobId, snapshot } = await import('./helpers/rfq-buyer.mjs');
const { transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { purchaseCommitment, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { buildNativeTransferPayload, createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { paymentFeeCeilingOs } = await import('../src/public-admission.mjs');
const { createNativeDemDeliveryCapability } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
const { negotiatedPayments } = await import('../src/dacs/rfq-pay.mjs');
const { readPaidPurchase } = await import('../src/dacs/rfq-paid.mjs');
const { PAYMENT_SIGN_MIN_LEFT_MS } = await import('../src/wallet/approval-hold.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { duringPayment, paymentKeyCall } = await import('../src/wallet/payment-key.mjs');
const { paymentBinding, paymentKeyState } = await import('../src/wallet/payment-key-end.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const payment = (t, withLocal, options) => plainPayment(t, withLocal, { ...options, talk });

const { createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
const { createRfqPayment, PURCHASE_APPROVAL_TTL_MS } = await import('../src/purchases.mjs');
const limits = { feeCeilingOs: '1000000010', buyerMandateCapOs: '3400000000',
  receiptFeeCeilings: { payFeeCeilingOs: '1000000010', anchorFeeCeilingOs: '5000000000' } };
const feeOs = '1000000005', txHash = digest('transfer');
const lock = (_, run) => run();
const start = generatedAt + 2000;

function bindFees({ row, before, p }, fees) {
  snapshot(row).valuesDigest = valuesDigest(before, fees);
  p.valuesDigest = valuesDigest(row, fees);
}

async function wallet(f, { kind = 'node', requested = start, duration = 45000, sessionOnly = false } = {}) {
  const { row, p, guard } = structuredClone({ row: f.row, p: f.p, guard: f.guard });
  bindFees({ row, p, before: f.before }, limits);
  row.status = 'awaiting_approval';
  p.paymentRequest = NO_PAYMENT_REQUEST;
  const w = { time: requested, effects: [], reads: 0, after() {}, judgment: 'not known',
    saved: { revision: 1, row, payment: { stage: 'open', updatedAt: requested } } };
  const host = {
    kind, withPayer: lock, withJob: lock, now: () => w.time, running: () => true,
    read: () => structuredClone(w.saved),
    compareAndSwap(old, next, payment) {
      assert.deepEqual(old, w.saved);
      w.saved = structuredClone({ revision: old.revision + 1, row: next, payment });
      w.after(payment.stage);
      return true;
    },
    feeLimits: limits, paymentFeeCeilingOs,
    readRfqCommitment: () => ({ ok: true, value: { terms: p.agreement.terms, output: { agreementHash: guard.agreementHash }, commitment: p.commitment } }),
    checkGuard: record => { assert.deepEqual(record, guard); return true; }, verifyReceipt: () => true,
    funds: () => ({ journalClear: true, chain: expected.chainIdentity, gasOs: '1000000000', feeOs,
      balanceOs: '3400000000', purchaseRemainingOs: '3400000000', dayRemainingOs: '3400000000',
      remainingFeeOs: limits.feeCeilingOs, nonceFence: 5, usedThrough: 5 }),
    encode: JSON.stringify, decode: JSON.parse, verifyApproval: () => true, lease: () => ({ signWithinMs: duration }),
    signOnly(bytes) {
      w.effects.push('signature');
      return { bytes: JSON.stringify({ ...JSON.parse(bytes), txHash }), txHash };
    },
    confirm() { w.effects.push('confirmation'); return true; },
    broadcast() { w.effects.push('broadcast'); },
    readPayment() { w.reads++; return w.evidence ?? { status: 'absent', used: false }; },
    judge: () => w.judgment,
  };
  // Isolate the session end from the earlier handoff cutoff, which otherwise
  // always leaves the page more than thirty seconds.
  const restart = () => sessionOnly ? negotiatedPayments(host, () => end - 1, PURCHASE_APPROVAL_TTL_MS) : createRfqPayment(host);
  const offer = await restart().offer(row);
  assert.equal(offer.ok, true, offer.code);
  const proof = { purpose: 'pay', challengeId: 'approved', signature: 'fixture', signer: row.terms.buyer.wallet,
    approvedAt: requested, approvalHash: contentHash(offer.value) };
  return Object.assign(w, { host, pay: () => restart().pay(row, proof), recover: () => restart().recover(row) });
}

test('A delivery decision needs a verified payment before the seller request', async t => {
  const { local, row, guard } = await payment(t, true);
  assert.equal((await purchaseDeal(local.host, jobId, guard.agreementHash, 'deliver')).ok, true);
  assert.equal(local.job.paid, undefined);
  row.status = 'settled_verified';
  row.state.protocol.transfer = { txHash, blockNumber: 17 };
  let checks = 0;
  const result = await readPaidPurchase({
    local: local.host, submitPayment: unused, verifiedClaim: unused,
    verifiedPaid() { checks++; return false; },
    nativeDemDelivery: createNativeDemDeliveryCapability({ authority: 'TEST-delivery', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused }),
    evidence: { readEvidence: unused }, chainReadback: { readDeliverable: unused, readDeliveryEvidence: unused },
  }, row);
  assert.equal(checks, 1);
  assert.deepEqual(result, { ok: false, code: 'payment' });
});

test('A Pay decision after a lost handoff keeps the reservation until full proof', async t => {
  const f = await payment(t, true);
  const w = await wallet(f);
  w.after = stage => { if (stage === 'handed') throw new Error('interrupted'); };
  assert.equal((await w.pay()).value.stage, 'checking');
  const held = structuredClone(w.saved);
  assert.equal(held.payment.stage, 'handed');
  f.local.job.handedOffAt = held.payment.handedOffAt;
  f.store.state.time = start;
  assert.equal((await purchaseDeal(f.local.host, jobId, f.guard.agreementHash, 'pay')).ok, true);
  assert.equal((await w.pay()).value.stage, 'checking');
  w.time = end;
  assert.deepEqual(await w.recover(), { ok: true, value: { stage: 'checking', txHash: null } });
  assert.deepEqual(w.saved, held);
  w.evidence = { status: 'verified', transfer: held.payment.target, txHash, feeOs, outcome: 'settled_verified' };
  for (let i = 0; i < 2; i++) assert.equal((await w.recover()).value.stage, 'settled_verified');
  assert.equal(w.saved.payment.chargeOs, held.payment.quote.totalOs);
  assert.equal(w.reads, 2);
  assert.deepEqual(w.effects, []);
});

test('Only an unsigned decision at session end closes an unconfirmed handoff', async t => {
  const w = await wallet(await payment(t));
  w.after = stage => { if (stage === 'handed') throw new Error('interrupted'); };
  await w.pay();
  w.judgment = 'unsigned';
  w.time = end - 1;
  assert.deepEqual(await w.recover(), { ok: true, value: { stage: 'checking', txHash: null } });
  w.time = end;
  assert.deepEqual(await w.recover(), { ok: false, code: 'late' });
  assert.equal(w.saved.payment.holdOs, '0');
  assert.deepEqual(w.effects, []);
});

test('Page and Node check each deadline before signing, confirming and broadcasting', async t => {
  const f = await payment(t);
  for (const [kind, duration, limit, sessionOnly] of [
    ['page', 45000, 30000], ['page', 9000, 9000], ['node', 45000, 45000],
    ['page', 45000, 1000, true], ['node', 45000, 1000, true],
  ]) {
    const requested = sessionOnly ? end - limit : start;
    for (const delta of [-1, 0, 1]) {
      for (const signed of [false, true]) {
        const w = await wallet(f, { kind, duration, requested, sessionOnly });
        w.after = stage => {
          if (stage === 'handed') w.time = requested + limit + (signed ? -1 : delta);
          if (stage === 'signed') w.time = requested + limit + delta;
        };
        assert.equal((await w.pay()).value.stage, 'checking');
        w.time = end;
        w.judgment = 'unsigned';
        if (w.saved.payment.signed) assert.equal((await w.recover()).value.txHash, txHash);
        await w.pay();
        const allowed = delta < 0 ? ['signature', 'confirmation', 'broadcast'] : signed ? ['signature'] : [];
        assert.deepEqual(w.effects, allowed, JSON.stringify({ kind, limit, delta, signed }));
        assert.notEqual(w.saved.payment.holdOs, '0');
      }
    }
  }
});

const issued = 'protocol_native_wallet_guard_issued';
const held = { code: 'native_payment_lane_held' };
const events = w => w.ops.history(w.operation.id).filter(e => e.type === issued);

async function handoff(t, fees = limits, fixture) {
  const f = fixture ?? await payment(t), { store, row, p } = f;
  function attach(mode) {
    const journal = openDurableWalletJournal({ path: store.file + '.wallet', mode });
    t.after(() => journal.close());
    f.source.journal = f.journal = journal;
  }
  if (!fixture) attach('create');
  const { db, ops } = store, { id, terms, termsHash, accountId } = row;
  const from = terms.buyer.wallet, target = terms.seller.payee, amountOs = terms.price.amountOs;
  assert.equal(amountOs, '2300000000');
  bindFees(f, fees);
  const adoption = store.events()[0];
  db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?')
    .run(JSON.stringify({ ...adoption.data, valuesDigest: p.valuesDigest }), id, adoption.seq);
  const time = iso(start);
  db.prepare('INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at, consumed_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('ask', 'once', 'pay', accountId, termsHash, 'pay', time, iso(end), time);
  db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?,?,?,?,?,?,?)')
    .run('approved', id, 'ask', from, termsHash, 'fixture', time);
  const state = { time: start, fee: BigInt(feeOs), nonce: 5, balance: 3300000005n, stopped: false, screens: 0 };
  const now = () => state.time;
  store.state.time = start;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 6, timestamp: start, encoding: 'os-string' });
  const { payloadHash } = createCoordinateStore({ db, now }).save({ operationId: id, kind: 'dem-transfer', network: terms.network,
    from, target, amountOs, nonceFence: 5, expectedNonce: 6, payload });
  ops.transition(id, 'agreement_pending', 'payment_handoff', { state: row.state, data: {
    nonceFence: 5, expectedNonce: 6, payloadHash, recheck: 'public-chain-read',
    commitment: purchaseCommitment(row), sellerCommitmentWitness: sellerCommitmentWitness(p.commitment),
  } });

  const confirm = request => {
    state.screens++;
    assert.deepEqual(request, { operationId: id, termsHash, nonce: 6, feeOs });
    return true;
  };
  const chain = {
    network: terms.network, pinnedIdentity: expected.chainIdentity,
    getTransactionFees: () => state.fee,
    getAddressBalance: address => { assert.equal(address, from); return state.balance; },
    getAddressNonce: address => { assert.equal(address, from); state.duringRead?.(); return state.nonce; },
  };
  function open(w, rfqPaymentScreen) {
    const { source, journal, sellerSr2Commitment } = f;
    registerPaymentLane(source, { journal, laneLock: unused });
    const protocol = createProtocolPurchases({ db: w.db, ops: w.ops, store: { transaction, isUniqueViolation },
      coordinates: createCoordinateStore({ db: w.db, now }), buyerAccess: w.buyerAccess, chain, now, ...fees,
      admission: { binding: w.approval.read().binding }, stopped: () => state.stopped, fetchImpl: unused,
      dacsProtocol: { ...talk.host({ db: w.db, ops: w.ops, journal, now }),
        nativeAgreementPayment: source, nativeSellerCommitment: sellerSr2Commitment, rfqPaymentScreen,
        walletAgreement: { sourceCapability: source, journal, rpcUrl: expected.endpoint, bridgeFor: unused } } });
    return { protocol, issue: () => protocol.readNativePaymentLane(w.read(), f.lane),
      read: () => protocol.readRetainedNativePaymentLane(w.read(), f.lane) };
  }
  function restart() {
    f.journal.close();
    attach('open');
    const reopened = store.reopen();
    return { ...f, store: reopened, ...open(reopened, confirm) };
  }
  return { ...f, ...open(store, confirm), open, confirm, state, chain, restart };
}

test('A negotiated guard needs a synchronous confirmation for this screen before issue', async t => {
  const f = await handoff(t);
  // The third argument reads the time that is left for the signature.
  assert.equal(f.protocol.readNativePaymentLane.length, 3);
  for (const screen of [undefined, true, () => false, () => 1, async () => true]) {
    await assert.rejects(f.open(f.store, screen).issue(), held);
    assert.deepEqual(events(f.store), []);
  }
  const answer = await f.issue();
  assert.equal(f.state.screens, 1);
  assert.deepEqual(answer, f.guard);
  assert.deepEqual(events(f.store).map(e => e.data), [f.guard]);
  assert.equal(f.store.read().state.protocol.nativePaymentLaneIssued, true);
});

test('The payment reservation includes gas, the Pay ceiling alone and the mandate', async t => {
  const f = await handoff(t);
  const refusal = { code: 'seller_receipt_reservation_insufficient' };
  const check = (reserve, fee = BigInt(feeOs)) => {
    const row = f.store.read();
    row.state.protocol.sellerReceipt.reservedMaximumOs = reserve;
    f.protocol.assertSellerReceiptReservation(row, fee);
  };
  check('3300000005');
  check('3300000010');
  assert.throws(() => check('3300000011'), refusal);
  assert.throws(() => check('3300000004'), refusal);
  assert.throws(() => check('3300000005', 999999999n), refusal);
  const limited = await handoff(t, { ...limits, buyerMandateCapOs: '3300000009' });
  await assert.rejects(limited.issue(), refusal);
  f.state.fee = 1000000011n;
  await assert.rejects(f.issue(), { code: 'write-fee-cap' });
  f.state.fee = 1000000010n;
  f.state.balance = 3300000010n;
  const current = f.open(f.store, request => request.feeOs === '1000000010');
  assert.deepEqual(await current.issue(), f.guard);
});

test('The saved transfer needs live funds and the same trusted payer nonce', async t => {
  const f = await handoff(t);
  f.chain.pinnedIdentity = digest('elsewhere');
  await assert.rejects(f.issue(), held);
  f.chain.pinnedIdentity = expected.chainIdentity;
  f.state.balance--;
  await assert.rejects(f.issue(), held);
  f.state.balance++;
  f.state.nonce++;
  await assert.rejects(f.issue(), held);
  f.state.nonce--;
  f.state.duringRead = () => {
    f.store.db.prepare('UPDATE write_coordinates SET expected_nonce = ? WHERE operation_id = ?').run(7, f.row.id);
  };
  await assert.rejects(f.issue(), held);
  assert.deepEqual(events(f.store), []);
});

test('A negotiated guard checks the approved connection again after the nonce read', async t => {
  const f = await handoff(t);
  f.state.duringRead = () => { f.store.approval.read().binding.recordDigest = digest('other'); };
  await assert.rejects(f.issue(), { code: 'approval_scope_changed' });
  assert.equal(f.state.screens, 0);
  assert.deepEqual(events(f.store), []);
});

test('A purchase Stop, a stopped host or the end of the session holds a pending guard', async t => {
  const f = await handoff(t);
  const original = f.store.read(), suspended = structuredClone(original);
  suspended.state.protocol.sellerSuspension = { cause: 'stop' };
  f.store.replace(suspended);
  await assert.rejects(f.issue(), held);
  f.store.replace(original);
  f.state.duringRead = () => { f.state.stopped = true; };
  await assert.rejects(f.issue(), { code: 'writes_stopped' });
  f.state.stopped = false;
  f.state.duringRead = () => { f.state.time = end; };
  await assert.rejects(f.issue(), held);
  assert.deepEqual(events(f.store), []);
});

test('A saved guard survives a lost response and remains readback only after restart', async t => {
  const f = await handoff(t);
  const results = await Promise.allSettled([f.issue(), f.issue()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const w = f.store.reopen();
  const second = f.open(w, f.confirm);
  await assert.rejects(second.issue(), { code: 'native_payment_already_issued' });
  f.state.time = end + 1;
  f.state.stopped = true;
  f.effects.offline = true;
  assert.deepEqual(await second.read(), { readback: true, retained: f.guard });
  assert.equal(events(w).length, 1);
  for (const field of Object.keys(f.guard)) {
    const changed = { ...f.guard, [field]: 'other' };
    w.db.prepare('UPDATE operation_events SET data = ? WHERE type = ?').run(JSON.stringify(changed), issued);
    await assert.rejects(second.read(), { code: 'native_payment_lane_unverified' });
  }
});

test('Interruptions before, between and after the guard writes preserve a single decision', async t => {
  for (const point of ['before', 'between', 'after']) {
    const f = await handoff(t);
    const { db, reopen } = f.store;
    const crash = () => { throw new Error('interrupted'); };
    if (point === 'before') f.state.duringRead = crash;
    if (point === 'between') db.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'protocol_native_wallet_guard_issued' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    if (point === 'after') {
      const transition = f.store.ops.transition;
      f.store.ops.transition = (...args) => {
        const saved = transition(...args);
        f.state.stopped = true;
        return saved;
      };
    }
    await assert.rejects(f.issue(), point === 'after' ? { code: 'writes_stopped' } : /interrupted/);
    const w = reopen();
    f.state.stopped = false;
    f.state.duringRead = undefined;
    const second = f.open(w, f.confirm);
    if (point === 'after') {
      await assert.rejects(second.issue(), { code: 'native_payment_already_issued' });
      assert.deepEqual(await second.read(), { readback: true, retained: f.guard });
    } else {
      assert.equal(w.read().state.protocol.nativePaymentLaneIssued, undefined);
      assert.deepEqual(events(w), []);
      await assert.rejects(second.read(), held);
      await assert.rejects(f.open(w, undefined).issue(), held);
    }
    assert.equal(w.read().status, 'payment_handoff');
  }
});

test('An incomplete handoff proof rolls back both guard writes', async t => {
  const f = await handoff(t);
  f.store.db.prepare('DELETE FROM approvals WHERE operation_id = ?').run(f.row.id);
  await assert.rejects(f.issue(), held);
  const w = f.store.reopen();
  assert.equal(w.read().state.protocol.nativePaymentLaneIssued, undefined);
  assert.deepEqual(events(w), []);
});

test('A lost broadcast answer reconciles the signed hash and nonce with one retained guard', async t => {
  const f = await handoff(t), w = await wallet(f);
  const sign = w.host.signOnly;
  w.host.signOnly = async (bytes, guard) => {
    assert.deepEqual(await f.issue(), guard);
    return sign(bytes);
  };
  w.host.broadcast = () => { w.effects.push('broadcast'); throw new Error('answer lost'); };
  assert.deepEqual(await w.pay(), { ok: true, value: { stage: 'checking', txHash } });
  const restarted = f.open(f.store.reopen(), undefined);
  w.time = f.state.time = end + 1;
  w.saved = structuredClone(w.saved);
  const heldPayment = w.saved.payment;
  const transfer = heldPayment.target;
  const verified = { status: 'verified', txHash, feeOs, transfer, outcome: 'settled_verified' };
  w.host.readPayment = async (_row, target, hash) => {
    w.reads++;
    assert.equal(hash, txHash);
    assert.equal(target.nonce, 6);
    assert.deepEqual(await restarted.read(), { readback: true, retained: heldPayment.quote.guard });
    return w.evidence;
  };
  for (const change of [{ txHash: digest('other') }, { transfer: { ...transfer, nonce: 7 } }]) {
    w.evidence = { ...verified, ...change };
    assert.equal((await w.recover()).value.stage, 'checking');
    assert.deepEqual(w.saved.payment, heldPayment);
  }
  w.evidence = verified;
  for (let i = 0; i < 2; i++) assert.equal((await w.recover()).value.stage, 'settled_verified');
  await w.pay();
  assert.equal(w.saved.payment.chargeOs, '3300000005');
  assert.equal(w.reads, 3);
  assert.deepEqual(w.effects, ['signature', 'confirmation', 'broadcast']);
  assert.equal(events(f.store).length, 1);
});

test('A negotiated guard holds when the wallet no longer has the minimum signing time', async t => {
  const f = await handoff(t);
  f.state.duringRead = () => { f.state.time = end - PAYMENT_SIGN_MIN_LEFT_MS + 1; };
  await assert.rejects(f.issue(), held);
  assert.equal(f.state.screens, 0);
  assert.deepEqual(events(f.store), []);
});

test('A negotiated guard still holds without its payment key or a public Agreement CREATE', async t => {
  const fixture = await payment(t);
  const path = fixture.store.file + '.wallet';
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  fixture.source.journal = fixture.journal = journal;
  const peer = openDurableWalletJournal({ path, mode: 'open' });
  try {
    const f = await handoff(t, limits, fixture);
    await f.issue();
    const row = f.store.read(), { db } = f.store;
    const { payload, payloadHash } = createCoordinateStore({ db }).get(row.id);
    assert.equal(row.state.protocol.nativePaymentLaneIssued, true);
    assert.equal(row.state.protocol.nativePaymentRequestHash, payloadHash);
    const keys = (await journal.entries()).map(([key]) => key);
    assert.equal(keys.filter(key => key.startsWith('devnet/payment-key/')).length, 1);
    assert.equal(keys.some(key => key.startsWith('sr2/wallet/')), false);

    const source = { journal: peer, pins: f.source.pins };
    const purchases = { findByJobId: id => id === row.terms.protocol.jobId ? f.store.read() : null };
    let sends = 0, calls = 0;
    const send = request => duringPayment(source, purchases, { method: 'sendTransaction', params: [request] },
      () => { sends++; return { success: true }; });
    const direct = () => paymentKeyCall(source, payload.content, () => {}, () => { calls++; });
    const other = structuredClone(payload);
    other.content.nonce++;
    // The second handle sees an empty journal while the order survives in SQLite.
    peer.get = () => null;
    assert.equal((await send(payload)).error?.code, 'paid_approval_used');
    assert.equal((await send(other)).error?.code, 'paid_approval_used');
    await assert.rejects(direct(), { code: 'paid_approval_used' });
    assert.equal(calls, 0);
    assert.equal(sends, 0);
    const unrelated = structuredClone(payload);
    unrelated.content.from = '0x' + '3'.repeat(64);
    assert.equal((await send(unrelated)).success, true);

    peer.get = () => undefined;
    for (const status of ['cancelled', 'settled_verified']) {
      db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, row.id);
      assert.equal((await send(payload)).error?.code, 'paid_approval_used');
      await assert.rejects(direct(), { code: 'paid_approval_used' });
      assert.equal((await send(other)).success, true);
    }
    assert.equal(calls, 0);
    assert.equal(sends, 3);
  } finally {
    peer.close();
    journal.close();
  }
});

test('A negotiated guard refuses issuance without a durable prepared payment', async t => {
  const f = await handoff(t, limits, await payment(t));
  await assert.rejects(f.issue(), held);
  assert.equal(f.state.screens, 1);
  const w = f.store.reopen();
  assert.equal(w.read().state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal(w.read().state.protocol.nativePaymentRequestHash, undefined);
  assert.deepEqual(events(w), []);
});

function paymentAttempts({ source, store }) {
  const row = store.read();
  const purchases = { findByJobId: id => id === row.terms.protocol.jobId ? store.read() : null };
  const counts = { sends: 0, starts: 0 };
  return {
    counts,
    send: payload => duringPayment(source, purchases, { method: 'sendTransaction', params: [payload] },
      () => { counts.sends++; return { success: true }; }),
    direct: payload => paymentKeyCall(source, payload.content, () => {}, () => { counts.starts++; }),
  };
}

test('An issued negotiated guard without a request hash or key holds dispatch and key start across restart', async t => {
  const f = await handoff(t);
  const { id, state } = f.store.read();
  const { payload } = createCoordinateStore({ db: f.store.db }).get(id);
  // Reproduce a guard written before issuance required a prepared payment.
  state.protocol.nativePaymentLaneIssued = true;
  f.store.ops.transition(id, 'payment_handoff', 'payment_handoff', { state, event: issued, data: f.guard });
  async function check(current) {
    assert.deepEqual(await current.journal.entries(), []);
    const row = current.store.read();
    assert.equal(row.state.protocol.nativePaymentLaneIssued, true);
    assert.equal(Object.hasOwn(row.state.protocol, 'nativePaymentRequestHash'), false);
    const { send, direct, counts } = paymentAttempts(current);
    assert.equal((await send(payload)).error?.code, 'paid_approval_used');
    await assert.rejects(direct(payload), { code: 'paid_approval_used' });
    assert.deepEqual(counts, { sends: 0, starts: 0 });
    assert.equal(paymentKeyState(null, row, payload), 'unreadable');
    await assert.rejects(current.read(), { code: 'native_payment_lane_unverified' });
  }
  await check(f);
  await check(f.restart());
});

test('Only durable RFQ supersession resolution admits a later transfer, including after restart', async t => {
  const f = await handoff(t);
  await f.issue();
  const { db, ops } = f.store, { id } = f.row;
  const coordinates = createCoordinateStore({ db });
  const { payload, payloadHash } = coordinates.get(id);
  const later = structuredClone(payload);
  later.content.nonce++;
  const owner = { supersededBy: 'other-purchase', txHash };
  ops.transition(id, 'payment_handoff', 'superseded', { data: owner });

  async function check(current, resolved) {
    const row = current.store.read();
    assert.equal(row.status, 'superseded');
    assert.equal(row.state.protocol.nativePaymentRequestHash, payloadHash);
    const { send, direct, counts } = paymentAttempts(current);
    assert.equal((await send(payload)).error?.code, 'paid_approval_used');
    await assert.rejects(direct(payload), { code: 'paid_approval_used' });
    assert.deepEqual(counts, { sends: 0, starts: 0 });
    if (resolved) {
      assert.equal((await send(later)).success, true);
      await direct(later);
      assert.deepEqual(counts, { sends: 1, starts: 1 });
    } else {
      assert.equal((await send(later)).error?.code, 'paid_approval_used');
      await assert.rejects(direct(later), { code: 'paid_approval_used' });
      assert.deepEqual(counts, { sends: 0, starts: 0 });
    }
  }

  await check(f, false);
  const pending = f.restart();
  await check(pending, false);
  for (const nativeLaneResolved of [false, 1, 'true']) {
    assert.equal(coordinates.recordObservation(id, { ...owner, slotConsumed: true, nativeLaneResolved }, false, null), true);
    await check(pending, false);
  }
  transaction(db, () => {
    assert.equal(coordinates.recordObservation(id, { ...owner, slotConsumed: true, nativeLaneResolved: true }, false, null), true);
    ops.record(id, 'native_supersession_resolved', owner);
  });
  await check(pending, true);
  const resolved = f.restart();
  await check(resolved, true);
  // With the original key missing too, the request comparison must still hold it.
  resolved.journal.get = () => null;
  await check(resolved, true);
  db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(id);
  await check(resolved, false);
});

test('A negotiated payment key belongs only to its job, agreement, commitment and exact request', async t => {
  const f = await handoff(t);
  await f.issue();
  const row = f.store.read();
  const { payload, payloadHash, expectedNonce } = createCoordinateStore({ db: f.store.db, now: () => start }).get(row.id);
  const own = { operationId: row.id, rfqJobId: row.terms.protocol.jobId, agreementHash: f.guard.agreementHash,
    commitmentHash: f.guard.commitmentHash, requestHash: payloadHash, nonce: expectedNonce, stage: 'prepared' };
  assert.equal(row.state.protocol.nativePaymentRequestHash, payloadHash);
  assert.equal(paymentKeyState(own, row, payload), 'uncalled');
  for (const field of ['operationId', 'rfqJobId', 'agreementHash', 'commitmentHash', 'requestHash', 'nonce']) {
    assert.equal(paymentKeyState({ ...own, [field]: 'other' }, row, payload), 'unreadable', field);
  }
  assert.equal(paymentKeyState(null, row, payload), 'unreadable');
  delete row.state.protocol.commitment.verifiedAt;
  assert.equal(paymentBinding(row), null);
  assert.equal(paymentKeyState(own, row, payload), 'unreadable');
});
