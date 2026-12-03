// The shipped seller purchase resolver over a real agent session: the buyer signs its Agreement CREATE, the agent's Agreement
// read authenticates that signature, and the agent retains the CREATE when it commits. Each malformed binding member must leave
// the purchase without authority before any payment observation; a valid one projects the binding the buyer signed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } from '@kynesyslabs/dacs';
import { demosNetworkBindingId, DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES } from '@kynesyslabs/dacs-client/node-wallet';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { buyer, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { fixtureRef, fixtureTxRef } from './helpers/local-anchor-fixture.mjs';
import { sourceBinding } from './helpers/d5-policy-fixtures.mjs';

const { sellerRecordsPurchaseResolver } = await import('../src/devnet-demo/seller-purchase-source.mjs');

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

// A real agent that committed after authenticating and retaining the buyer's signed Agreement CREATE for `binding`, and the
// shipped resolver over its durable session. `reads` counts payment observations.
async function retainedWorld(t, binding) {
  const f = await commitmentFixture(t), { agent, agreement } = await f.prepare();
  f.controls.read = (query) => {
    if (!buyerSigned(query.signedProjection)) return { disposition: 'rejected' };
    const row = f.controls.agreement;
    return { disposition: 'present', artifact: structuredClone(row.artifact), ref: fixtureRef(query.logicalAddress, contentHash(row.artifact)),
      native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) } };
  };
  const projection = signedAgreementCreate(agreement, binding);
  assert.equal((await agent.commit({ jobId: JOB, signedProjection: projection })).status, 'committed');
  assert.deepEqual(agent.durableSessionOf(JOB).agreementSignedProjection, projection, 'the agent retained the signed CREATE it authenticated');
  const reads = { count: 0 };
  const resolve = sellerRecordsPurchaseResolver({ sessionOf: (jobId) => agent.durableSessionOf(jobId), buyerAccess: () => ({ allowsWallet: () => true }), now: () => NOW,
    observePayment: (query) => { reads.count += 1; return { disposition: 'absent', jobId: query.jobId, agreementHash: query.agreementHash, observedAt: query.observedAt }; } });
  return { f, agent, agreement, resolve, reads };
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
