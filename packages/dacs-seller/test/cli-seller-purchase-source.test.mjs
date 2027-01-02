// The shipped seller purchase resolver over a real agent session: the buyer signs its Agreement CREATE, the agent's Agreement
// read authenticates that signature, and the agent retains the CREATE when it commits. Each malformed binding member must leave
// the purchase without authority before any payment observation; a valid one projects the binding the buyer signed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } from '@kynesyslabs/dacs';
import { demosNetworkBindingId, DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES } from '@kynesyslabs/dacs-client/node-wallet';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { buyer, JOB, NOW, seller as sellerWallet } from './helpers/protocol-fixture.mjs';
import { fixtureRef, fixtureTxRef } from './helpers/local-anchor-fixture.mjs';
import { address, artifactAuthority, buyer as policyBuyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

const { sellerRecordsPurchaseResolver } = await import('../src/devnet-demo/seller-purchase-source.mjs');
const { createOperatorBuyerAccess, keepPaidJobs } = await import('../src/devnet-demo/buyer-access.mjs');
const { policyRefusal, SELLER_POLICY_DEFAULTS, stillAuthorizedToSign } = await import('../src/devnet-demo/operator-approval.mjs');

const SETTLEMENT_PUBLICATION = Object.freeze({ policy: 'dacs-native-settlement-publication/v1', artifactKind: 'SettlementEvidence', phase: 'pay-dem',
  railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-buyer-settlement' });
// The buyer's own valid binding: the shared tuple of the fixture source, its own endpoint and authority, one publication declaration.
const BUYER_BINDING = Object.freeze({ ...sourceBinding, endpoint: 'https://buyer-node.test.invalid/', transportAuthority: 'TEST-buyer',
  bindingId: demosNetworkBindingId({ ...sourceBinding, endpoint: 'https://buyer-node.test.invalid/', transportAuthority: 'TEST-buyer' }),
  settlementPublication: SETTLEMENT_PUBLICATION });
const withId = (binding) => ({ ...binding, bindingId: demosNetworkBindingId(binding) });
const without = (record, name) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));

// The buyer's signed Agreement CREATE for `agreement`, carrying `binding` on the network and chain identity it names.
function signedAgreementCreate(agreement, binding) {
  const logicalAddress = fixedPriceAgreementLogicalAddress(agreement.jobId);
  const content = { type: 'storageProgram', from: buyer.address, network: binding.network, chainIdentity: binding.chainIdentity, nonce: 1, timestamp: NOW,
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName: logicalAddress, data: agreement,
      metadata: { logicalAddress, artifactKind: 'Agreement', contentHash: contentHash(agreement), networkBinding: binding } }] };
  const hash = sha256Hex(JSON.stringify(content));
  return { content, hash, signature: { type: 'ed25519', data: `0x${buyer.signBytes(Buffer.from(hash)).toString('hex')}` } };
}
// Whether `projection` is exactly what the buyer signed (Ed25519 signatures are deterministic, so the buyer's key reproduces them).
const buyerSigned = (projection) => projection?.hash === sha256Hex(JSON.stringify(projection.content))
  && projection.signature?.data === `0x${buyer.signBytes(Buffer.from(projection.hash)).toString('hex')}`;

// The agent's Agreement read authenticates only a CREATE the buyer signed.
function readOnlyBuyerSigned(f) {
  f.controls.read = (query) => {
    if (!buyerSigned(query.signedProjection)) return { disposition: 'rejected' };
    const row = f.controls.agreement;
    return { disposition: 'present', artifact: structuredClone(row.artifact), ref: fixtureRef(query.logicalAddress, contentHash(row.artifact)),
      native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) } };
  };
}
// The shipped resolver over `sessionOf`. `reads` counts payment observations, each an authoritative absence.
function observedResolver(sessionOf) {
  const reads = { count: 0 };
  const resolve = sellerRecordsPurchaseResolver({ sessionOf, buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW,
    observePayment: (query) => { reads.count += 1; return { disposition: 'absent', jobId: query.jobId, agreementHash: query.agreementHash, observedAt: query.observedAt }; } });
  return { resolve, reads };
}

// A real agent that committed after authenticating and retaining the buyer's signed Agreement CREATE for `binding`, and the
// shipped resolver over its durable session.
async function retainedWorld(t, binding) {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  readOnlyBuyerSigned(f);
  const projection = signedAgreementCreate(agreement, binding);
  assert.equal((await agent.commit({ jobId: JOB, signedProjection: projection })).status, 'committed');
  assert.deepEqual(agent.durableSessionOf(JOB).agreementSignedProjection, projection, 'the agent retained the signed CREATE it authenticated');
  return { f, agent, agreement, ...observedResolver((jobId) => agent.durableSessionOf(jobId)) };
}

// The durable session of a real agent while its commitment write is in flight, where the start factory's approver holds it:
// the agent has authenticated and retained the buyer's signed Agreement CREATE for `binding`, and stores no Agreement or
// commitment until the commitment is finalized.
async function heldCommitmentSession(t, binding) {
  const f = await commitmentFixture(t);
  let agent, held;
  f.native.publish = async () => { held = structuredClone(agent.durableSessionOf(JOB)); throw new Error('TEST commitment write held'); };
  const prepared = await f.prepare();
  agent = prepared.agent;
  readOnlyBuyerSigned(f);
  await assert.rejects(agent.commit({ jobId: JOB, signedProjection: signedAgreementCreate(prepared.agreement, binding) }));
  assert.deepEqual([typeof held.agreementHash, buyerSigned(held.agreementSignedProjection), held.agreement, held.commitment], ['string', true, undefined, undefined]);
  return held;
}

test('the shipped seller purchase resolver validates each independently mutated signed Agreement binding member before payment observation, keeps both draft bindings null, and projects a valid matching Agreement', async (t) => {
  await t.test('a valid signed binding projects both bindings and reads payment once', async (t) => {
    const w = await retainedWorld(t, BUYER_BINDING);
    const writes = w.f.local.writes.length, projection = await w.resolve(JOB);
    assert.deepEqual(projection.sourceBinding, BUYER_BINDING);
    assert.deepEqual(projection.verifiedAgreementBinding, BUYER_BINDING);
    assert.ok(Object.isFrozen(projection.verifiedAgreementBinding) && Object.isFrozen(projection.verifiedAgreementBinding.settlementPublication));
    assert.notEqual(projection.sourceBinding, projection.verifiedAgreementBinding, 'the two members are separate copies');
    assert.equal(projection.agreementHash, contentHash(w.agreement));
    assert.deepEqual([projection.paymentObserved, projection.paymentTxRef, w.reads.count], [false, null, 1]);
    assert.equal(w.f.local.writes.length, writes, 'resolving writes nothing');
  });
  await t.test('a draft with no retained signed CREATE keeps both bindings null and reads no payment', async (t) => {
    const w = await retainedWorld(t, BUYER_BINDING), session = w.agent.durableSessionOf(JOB);
    const draft = { jobId: JOB, proposal: structuredClone(session.proposal), buyerBundle: structuredClone(session.buyerBundle) };
    let observations = 0;
    const resolve = sellerRecordsPurchaseResolver({ sessionOf: () => draft, buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW, observePayment: () => { observations += 1; } });
    const projection = await resolve(JOB);
    assert.deepEqual([projection.agreementHash, projection.sourceBinding, projection.verifiedAgreementBinding, projection.paymentObserved, observations], [null, null, null, null, 0]);
  });
  const publication = (change) => ({ ...BUYER_BINDING, settlementPublication: change(SETTLEMENT_PUBLICATION) });
  for (const [label, binding] of [
    ['an extra core key', { ...BUYER_BINDING, TEST: 'TEST-extra' }],
    ['a missing core key', without(BUYER_BINDING, 'bindingVersion')],
    ['another source literal', { ...BUYER_BINDING, source: 'devnet-agreement-transport/v2' }],
    ['a bindingVersion that is not text', { ...BUYER_BINDING, bindingVersion: 1 }],
    ['a noncanonical bindingVersion', { ...BUYER_BINDING, bindingVersion: ' dacs-demos-network-binding/v1' }],
    ['a bindingId in upper case', { ...BUYER_BINDING, bindingId: BUYER_BINDING.bindingId.toUpperCase() }],
    ['a bindingId that is not the hash of the pin', { ...BUYER_BINDING, bindingId: sha256Hex('TEST another pin') }],
    ['a network that is not text', withId({ ...BUYER_BINDING, network: 7 })],
    ['a noncanonical network', withId({ ...BUYER_BINDING, network: 'Demos-Devnet' })],
    ['a noncanonical chainIdentity', withId({ ...BUYER_BINDING, chainIdentity: `0x${BUYER_BINDING.chainIdentity}` })],
    ['a pinVersion that is not text', withId({ ...BUYER_BINDING, pinVersion: 1 })],
    ['a noncanonical pinVersion', withId({ ...BUYER_BINDING, pinVersion: 'TEST pin' })],
    ['a query-bearing endpoint', withId({ ...BUYER_BINDING, endpoint: 'https://buyer-node.test.invalid/?node=1' })],
    ['an endpoint with a path', withId({ ...BUYER_BINDING, endpoint: 'https://buyer-node.test.invalid/rpc' })],
    ['an invalid transportAuthority', withId({ ...BUYER_BINDING, transportAuthority: 'TEST buyer!' })],
    ['a publication declaration missing a member', publication((d) => without(d, 'railId'))],
    ['a publication declaration with an extra member', publication((d) => ({ ...d, TEST: 'TEST-extra' }))],
    ['an altered publication declaration', publication((d) => ({ ...d, phaseIndex: 3 }))],
    ['a publication declaration with an invalid authority', publication((d) => ({ ...d, authority: '' }))],
    ['an unknown publication member', { ...BUYER_BINDING, refundPublication: { ...SETTLEMENT_PUBLICATION } }],
  ]) await t.test(`${label} leaves no purchase authority and reads no payment`, async (t) => {
    const w = await retainedWorld(t, binding);
    const projection = await w.resolve(JOB);
    assert.deepEqual([projection.sourceBinding, projection.verifiedAgreementBinding, projection.paymentObserved, projection.paymentTxRef], [null, null, null, null]);
    assert.equal(w.reads.count, 0, 'observePayment is never called');
  });

  // Each publication kind in turn: its valid declaration projects, and a missing, extra, altered or wrongly labelled one leaves no authority.
  const TP1_LABEL = `TP1-${'0123456789abcdef'.repeat(2)}`;
  const KINDS = [
    ['settlementPublication', SETTLEMENT_PUBLICATION, { policy: 'dacs-native-settlement-publication/v2' }],
    ['deliveryPublication', { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3, authority: 'TEST-buyer-delivery' },
      { phaseIndex: -1 }],
    ['demoArtifactPublication', { policy: DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: [...DEVNET_DEMO_ARTIFACT_TYPES], authority: 'TEST-RUN-buyer-run-01' },
      { artifactKinds: ['Listing'] }],
  ];
  for (const [key, valid, altered] of KINDS) {
    const bound = (declaration) => ({ ...BUYER_BINDING, [key]: declaration });
    const wrong = ['an unissued label', 'UNBOUND'], malformed = ['a malformed TP1- label', 'TP1-xyz'], upper = ['a TP1- label in upper case', TP1_LABEL.toUpperCase()];
    const lacking = ['no TEST- or TP1- prefix', 'buyer-authority'];
    await t.test(`a valid ${key} projects and reads payment once, with a TEST- or a canonical TP1- label`, async (t) => {
      for (const authority of [valid.authority, TP1_LABEL]) {
        const w = await retainedWorld(t, bound({ ...valid, authority }));
        const projection = await w.resolve(JOB);
        assert.deepEqual(projection.verifiedAgreementBinding?.[key], { ...valid, authority }, authority);
        assert.equal(w.reads.count, 1, authority);
      }
    });
    const cases = [
      [`${key} missing a member`, bound(without(valid, 'policy'))],
      [`${key} with an extra member`, bound({ ...valid, TEST: 'TEST-extra' })],
      [`${key} altered`, bound({ ...valid, ...altered })],
      [`${key} with an empty authority`, bound({ ...valid, authority: '' })],
      [`${key} with an authority that is not text`, bound({ ...valid, authority: 7 })],
      ...[wrong, malformed, upper, lacking].map(([label, authority]) => [`${key} with ${label}`, bound({ ...valid, authority })]),
    ];
    if (key === 'demoArtifactPublication') cases.push(['a demo artifact declaration with a TEST- label that is not run-scoped', bound({ ...valid, authority: 'TEST-buyer' })]);
    for (const [label, binding] of cases) await t.test(`${label} leaves no purchase authority and reads no payment`, async (t) => {
      const w = await retainedWorld(t, binding);
      const projection = await w.resolve(JOB);
      assert.deepEqual([projection.sourceBinding, projection.verifiedAgreementBinding, projection.paymentObserved, projection.paymentTxRef], [null, null, null, null]);
      assert.equal(w.reads.count, 0, 'observePayment is never called');
    });
  }
});

// The agent accepts a payment only once its commitment is finalized, so before then the absence of a payment is authoritative.
// The resolver over a buyer outside closed access: `paid` is what the seller's saved records say, `disposition` what the chain reading says.
function outsideResolver(sessionOf, paid, disposition) {
  const access = createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: sellerWallet.claim, buyerForJob: () => buyer.address });
  keepPaidJobs(access, () => paid);
  const reads = { count: 0 }, paymentTxRef = { kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 7 };
  const resolve = sellerRecordsPurchaseResolver({ sessionOf, buyerAccess: () => access, now: () => NOW, observePayment: (query) => {
    reads.count += 1;
    return { disposition, jobId: query.jobId, agreementHash: query.agreementHash, observedAt: query.observedAt, ...(disposition === 'verified' ? { paymentTxRef } : {}) };
  } });
  return { resolve, reads, paymentTxRef };
}

test('a purchase of a buyer outside closed access is read only once paid, and stays closed unless the chain verifies the payment again', async (t) => {
  const w = await retainedWorld(t, BUYER_BINDING), sessionOf = (jobId) => w.agent.durableSessionOf(jobId);
  const unpaid = outsideResolver(sessionOf, false, 'verified');
  assert.deepEqual([await unpaid.resolve(JOB), unpaid.reads.count], [false, 0]);
  assert.equal(await outsideResolver(sessionOf, true, 'absent').resolve(JOB), false);
  assert.equal((await outsideResolver(sessionOf, true, 'indeterminate').resolve(JOB)).paymentObserved, null);
  const paid = outsideResolver(sessionOf, true, 'verified'), projection = await paid.resolve(JOB);
  assert.deepEqual([projection.paymentObserved, projection.paymentTxRef, paid.reads.count], [true, paid.paymentTxRef, 1]);
});

test('before the commitment, a session with a verified signed Agreement CREATE and no stored Agreement reads payment not observed without calling the observer', async (t) => {
  const session = await heldCommitmentSession(t, BUYER_BINDING);
  for (const agreement of [undefined, null]) {
    const { resolve, reads } = observedResolver(() => ({ ...session, agreement }));
    const projection = await resolve(JOB);
    assert.deepEqual(projection.sourceBinding, BUYER_BINDING);
    assert.equal(projection.agreementHash, session.agreementHash);
    assert.deepEqual([projection.paymentObserved, projection.paymentTxRef, reads.count], [false, null, 0], `stored Agreement ${agreement}`);
  }
});

// Regression coverage: the agent stores the Agreement with the commitment, so a commitment without it is not read as unpaid.
test('a session with a commitment but no stored Agreement still reads payment as unknown', async (t) => {
  const w = await retainedWorld(t, BUYER_BINDING), session = w.agent.durableSessionOf(JOB);
  assert.ok(session.commitment);
  const projection = await observedResolver(() => ({ ...session, agreement: undefined })).resolve(JOB);
  assert.deepEqual([projection.paymentObserved, projection.paymentTxRef], [null, null]);
});

// Regression coverage: without a valid signed binding there is no purchase authority, before the commitment as after it.
test('before the commitment, a session with an agreementHash but an absent or invalid signed binding reads payment as unknown without calling the observer', async (t) => {
  const session = await heldCommitmentSession(t, BUYER_BINDING), invalid = structuredClone(session.agreementSignedProjection);
  invalid.content.data[1].metadata.networkBinding.bindingId = sha256Hex('TEST another pin');
  for (const [label, signed] of [['absent', undefined], ['invalid', invalid]]) {
    const { resolve, reads } = observedResolver(() => ({ ...session, agreementSignedProjection: signed }));
    const projection = await resolve(JOB);
    assert.deepEqual([projection.agreementHash, projection.sourceBinding, projection.paymentObserved, projection.paymentTxRef, reads.count],
      [session.agreementHash, null, null, null, 0], label);
  }
});

test('the policy holds, not refuses, a pre-payment commit write for a pre-commitment session the resolver reads as payment not observed', async (t) => {
  const session = await heldCommitmentSession(t, BUYER_BINDING), { resolve } = observedResolver(() => session), p = await resolve(JOB);
  const policy = { address, seller: p.seller, sourceBinding, artifactAuthority, listingPin: () => p.listingPin, resolvePurchase: resolve,
    paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor };
  const commit = requestFor({ artifactKind: 'FinalityCommitmentRecord', job: JOB, writer: p.seller, artifact: { agreementHash: p.agreementHash,
    listingRef: p.listingPin, parties: [p.buyer, p.seller], signature: { algorithm: 'ed25519', signer: p.seller, value: 'A'.repeat(86) } } });
  assert.equal(await policyRefusal(commit, policy, SELLER_POLICY_DEFAULTS), 'cancellation-unknown');
});

// The same seller records and policy inputs on both paths. Only the fixed order has a signed CREATE.
function purchaseCase(pattern) {
  const jobId = JOBS[0], calls = [];
  const agreement = { jobId, derivedFromPattern: pattern, listingRef: pin, terms: { price: { currency: 'DEM', amount: '2.3' } },
    parties: [{ role: 'buyer', primaryClaim: policyBuyer }, { role: 'seller', primaryClaim: seller }] };
  const agreementHash = contentHash(agreement), { network, chainIdentity } = sourceBinding;
  const session = { jobId, buyerBundle: { presentedBy: policyBuyer }, agreementHash };
  if (pattern === 'fixed-price') {
    session.agreement = agreement;
    session.commitment = { record: { pattern } };
    session.agreementSignedProjection = { content: { network, chainIdentity, data: ['storageProgram', { metadata: { networkBinding: sourceBinding } }] } };
  }
  const options = {
    sessionOf: id => { calls.push(['session', id]); return session; },
    buyerAccess: () => ({ allowsWallet: wallet => { calls.push(['buyer', wallet]); return true; } }),
    now: () => { calls.push('clock'); return NOW; },
    observePayment: query => { calls.push(['observe', query]); return { ...query, disposition: 'verified', paymentTxRef: PAYMENT_TX_REF }; },
    resolveLocalAgreement: () => { calls.push('local'); return { agreement, agreementHash, chainIdentity }; },
    liveBinding: () => { calls.push('binding'); return sourceBinding; },
    talkAllowed: () => { calls.push('talk'); return true; },
    verifyCommitment: () => { calls.push('verify'); return { valid: true, chainIdentity }; },
  };
  const policy = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: sellerRecordsPurchaseResolver(options) };
  const request = requestFor({ artifactKind: 'FinalityCommitmentRecord', job: jobId, artifact: { pattern, agreementHash } });
  return { jobId, agreement, agreementHash, session, options, calls, policy, request };
}

test('fixed-price approval keeps its projection, read sequence and refusal with RFQ hooks present', async () => {
  const { jobId, agreement, agreementHash, calls, policy, request } = purchaseCase('fixed-price');
  // Captured before price talks, with this fixture. Check both the observer input and the complete answer.
  const reads = [['session', jobId], ['buyer', '0x' + '1'.repeat(64)], 'clock',
    ['observe', { jobId, agreementHash, agreement, observedAt: NOW, fresh: true }], 'clock'];
  assert.deepEqual(await policy.resolvePurchase(jobId), {
    jobId, seller, buyer: policyBuyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
    agreementHash, amountOs: '2300000000', paymentObserved: true, paymentTxRef: PAYMENT_TX_REF, prePaymentOpen: null,
  });
  assert.deepEqual(calls.splice(0), reads);
  assert.equal(await policyRefusal(request, policy, SELLER_POLICY_DEFAULTS), 'payment-already-observed');
  assert.deepEqual(calls, reads);
});

test('a matching RFQ reaches the cancellation hold only with current talk authority on the live chain', async () => {
  const { jobId, options, calls, policy, request } = purchaseCase('rfq');
  policy.purchaseKind = 'rfq';
  assert.equal(await policyRefusal(request, policy, SELLER_POLICY_DEFAULTS), 'cancellation-unknown');
  assert.deepEqual(calls, [['session', jobId], 'local', ['buyer', '0x' + '1'.repeat(64)], 'binding', 'talk']);
  for (const talkAllowed of [() => false, () => 'true', () => { throw new Error('unreadable'); }]) {
    policy.resolvePurchase = sellerRecordsPurchaseResolver({ ...options, talkAllowed });
    assert.equal(await stillAuthorizedToSign(request, policy, true), 'purchase');
  }
});

test('a fixed CREATE mixed with an RFQ record stops before any authority lookup', async () => {
  const { jobId, session, agreementHash, policy, calls } = purchaseCase('fixed-price');
  session.commitment.record.pattern = 'rfq';
  assert.deepEqual(await policy.resolvePurchase(jobId), {
    jobId, seller: null, buyer: null, listingPin: null, sourceBinding: null, verifiedAgreementBinding: null,
    agreementHash, amountOs: null, paymentObserved: null, paymentTxRef: null, prePaymentOpen: null,
  });
  assert.deepEqual(calls, [['session', jobId]]);
});

test('a missing local Agreement after adoption refuses even a previously held vet write as time advances', async () => {
  const { jobId, options, policy, calls } = purchaseCase('rfq');
  const vet = requestFor({ artifactKind: 'CompositeVerificationRecord', job: jobId });
  let at = NOW;
  for (const resolveLocalAgreement of [() => null, () => ({}), () => { throw new Error('unreadable'); }]) {
    policy.resolvePurchase = sellerRecordsPurchaseResolver({ ...options, resolveLocalAgreement, now: () => at });
    assert.equal(await policyRefusal(vet, policy, SELLER_POLICY_DEFAULTS), 'purchase');
    at += 86_400_000;
    assert.equal(await stillAuthorizedToSign(vet, policy, true), 'purchase');
  }
  assert.deepEqual(calls, Array(6).fill(['session', jobId]));
});

test('a fixed two-sided proposal has no purchase before the draft, while an unresolved range stays held', async () => {
  const session = { jobId: JOB, stage: 'proposed', proposal: null, buyerBundle: {}, buyerBundleHash: sha256Hex('buyer'), twoSidedProfile: true };
  const { resolve, reads } = observedResolver(() => session);
  assert.equal(await resolve(JOB), null);
  session.agreementSignatureKey = 'signature:' + sha256Hex('draft');
  session.agreementSignatureProposalHash = sha256Hex('proposal');
  session.railPinSigned = true;
  assert.equal(await resolve(JOB), null);
  const range = { jobId: JOB, stage: 'proposed', agreementHash: sha256Hex('range') };
  // A seller with price talks passes their readers. Without them the resolver is that of a fixed price.
  const held = sellerRecordsPurchaseResolver({ sessionOf: () => range, buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW,
    observePayment: () => assert.fail('no payment is read'), resolveLocalAgreement: async () => null });
  assert.equal((await held(JOB)).paymentObserved, null);
  assert.equal(await observedResolver(() => range).resolve(JOB), null);
  assert.equal(reads.count, 0);
});
