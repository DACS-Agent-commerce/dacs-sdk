import assert from 'node:assert/strict';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { purchaseDeal } = await import('@kynesyslabs/dacs/wire');
const { consumer, expected, payment: plainPayment, unused } = await import('./helpers/negotiation-payment.mjs');
const { digest, end, feeLimits, generatedAt, jobId, snapshot } = await import('./helpers/rfq-buyer.mjs');
const { rfqPaymentRecord } = await import('../src/dacs/rfq-payment-record.mjs');
const { assertRetainedProofUnchanged, COMMITMENT_DOMAIN, purchaseCommitment, readRetainedNativeLaneProof, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { usesNativeAgreementPayment, usesNativeAgreementPaymentProfile } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { buildNativeTransferPayload, payloadHash } = await import('../src/dacs/wallet-transactions.mjs');
const { readPaidPurchase } = await import('../src/dacs/rfq-paid.mjs');
const { paymentQuote } = await import('../src/dacs/rfq-funds.mjs');
const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { paymentFeeAllowanceOs, paymentFeeCeilingOs } = await import('../src/public-admission.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const payment = (t, withLocal, options) => plainPayment(t, withLocal, { ...options, talk });

test('Admission binds the unpriced purchase and the exact adopted amount separately', async t => {
  const { before, row } = await payment(t);
  const terms = before.terms;
  const base = { domain: COMMITMENT_DOMAIN, operation: row.id, listing: 'report@v1', listingHash: terms.listing.contentHash,
    payer: terms.buyer.wallet, payee: terms.seller.payee, network: terms.network, rail: terms.rail,
    domainMode: terms.domain.mode, chainIdentity: terms.domain.chainIdentity };
  assert.equal(purchaseCommitment(before), digest({ ...base, termsHash: before.termsHash }));
  assert.equal(purchaseCommitment(row), digest({ ...base, termsHash: row.termsHash, amountOs: '2300000000' }));
});

test('The payment record requires the adopted binding and the retained finalized commitment', async t => {
  const { row, guard, before } = await payment(t);
  assert.deepEqual(rfqPaymentRecord(row), guard);
  assert.equal(rfqPaymentRecord(before), null);
  for (const change of [
    p => { p.agreementBinding.generation++; }, p => { p.agreementBinding.agreementHash = digest('other'); },
    p => { p.listing.listingVersion++; }, p => { p.agreement.terms.price.amountOs = '1'; },
    p => { p.agreement.terms.payee = 'other'; }, p => { p.agreement.terms.deadline++; },
    p => { p.agreement.hash = digest('other'); }, p => { p.agreement.anchorReceipt = {}; },
    p => { p.agreement.signedProjection = {}; }, p => { p.anchorWrite = null; },
    p => { p.commitment.contentHash = digest('other'); }, p => { p.commitment.signer = 'other'; },
    p => { p.commitment.committedAt++; }, p => { p.commitment.record.jobId = 'other'; },
    p => { p.commitment.chain = 'other'; }, p => { p.commitment.anchorReceipt.state = 'included'; },
    p => { delete p.commitment.verifiedAt; }, p => { p.sellerReceipt.agreementHash = digest('other'); },
  ]) {
    const copy = structuredClone(row);
    change(copy.state.protocol);
    assert.equal(rfqPaymentRecord(copy), null, String(change));
  }
});

test('Payment requires a positive delegated generation even when both bindings agree', async t => {
  const { row, p } = await payment(t);
  for (const generation of [0, -1]) {
    p.agreementBinding.generation = p.sessionCommandCapability.generation = generation;
    assert.equal(rfqPaymentRecord(row), null);
  }
});

test('Payment requires the negotiated substrate and a named public network matching the transport', async t => {
  const { row, before } = await payment(t);
  for (const change of [
    terms => { delete terms.network; delete terms.domain.network; delete terms.protocol.transportBinding.network; },
    terms => { terms.network = terms.domain.network = terms.protocol.transportBinding.network = ''; },
    terms => { terms.domain.mode = 'other'; },
    terms => { terms.protocol.transportBinding.network = 'other'; },
    terms => { terms.protocol.transportBinding.chainIdentity = 'other'; },
    terms => { delete terms.protocol.substrate; },
    terms => { terms.protocol.substrate = 'source-pinned-native-fixed-price-demo; finality-held'; },
  ]) {
    const copy = structuredClone(row), original = structuredClone(before);
    change(copy.terms);
    change(original.terms);
    original.termsHash = contentHash(original.terms);
    Object.assign(snapshot(copy), { termsHash: original.termsHash, valuesDigest: valuesDigest(original, feeLimits) });
    copy.termsHash = contentHash(copy.terms);
    copy.state.protocol.valuesDigest = valuesDigest(copy, feeLimits);
    assert.equal(rfqPaymentRecord(copy), null, String(change));
    assert.throws(() => paymentFeeAllowanceOs(copy, '1000000000'), { code: 'write-fee-cap' });
  }
});

test('Negotiated payment excludes public plans and a fixed listing on the negotiated substrate', async t => {
  const { row } = await payment(t);
  for (const change of [
    p => { p.plan = null; }, p => { p.planned = null; }, p => { p.listing.pricing.kind = 'fixed'; },
  ]) {
    const copy = structuredClone(row);
    change(copy.state.protocol);
    assert.equal(rfqPaymentRecord(copy), null, String(change));
    assert.equal(usesNativeAgreementPayment(copy), false);
  }
});

test('Human Pay returns only the negotiated record on the bound lane and keeps public receipt checks', async t => {
  const { config, row, p, lane, guard, effects } = await payment(t);
  assert.equal(usesNativeAgreementPayment(row), true);
  await config.verifyAgreement(row, { reuseVerified: true });
  assert.deepEqual(await config.readLane(row, lane), guard);
  assert.deepEqual(effects.gets, [walletLaneKey(lane)]);
  assert.equal(effects.observations, 2);
  assert.equal(p.nativePaymentLaneIssued, undefined);
  const prepared = structuredClone(row);
  prepared.terms.protocol.sellerAgreementProjection = 'public-signed-create';
  delete prepared.state.protocol.commitment;
  assert.equal(usesNativeAgreementPayment(prepared), false);
  await assert.rejects(config.readLane(prepared, lane), { code: 'agreement_unverified' });
  const fixed = structuredClone(row);
  delete fixed.terms.protocol.substrate;
  fixed.terms.protocol.sellerAgreementProjection = 'public-signed-create';
  fixed.state.protocol.listing.pricing.kind = 'fixed';
  fixed.state.protocol.agreement = { anchorReceipt: { nonce: '4', transactionRef: { value: 'public' } } };
  assert.equal(usesNativeAgreementPayment(fixed), true);
  effects.lane = { stage: 'broadcast-accepted', hash: 'public', nonce: 4 };
  assert.deepEqual(await config.readRetainedLane(fixed, lane), { readback: true, retained: effects.lane });
  effects.lane.nonce++;
  await assert.rejects(config.readRetainedLane(fixed, lane), { code: 'wallet_fenced' });
  assert.deepEqual(await config.readLane(row, lane), guard);
});

test('The negotiated lane checks source, wallet, unresolved payments and journal before returning a record', async t => {
  const { config, row, p, lane, effects } = await payment(t);
  const held = code => assert.rejects(config.readLane(row, lane), { code });
  await assert.rejects(config.readLane(row, 'another'), { code: 'wallet_lane_mismatch' });
  const previous = row.terms.protocol.transportBinding;
  row.terms.protocol.transportBinding = { ...previous, bindingId: 'other' };
  await held('network_identity_mismatch');
  row.terms.protocol.transportBinding = previous;
  effects.pending.push('open');
  await held('unresolved_payment');
  effects.pending.pop();
  effects.records.push(['sr2/adapter/active', { writer: p.agreement.terms.buyer, stage: 'planned' }]);
  await held('wallet_fenced');
  effects.records.pop();
  effects.lane = { stage: 'signed' };
  await held('wallet_fenced');
  effects.lane = null;
  assert.equal(effects.observations, 0);
  effects.offline = true;
  await assert.rejects(config.readLane(row, lane), /offline/);
  effects.offline = false;
  p.paymentRequest = NO_PAYMENT_REQUEST;
  await held('native_payment_lane_held');
  p.commitment.committedAt++;
  assert.equal(usesNativeAgreementPayment(row), false);
  await assert.rejects(config.verifyAgreement(row), { code: 'agreement_unverified' });
});

test('Both lane reads hold a negotiated purchase without protocol state', async t => {
  const { config, lane, row } = await payment(t);
  for (const state of [{}, undefined]) {
    const copy = { ...row, state };
    await assert.rejects(config.readLane(copy, lane), { code: 'native_payment_lane_held' });
    await assert.rejects(config.readRetainedLane(copy, lane), { code: 'native_payment_lane_held' });
  }
});

test('Both negotiated lane reads hold ambiguous guard issuance marks', async t => {
  const { config, lane, row, p } = await payment(t);
  for (const issued of [false, null]) {
    p.nativePaymentLaneIssued = issued;
    await assert.rejects(config.readLane(row, lane), { code: 'native_payment_lane_held' });
    await assert.rejects(config.readRetainedLane(row, lane), { code: 'native_payment_lane_held' });
  }
});

test('The negotiated lane checks issuance again after observing the source', async t => {
  const { config, lane, row, p, effects } = await payment(t);
  effects.onObserve = async () => {
    await Promise.resolve();
    p.nativePaymentLaneIssued = true;
  };
  await assert.rejects(config.readLane(row, lane), { code: 'native_payment_lane_held' });
  assert.equal(effects.observations, 1);
});

test('The negotiated lane requires the same verified record after observing the source', async t => {
  const { config, lane, row, p, effects } = await payment(t);
  effects.onObserve = async () => {
    await Promise.resolve();
    p.commitment.anchorReceipt.blockRef.timestamp = ++p.commitment.committedAt;
  };
  await assert.rejects(config.readLane(row, lane), { code: 'native_payment_lane_held' });
  assert.equal(rfqPaymentRecord(row).committedAt, p.commitment.committedAt);
});

test('An unreadable negotiated record identifies the payment check at fee admission', async t => {
  const { row, p } = await payment(t);
  delete p.commitment;
  assert.throws(() => paymentFeeAllowanceOs(row, '1000000000'), { code: 'write-fee-cap', message: /negotiated payment record/ });
});

test('Fees count gas once and require a verified purchase with no Agreement CREATE', async t => {
  const { row, p, before } = await payment(t);
  assert.equal(paymentFeeAllowanceOs(row, '1000000000'), '0');
  assert.equal(paymentFeeAllowanceOs(row, '1000000007'), '7');
  assert.equal(paymentFeeCeilingOs(row, '1000000007'), '1000000007');
  const held = (op, ceiling = '1000000007') => assert.throws(() => paymentFeeCeilingOs(op, ceiling), { code: 'write-fee-cap' });
  held(row, '999999999');
  held(row, '01000000000');
  held(before);
  const unbound = structuredClone(row);
  delete unbound.state.protocol.listing;
  held(unbound);
  const fixed = { kind: 'purchase', terms: { buyer: row.terms.buyer }, state: { protocol: {} } };
  held(fixed);
  const from = fixed.terms.buyer.wallet;
  const content = { from, transaction_fee: { network_fee: '3', rpc_fee: '2', additional_fee: '1' },
    gcr_edits: ['11', '13'].map(amount => ({ type: 'balance', operation: 'remove', account: from, amount })) };
  const hash = sha256Hex(JSON.stringify(content));
  fixed.state.protocol.agreement = { signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
  assert.equal(paymentFeeAllowanceOs(fixed, '1000000037'), '7');
  p.agreement.anchorReceipt = {};
  held(row);
  delete p.agreement.anchorReceipt;
  delete p.commitment;
  held(row);
});

function handoff({ store, row, p }) {
  const { id, accountId, terms } = row, from = terms.buyer.wallet, target = terms.seller.payee;
  const amountOs = terms.price.amountOs;
  const approval = { signer_address: from, terms_hash: row.termsHash };
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 6, timestamp: generatedAt, encoding: 'os-string' });
  const witness = { nonceFence: 5, expectedNonce: 6, payloadHash: payloadHash(payload) };
  const coords = { ...witness, from, target, amountOs, network: terms.network, payload };
  const data = { ...witness, recheck: 'public-chain-read', commitment: purchaseCommitment(row),
    sellerCommitmentWitness: sellerCommitmentWitness(p.commitment) };
  store.state.time = generatedAt + 2000;
  store.ops.transition(id, 'agreement_pending', 'payment_handoff', { state: row.state, data });
  const assertBuyerAccess = (wallet, op) => {
    assert.equal(wallet, from);
    assert.equal(op.accountId, accountId);
  };
  const sourcePins = { ...expected, transportBinding: terms.protocol.transportBinding };
  const proof = { id, accountId, sourcePins, assertBuyerAccess, approvalFor: () => approval, coordinates: { get: () => coords } };
  function issue(record) {
    store.ops.transition(id, 'payment_handoff', 'payment_handoff', { state: { protocol: {
      ...p, nativePaymentLaneIssued: true, nativePaymentRequestHash: witness.payloadHash } },
      event: 'protocol_native_wallet_guard_issued', data: record });
  }
  return { proof, approval, coords, issue };
}

test('Recovery reads the same four fields after restart and never hands out a saved guard', async t => {
  const f = await payment(t);
  const { store, lane, guard } = f;
  const { proof, issue } = handoff(f);
  const pending = store.reopen();
  assert.throws(() => readRetainedNativeLaneProof({ ...proof, ops: pending.ops }), { code: 'native_payment_lane_held' });
  await assert.rejects(f.config.readRetainedLane(pending.read(), lane), { code: 'native_payment_lane_held' });
  issue(await f.config.readLane(pending.read(), lane));
  const { config, effects } = consumer(proof.coordinates.get), restarted = store.reopen();
  const read = () => readRetainedNativeLaneProof({ ...proof, ops: restarted.ops });
  const before = read();
  assert.deepEqual(before.rfq, guard);
  assert.equal(Object.hasOwn(before, 'create'), false);
  effects.offline = true;
  effects.pending.push('open');
  effects.lane = { stage: 'signed' };
  await assert.rejects(config.readRetainedLane(before.operation, 'different'), { code: 'wallet_lane_mismatch' });
  assert.deepEqual(await config.readRetainedLane(before.operation, lane), { readback: true, retained: guard });
  assertRetainedProofUnchanged(read, before);
  assert.equal(effects.observations, 0);
  assert.deepEqual(effects.gets, []);
  effects.offline = false;
  effects.pending.pop();
  effects.lane = null;
  await assert.rejects(config.readLane(before.operation, lane), { code: 'native_payment_lane_held' });
});

test('An issued negotiated guard with incomplete evidence needs reconciliation and gives no payment authority', async t => {
  const f = await payment(t);
  const { proof, issue } = handoff(f);
  issue(f.guard);
  const { store, config, lane } = f;
  const row = store.read();
  row.state.protocol.agreementBinding.generation++;
  store.replace(row);
  assert.throws(() => readRetainedNativeLaneProof({ ...proof, ops: store.ops }), {
    code: 'native_payment_lane_unverified', message: /may have been sent/,
  });
  assert.throws(() => paymentFeeAllowanceOs(row, '1000000000'), { code: 'write-fee-cap' });
  await assert.rejects(config.verifyAgreement(row), { code: 'agreement_unverified' });
  await assert.rejects(config.readRetainedLane(row, lane), { code: 'agreement_unverified' });
  await assert.rejects(config.readLane(row, lane), { code: 'native_payment_lane_held' });
});

test('An issued negotiated payment requires readable price terms before comparing the handoff', async t => {
  const f = await payment(t);
  const { proof, issue } = handoff(f);
  issue(f.guard);
  const row = f.store.read();
  row.terms.price = null;
  f.store.replace(row);
  assert.throws(() => readRetainedNativeLaneProof({ ...proof, ops: f.store.ops }), { code: 'native_payment_lane_unverified' });
});

test('Cancellation checks the native claim for an issued negotiated payment with incomplete evidence', async t => {
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const f = await payment(t);
  const { proof, issue } = handoff(f);
  issue(f.guard);
  const { db, ops, read, replace } = f.store;
  const row = read();
  delete row.state.protocol.commitment.verifiedAt;
  replace(row);
  let claims = 0;
  const protocol = { nativePaymentClaimed() { claims++; return true; }, cancelNativePayment: unused };
  const chain = { network: expected.network, pinnedIdentity: expected.chainIdentity,
    networkIdentity: () => ({ identity: expected.chainIdentity }), getAddressNonce: () => 5, getTransactionFees: () => 1n };
  const service = createPurchaseService({ db, ops, coordinates: proof.coordinates, store: createSqlitePurchaseStore(),
    protocol, chain, now: () => generatedAt + 3000, config: { demAmountEncoding: 'os-string' },
    purposes: { APPROVE_PURCHASE: 'pay' }, feeCeilingOs: '1000000000' });
  const result = await service.cancel({ accountId: row.accountId, operationId: row.id });
  assert.equal(claims, 1);
  assert.equal(result.cancelled, false);
  assert.equal(result.operation.status, 'payment_uncertain');
  assert.equal(Object.hasOwn(result, 'release'), false);
});

// Change one part of a handed-off purchase at a time, keeping its native payment terms.
function* incompletePayments(original) {
  for (const field of [
    'terms.protocol.substrate', 'terms.network', 'terms.domain.mode', 'terms.domain.chainIdentity',
    'terms.protocol.transportBinding.network', 'terms.protocol.transportBinding.chainIdentity',
    'terms.agreementHash', 'terms.price', 'terms.deadline',
    'sessionCommandCapability.generation', 'agreementBinding.generation', 'agreementBinding.agreementHash',
    'sessionBegin.approvalSnapshot.termsHash', 'sessionBegin.challengeScope', 'challengeScope', 'contextScopeHash',
    'listing.pricing.kind', 'agreement.hash', 'agreement.terms', 'anchorWrite', 'plan', 'planned',
    'commitment.verifiedAt', 'commitment.record', 'commitment.nativeAddress', 'commitment.anchorTxRef',
    'commitment.anchorReceipt', 'commitment.address', 'commitment.contentHash', 'commitment.signer',
    'commitment.committedAt', 'commitment.chain', 'sellerReceipt.agreementHash', 'sellerReceipt.reservedMaximumOs',
  ]) {
    for (const issued of [undefined, false, null]) {
      const row = structuredClone(original), p = row.state.protocol;
      if (issued !== undefined) p.nativePaymentLaneIssued = issued;
      const path = field.split('.'), name = path.pop();
      const parent = path.reduce((value, part) => value[part], field.startsWith('terms.') ? row : p);
      if (field === 'listing.pricing.kind') parent[name] = 'fixed';
      else if (['anchorWrite', 'plan', 'planned'].includes(field)) parent[name] = null;
      else delete parent[name];
      assert.equal(rfqPaymentRecord(row), null, field);
      yield { row, field };
    }
  }
}

async function recoveryService(f, coordinates, protocol) {
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const { db, ops } = f.store;
  const chain = { network: expected.network, pinnedIdentity: expected.chainIdentity,
    networkIdentity: () => ({ identity: expected.chainIdentity }), getAddressNonce: () => 5, getTransactionFees: () => 1n };
  return createPurchaseService({ db, ops, coordinates, store: createSqlitePurchaseStore(),
    protocol: { available: true, readNativePaymentLane: unused, ...protocol }, chain, now: () => generatedAt + 3000,
    accounts: { listWallets: () => [{ address: f.row.terms.buyer.wallet }] },
    config: { demAmountEncoding: 'os-string' }, purposes: { APPROVE_PURCHASE: 'pay' }, feeCeilingOs: '1000000000' });
}

test('Negotiated terms keep the payer and purchase held without listing evidence or coordinates', async t => {
  const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
  const f = await payment(t), { row, store } = f;
  handoff(f);
  delete row.state.protocol.listing;
  store.replace(row);
  const svc = await recoveryService(f, { get: () => null, unresolvedForSender: () => [] }, { supportsMode: () => true });
  const accountId = row.accountId, operationId = row.id;
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    if (status === 'payment_uncertain') store.ops.transition(operationId, 'payment_handoff', status);
    const result = await svc.cancel({ accountId, operationId });
    assert.equal(result.cancelled, false);
    assert.equal(Object.hasOwn(result, 'release'), false);
    assert.equal(store.read().status, status);
    await assert.rejects(svc.prepare({ accountId, idempotencyKey: 'next', listingId: 'report', version: 1,
      seller: row.terms.seller.claim, protocol: OFFLINE_AGREEMENT_MODE }), { code: 'unresolved_payment' });
  }
});

test('Cancellation checks the native claim for every incomplete negotiated handoff', async t => {
  const f = await payment(t), { proof } = handoff(f);
  let claims = 0;
  const svc = await recoveryService(f, proof.coordinates, {
    nativePaymentClaimed() { claims++; return true; }, cancelNativePayment: unused,
  });
  for (const { row, field } of incompletePayments(f.row)) {
    f.store.replace(row);
    const before = claims;
    const result = await svc.cancel({ accountId: row.accountId, operationId: row.id });
    assert.equal(claims, before + 1, field);
    assert.equal(result.cancelled, false, field);
    assert.equal(Object.hasOwn(result, 'release'), false, field);
    assert.equal(f.store.read().status, 'payment_uncertain', field);
  }
});

test('Recovery reads the native journal once per incomplete negotiated handoff without issuing a payment', async t => {
  const f = await payment(t), { proof } = handoff(f);
  let reads = 0;
  const svc = await recoveryService(f, proof.coordinates, {
    readIssuedPaymentForHandoff() { reads++; return { status: 'none' }; },
  });
  const request = { operationId: f.row.id, token: f.store.ops.handoffTokenFor(f.row.id) };
  for (const { row, field } of incompletePayments(f.row)) {
    f.store.replace(row);
    const before = reads;
    const result = await svc.protocolRecheck(request);
    assert.equal(reads, before + 1, field);
    assert.equal(result.verification.outcome, 'no_transaction_reported', field);
    assert.equal(f.store.read().status, 'payment_handoff', field);
    assert.equal(Object.hasOwn(result, 'release'), false, field);
    await assert.rejects(svc.nativePaymentLane(request), { code: 'native_payment_lane_held' });
  }
  assert.equal(f.store.ops.history(f.row.id).some(event => event.type === 'protocol_native_wallet_guard_issued'), false);
});

test('Retained proof keeps the native profile for every incomplete negotiated handoff', async t => {
  const f = await payment(t), { proof } = handoff(f);
  const read = () => readRetainedNativeLaneProof({ ...proof, ops: f.store.ops });
  for (const { row, field } of incompletePayments(f.row)) {
    f.store.replace(row);
    assert.throws(read, { code: 'native_payment_lane_held' }, field);
    delete row.state.protocol.stage;
    f.store.replace(row);
    assert.throws(read, { code: 'native_payment_lane_unverified', message: /may have been sent/ }, field);
    assert.equal(usesNativeAgreementPaymentProfile(row), true, field);
    assert.equal(usesNativeAgreementPayment(row), false, field);
    assert.throws(() => paymentFeeAllowanceOs(row, '1000000000'), { code: 'write-fee-cap' }, field);
  }
});

test('Retained proof requires one ordered issuance bound to adoption, approval, coordinates and seller verification', async t => {
  const f = await payment(t);
  const { proof, issue, coords, approval } = handoff(f);
  issue(f.guard);
  const { store, row, guard } = f;
  const events = store.ops.history(row.id);
  const read = (history = events) => readRetainedNativeLaneProof({ ...proof, ops: { get: store.ops.get, history: () => history } });
  const before = read();
  const held = history => assert.throws(() => read(history), { code: 'native_payment_lane_unverified' });
  for (const field of Object.keys(guard)) {
    const changed = structuredClone(events);
    changed.at(-1).data[field] = field === 'committedAt' ? guard.committedAt + 1 : 'other';
    held(changed);
  }
  const mixed = structuredClone(events);
  mixed.at(-1).data.createNonce = 4;
  held(mixed);
  held(events.slice(0, -1));
  held([...events, events.at(-1)]);
  held(events.filter(e => e.type !== 'protocol_agreement_adopted'));
  const early = structuredClone(events);
  early.at(-1).seq = early.at(-2).seq;
  held(early);
  const witness = structuredClone(events);
  witness.at(-2).data.sellerCommitmentWitness = 'other';
  held(witness);
  const changed = structuredClone(events);
  changed.find(e => e.type === 'protocol_agreement_adopted').data.valuesDigest = 'other';
  held(changed);
  proof.sourcePins.chainIdentity = 'other';
  held();
  proof.sourcePins.chainIdentity = expected.chainIdentity;
  coords.expectedNonce++;
  held();
  coords.expectedNonce--;
  approval.terms_hash = 'other';
  assert.throws(() => read(), { code: 'native_payment_lane_held' });
  approval.terms_hash = row.termsHash;
  events.at(-1).at = new Date(generatedAt + 5000).toISOString();
  assert.throws(() => assertRetainedProofUnchanged(read, before), { code: 'native_payment_lane_unverified' });
});

test('Retained proof requires one adoption before one handoff in an allowed status', async t => {
  const f = await payment(t);
  const { issue, proof } = handoff(f);
  issue(f.guard);
  const row = f.store.read(), events = f.store.ops.history(row.id);
  const read = history => readRetainedNativeLaneProof({ ...proof, ops: { get: () => row, history: () => history } });
  const held = history => assert.throws(() => read(history), { code: 'native_payment_lane_unverified' });
  const adoption = events.find(event => event.type === 'protocol_agreement_adopted');
  const transfer = events.find(event => event.type === 'payment_handoff');
  held(events.map(event => event === adoption ? { ...event, seq: transfer.seq } : event));
  held([...events, adoption]);
  held([...events, transfer]);
  held(events.filter(event => event !== transfer));
  row.status = 'payment_uncertain';
  assert.throws(() => read(events), { code: 'native_payment_lane_held' });
  row.status = 'payment_handoff';
  row.state.protocol.paymentRequest = NO_PAYMENT_REQUEST;
  held(events);
});

test('The retained adoption and purchase must carry a canonical values digest', async t => {
  const f = await payment(t);
  const { issue, proof } = handoff(f);
  issue(f.guard);
  const row = f.store.read(), history = f.store.ops.history(row.id);
  const ops = { get: () => row, history: () => history };
  const adoption = history.find(event => event.type === 'protocol_agreement_adopted');
  for (const value of ['short', 'z'.repeat(64), [row.state.protocol.valuesDigest]]) {
    adoption.data.valuesDigest = row.state.protocol.valuesDigest = value;
    assert.throws(() => readRetainedNativeLaneProof({ ...proof, ops }), { code: 'native_payment_lane_unverified' });
  }
});

test('A successful delivery check still requires independent payment evidence', async t => {
  const { local, row, guard } = await payment(t, true);
  const deal = await purchaseDeal(local.host, jobId, guard.agreementHash, 'deliver');
  assert.equal(deal.ok, true, deal.code);
  assert.equal(local.job.paid, undefined);
  const result = await readPaidPurchase({ local: local.host, submitPayment: unused }, row);
  assert.deepEqual(result, { ok: false, code: 'payment' });
});

function fundsFor({ row, before, p, guard }) {
  const feeLimits = { feeCeilingOs: '1000000010', buyerMandateCapOs: '3000000000',
    receiptFeeCeilings: { payFeeCeilingOs: '1000000010', anchorFeeCeilingOs: '5000000000' } };
  snapshot(row).valuesDigest = valuesDigest(before, feeLimits);
  p.valuesDigest = valuesDigest(row, feeLimits);
  row.status = 'awaiting_approval';
  p.paymentRequest = NO_PAYMENT_REQUEST;
  const funds = { journalClear: true, chain: expected.chainIdentity, gasOs: '1000000000', feeOs: '1000000005',
    balanceOs: '3000000000', purchaseRemainingOs: '3000000000', dayRemainingOs: '3000000000',
    remainingFeeOs: '1000000010', nonceFence: 5, usedThrough: 5 };
  return { feeLimits, paymentFeeCeilingOs, funds: () => funds,
    readRfqCommitment(id, agreementHash, purpose) {
      assert.deepEqual([id, agreementHash, purpose], [jobId, guard.agreementHash, 'pay']);
      return { ok: true, value: { terms: p.agreement.terms, output: { agreementHash }, commitment: p.commitment } };
    },
    verifyReceipt: () => true, checkGuard: (record, operation) => {
      assert.deepEqual(record, guard);
      return usesNativeAgreementPayment(operation);
    } };
}

test('Pay reserves principal and live gas within the mandate and payment fee ceiling alone', async t => {
  const f = await payment(t, true), host = fundsFor(f);
  const { row, p } = f;
  const quote = () => paymentQuote(host, row);
  const hold = () => assert.rejects(quote(), /budget/);
  const first = await quote();
  assert.equal(first.feeAllowanceOs, '10');
  assert.equal(first.totalOs, '2900000005');
  assert.equal(first.holdOs, '2900000010');
  p.sellerReceipt.reservedMaximumOs = first.totalOs;
  assert.deepEqual(await quote(), first);
  p.sellerReceipt.reservedMaximumOs = '2900000004';
  await hold();
  p.sellerReceipt.reservedMaximumOs = '2900000011';
  await hold();
  p.sellerReceipt.reservedMaximumOs = first.holdOs;
  host.funds().feeOs = '1000000011';
  await hold();
  host.funds().feeOs = '1000000005';
  host.feeLimits.buyerMandateCapOs = '2900000009';
  snapshot(row).valuesDigest = valuesDigest(f.before, host.feeLimits);
  p.valuesDigest = valuesDigest(row, host.feeLimits);
  await hold();
});

test('A successful Pay check after the handoff mark leads only to reconciliation across restart', async t => {
  const { createRfqPayment } = await import('../src/purchases.mjs');
  const f = await payment(t, true), funds = fundsFor(f);
  const { row, guard, local } = f;
  let time = generatedAt + 2000, requests = 0, proofReads = 0;
  let saved = { revision: 1, row, payment: { stage: 'open', updatedAt: time } };
  let evidence = { status: 'absent', used: false };
  function restart() {
    saved = structuredClone(saved);
    return createRfqPayment({ ...funds, kind: 'page', running: () => true, now: () => time,
      withPayer: (_, run) => run(), withJob: (_, run) => run(), read: () => structuredClone(saved),
      compareAndSwap(old, next, payment) {
        assert.deepEqual(old, saved);
        saved = structuredClone({ revision: old.revision + 1, row: next, payment });
        if (payment.stage === 'handed') throw new Error('interrupted after saving');
        return true;
      },
      verifyApproval: () => true, encode: JSON.stringify, decode: JSON.parse,
      lease: () => ({ signWithinMs: 30000 }), signOnly() { requests++; unused(); },
      confirm: unused, broadcast: unused, judge: () => 'not known',
      readPayment() { proofReads++; return evidence; } });
  }
  const service = restart(), offer = await service.offer(row);
  assert.equal(offer.ok, true, offer.code);
  const approval = { purpose: 'pay', challengeId: 'approved', signature: 'fixture', signer: row.terms.buyer.wallet,
    approvedAt: time, approvalHash: contentHash(offer.value) };
  const checking = { ok: true, value: { stage: 'checking', txHash: null } };
  assert.deepEqual(await service.pay(row, approval), checking);
  assert.equal(saved.payment.stage, 'handed');
  local.job.handedOffAt = saved.payment.handedOffAt;
  f.store.state.time = time;
  const deal = await purchaseDeal(local.host, jobId, guard.agreementHash, 'pay');
  assert.equal(deal.ok, true, deal.code);
  const held = structuredClone(saved);
  assert.deepEqual(await restart().pay(saved.row, approval), checking);
  assert.deepEqual(await restart().offer(saved.row), checking);
  assert.equal(requests, 0);
  time = end;
  assert.deepEqual(await restart().recover(saved.row), checking);
  assert.deepEqual(saved, held);
  evidence = { status: 'verified', transfer: held.payment.target, txHash: digest('transfer'),
    feeOs: held.payment.target.feeOs, outcome: 'settled_verified' };
  const done = await restart().recover(saved.row);
  assert.deepEqual(done, { ok: true, value: { stage: 'settled_verified', txHash: evidence.txHash } });
  assert.equal(saved.payment.chargeOs, offer.value.totalOs);
  assert.deepEqual(await restart().recover(saved.row), done);
  assert.equal(proofReads, 2);
  assert.equal(requests, 0);
});
