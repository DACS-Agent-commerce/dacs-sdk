// The purchase binding rule the seller policy applies to every write `start` approves. The seller's write and the buyer's
// Agreement share the chain tuple; the buyer's own endpoint and transport authority are the ones its verified Agreement CREATE
// signed. Buyer bindings come from the shipped purchase resolver over a retained signed Agreement CREATE.
// The ledger world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { address, agreementHash, artifactAuthority, buyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0, transportBinding } from './helpers/d5-policy-fixtures.mjs';

const { JOB } = await import('./helpers/protocol-fixture.mjs');
const { agreementAgentWorld, retainedWorld, signedAgreementCreate } = await import('./helpers/signed-agreement-world.mjs');
const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger, policyRefusal, SELLER_POLICY_DEFAULTS, stillAuthorizedToSign, stillOpenBeforePayment } = await import('../src/devnet-demo/operator-approval.mjs');
const { ledgerWorld } = await import('./helpers/seller-node-wallet-ledger-world.mjs');

const TUPLE = ['network', 'chainIdentity', 'pinVersion', 'bindingVersion'];
// A canonical value other than the fixture's for each tuple member, so the shipped resolver still projects the binding.
const OTHER_TUPLE_VALUE = { network: 'demos-other-devnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-pin-2', bindingVersion: 'dacs-demos-network-binding/v2' };
// The buyer's own binding: the seller's tuple with its own endpoint and transport authority.
const BUYER_BINDING = Object.freeze(transportBinding({ network: sourceBinding.network, chainIdentity: sourceBinding.chainIdentity, pinVersion: sourceBinding.pinVersion,
  endpoint: 'https://buyer-node.test.invalid/', transportAuthority: 'TEST-buyer' }));
const withId = (binding) => ({ ...binding, bindingId: demosNetworkBindingId(binding) });
const without = (record, name) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));

// The binding members the shipped resolver projects for a real agent that authenticated and retained the buyer's signed
// Agreement CREATE carrying `binding`. Every changed binding is a new CREATE, signed again by the buyer.
async function resolvedBindings(t, binding) {
  const projection = await (await retainedWorld(t, binding)).resolve(JOB);
  assert.ok(projection.sourceBinding !== null, 'the resolver projects the signed binding');
  return { sourceBinding: projection.sourceBinding, verifiedAgreementBinding: projection.verifiedAgreementBinding };
}

const openPurchase = (bindings) => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, ...bindings, agreementHash, amountOs: '1000000000',
  paymentObserved: false, paymentTxRef: null, prePaymentOpen: true });
const paidPurchase = (bindings) => ({ ...openPurchase(bindings), paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: null });
const policyOver = (resolvePurchase, binding = sourceBinding) => ({ address, seller, sourceBinding: binding, artifactAuthority, listingPin: () => pin, resolvePurchase,
  paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor });
const refusal = (request, policy) => policyRefusal(request, policy, SELLER_POLICY_DEFAULTS);

// The four purchase answers for one buyer projection: the pre-payment write at policy, before payment and (as a held write)
// again, and the paid write at policy and right before signing.
async function purchaseAnswers(bindings) {
  const before = requestFor({ artifactKind: 'FinalityCommitmentRecord' }), after = requestFor();
  const open = policyOver(() => openPurchase(bindings)), paid = policyOver(() => paidPurchase(bindings));
  return [await refusal(before, open), await stillOpenBeforePayment(before, open, true), await refusal(after, paid), await stillAuthorizedToSign(after, paid, true)];
}

// The ledger-backed policy approver, composed with a manual approver that counts its prompts, deciding `request` once. Resolves
// `{ approved, prompts, signAuthorized }`: signAuthorized counts the ledger's sign authorities, without which the wallet signs nothing.
async function approverDecision(t, resolvePurchase, request) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-purchase-binding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const evidencePath = join(directory, 'approvals.jsonl');
  const policy = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy' }, policy: policyOver(resolvePurchase) });
  let prompts = 0;
  const approved = await composeSellerApproval({ mode: 'policy', policy, manual: async () => { prompts += 1; return true; } })(request);
  let text = '';
  try { text = readFileSync(evidencePath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { approved, prompts, signAuthorized: parsePolicyLedger(text).rows.filter((row) => row.signAuthorized).length };
}
const REFUSED = { approved: false, prompts: 0, signAuthorized: 0 };
const ALL_PURCHASE = ['purchase', 'purchase', 'purchase', 'purchase'];

test('a buyer endpoint or transport authority differing from the verified Agreement refuses purchase before any payment effect', async (t) => {
  const verified = await resolvedBindings(t, BUYER_BINDING);
  assert.deepEqual(await purchaseAnswers(verified), [null, null, null, null], 'the verified buyer binding passes');
  for (const [label, projected] of [
    ['another endpoint', withId({ ...BUYER_BINDING, endpoint: 'https://another-buyer-node.test.invalid/' })],
    ['another transport authority', withId({ ...BUYER_BINDING, transportAuthority: 'TEST-another-buyer' })],
    ['a missing endpoint', without(BUYER_BINDING, 'endpoint')],
    ['a transport authority that is not text', { ...BUYER_BINDING, transportAuthority: 7 }],
  ]) {
    const bindings = { sourceBinding: projected, verifiedAgreementBinding: verified.verifiedAgreementBinding };
    assert.deepEqual(await purchaseAnswers(bindings), ALL_PURCHASE, label);
    assert.deepEqual(await approverDecision(t, () => openPurchase(bindings), requestFor({ artifactKind: 'FinalityCommitmentRecord' })), REFUSED, label);
    assert.deepEqual(await approverDecision(t, () => paidPurchase(bindings), requestFor()), REFUSED, `${label}, paid`);
  }
});

test('an Agreement CREATE that is unsigned, or edited after signing, with a changed buyer endpoint is refused by the agent and never projected as the verified Agreement', async (t) => {
  const changed = withId({ ...BUYER_BINDING, endpoint: 'https://another-buyer-node.test.invalid/' });
  for (const [label, forge] of [
    ['an unsigned CREATE', (agreement) => ({ content: signedAgreementCreate(agreement, changed).content })],
    ['a CREATE edited after the buyer signed it', (agreement) => ({ ...signedAgreementCreate(agreement, BUYER_BINDING), content: signedAgreementCreate(agreement, changed).content })],
  ]) {
    const world = await agreementAgentWorld(t);
    await assert.rejects(world.agent.commit({ jobId: JOB, signedProjection: forge(world.agreement) }), { code: 'agreement_anchor_invalid' }, label);
    const projection = await world.resolve(JOB);
    assert.deepEqual([projection.sourceBinding, projection.verifiedAgreementBinding, projection.paymentObserved], [null, null, null], label);
    assert.equal(world.reads.count, 0, `${label}: no payment is observed for it`);
    const bindings = { sourceBinding: projection.sourceBinding, verifiedAgreementBinding: projection.verifiedAgreementBinding };
    assert.deepEqual(await purchaseAnswers(bindings), ALL_PURCHASE, label);
    assert.deepEqual(await approverDecision(t, () => paidPurchase(bindings), requestFor()), REFUSED, label);
  }
});

test('a buyer binding differing from the verified Agreement in any member, publication declarations and binding identity included, refuses purchase before any payment effect', async (t) => {
  const SETTLEMENT = { policy: 'dacs-native-settlement-publication/v1', artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-buyer-settlement' };
  const verified = await resolvedBindings(t, { ...BUYER_BINDING, settlementPublication: SETTLEMENT });
  assert.deepEqual(await purchaseAnswers(verified), [null, null, null, null], 'the verified binding with its publication passes');
  const projected = verified.sourceBinding;
  for (const [label, changed] of [
    ['a changed publication authority', { ...projected, settlementPublication: { ...SETTLEMENT, authority: 'TEST-another-settlement' } }],
    ['a changed publication member', { ...projected, settlementPublication: { ...SETTLEMENT, phaseIndex: 3 } }],
    ['a dropped publication', without(projected, 'settlementPublication')],
    ['an added publication', { ...projected, deliveryPublication: { ...SETTLEMENT, artifactKind: 'Deliverable' } }],
    ['another binding source', { ...projected, source: 'devnet-agreement-transport/v2' }],
    ['another binding id', { ...projected, bindingId: 'e'.repeat(64) }],
  ]) {
    const bindings = { sourceBinding: changed, verifiedAgreementBinding: verified.verifiedAgreementBinding };
    assert.deepEqual(await purchaseAnswers(bindings), ALL_PURCHASE, label);
    assert.deepEqual(await approverDecision(t, () => openPurchase(bindings), requestFor({ artifactKind: 'FinalityCommitmentRecord' })), REFUSED, label);
    assert.deepEqual(await approverDecision(t, () => paidPurchase(bindings), requestFor()), REFUSED, `${label}, paid`);
  }
  const unverified = { sourceBinding: projected, verifiedAgreementBinding: null };
  assert.deepEqual(await purchaseAnswers(unverified), ALL_PURCHASE, 'no verified binding');
});

test('a shared chain tuple mismatch on either the seller write or buyer Agreement refuses before payment', async (t) => {
  const verified = await resolvedBindings(t, BUYER_BINDING);
  for (const key of TUPLE) {
    const sellerBinding = { ...sourceBinding, [key]: OTHER_TUPLE_VALUE[key] };
    const paid = policyOver(() => paidPurchase(verified));
    assert.equal(await refusal(requestFor({ sourceBinding: sellerBinding }), paid), 'request-shape', `seller ${key} at policy`);
    const approved = requestFor();
    assert.equal(await refusal(approved, paid), null, `the unchanged write is approved (${key})`);
    approved.content.networkBinding = sellerBinding;
    assert.equal(await stillAuthorizedToSign(approved, paid), 'purchase', `seller ${key} right before signing`);
    assert.deepEqual(await approverDecision(t, () => paidPurchase(verified), requestFor({ sourceBinding: sellerBinding })), REFUSED, `seller ${key}`);

    const buyerBindings = await resolvedBindings(t, withId({ ...BUYER_BINDING, [key]: OTHER_TUPLE_VALUE[key] }));
    assert.equal(buyerBindings.verifiedAgreementBinding[key], OTHER_TUPLE_VALUE[key], 'the signed CREATE carries the change');
    assert.deepEqual(await purchaseAnswers(buyerBindings), ALL_PURCHASE, `buyer ${key}`);
    assert.deepEqual(await approverDecision(t, () => openPurchase(buyerBindings), requestFor({ artifactKind: 'FinalityCommitmentRecord' })), REFUSED, `buyer ${key}`);
  }
});

test('the purchase rule compares a buyer binding with the seller\'s by the shared chain tuple only: one changed tuple member (each in turn), a missing member and a missing buyer binding refuse `purchase` with zero signatures and sends, and a buyer binding with its own endpoint and authority passes, so restoring whole-object comparison or dropping the tuple check fails this test', async (t) => {
  const own = await resolvedBindings(t, BUYER_BINDING);
  // Whole-object comparison with the seller's binding would refuse this buyer binding: it differs from the seller's in both members.
  assert.notEqual(own.sourceBinding.endpoint, sourceBinding.endpoint, 'the buyer binding is not the seller\'s');
  assert.notEqual(own.sourceBinding.transportAuthority, sourceBinding.transportAuthority, 'the buyer binding has its own authority');
  assert.deepEqual(await purchaseAnswers(own), [null, null, null, null], 'a buyer binding that only shares the tuple passes');
  const cases = [
    ...TUPLE.map((key) => [`another ${key}`, withId({ ...BUYER_BINDING, [key]: OTHER_TUPLE_VALUE[key] })]),
    ...TUPLE.map((key) => [`a missing ${key}`, without(BUYER_BINDING, key)]),
    ['an empty network', { ...BUYER_BINDING, network: '' }],
  ];
  for (const [label, binding] of cases) {
    const bindings = { sourceBinding: binding, verifiedAgreementBinding: binding };
    assert.deepEqual(await purchaseAnswers(bindings), ALL_PURCHASE, label);
    assert.deepEqual(await approverDecision(t, () => paidPurchase(bindings), requestFor()), REFUSED, label);
  }
  const missing = { sourceBinding: null, verifiedAgreementBinding: null };
  assert.deepEqual(await purchaseAnswers(missing), ALL_PURCHASE, 'a missing buyer binding');
  assert.deepEqual(await approverDecision(t, () => paidPurchase(missing), requestFor()), REFUSED, 'a missing buyer binding');
});

test('the full seller binding and a buyer Agreement with its own endpoint and authority pass when both share the chain tuple', async (t) => {
  const world = await ledgerWorld(t), sellerBinding = world.sourceBinding, buyerBinding = world.purchaseState.paid.sourceBinding;
  assert.ok(Object.keys(sellerBinding).some((key) => key.endsWith('Publication')), 'the seller binding carries its publication declarations');
  assert.ok(TUPLE.every((key) => buyerBinding[key] === sellerBinding[key]));
  assert.ok(buyerBinding.endpoint !== sellerBinding.endpoint && buyerBinding.transportAuthority !== sellerBinding.transportAuthority);
  assert.deepEqual(await resolvedBindings(t, buyerBinding), { sourceBinding: buyerBinding, verifiedAgreementBinding: buyerBinding }, 'the shipped resolver projects this buyer binding');

  // The fixture Vet artifact is the policy fixture seller's, so its write is checked under that seller with the world's whole binding.
  const vet = requestFor({ artifactKind: 'CompositeVerificationRecord', sourceBinding: sellerBinding });
  assert.equal(canonicalize(vet.content.networkBinding), canonicalize(sellerBinding), 'the first Vet write carries the whole seller binding');
  assert.equal(canonicalize(JSON.parse(vet.content.exactCreate).metadata.networkBinding), canonicalize(sellerBinding), 'and so does its expected CREATE');
  const buyerBindings = { sourceBinding: buyerBinding, verifiedAgreementBinding: world.purchaseState.paid.verifiedAgreementBinding };
  const vetPolicy = policyOver(() => ({ ...openPurchase(buyerBindings), prePaymentOpen: null }), sellerBinding);
  assert.equal(await refusal(vet, vetPolicy), 'cancellation-unknown', 'the first Vet write reaches its pre-payment hold');

  // The payment-evidence adapter carries no networkBinding; its write is approved, signed once and sent once under its reservation.
  const input = world.evidenceInput();
  await world.anchor(input);
  assert.equal((await world.reconcile(input)).status, 'applied');
  const [sign, ...moreSigns] = await world.ledger.signLines();
  assert.equal(moreSigns.length, 0, 'one sign authority');
  const adapter = JSON.parse(sign.requestBytes);
  assert.equal(adapter.content.kind, 'payment-evidence-storage-create');
  assert.equal(Object.hasOwn(adapter.content, 'networkBinding'), false);
  assert.equal((await world.ledger.linked(sign.reservationId)).length, 1, 'the signed write is linked to its reservation');
  assert.equal(world.node.broadcasts.length, 1, 'one transmission');

  // Controls over the same approved adapter request: a projected buyer endpoint that is not the verified one, and a buyer tuple member that is not the seller's.
  for (const [label, purchase] of [
    ['a buyer endpoint mismatch', { ...world.purchaseState.paid, sourceBinding: withId({ ...buyerBinding, endpoint: 'https://another-buyer-node.test.invalid/' }) }],
    ['a buyer tuple mismatch', { ...world.purchaseState.paid, ...Object.fromEntries(['sourceBinding', 'verifiedAgreementBinding'].map((key) => [key, withId({ ...buyerBinding, pinVersion: 'TEST-pin-2' })])) }],
  ]) {
    world.purchaseState.purchase = purchase;
    assert.equal(await world.approve(adapter), false, label);
    assert.equal((await world.ledger.lines()).findLast((line) => line.decision === 'rejected')?.policyReason, 'purchase', label);
  }
  assert.equal((await world.ledger.signLines()).length, 1, 'the controls add no sign authority');
});
