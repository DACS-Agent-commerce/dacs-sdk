import { onWindowDeployment } from './helpers/order-deployment.mjs';
// `dacs-seller start`'s capability factory and the purchase binding rule its policy applies to every write it approves.
// The factory confirms the stored Listing from chain before it opens anything, builds each capability in a named step and hands
// the host the production wallet session, its approval cell and the six session capabilities. The seller's write and the
// buyer's Agreement share the chain tuple; the buyer's own endpoint and transport authority are the ones its verified Agreement
// CREATE signed. Buyer bindings come from the shipped purchase resolver over a retained signed Agreement CREATE.
// The ledger world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
//
// The purchase tests drive a buyer through a host the real factory composed (cli-start-purchase-world.mjs). They use these
// stand-ins, each because the real piece cannot run against the scripted node:
// - the Listing-revocation answer: the port's own check answers `unavailable` for every Listing, because the scripted node
//   cannot prove the revocation marker absent; the stand-in reads that one answer as an active Listing
//   (cli-start-factory-stand-ins.mjs, the same reading as seller-session-host-world.mjs);
// - a Listing signed at the scripted node's clock and adopted as stage 5;
// - the buyer's Agreement CREATE, signed by the test buyer and served by the fixture node, which holds no buyer writes;
// - the buyer's transfer, answered by the purchase world's node reads, which the scripted node does not hold.
// The approvers' purchase resolver and the session builder are the real ones, recorded through the same test-only redirect.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Server, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, finalityCommitmentAddress, identityBundleHash } from '@kynesyslabs/dacs';
import { address, agreementHash, artifactAuthority, buyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0, transportBinding } from './helpers/d5-policy-fixtures.mjs';
import { DEPLOYMENT_OBSERVED_AT } from './helpers/recorded-testnet-node.mjs';
import { approverCalls, installFactoryStandIns, resolutions, resolverBuilds, sellerAgentCalls, sessionBuilds, walletSessionCalls } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported: the session capabilities the factory's hook builds, the
// purchases its approvers resolve and the wallet sessions it creates, each recorded.
installFactoryStandIns();

const { JOB } = await import('./helpers/protocol-fixture.mjs');
const { agreementAgentWorld, retainedWorld, signedAgreementCreate } = await import('./helpers/signed-agreement-world.mjs');
const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger, policyRefusal, SELLER_POLICY_DEFAULTS, stillAuthorizedToSign, stillOpenBeforePayment } = await import('../src/devnet-demo/operator-approval.mjs');
const { ledgerWorld } = await import('./helpers/seller-node-wallet-ledger-world.mjs');
const { ENDPOINT, jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');
const { shippedBuildEvidence, shippedEvidenceReader } = await import('./helpers/shipped-build-evidence.mjs');
const { railSteward } = await import('./helpers/rail-authority-fixture.mjs');
const { entryFor } = await import('./helpers/enrollment-signing.mjs');
const { answerEnrollmentProofs, FIXTURE_RECEIPT_FEE_CEILINGS, TEST_ENROLLMENT_KEY, startWorld } = await import('./helpers/cli-start-world.mjs');
const { commandWorld, fixtureIdentity } = await import('./helpers/listing-publish-command-world.mjs');
const { LISTING_ID, completeConfig, directorySnapshot, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { sessionCapabilityInputs, startCliFixtureNode } = await import('./helpers/cli-fixture-node.mjs');
const { buyer: fixtureBuyer, seller: fixtureSeller, testWallet } = await import('./helpers/protocol-fixture.mjs');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { listeningOnFreePort } = await import('./helpers/cli-start-hooks.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { parseSellerConfig, sellerEnrollmentTrustPin } = await import('../src/cli/config.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { publishListingStage, readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { assertConfigMatchesListing, capabilityStep, createSellerCapabilityFactory, listenerOptions } = await import('../src/cli/seller-composition.mjs');
const { createSellerApprovers } = await import('../src/cli/seller-approvers.mjs');
const { approvalPaths } = await import('../src/cli/approval-files.mjs');
const { loadServiceProducer } = await import('../src/cli/service-producer.mjs');
const { createSellerEnrollmentSource } = await import('../src/cli/seller-enrollment-source.mjs');
const { buildSessionCapabilities } = await import('../src/cli/testnet-capabilities.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');
const { signedListingValid } = await import('../src/devnet-demo/listing.mjs');
const { startSellerHost } = await import('../src/host.mjs');
const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');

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

test('the purchase rule keeps P15b2bp3\'s shared-tuple refusals: a buyer binding with one changed tuple member, each member in turn, and a missing buyer binding refuse `purchase` with zero signatures and sends; reverting `purchaseState` to the Base whole-object `same(p.sourceBinding, policy.sourceBinding)` or dropping P15b2bp3\'s tuple check fails this test', async (t) => {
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

const SESSION_MEMBERS = ['agreementAnchor', 'demDeliveryContext', 'nativeDemDelivery', 'railAuthority', 'readCommitmentReceipt', 'sessionAdmission'];
const PUBLICATIONS = ['deliveryPublication', 'demoArtifactPublication', 'settlementPublication'];
const ISSUANCE_JOURNALS = ['node2-transport.sqlite', 'seller-artifacts.sqlite'];
const JOURNALS = [...ISSUANCE_JOURNALS, 'seller-payment-evidence.sqlite'];
const RESERVED_JOURNAL = 'seller-wallet.sqlite';
const APPROVAL_LEDGER = 'seller-approvals.jsonl';
const ADMISSION_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 1024 });
const UNAVAILABLE = 'seller_capability_unavailable';
const refusalOf = (work) => work.then(() => assert.fail('TEST the start was expected to refuse'), (error) => error);
const parsed = (config) => parseSellerConfig(Buffer.from(JSON.stringify(config)));
const lockPresent = (directory) => existsSync(join(directory, SELLER_STATE_LOCK_FILE));
const journalsIn = (directory) => [...JOURNALS, RESERVED_JOURNAL].filter((name) => existsSync(join(directory, name)));
const revokedEntry = (claim) => ({ ...entryFor(claim, 'registry row 41 revoked at block 120310'), revoked: true });
const named = (error) => ({ code: error.code, capability: error.capability });

// The factory's options over `world`'s node: the identity that made its key, the wall clock, a test-signed rail record, the
// reviewed build's deployment evidence and the production enrollment source; `changes` replace any.
const factoryOptions = (world, changes = {}) => ({ identity: world.identity, now: () => Date.now(),
  railAuthority: railSteward().railAuthority(), readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => Date.now() } }),
  enrollmentSourceFactory: createSellerEnrollmentSource, fetchImpl: world.node.fetch, ...changes });

// startSellerHost over `world`'s data directory with the factory `build`, on a free port of the host's own choosing.
const hostOver = (world, build) => onWindowDeployment(startSellerHost, { dataDirectory: world.dataDirectory, buildCapabilities: async (lease) => listeningOnFreePort(await build(lease)) });

// hostOver with the factory for `config` (the world's seller.json, parsed) and `changes`.
const startHost = (world, changes = {}, config = parsed(world.config)) => hostOver(world, createSellerCapabilityFactory(config, factoryOptions(world, changes)));

// Runs `work(host)` over a host started for `world`, then closes the host, also when `work` fails.
async function withHost(world, work, changes) {
  const host = await startHost(world, changes);
  try { return await work(host); } finally { await host.close(); }
}

// A new data directory `init` made with the fixture mnemonic, beside nothing else.
async function initializedDirectory(t) {
  const parent = mkdtempSync(join(tmpdir(), 'TEST-start-factory-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  await runInit({ dataDirectory, identity: fixtureIdentity, stdout: sink() });
  return dataDirectory;
}

/**
 * A seller whose key `init` made from the fixture mnemonic and whose Listing `listing publish` published on the world's node,
 * with seller.json completed for start: the test enrollment key and the fixture fee ceilings. The node
 * answers enrollment proofs (`enrollment`, answerEnrollmentProofs' control). With `journals: false` the data directory is a
 * fresh one holding only that Listing's stage 5, adopted, and no journal at all.
 */
async function publishedWorld(t, { journals = true } = {}) {
  t.mock.method(Date, 'now', () => DEPLOYMENT_OBSERVED_AT);
  const publisher = await commandWorld(t);
  await publisher.run();
  let { dataDirectory } = publisher;
  if (!journals) {
    dataDirectory = await initializedDirectory(t);
    // Each stage record, published again as its own fields: the record's format, stage and listing id are the stage file's.
    for (const record of await readListingPublication(publisher.dataDirectory, LISTING_ID)) {
      const fields = Object.fromEntries(Object.entries(record).filter(([key]) => !['format', 'stage', 'listingId'].includes(key)));
      await publishListingStage(dataDirectory, record.listingId, record.stage, fields);
    }
  }
  const config = { ...publisher.config, dataDirectory, keyPath: join(dataDirectory, 'seller-key.json'), enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey,
    receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } };
  writeConfig(dataDirectory, config);
  return { ...publisher, dataDirectory, config, identity: fixtureIdentity, enrollment: answerEnrollmentProofs(publisher.node) };
}

test('start refuses, naming it, when a required capability cannot be built, and leaves nothing open', async (t) => {
  const world = await publishedWorld(t);
  const withoutKey = parsed(Object.fromEntries(Object.entries(world.config).filter(([key]) => key !== 'enrollmentAttestationKey')));
  assert.throws(() => createSellerCapabilityFactory(withoutKey, factoryOptions(world)), { code: 'seller_config_incomplete', field: 'enrollmentAttestationKey' },
    'a missing enrollment key refuses before the factory exists');
  assert.throws(() => createSellerCapabilityFactory(parsed(world.config), factoryOptions(world, { now: 'TEST-not-a-clock' })), TypeError);
  // The production enrollment source, each one the factory opens recorded with whether it was closed.
  const sources = [];
  const recordedSource = (options) => {
    const source = createSellerEnrollmentSource(options), opened = { closed: false };
    sources.push(opened);
    return { entriesFor: source.entriesFor, close: () => { opened.closed = true; return source.close(); } };
  };
  for (const [capability, changes] of [
    ['enrollmentSource', { enrollmentSourceFactory: () => { throw new TypeError('TEST enrollment source refused'); } }],
    ['walletSession', { enrollmentSourceFactory: recordedSource, readDeploymentEvidence: 'TEST-not-a-reader' }],
    ['railAuthority', { enrollmentSourceFactory: recordedSource, railAuthority: null }],
  ]) {
    const refusal = await refusalOf(startHost(world, changes));
    assert.deepEqual(named(refusal), { code: UNAVAILABLE, capability }, `${capability}: ${refusal.message}`);
    assert.equal(refusal.cause?.name, 'TypeError', `${capability}: the build's own error is the cause`);
    assert.deepEqual(sellerDiagnostic(refusal.code, refusal), { code: UNAVAILABLE, capability }, `${capability}: the closed projection names it`);
    assert.ok(sources.every((opened) => opened.closed), `${capability}: every enrollment source the factory opened was closed`);
    assert.equal(lockPresent(world.dataDirectory), false, `${capability}: the state lock is released`);
  }
  await withHost(world, async (host) => assert.equal(host.phase(), 'running', 'nothing was left open: the next start serves'));
});

test('start refuses without a published Listing confirmed by chain readback', async (t) => {
  const world = await startWorld(t);
  const unread = await refusalOf(startHost(world, { fetchImpl: startCliFixtureNode(t).node.fetch }));
  assert.equal(unread.code, 'listing_publication_unconfirmed', 'a stored stage 5 the chain does not hold refuses');
  rmSync(join(world.dataDirectory, 'listing'), { recursive: true });
  const unpublished = await refusalOf(startHost(world));
  assert.equal(unpublished.code, 'seller_listing_unpublished');
  assert.deepEqual(sellerDiagnostic(unpublished.code, unpublished), { code: 'seller_listing_unpublished' });
  assert.deepEqual(journalsIn(world.dataDirectory), [], 'no journal was opened');
  assert.equal(existsSync(join(world.dataDirectory, APPROVAL_LEDGER)), false, 'no approval ledger was written');
  assert.equal(lockPresent(world.dataDirectory), false);
});

test('start confirms the seller\'s own Listing CREATE signed over the hash alone in the activation window by the seller\'s journals, and refuses it without them', async (t) => {
  const world = await startWorld(t, { node: { observe: ({ node }) => { node.blockOf = () => 120; } } }), { hash } = world.published.projection;
  const activated = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 100 } }, chainId: 1337 };
  const fetchImpl = async (url, init) => (String(init?.body).includes('getNetworkInfo') ? jsonResponse(ok(activated)) : world.node.fetch(url, init));
  // The enrollment source comes after the Listing: its refusal ends a start that confirmed it.
  const start = () => refusalOf(startHost(world, { fetchImpl, enrollmentSourceFactory: () => { throw new TypeError('TEST enrollment source refused'); } }));
  assert.equal((await start()).code, 'listing_publication_unconfirmed');
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const input = { logicalAddress: world.published.logicalAddress, artifact: world.listing, artifactKind: 'Listing', writer: world.listing.seller.identity.presentedBy };
  const rows = [['TEST/source', { hash, signedTransaction: world.published.projection }], ['demo/artifact/TEST-listing', { stage: 'verified', hash, input }]];
  for (const [index, name] of ISSUANCE_JOURNALS.entries()) {
    const journal = openDurableWalletJournal({ path: join(world.dataDirectory, name), mode: 'create' });
    try { await journal.put(...rows[index]); } finally { await journal.close(); }
  }
  const confirmed = await start();
  assert.notEqual(confirmed.code, 'listing_publication_unconfirmed', confirmed.message);
  assert.equal(world.node.broadcasts.length, 0);
  assert.equal(lockPresent(world.dataDirectory), false);
});

test('start accepts manual approval mode: the factory opens the private approval channel, a stop closes it with no approval or ledger line, and an approver that cannot be built leaves its opened channel closed', async (t) => {
  const world = await publishedWorld(t), manual = { ...world.config, sellerApproval: { mode: 'manual' } };
  writeConfig(world.dataDirectory, manual);
  const { root, pending, decisions } = approvalPaths(world.dataDirectory), ledgerPath = join(world.dataDirectory, APPROVAL_LEDGER);
  // The Listing publication wrote the ledger's first lines.
  const ledgerBefore = readFileSync(ledgerPath, 'utf8');
  const host = await startHost(world, {}, parsed(manual));
  try {
    assert.equal(host.phase(), 'running', 'a manual seller.json starts');
    for (const directory of [root, pending, decisions]) assert.equal(statSync(directory).mode & 0o777, 0o700, `${directory} is private`);
  } finally { await host.close(); }
  assert.deepEqual(readdirSync(pending), [], 'no ask was left behind');
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBefore, 'neither approver wrote a ledger line');
  assert.equal(lockPresent(world.dataDirectory), false);

  // The channel opens before the approvers, so a construction refusal closes it; its directories stay, with no ask in them.
  const dataDirectory = await initializedDirectory(t);
  await assert.rejects(createSellerApprovers({ config: parsed({ ...completeConfig(dataDirectory), sellerApproval: { mode: 'manual' } }), dataDirectory, claim: 'TEST-not-a-claim',
    listing: fixtureListing(fixtureSeller, { now: T0 }), buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: () => null },
    observePayment: () => null, artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0 }), /claim/i, 'the approver refuses its claim');
  const refused = approvalPaths(dataDirectory);
  assert.equal(existsSync(refused.root), true, 'the approval channel was opened before the approvers');
  assert.deepEqual(readdirSync(refused.pending), [], 'and closed with no ask left behind');
});

test('start refuses a relative or missing text module, or one whose export is not a function, before listening; loading checks the import and the exported function, and the producer checks each call\'s result', async (t) => {
  const world = await startWorld(t);
  const modulePath = (name) => join(world.parent, name);
  writeFileSync(modulePath('not-a-function.mjs'), 'export default \'TEST text\';\n');
  writeFileSync(modulePath('asynchronous.mjs'), 'export default async () => \'TEST text\';\n');
  writeFileSync(modulePath('text.mjs'), 'export default ({ agreement }) => `TEST report for ${agreement.jobId}`;\n');
  const config = parsed(world.config);
  for (const [label, path, cause] of [['a relative path', 'TEST-module.mjs', { name: 'TypeError' }], ['a missing module', modulePath('missing.mjs'), { code: 'ERR_MODULE_NOT_FOUND' }],
    ['an export that is not a function', modulePath('not-a-function.mjs'), { name: 'TypeError' }]]) {
    const refusal = await refusalOf(startHost(world, {}, { ...config, service: { kind: 'text-module', modulePath: path } }));
    assert.deepEqual(named(refusal), { code: UNAVAILABLE, capability: 'deliverableProducer' }, label);
    for (const [key, value] of Object.entries(cause)) assert.equal(refusal.cause?.[key], value, `${label}: ${refusal.cause?.message}`);
    assert.deepEqual(journalsIn(world.dataDirectory), [], `${label}: nothing was opened`);
    assert.equal(lockPresent(world.dataDirectory), false, label);
  }
  const seller = world.listing.seller.identity.presentedBy;
  const purchase = { agreement: { jobId: JOBS[0], listingRef: listingPin(world.listing) }, listing: world.listing, settlementId: 'TEST-settlement' };
  const asynchronous = await loadServiceProducer({ kind: 'text-module', modulePath: modulePath('asynchronous.mjs') }, seller);
  assert.throws(() => asynchronous(purchase), { name: 'TypeError', message: /synchronously/ }, 'a promise is refused when the producer is called');
  const text = await loadServiceProducer({ kind: 'text-module', modulePath: modulePath('text.mjs') }, seller);
  assert.equal(text(purchase).content.text, `TEST report for ${JOBS[0]}`);
  assert.equal((await loadServiceProducer(config.service, seller))(purchase).content.text, config.service.text, 'the fixed text');
});

test('start refuses a Listing missing or differing in expectedSizeBytes and checks text-module sizes before opening journals', async (t) => {
  const missingWorld = await startWorld(t, { listing(listing) {
    delete listing.offering.deliverable.expectedSizeBytes;
    const { signature, ...draft } = listing;
    signature.value = fixtureSeller.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url');
  } });
  assert.equal(signedListingValid(missingWorld.listing, fixtureSeller.claim), true);
  const missingRefusal = await refusalOf(startHost(missingWorld));
  assert.equal(missingRefusal.code, 'listing_expected_size_mismatch');
  assert.equal(missingRefusal.detail, 'missing-size');
  assert.match(missingRefusal.message, /publish with a new listingId/);
  assert.deepEqual(sellerDiagnostic(missingRefusal.code, missingRefusal), { code: 'listing_expected_size_mismatch', detail: 'missing-size', hint: 'publish-with-new-listing-id' });
  assert.deepEqual(journalsIn(missingWorld.dataDirectory), []);

  const wrongWorld = await startWorld(t, { listing(listing) {
    listing.offering.deliverable.expectedSizeBytes = 1024;
    const { signature, ...draft } = listing;
    signature.value = fixtureSeller.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url');
  } });
  const wrongRefusal = await refusalOf(startHost(wrongWorld));
  assert.equal(wrongRefusal.code, 'listing_expected_size_mismatch');
  assert.equal(wrongRefusal.hint, 'restore-published-service');
  assert.match(wrongRefusal.message, /restore the text or module this Listing was published with/);
  assert.deepEqual(journalsIn(wrongWorld.dataDirectory), []);

  // Text module checks in start: varying module without service.expectedSizeBytes is refused naming it; mismatched member names both numbers.
  const modWorld = await startWorld(t);
  const modConfig = parsed(modWorld.config);
  const varyingMod = join(modWorld.parent, 'start-varying.mjs');
  writeFileSync(varyingMod, `let n = 0; export default () => 's'.repeat(++n * 5);\n`);
  const missingMember = await refusalOf(startHost(modWorld, {}, { ...modConfig, service: { kind: 'text-module', modulePath: varyingMod } }));
  assert.equal(missingMember.code, 'service_report_size_required');
  assert.equal(missingMember.hint, 'restore-published-service');
  assert.match(missingMember.message, /service\.expectedSizeBytes/);
  assert.deepEqual(journalsIn(modWorld.dataDirectory), []);

  const equalMod = join(modWorld.parent, 'start-equal.mjs');
  writeFileSync(equalMod, `export default () => ${JSON.stringify(modConfig.service.text)};\n`);
  const measured = modWorld.listing.offering.deliverable.expectedSizeBytes;
  const declared = measured + 9;
  const mismatchMember = await refusalOf(startHost(modWorld, {}, { ...modConfig, service: { kind: 'text-module', modulePath: equalMod, expectedSizeBytes: declared } }));
  assert.equal(mismatchMember.code, 'service_report_size_mismatch');
  assert.equal(mismatchMember.hint, 'restore-published-service');
  assert.match(mismatchMember.message, new RegExp(String(declared)));
  assert.match(mismatchMember.message, new RegExp(String(measured)));
  assert.deepEqual(journalsIn(modWorld.dataDirectory), []);
});

test('a Listing published through listing publish from seller.json signs a purchase proposal with no hand-set size', async (t) => {
  const { ed25519Sign, privateKeyFromSeed, sha256Hex } = await import('@kynesyslabs/dacs');
  const { commandWorld } = await import('./helpers/listing-publish-command-world.mjs');
  const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
  const { createSellerAgent } = await import('../src/dacs/seller-agent.mjs');
  const { agreementInput } = await import('../src/dacs/purchase-protocol.mjs');
  const { SELLER_REQUIREMENT } = await import('../src/devnet-demo/agreement-context.mjs');
  const { createDemDeliveryContext } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
  const { createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
  const { deriveWalletIdentity } = await import('../src/cli/node-identity.mjs');
  const { FIXTURE_MNEMONIC } = await import('./helpers/seller-node-wallet-world.mjs');
  const { buyer, RECEIPT_FEE_CEILINGS } = await import('./helpers/protocol-fixture.mjs');
  const { railSteward } = await import('./helpers/rail-authority-fixture.mjs');
  const { agentSigning } = await import('./helpers/agent-signing.mjs');
  const { createSessionAdmissionFixture } = await import('./helpers/session-admission-fixture.mjs');
  const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
  const { HOST_CONTEXT_CALLBACKS, presentContextAnswer } = await import('./helpers/host-context-callbacks.mjs');
  const { proposalForInput } = await import('./helpers/proposal-admission-fixture.mjs');

  const w = await commandWorld(t);
  await w.run();
  const stages = await readListingPublication(w.dataDirectory, w.config.listing.listingId);
  const published = stages[4].listing;
  const producer = await loadServiceProducer(w.config.service, w.claim);
  const derived = await deriveWalletIdentity(FIXTURE_MNEMONIC);
  const privateKey = privateKeyFromSeed(Uint8Array.from(derived.privateKey.subarray(0, 32)));
  derived.privateKey.fill(0);
  const signBytes = (bytes) => Buffer.from(ed25519Sign(bytes, privateKey));
  const signer = { claim: w.claim, sign: signBytes };
  const nowMs = published.validity.notBefore + 60_000;
  const store = createSellerTransportStore({ path: join(w.parent, 'proposal-transport.sqlite'), now: () => nowMs, generation: 'TEST-publish-proposal' });
  t.after(() => store.close());
  const durableDir = join(w.parent, 'agent-durable');
  mkdirSync(durableDir, { mode: 0o700 });
  const admission = createSessionAdmissionFixture({ seller: { claim: w.claim, sign: signBytes }, buyer: { claim: buyer.claim, sign: buyer.signBytes }, now: () => nowMs });
  const contexts = new Map();
  const demDeliveryContext = createDemDeliveryContext({
    authority: 'TEST-publish-proposal',
    resolveBuyer: async (scope) => presentContextAnswer(scope),
    resolveSeller: async ({ jobId }) => (contexts.has(jobId) ? { disposition: 'present', value: structuredClone(contexts.get(jobId)) } : { disposition: 'indeterminate', reason: 'missing' }),
    ...HOST_CONTEXT_CALLBACKS,
  });
  const agent = await createSellerAgent({
    ...agentSigning(signer),
    listing: published,
    durableDirectory: durableDir,
    observeDemosTransfer: async () => ({ status: 'absent' }),
    now: () => nowMs,
    agreementAnchor: { source: 'TEST-publish-proposal/agreement', readAgreement: async () => ({ disposition: 'absent' }) },
    nativeArtifactAnchor: { writer: w.claim, publish: async () => { throw new Error('unexpected'); }, readRetained: async () => ({ status: 'absent' }), verifyReceipt: async () => 'valid' },
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:1', anchorEvidence: async () => { throw new Error('unexpected'); }, fetchImpl: async () => { throw new Error('unexpected'); } }),
    demDeliveryContext,
    deliverableProducer: producer,
    deliverySchemaVerifier: { schemaUrl: published.offering.deliverable.schemaUrl, verify: () => ({ disposition: 'valid' }) },
    railAuthority: railSteward().railAuthority(),
    receiptFeeCeilings: RECEIPT_FEE_CEILINGS,
    closedBootstrapGate: () => null,
    contextRequest: () => true,
    sessionAdmission: admission.sessionAdmission,
    challengeLedger: store.challenges,
  });
  t.after(() => agent.close());
  const scopeHash = sha256Hex(`TEST-scope:${JOB}`);
  const { sessionNonce } = store.challenges.issue({ jobId: JOB, buyer: buyer.claim }, scopeHash);
  const buyerBundleBase = { bundleVersion: '1', presentedBy: buyer.claim, presentedAt: nowMs - 1000, sessionNonce, claims: [{ ref: buyer.claim }] };
  const buyerBundleHash = identityBundleHash(buyerBundleBase);
  const buyerBundle = { ...buyerBundleBase, presentation: { kind: 'per-claim', signatures: [{ ref: buyer.claim, signature: buyer.signBytes(Buffer.from(`dacs-bundle-presentation:v1:${buyerBundleHash}`)).toString('base64url') }] } };
  const attempt = store.challenges.attempt({ path: 'context', nonce: sessionNonce, jobId: JOB, buyer: buyer.claim, challengeScopeHash: scopeHash, presentationHash: sha256Hex(canonicalize(buyerBundle)) });
  const admitted = await agent.admitSessionPresentation({ jobId: JOB, bundle: buyerBundle, nonce: sessionNonce });
  assert.equal(store.challenges.accept(attempt.owner, sessionNonce, {
    buyerBundleText: canonicalize(buyerBundle), buyerBundleHash, admission: structuredClone(admitted), admittedAt: nowMs,
    firstAdmission: { challengeExpiresAt: store.challenges.retained(sessionNonce).expiresAt, generatedAt: nowMs, checkedAt: nowMs },
  }), true);
  const base = agreementInput({ jobId: JOB, listing: published, buyerBundle, generatedAt: nowMs });
  const buyerRef = await admission.vetRecord(JOB, buyer.claim, buyerBundle, { requirement: published.buyerRequirement });
  const sellerRef = await admission.vetRecord(JOB, w.claim, published.seller.identity, { requirement: SELLER_REQUIREMENT });
  const actual = { ...base, buyer: { ...base.buyer, vetRecordRef: buyerRef }, seller: { ...base.seller, vetRecordRef: sellerRef } };
  contexts.set(JOB, { input: structuredClone(actual), vetRequirements: [
    { vetRecordRef: buyerRef, evaluatedParty: buyer.claim, verifier: w.claim, requirement: published.buyerRequirement, freshness: [], dealSpecific: [] },
    { vetRecordRef: sellerRef, evaluatedParty: w.claim, verifier: buyer.claim, requirement: SELLER_REQUIREMENT, freshness: [], dealSpecific: [] },
  ] });
  const request = await proposalForInput(actual, w.claim);
  const answer = await agent.receiveProposal(request);
  assert.equal(answer.disposition, 'complete', JSON.stringify(answer));
  assert.equal(typeof answer.contribution.signature.value, 'string');
  const delivered = producer({ agreement: { jobId: JOB, listingRef: listingPin(published) }, listing: published, settlementId: `demos:${'11'.repeat(32)}` });
  assert.equal(published.offering.deliverable.expectedSizeBytes, Buffer.byteLength(canonicalize(delivered), 'utf8'));
});

test('a configured publicOrigin or represented term that differs from the authenticated published Listing is refused before serving', async (t) => {
  const world = await startWorld(t);
  const config = parsed(world.config);
  assert.doesNotThrow(() => assertConfigMatchesListing(config, world.listing), 'the unchanged seller.json describes the Listing');
  for (const [field, changed] of [
    ['publicOrigin', { ...config, publicOrigin: 'https://another-seller.example.invalid' }],
    ['listing.title', { ...config, listing: { ...config.listing, title: 'TEST another title' } }],
    ['listing.priceDem', { ...config, listing: { ...config.listing, priceDem: '2.00' } }],
    ['publicOrigin,listing.tags', { ...config, publicOrigin: 'https://another-seller.example.invalid', listing: { ...config.listing, tags: ['TEST-other'] } }],
  ]) {
    const refusal = await refusalOf(startHost(world, {}, changed));
    assert.deepEqual({ name: refusal.name, code: refusal.code, field: refusal.field }, { name: 'SellerConfigError', code: 'seller_config_listing_mismatch', field }, field);
    assert.deepEqual(journalsIn(world.dataDirectory), [], `${field}: nothing was opened`);
    assert.equal(lockPresent(world.dataDirectory), false, field);
  }
});

test('start\'s Listing confirmation goes through the production passive reader over a bounded fixture transport: a pending, missing, malformed or mismatched answer refuses before serving, the confirmation invokes no wallet or recovery entry point, and it leaves the anchor, source and wallet journals byte-identical', async (t) => {
  const world = await publishedWorld(t);
  const { node } = world;
  const stage5 = (await readListingPublication(world.dataDirectory, LISTING_ID)).at(-1);
  const programPath = `/storage-program/${stage5.reference.nativeAddress}`;
  const program = await (await node.fetch(new URL(programPath, ENDPOINT).href, { method: 'GET' })).json();
  const create = [...node.applied.values()].find((tx) => tx.content?.data?.[1]?.metadata?.artifactKind === 'Listing');
  const json = (value, init) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { ...init, headers: { 'content-type': 'application/json' } });
  const answers = {
    pending: (row) => (row.body?.params?.[0]?.message === 'getTxByHash' ? json({ result: 200, response: { ...create, status: 'pending' } }) : undefined),
    missing: (row) => (row.body === null && new URL(row.url).pathname === programPath ? json('{}', { status: 404 }) : undefined),
    malformed: (row) => (row.body === null && new URL(row.url).pathname === programPath ? json('{"success":') : undefined),
    oversized: (row) => (row.body === null && new URL(row.url).pathname === programPath ? json(`"${'x'.repeat(2 * 1024 * 1024)}"`) : undefined),
    mismatched: (row) => (row.body === null && new URL(row.url).pathname === programPath
      ? json({ ...program, data: { ...program.data, offering: { ...program.data.offering, title: 'TEST another title' } } }) : undefined),
  };
  const answerOthers = node.intercept;
  let replace = null;
  node.intercept = async (row) => (await replace?.(row)) ?? answerOthers(row);
  const effects = () => ({ signatures: world.signatures.length, confirms: node.confirms.length, broadcasts: node.broadcasts.length });
  const before = { files: directorySnapshot(world.dataDirectory), effects: effects() };
  for (const [label, answer] of Object.entries(answers)) {
    replace = answer;
    const refusal = await refusalOf(startHost(world));
    assert.equal(refusal.code, 'listing_publication_unconfirmed', `${label}: ${refusal.message}`);
    assert.deepEqual(directorySnapshot(world.dataDirectory), before.files, `${label}: every journal and record is byte-identical`);
    assert.deepEqual(effects(), before.effects, `${label}: no transaction was signed, confirmed or sent`);
    assert.equal(lockPresent(world.dataDirectory), false, label);
  }
  replace = null;
  await withHost(world, async (host) => assert.equal(host.phase(), 'running', 'the unchanged answer confirms the Listing and the host serves'));
});

test('start takes new orders only while the deployment record outlasts the Listing\'s order deadline and 26 hours', async (t) => {
  const world = await publishedWorld(t), { deadlineSecAfterCommit } = world.config.listing;
  const needed = deadlineSecAfterCommit * 1000 + 26 * 3_600_000, authority = new URL(world.config.publicOrigin).host;
  for (const [label, left, expected] of [['an hour more than that left', needed + 3_600_000, []], ['an hour less than that left', needed - 3_600_000, ['deployment_record_ending']]]) {
    const observedAt = Date.now() + left - 30 * 86_400_000;
    const changes = { readDeploymentEvidence: async () => shippedBuildEvidence({ endpoint: ENDPOINT, observedAt }) };
    await withHost(world, async (host) => {
      const { ready, causes } = await (await fetchAsHost({ authority })(`${host.url}/ready`)).json();
      assert.deepEqual([ready, causes], [expected.length === 0, expected], label);
    }, changes);
  }
});

test('start refuses a stage 5 and chain Listing whose component signature is missing, malformed, by another signer or cryptographically invalid, inside an authentically signed CREATE whose receipt authenticates, in the factory\'s shared confirmation before the anchors, journals and agent are built, so the agent\'s own later validation is never reached; the valid control serves', async (t) => {
  const variants = {
    missing: (listing) => { delete listing.signature; },
    malformed: (listing) => { listing.signature = { algorithm: 'ed25519', signer: fixtureSeller.claim, value: 'TEST-not-a-signature' }; },
    'another signer': (listing) => {
      const { signature, ...draft } = listing;
      listing.signature = { ...signature, signer: fixtureBuyer.claim, value: fixtureBuyer.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url') };
    },
    invalid: (listing) => { listing.signature = { ...listing.signature, value: fixtureSeller.signBytes(Buffer.from('TEST other bytes')).toString('base64url') }; },
  };
  for (const [name, change] of Object.entries(variants)) {
    const world = await startWorld(t, { listing: change });
    assert.equal(signedListingValid(world.listing, fixtureSeller.claim), false, name);
    assert.deepEqual(world.stage5.listing, world.listing, `${name}: stage 5 holds the Listing the chain holds`);
    const reader = createPassiveListingReader({ endpoint: world.endpoint, fetchImpl: world.node.fetch });
    const outer = await reader.readPublishedListing({ logicalAddress: world.stage5.logicalAddress, writer: fixtureSeller.claim });
    await reader.close();
    assert.deepEqual({ status: outer.status, state: outer.receipt.state, disposition: outer.receipt.observationDisposition },
      { status: 'present', state: 'finalized', disposition: 'established' }, `${name}: the CREATE authenticates`);
    const refusal = await refusalOf(startHost(world));
    assert.equal(refusal.code, 'seller_listing_signature_invalid', `${name}: ${refusal.message}`);
    assert.deepEqual(sellerDiagnostic(refusal.code, refusal), { code: 'seller_listing_signature_invalid' });
    assert.deepEqual(journalsIn(world.dataDirectory), [], `${name}: no anchor, journal or agent store was built`);
    assert.equal(existsSync(join(world.dataDirectory, 'seller')), false, `${name}: the agent's directory was never made`);
    assert.equal(lockPresent(world.dataDirectory), false, name);
  }
  const control = await publishedWorld(t);
  await withHost(control, async (host) => assert.equal(host.phase(), 'running', 'the valid control serves'));
});

test('with the production wallet session the host takes the payment-evidence pair from the finalized session and admits the composition\'s six post-finalize capabilities; the port has all three publication policies and the stages admit a current enrollment but refuse a revoked one', async (t) => {
  const world = await publishedWorld(t);
  const build = createSellerCapabilityFactory(parsed(world.config), factoryOptions(world));
  let result;
  const host = await hostOver(world, async (lease) => (result = await build(lease)));
  try {
    assert.equal(['nativePaymentEvidence', 'reconcilePaymentEvidence'].some((name) => Object.hasOwn(result, name)), false, 'the factory supplies no payment-evidence pair');
    const { args: [inputs], result: building } = sessionBuilds.at(-1);
    assert.equal(inputs.walletSession, result.walletSession, 'the hook builds over the factory\'s own port');
    assert.equal(typeof inputs.session.paymentEvidence.reconcilePaymentEvidence, 'function', 'the finalized session holds the pair the host takes');
    assert.ok(inputs.session.nativePaymentEvidence);
    const capabilities = await building;
    assert.deepEqual(Object.keys(capabilities).sort(), SESSION_MEMBERS);
    assert.equal(capabilities.sessionAdmission, result.walletSession.sessionAdmission);
    assert.equal(capabilities.readCommitmentReceipt, result.walletSession.readCommitmentReceipt);
    const binding = inputs.session.transport.transportBinding;
    assert.deepEqual(PUBLICATIONS.filter((name) => typeof binding[name]?.policy === 'string'), PUBLICATIONS, 'the port declares the three publication policies');
    assert.equal(host.phase(), 'running');
    const query = { jobId: JOBS[0], buyer: fixtureBuyer.claim, buyerBundleHash: 'd'.repeat(64), sessionNonce: 'TEST-nonce', seller: world.claim, listingPin: host.listingPin,
      profile: structuredClone(SELLER_PROFILE) };
    assert.equal((await capabilities.sessionAdmission.admit(query, ADMISSION_LIMITS)).disposition, 'admitted', 'a current enrollment');
    world.enrollment.entries = (claim) => [revokedEntry(claim)];
    assert.deepEqual(await capabilities.sessionAdmission.admit(query, ADMISSION_LIMITS), { disposition: 'not-admitted' }, 'a revoked enrollment');
  } finally { await host.close(); }
});

test('a clean first start creates the transport, artifact and payment-evidence journals; restart opens their retained records with reserved seller-wallet.sqlite absent, while a partial transport/artifact pair or the reserved filename refuses unchanged', async (t) => {
  const world = await publishedWorld(t, { journals: false });
  const path = (name) => join(world.dataDirectory, name);
  assert.deepEqual(journalsIn(world.dataDirectory), [], 'the adopted Listing alone');
  await withHost(world, async () => assert.deepEqual(journalsIn(world.dataDirectory), JOURNALS, 'the first start creates the three journals'));
  const created = Object.fromEntries(JOURNALS.map((name) => [name, statSync(path(name)).ino]));
  await withHost(world, async () => {
    assert.deepEqual(Object.fromEntries(JOURNALS.map((name) => [name, statSync(path(name)).ino])), created, 'the restart opens the same files');
    assert.equal(existsSync(path(RESERVED_JOURNAL)), false);
  });
  const aside = (name, to) => { for (const file of readdirSync(world.dataDirectory).filter((entry) => entry.startsWith(name))) renameSync(path(file), join(world.parent, `${file}.${to}`)); };
  for (const [label, change, restore] of [
    ...ISSUANCE_JOURNALS.map((name) => [`${name} alone missing`, () => aside(name, 'TEST-aside'), () => {
      for (const file of readdirSync(world.parent).filter((entry) => entry.startsWith(name) && entry.endsWith('.TEST-aside'))) renameSync(join(world.parent, file), path(file.slice(0, -'.TEST-aside'.length)));
    }]),
    ['the reserved filename', () => writeFileSync(path(RESERVED_JOURNAL), ''), () => rmSync(path(RESERVED_JOURNAL))],
  ]) {
    change();
    const before = directorySnapshot(world.dataDirectory);
    const refusal = await refusalOf(startHost(world));
    assert.deepEqual(named(refusal), { code: UNAVAILABLE, capability: 'walletSession' }, label);
    assert.deepEqual(directorySnapshot(world.dataDirectory), before, `${label}: the directory is unchanged`);
    restore();
  }
  await withHost(world, async (host) => assert.equal(host.phase(), 'running', 'the restored pair opens again'));
});

test('through the factory\'s `capabilityStep`, test-only constructor failures name `nativeDemDelivery` and `demDeliveryContext` separately, preserving each raw cause', async (t) => {
  const { inputs } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const { authority } = inputs.walletSession;
  const moved = { ...inputs.walletSession, authority: { ...authority, context: () => ({ ...authority.context(), connectionId: 'TEST-another-connection' }) } };
  const delivery = await refusalOf(buildSessionCapabilities({ ...inputs, walletSession: moved }, { step: capabilityStep }));
  assert.deepEqual(named(delivery), { code: UNAVAILABLE, capability: 'nativeDemDelivery' });
  assert.equal(delivery.cause.code, (await refusalOf(buildSessionCapabilities({ ...inputs, walletSession: moved }))).code, 'the raw token refusal is the cause');
  assert.match(String(delivery.cause.code), /^tp1_/);
  const context = await refusalOf(buildSessionCapabilities({ ...inputs, key: { claim: inputs.key.claim } }, { step: capabilityStep }));
  assert.deepEqual(named(context), { code: UNAVAILABLE, capability: 'demDeliveryContext' });
  assert.equal(context.cause.name, 'TypeError');
  assert.match(context.cause.message, /must belong to the seller/, 'the raw provider refusal is the cause');
  for (const refusal of [delivery, context]) assert.deepEqual(sellerDiagnostic(refusal.code, refusal), named(refusal));
  assert.deepEqual(Object.keys(await buildSessionCapabilities(inputs, { step: capabilityStep })).sort(), SESSION_MEMBERS, 'the step resolves each member it builds');
});

test('before its binding the approval cell refuses every authorization member naming approval and forwards retained open, settle and revocationGeneration to the shared ledger; a missing binding and a bind after stop refuse', async (t) => {
  const dataDirectory = await initializedDirectory(t);
  const config = parsed({ ...completeConfig(dataDirectory), enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey, receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } });
  const never = (name) => () => assert.fail(`TEST ${name} is not called before the binding`);
  const { approve, bindSourceBinding, stop } = await createSellerApprovers({ config, dataDirectory, claim: fixtureSeller.claim, listing: fixtureListing(fixtureSeller, { now: T0 }),
    buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: never('sessionOf') }, observePayment: never('observePayment'),
    artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0 });
  t.after(() => stop());
  const unavailable = { code: UNAVAILABLE, capability: 'approval' };
  const request = requestFor();
  for (const [member, call] of [['approve', () => approve(request)], ['confirm', () => approve.confirm({})], ['settle', () => approve.settle(request, 'released')],
    ['releaseUnsent', () => approve.releaseUnsent(request)], ['retained.prepare', () => approve.retained.prepare(request)], ['retained.reopen', () => approve.retained.reopen('TEST-id')],
    ['retained.confirm', () => approve.retained.confirm({ ledgerId: 'TEST-id', requestText: '{}' }, {})]]) await assert.rejects(call(), unavailable, member);
  assert.equal(await approve.retained.open(JSON.stringify(request)), null, 'open answers from the ledger by the exact bytes');
  assert.deepEqual(await approve.approvedCreateRequests({ seller: fixtureSeller.claim, address, sourceBinding }), [], 'the ledger\'s approved CREATEs are read');
  const generation = approve.retained.revocationGeneration();
  const settling = approve.retained.settle({ ledgerId: 'TEST-unknown-id', requestText: '{}' }, 'released', 'TEST restart recovery');
  assert.equal(approve.retained.revocationGeneration(), generation + 1, 'a release moves the generation before its first await');
  await assert.rejects(settling, { code: 'approval_reservation_unavailable' }, 'the ledger, not the gate, answers an unknown id');
  assert.throws(() => bindSourceBinding(null), unavailable, 'a missing binding');
  await stop();
  assert.throws(() => bindSourceBinding(sourceBinding), unavailable, 'a bind after stop');
  assert.equal(approve.retained.revocationGeneration(), generation + 1, 'the generation still answers after stop');
});

test('the approval cell carries every member of the composed approval, and before its binding reconcile completes an included approval from the shared ledger', async (t) => {
  const dataDirectory = await initializedDirectory(t);
  const config = parsed({ ...completeConfig(dataDirectory), enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey, receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } });
  const evidencePath = join(dataDirectory, APPROVAL_LEDGER);
  const seedPolicy = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy' },
    policy: policyOver(() => paidPurchase(bindings)) });
  const bindings = await resolvedBindings(t, sourceBinding), request = requestFor();
  const composed = composeSellerApproval({ mode: 'policy', policy: seedPolicy, manual: () => true });
  assert.equal(await composed(request), true, 'a policy-approved write opens an approval that is not yet completed');
  await seedPolicy.stop();
  const never = (name) => () => assert.fail(`TEST ${name} is not called before the binding`);
  const { approve, stop } = await createSellerApprovers({ config, dataDirectory, claim: fixtureSeller.claim, listing: fixtureListing(fixtureSeller, { now: T0 }),
    buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: never('sessionOf') }, observePayment: never('observePayment'),
    artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0 });
  t.after(() => stop());
  assert.deepEqual(Object.keys(approve).filter((name) => name !== 'endSignal').sort(), Object.keys(composed).sort(), 'the cell has each member of the composed approval and the channel\'s end signal');
  assert.deepEqual(Object.keys(approve.retained).sort(), Object.keys(composed.retained).sort(), 'and of its retained lifecycle');
  const openRows = () => parsePolicyLedger(readFileSync(evidencePath, 'utf8')).rows.filter((row) => row.signAuthorized);
  assert.equal(openRows()[0].outcome, null);
  assert.deepEqual(await approve.reconcile(async (included) => { assert.deepEqual(included, request); return true; }), { released: [], held: [] });
  assert.equal(openRows()[0].outcome, 'spent', 'the included approval is completed from the ledger the policy decided in');
});

test('the listener options carry seller.json\'s publicOrigin, and a tls listener reads its certificate and key files, refusing one over 64 KiB', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-listener-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [certificatePath, privateKeyPath] = ['TEST-cert.pem', 'TEST-key.pem'].map((name) => join(directory, name));
  writeFileSync(certificatePath, 'TEST certificate');
  writeFileSync(privateKeyPath, 'TEST private key');
  const publicOrigin = 'https://seller.example.invalid';
  assert.deepEqual(await listenerOptions({ publicOrigin, listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 } }), { mode: 'proxy', host: '127.0.0.1', port: 8080, publicOrigin });
  const tls = { publicOrigin, listener: { mode: 'tls', host: '192.0.2.1', port: 8443, certificatePath, privateKeyPath } };
  const options = await listenerOptions(tls);
  assert.deepEqual({ ...options, tls: { cert: options.tls.cert.toString(), key: options.tls.key.toString() } },
    { mode: 'tls', host: '192.0.2.1', port: 8443, publicOrigin, tls: { cert: 'TEST certificate', key: 'TEST private key' } });
  writeFileSync(privateKeyPath, 'x'.repeat(65_537));
  await assert.rejects(listenerOptions(tls), { name: 'TypeError', message: /over its 65536-byte limit/ });
});

// The approval ledger's sign-authorization, wallet-asked and attempt-outcome line formats; every other line is an approval evidence line.
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const ATTEMPT_FORMAT = 'dacs-node2-seller-policy-attempt/v1';
const requestOf = (line) => (typeof line.requestBytes === 'string' ? JSON.parse(line.requestBytes) : null);
const deliverableAddress = (jobId) => `dacs4:deliverable:${jobId}`;
const addressOf = (tx) => tx.content?.data?.[1]?.metadata?.logicalAddress;
const broadcastsAt = (world, logicalAddress) => world.node.broadcasts.filter((tx) => addressOf(tx) === logicalAddress);
const accessAnswer = (check) => { try { check(); return 'accepted'; } catch (error) { return error.code; } };

// What one ledger line records: a policy decision (`refused:<reason>` or `confirmed`), a manual answer, a sign authorization, the
// wallet about to be asked for the signature (`asked`), or an attempt's outcome (`<outcome>:<reason>`).
function ledgerStep(line) {
  if (line.format === SIGN_FORMAT) return 'sign';
  if (line.format === ASKED_FORMAT) return 'asked';
  if (line.format === ATTEMPT_FORMAT) return line.reason ? `${line.outcome}:${line.reason}` : line.outcome;
  if (line.approvalMode !== 'policy') return `manual:${line.decision}`;
  return line.decision === 'approved' ? 'confirmed' : `refused:${line.policyReason}`;
}

// The ledger lines of the write of `artifactKind` for `jobId`, in order, the outcome lines that name it by its hash included.
function writeLines(world, artifactKind, jobId) {
  const { lines } = world.ledger();
  const hashes = new Set(lines.filter((line) => requestOf(line)?.content?.artifactKind === artifactKind && requestOf(line).content.jobId === jobId).map((line) => line.approvalHash));
  return lines.filter((line) => hashes.has(line.approvalHash));
}

// Makes the ledger's append after `skip` more fail with EIO, once: each append opens the ledger 'a+'.
function failLedgerAppend(t, skip) {
  const { openSync } = fs;
  let left = skip;
  const restore = () => {
    if (fs.openSync !== failing) return;
    fs.openSync = openSync;
    syncBuiltinESMExports();
  };
  const failing = (path, flags, ...rest) => {
    if (flags === 'a+' && left-- === 0) {
      restore();
      throw Object.assign(new Error('TEST ledger append failed'), { code: 'EIO' });
    }
    return openSync(path, flags, ...rest);
  };
  fs.openSync = failing;
  syncBuiltinESMExports();
  t.after(restore);
}

// A job of `started` driven to its commitment and its payment, each answer checked.
async function paidJob(started) {
  const job = await started.buyer.agree(started.buyer.newJobId());
  const committed = await started.buyer.commit(job.jobId);
  assert.equal(committed.body.status, 'committed', JSON.stringify(committed.body));
  const paid = await started.buyer.pay(job.jobId);
  assert.equal(paid.body.status, 'payment-evidenced', JSON.stringify(paid.body));
  return { job, paid };
}

// Group reads by what was requested. A repeat can return a different answer.
function measureNodeReads(calls) {
  const counts = new Map();
  for (const { body, url } of calls) {
    const call = body?.params?.[0];
    if (call?.extra === 'confirmTx' || call?.extra === 'broadcastTx') continue;
    const fact = body === null ? new URL(url).pathname : canonicalize(body);
    counts.set(fact, (counts.get(fact) ?? 0) + 1);
  }
  const reads = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return { reads, distinct: counts.size, repeats: reads - counts.size, repeated: [...counts].filter(([, count]) => count > 1) };
}

test('the scripted seller reports node reads per proposal and payment request', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const requests = channel('http.server.request.start'), measured = [];
  // The buyer prepares its payment evidence before posting. Count only the server's request interval.
  const start = ({ request, response }) => {
    if (![DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.payments].includes(request.url)) return;
    const offset = world.node.calls.length;
    response.once('finish', () => measured.push({ path: request.url, calls: world.node.calls.slice(offset) }));
  };
  requests.subscribe(start);
  t.after(() => requests.unsubscribe(start));
  await paidJob(started);
  for (const { path, calls } of measured) {
    const result = measureNodeReads(calls);
    t.diagnostic(JSON.stringify({ path, ...result }));
    assert.ok(result.reads > 0);
  }
  assert.deepEqual(measured.map(({ path }) => path), [DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.payments]);
});

test('a policy-approved write within the limits signs once, with its ledger reservation linked', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const { job, paid } = await paidJob(started);
  const addresses = { SettlementEvidence: paid.body.evidenceAddress, Deliverable: deliverableAddress(job.jobId) };
  for (const [kind, logicalAddress] of Object.entries(addresses)) {
    const lines = writeLines(world, kind, job.jobId), [sign] = lines.filter((line) => line.format === SIGN_FORMAT);
    // A payment evidence authorization is a retained one, which the wallet's own reservation accounts for: it has no `asked` line.
    const steps = kind === 'Deliverable' ? ['sign', 'asked', 'confirmed'] : ['sign', 'confirmed'];
    assert.deepEqual(lines.map(ledgerStep).slice(0, steps.length), steps, `${kind}: the policy approved it with no hold`);
    assert.equal(lines.filter((line) => line.format === SIGN_FORMAT).length, 1, `${kind}: one sign authority`);
    assert.ok(lines.every((line) => line.attemptId === undefined), `${kind}: no held attempt`);
    assert.ok(BigInt(sign.totalOs) <= BigInt(SELLER_POLICY_DEFAULTS.maxWriteTotalOs), `${kind}: within the per-write ceiling`);
    const confirmed = lines.find((line) => ledgerStep(line) === 'confirmed');
    assert.deepEqual([confirmed.reservationId, confirmed.policyReason, typeof confirmed.confirmation], [sign.reservationId, null, 'object'], `${kind}: the confirmation names its reservation`);
    assert.equal(world.ledger().rows.filter((row) => row.signAuthorized && row.reservationId === sign.reservationId).length, 1, `${kind}: the parsed ledger links one sign authority`);
    assert.equal(world.manual.asked.filter((shown) => shown.request.content.artifactKind === kind).length, 0, `${kind}: no manual ask`);
    assert.equal(broadcastsAt(world, logicalAddress).length, 1, `${kind}: sent once`);
  }
  assert.equal(world.signatures.length, world.node.broadcasts.length, 'one signature for each write sent');
  assert.equal(new Set(world.node.broadcasts.map(addressOf)).size, world.node.broadcasts.length, 'no write was sent twice');
});

test('a policy-held pre-payment write goes to the composed manual approver under the hold\'s attemptId: approve signs once with the linked attempt and reservation, and decline releases it with no signature', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const approved = await started.buyer.agree(started.buyer.newJobId());
  assert.equal((await started.buyer.commit(approved.jobId)).body.status, 'committed');
  const lines = writeLines(world, 'FinalityCommitmentRecord', approved.jobId), [hold] = lines;
  assert.deepEqual(lines.map(ledgerStep), ['refused:cancellation-unknown', 'manual:approved', 'sign', 'asked', 'confirmed', 'spent']);
  const [, , sign, asked, confirmed, spent] = lines;
  assert.ok(lines.every((line) => line === asked || line.attemptId === hold.attemptId), 'every line but the wallet-asked one names the hold\'s attemptId');
  assert.deepEqual([asked.reservationId, confirmed.reservationId, spent.reservationId], [sign.reservationId, sign.reservationId, sign.reservationId],
    'the wallet-asked line, the confirmation and the completion name the sign authority');
  assert.deepEqual(world.manual.asked.filter((shown) => shown.request.content.artifactKind === 'FinalityCommitmentRecord').map((shown) => shown.approvalHash), [hold.approvalHash],
    'the manual approver was asked once, for the held bytes');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(approved.jobId)).length, 1, 'signed and sent once');

  world.manual.answer = (shown) => shown.request.content.artifactKind !== 'FinalityCommitmentRecord';
  const declined = await started.buyer.agree(started.buyer.newJobId());
  const signatures = world.signatures.length;
  assert.equal((await started.buyer.commit(declined.jobId)).status, 503, 'a declined commitment is not committed');
  const declinedLines = writeLines(world, 'FinalityCommitmentRecord', declined.jobId);
  assert.deepEqual(declinedLines.map(ledgerStep), ['refused:cancellation-unknown', 'manual:rejected', 'released:manual-declined']);
  assert.ok(declinedLines.every((line) => line.attemptId === declinedLines[0].attemptId), 'the release names the declined hold');
  assert.equal(world.signatures.length, signatures, 'nothing was signed');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(declined.jobId)).length, 0, 'nothing was sent');
});

test('a failed sign-authorization write signs nothing and decides the write again as a new hold', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const job = await started.buyer.agree(started.buyer.newJobId());
  const signatures = world.signatures.length;
  let failed = false;
  world.manual.answer = (shown) => {
    // The manual answer is appended first; the sign authorization's append after it fails, once.
    if (!failed && shown.request.content.artifactKind === 'FinalityCommitmentRecord') { failed = true; failLedgerAppend(t, 1); }
    return true;
  };
  assert.equal((await started.buyer.commit(job.jobId)).body.status, 'committed', 'the new hold is approved and committed');
  const lines = writeLines(world, 'FinalityCommitmentRecord', job.jobId);
  assert.deepEqual(lines.map(ledgerStep), ['refused:cancellation-unknown', 'manual:approved', 'released:sign-authorization-failed',
    'refused:cancellation-unknown', 'manual:approved', 'sign', 'asked', 'confirmed', 'spent']);
  const [first, second] = [lines[0].attemptId, lines[3].attemptId], [sign, asked] = lines.slice(5);
  assert.notEqual(first, second, 'the write is decided again under a new hold');
  assert.ok(lines.slice(0, 3).every((line) => line.attemptId === first) && lines.slice(3).every((line) => line === asked || line.attemptId === second));
  assert.equal(asked.reservationId, sign.reservationId, 'the wallet-asked line names the new hold\'s sign authority');
  assert.equal(world.manual.asked.filter((shown) => shown.request.content.artifactKind === 'FinalityCommitmentRecord').length, 2, 'the new hold is asked again');
  assert.equal(world.signatures.length, signatures + 1, 'only the new hold\'s authority signed');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 1);
});

test('a confirmation that differs from the approved request keeps its sign line held and broadcasts nothing', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const job = await started.buyer.agree(started.buyer.newJobId()), logicalAddress = finalityCommitmentAddress(job.jobId);
  // The node confirms the commitment CREATE with one more OS of network fee than the request the operator approved.
  world.node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'confirmTx' || addressOf(call.data) !== logicalAddress) return undefined;
    const transaction = structuredClone(call.data), fee = transaction.content.transaction_fee;
    transaction.content.transaction_fee = { ...fee, network_fee: String(BigInt(fee.network_fee) + 1n) };
    return jsonResponse(ok({ data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null, transaction },
      signature: { type: 'ed25519', data: `0x${'5'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } }));
  };
  assert.equal((await started.buyer.commit(job.jobId)).status, 503);
  const lines = writeLines(world, 'FinalityCommitmentRecord', job.jobId), sign = lines.find((line) => line.format === SIGN_FORMAT);
  assert.deepEqual(lines.map(ledgerStep), ['refused:cancellation-unknown', 'manual:approved', 'sign', 'asked']);
  assert.equal(lines.at(-1).reservationId, sign.reservationId, 'the asked line names the sign authority, which nothing ends');
  assert.equal(world.node.confirms.filter((tx) => addressOf(tx) === logicalAddress).length, 1, 'the node was asked to confirm once');
  assert.equal(broadcastsAt(world, logicalAddress).length, 0, 'nothing was broadcast');
});

test('a write above the per-write ceiling is refused in policy and in manual composition with zero signatures', async (t) => {
  // Each seller write here debits 3 DEM; seller.json sets both approvers' per-write ceiling one OS below that.
  const world = await purchaseWorld(t, { config: (config) => ({ ...config, sellerApproval: { mode: 'policy', maxWriteTotalOs: '2999999999' } }) });
  const started = await world.start();
  await assert.rejects(started.buyer.admit(started.buyer.newJobId()), /context request was refused: 503/);
  const [vet, ...more] = world.ledger().lines;
  assert.deepEqual([ledgerStep(vet), requestOf(vet).content.artifactKind, vet.totalOs, more.length], ['refused:operator-fee-budget', 'CompositeVerificationRecord', '3000000000', 0],
    'the first Vet write is refused in policy, with no hold');
  assert.equal(await started.approve(requestOf(vet)), false, 'the composed approval refuses the same bytes');
  assert.deepEqual(world.ledger().lines.slice(1).map(ledgerStep), ['refused:operator-fee-budget']);
  assert.equal(world.manual.asked.length, 0, 'the manual approver was never asked');
  assert.deepEqual([world.signatures.length, world.node.broadcasts.length], [0, 0], 'nothing was signed or sent');
});

// Each `jobId`'s seller Vet record, read from what the seller sent: the CompositeVerificationRecord that evaluates the seller.
const sellerVetRecords = (world, jobIds) => jobIds.map((jobId) => world.node.broadcasts.map((tx) => tx.content.data[1])
  .find((write) => write.metadata?.artifactKind === 'CompositeVerificationRecord' && write.data.jobId === jobId && write.data.evaluatedParty === world.signer.claim)?.data);

// Asserts that each job's seller Vet record, the seller in its context answer and its Agreement use `listing`'s identity bundle.
function assertListingBundle(world, jobs, listing) {
  const bundleHash = identityBundleHash(listing.seller.identity), records = sellerVetRecords(world, jobs.map(({ jobId }) => jobId));
  for (const [job, record] of jobs.map((job, at) => [job, records[at]])) {
    assert.deepEqual([record.bundleHash, record.signature.signer], [bundleHash, world.signer.claim], `${job.jobId}: the seller Vet record`);
    assert.equal(canonicalize(job.context.input.seller.identityBundle), canonicalize(listing.seller.identity), `${job.jobId}: the context answer`);
    assert.equal(job.agreement.parties.find((party) => party.role === 'seller').bundleHash, bundleHash, `${job.jobId}: the Agreement`);
  }
}

test('both seller Vet records use the published Listing\'s identity bundle', async (t) => {
  const world = await purchaseWorld(t), started = await world.start();
  const jobs = [await started.buyer.agree(started.buyer.newJobId()), await started.buyer.agree(started.buyer.newJobId())];
  assertListingBundle(world, jobs, world.listing);
});

test('start with an adopted stage 5, and every local anchor, source and wallet journal empty, serves its retained Listing byte for byte after a fresh passive readback against its reference, and both seller Vet records use that Listing\'s identity bundle', async (t) => {
  const world = await purchaseWorld(t);
  assert.equal(world.stage5.origin, 'adopted');
  assert.deepEqual([...journalsIn(world.dataDirectory), ...[APPROVAL_LEDGER, 'seller-party-vet.sqlite'].filter((name) => existsSync(join(world.dataDirectory, name)))], [],
    'no anchor, source, wallet or approval journal exists');
  const [retained] = (await readListingPublication(world.dataDirectory, LISTING_ID)).filter((record) => record.stage === 5);
  const readsBefore = world.listingProgram.reads;
  const started = await world.start();
  assert.ok(world.listingProgram.reads > readsBefore, 'the start read the Listing back from chain');
  assert.deepEqual(started.host.listingPin, listingPin(retained.listing), 'the host serves the retained Listing\'s pin');
  const jobs = [await started.buyer.agree(started.buyer.newJobId()), await started.buyer.agree(started.buyer.newJobId())];
  for (const job of jobs) assert.equal(canonicalize(job.context.input.verifiedListing.listing), canonicalize(retained.listing), `${job.jobId}: the Listing served is the retained one`);
  assertListingBundle(world, jobs, retained.listing);
});

test('a post-payment write is approved by policy from the host agent\'s own session and a fresh payment observation, and a write asked before the agent exists resolves no purchase', async (t) => {
  const world = await purchaseWorld(t), resolvedBefore = resolutions.length, started = await world.start();
  const { job } = await paidJob(started);
  const [sign] = writeLines(world, 'Deliverable', job.jobId);
  assert.equal(world.manual.asked.some((shown) => shown.request.content.artifactKind === 'Deliverable'), false, 'the policy approved the Deliverable');
  const { lease } = sessionBuilds.find((call) => call.args[0].walletSession === started.walletSession).args[0];
  const paidReads = resolutions.slice(resolvedBefore).filter((resolution) => resolution.purchase?.paymentObserved === true);
  assert.ok(paidReads.length > 0, 'the post-payment writes resolved a paid purchase');
  for (const { sessionOf, purchase, observations } of paidReads) {
    assert.equal(sessionOf, lease.sellerSessions.durableSessionOf, 'the resolver reads the host agent\'s sessions');
    assert.equal(sessionOf(job.jobId).agreementHash, job.agreementHash, 'that session is the job\'s');
    assert.equal(observations.length, 1, 'one payment observation for each decision');
    const [{ query, reading }] = observations;
    assert.deepEqual([query.fresh, query.jobId, reading.disposition, reading.paymentTxRef.txHash], [true, job.jobId, 'verified', job.txHash], 'a fresh observation verified the transfer');
    assert.deepEqual(purchase.paymentTxRef, reading.paymentTxRef);
  }

  // The same seller's Deliverable request, asked of another host's approval cell once it is bound and before its agent exists.
  const other = await purchaseWorld(t), asked = { answer: null, from: null };
  const otherHost = await other.start({ beforeBuild: async (inputs) => {
    const { args: [options] } = walletSessionCalls().find((call) => call.result === inputs.walletSession);
    asked.from = resolutions.length;
    asked.answer = await options.approve(requestOf(sign));
  } });
  assert.equal(asked.answer, false);
  const otherSessions = sessionBuilds.find((call) => call.args[0].walletSession === otherHost.walletSession).args[0].lease.sellerSessions;
  assert.deepEqual(resolutions.slice(asked.from).map(({ sessionOf, jobId, purchase, observations }) => [sessionOf === otherSessions.durableSessionOf, jobId, purchase, observations.length]),
    [[true, job.jobId, null, 0]], 'the host\'s session reader answered no purchase and no payment was observed');
  assert.deepEqual(other.ledger().lines.map(ledgerStep), ['refused:purchase']);
  assert.deepEqual([other.manual.asked.length, other.signatures.length], [0, 0]);
  assert.equal(otherHost.host.phase(), 'running');
});

test('through the extended frozen factory lease, the context admission row supplies the buyer before the seller Vet write: that write and the Deliverable write accept the admitted buyer, refuse another wallet, and refuse when the lookup is unready, before binding and after release', async (t) => {
  const world = await purchaseWorld(t), jobId = '01J8N4YV7YVYQ4DB7M8T000001', another = testWallet(13).address;
  let access = null;
  const answers = {};
  const answersNow = () => [accessAnswer(() => access.assertSellerWallet(fixtureBuyer.address, jobId)), accessAnswer(() => access.assertSellerWallet(another, jobId))];
  const started = await world.start({ afterFactory: (result) => {
    access = result.buyerAccess;
    answers.beforeBinding = [accessAnswer(() => access.assertSellerJob(jobId)), ...answersNow()];
  } });
  world.manual.answer = (shown) => {
    if (shown.request.content.artifactKind === 'CompositeVerificationRecord') answers.vet ??= answersNow();
    return true;
  };
  world.node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'confirmTx' && addressOf(call.data) === deliverableAddress(jobId)) answers.deliverable = answersNow();
    return undefined;
  };
  const job = await started.buyer.agree(jobId);
  assert.equal((await started.buyer.commit(job.jobId)).body.status, 'committed');
  assert.equal((await started.buyer.pay(job.jobId)).body.status, 'payment-evidenced');
  await started.close();
  answers.afterRelease = answersNow();
  assert.deepEqual(answers, { beforeBinding: ['buyer_access_closed', 'buyer_access_closed', 'buyer_access_closed'], vet: ['accepted', 'buyer_access_closed'],
    deliverable: ['accepted', 'buyer_access_closed'], afterRelease: ['buyer_access_closed', 'buyer_access_closed'] });
  assert.ok(sellerVetRecords(world, [jobId])[0], 'the seller Vet record was sent');
  assert.equal(broadcastsAt(world, deliverableAddress(jobId)).length, 1, 'the Deliverable was sent');
});

test('a purchase world\'s host listens on a port of its own when another server holds the one seller.json names', async (t) => {
  const other = createServer().listen({ host: '127.0.0.1', port: 0 });
  await once(other, 'listening');
  t.after(() => other.close());
  const { port } = other.address(), world = await purchaseWorld(t, { config: (config) => ({ ...config, listener: { ...config.listener, port } }) });
  const { host, close } = await world.start();
  assert.notEqual(Number(new URL(host.url).port), port);
  await close();
});

// A TLS file's first line; no refusal may carry it.
const PEM_MARKER = '-----BEGIN TEST CERTIFICATE-----';

test('for both TLS cert and key, a symlink, a file over 64 KiB and a directory each refuse `seller_capability_unavailable{listener}` before binding; the in-process refusal projection contains no PEM bytes', async (t) => {
  const world = await startWorld(t), listen = t.mock.method(Server.prototype, 'listen');
  const path = (name) => join(world.parent, name);
  const files = { certificatePath: path('TEST-cert.pem'), privateKeyPath: path('TEST-key.pem') };
  for (const file of Object.values(files)) writeFileSync(file, `${PEM_MARKER}\nTEST\n`);
  symlinkSync(files.certificatePath, path('TEST-link.pem'));
  writeFileSync(path('TEST-oversized.pem'), `${PEM_MARKER}\n${'x'.repeat(65_536)}`);
  mkdirSync(path('TEST-directory.pem'));
  const config = parsed(world.config);
  const tls = (paths) => ({ ...config, listener: { mode: 'tls', host: '127.0.0.1', port: config.listener.port, ...paths } });
  assert.ok((await listenerOptions(tls(files))).tls.cert.toString().startsWith(PEM_MARKER), 'the regular files read');
  for (const field of Object.keys(files)) {
    for (const [label, file] of [['a symlink', 'TEST-link.pem'], ['a file over 64 KiB', 'TEST-oversized.pem'], ['a directory', 'TEST-directory.pem']]) {
      const refusal = await refusalOf(startHost(world, {}, tls({ ...files, [field]: path(file) })));
      const projection = sellerDiagnostic(refusal.code, refusal);
      assert.deepEqual(projection, { code: UNAVAILABLE, capability: 'listener' }, `${field}, ${label}: ${refusal.cause?.message}`);
      assert.equal([JSON.stringify(projection), refusal.message].some((text) => text.includes('BEGIN')), false, `${field}, ${label}: no PEM bytes`);
      assert.equal(listen.mock.callCount(), 0, `${field}, ${label}: nothing was bound`);
      assert.deepEqual(journalsIn(world.dataDirectory), [], `${field}, ${label}: nothing was opened`);
      assert.equal(lockPresent(world.dataDirectory), false, `${field}, ${label}`);
    }
  }
});

test('with the real factory and host, omission of `participantImplementations` or `sessionOf`, or an unbound enrollment wrapper, refuses startup before serving, with zero signatures and wallet writes; the bound control reaches the three post-finalize readers', async (t) => {
  const world = await publishedWorld(t), config = parsed(world.config), build = createSellerCapabilityFactory(config, factoryOptions(world));
  const effects = () => ({ signatures: world.signatures.length, confirms: world.node.confirms.length, broadcasts: world.node.broadcasts.length,
    ledger: existsSync(join(world.dataDirectory, APPROVAL_LEDGER)) });
  const before = effects();
  // An enrollment wrapper that opens the production source and gives the port no entriesFor of it.
  const unbound = (options) => {
    const source = createSellerEnrollmentSource(options);
    return { close: () => source.close() };
  };
  for (const [label, buildCapabilities, refused] of [
    ['participantImplementations left out of the result', async (lease) => without(await build(lease), 'participantImplementations'), { name: 'TypeError', message: /participantImplementations/ }],
    ['a lease without its seller session reader', (lease) => build(Object.create(lease, { sellerSessions: { value: undefined } })),
      (error) => error.code === UNAVAILABLE && error.capability === 'approval' && error.cause?.name === 'TypeError' && /durableSessionOf/.test(error.cause.message)],
    ['an unbound enrollment wrapper', createSellerCapabilityFactory(config, factoryOptions(world, { enrollmentSourceFactory: unbound })), { code: UNAVAILABLE, capability: 'walletSession' }],
  ]) {
    await assert.rejects(startSellerHost({ dataDirectory: world.dataDirectory, buildCapabilities }), refused, label);
    assert.deepEqual(effects(), before, `${label}: nothing was signed, confirmed, sent or approved`);
    assert.equal(lockPresent(world.dataDirectory), false, label);
  }
  const { host, result, capabilities } = await startedThroughFactory(world, build);
  try {
    assert.equal(host.phase(), 'running', 'the bound control serves');
    const query = { jobId: JOBS[0], buyer: fixtureBuyer.claim, buyerBundleHash: 'd'.repeat(64), sessionNonce: 'TEST-nonce', seller: world.claim, listingPin: host.listingPin,
      profile: structuredClone(SELLER_PROFILE) };
    assert.equal((await capabilities.sessionAdmission.admit(query, ADMISSION_LIMITS)).disposition, 'admitted', 'the admission reader reaches the enrollment source');
    await assert.rejects(result.walletSession.observePayment({ jobId: JOBS[0], agreementHash, observedAt: Date.now() }, ADMISSION_LIMITS),
      { code: 'payment_unverified', message: /retained session does not hold/ }, 'the payment observer reaches the host agent\'s sessions');
    assert.equal(capabilities.readCommitmentReceipt, result.walletSession.readCommitmentReceipt, 'the host is given the port\'s commitment receipt reader');
  } finally { await host.close(); }
});

// A host over `world`'s data directory with the factory `build`, its result and the session capabilities its hook built.
async function startedThroughFactory(world, build) {
  let result;
  const host = await hostOver(world, async (lease) => (result = await build(lease)));
  const { args: [inputs], result: building } = sessionBuilds.findLast((call) => call.args[0].walletSession === result.walletSession);
  return { host, result, inputs, capabilities: await building };
}

test('the factory gives the wallet port its enrollment source, session reader and deployment evidence reader, and passes the port\'s own `sessionAdmission`, `readCommitmentReceipt` and `observePayment` through to the host and the policy', async (t) => {
  const world = await publishedWorld(t), options = factoryOptions(world);
  const { host, result, inputs, capabilities } = await startedThroughFactory(world, createSellerCapabilityFactory(parsed(world.config), options));
  try {
    const [portOptions] = walletSessionCalls().find((call) => call.result === result.walletSession).args;
    assert.equal(portOptions.participantImplementations, result.participantImplementations, 'the enrollment source the host is given');
    assert.equal(portOptions.sessionOf, inputs.lease.sellerSessions.durableSessionOf, 'the host agent\'s session reader');
    assert.equal(portOptions.readDeploymentEvidence, options.readDeploymentEvidence);
    assert.equal(capabilities.sessionAdmission, result.walletSession.sessionAdmission);
    assert.equal(capabilities.readCommitmentReceipt, result.walletSession.readCommitmentReceipt);
    const resolver = resolverBuilds.at(-1);
    assert.equal(resolver.sessionOf, portOptions.sessionOf, 'the policy reads the same sessions');
    const query = { jobId: JOBS[0], agreementHash, observedAt: Date.now() };
    const [direct, policy] = [await refusalOf(result.walletSession.observePayment(query, ADMISSION_LIMITS)), await refusalOf(resolver.observePayment(query, ADMISSION_LIMITS))];
    assert.deepEqual([policy.code, policy.message], [direct.code, direct.message], 'the policy\'s payment observer answers as the port\'s');
    assert.equal(direct.code, 'payment_unverified');
  } finally { await host.close(); }
});

test('the factory forwards the same callable `now` function to the wallet clock, approvers, policy resolver, enrollment source and host result; a timestamp value refuses before startup and the valid function returns integer milliseconds', async (t) => {
  const world = await publishedWorld(t), config = parsed(world.config), now = () => Date.now(), sources = [];
  const enrollmentSourceFactory = (options) => { sources.push(options); return createSellerEnrollmentSource(options); };
  const approversBefore = approverCalls().length;
  assert.throws(() => createSellerCapabilityFactory(config, factoryOptions(world, { now: now(), enrollmentSourceFactory })), { name: 'TypeError', message: /now/ });
  assert.deepEqual([sources.length, approverCalls().length - approversBefore, lockPresent(world.dataDirectory)], [0, 0, false], 'a timestamp opens nothing');
  const { host, result } = await startedThroughFactory(world, createSellerCapabilityFactory(config, factoryOptions(world, { now, enrollmentSourceFactory })));
  try {
    const [portOptions] = walletSessionCalls().find((call) => call.result === result.walletSession).args;
    assert.equal(portOptions.clock.now, now, 'the wallet clock');
    assert.equal(approverCalls().at(-1).args[0].now, now, 'the approvers');
    assert.equal(resolverBuilds.at(-1).now, now, 'the policy\'s purchase resolver');
    assert.equal(sources.at(-1).clock.now, now, 'the enrollment source');
    assert.equal(result.now, now, 'the host result');
    assert.ok(Number.isSafeInteger(result.now()), 'integer milliseconds');
  } finally { await host.close(); }
});

test('a native host start receives both hand-reviewed receipt fee ceilings, and a missing, partial, malformed or nonpositive pair refuses before the port opens', async (t) => {
  const world = await publishedWorld(t), config = parsed(world.config);
  await withHost(world, async () => assert.deepEqual(sellerAgentCalls().at(-1).args[0].receiptFeeCeilings, FIXTURE_RECEIPT_FEE_CEILINGS, 'the seller agent the host made'));
  const ports = walletSessionCalls().length;
  for (const [label, ceilings, refused] of [
    ['missing', undefined, { code: 'seller_config_incomplete', field: 'receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs' }],
    ['partial', { anchorFeeCeilingOs: FIXTURE_RECEIPT_FEE_CEILINGS.anchorFeeCeilingOs }, { code: 'seller_config_incomplete', field: 'receiptFeeCeilings.payFeeCeilingOs' }],
    ['malformed', { ...FIXTURE_RECEIPT_FEE_CEILINGS, anchorFeeCeilingOs: '3e9' }, { code: 'seller_config_invalid', field: 'receiptFeeCeilings' }],
    ['nonpositive', { ...FIXTURE_RECEIPT_FEE_CEILINGS, payFeeCeilingOs: '0' }, { code: 'seller_config_invalid', field: 'receiptFeeCeilings' }],
  ]) {
    const changed = ceilings === undefined ? without(config, 'receiptFeeCeilings') : { ...config, receiptFeeCeilings: ceilings };
    assert.throws(() => createSellerCapabilityFactory(changed, factoryOptions(world)), refused, label);
  }
  assert.equal(walletSessionCalls().length, ports, 'no port was opened');
  assert.equal(lockPresent(world.dataDirectory), false);
});

test('the complete factory refuses a missing enrollment pin before opening resources and forwards the exact frozen config pin to the enrollment source', async (t) => {
  const world = await publishedWorld(t), config = parsed(world.config), sources = [];
  const enrollmentSourceFactory = (options) => { sources.push(options); return createSellerEnrollmentSource(options); };
  const before = { ports: walletSessionCalls().length, approvers: approverCalls().length };
  assert.throws(() => createSellerCapabilityFactory(without(config, 'enrollmentAttestationKey'), factoryOptions(world, { enrollmentSourceFactory })),
    { code: 'seller_config_incomplete', field: 'enrollmentAttestationKey' });
  assert.deepEqual([sources.length, walletSessionCalls().length - before.ports, approverCalls().length - before.approvers, lockPresent(world.dataDirectory)], [0, 0, 0, false],
    'no source, approver or port was opened and no lock taken');
  await withHost(world, async () => {
    const [{ trustedNode }] = sources;
    assert.deepEqual(trustedNode, sellerEnrollmentTrustPin(config));
    assert.deepEqual(trustedNode, { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, publicKey: world.config.enrollmentAttestationKey }, 'seller.json\'s key under the approved chain');
    assert.ok(Object.isFrozen(trustedNode));
  }, { enrollmentSourceFactory });
});

test('before binding only retained open and settle use exact ledger state, all authorization members refuse without signatures or new approval lines, the bound policy start reaches finalize, and a second bind refuses', async (t) => {
  const openAtSigning = [];
  const world = await purchaseWorld(t, { async onSigned(tx) {
    if (tx.content?.data?.[1]?.metadata?.artifactKind !== 'SettlementEvidence') return;
    const sign = world.ledger().lines.find((line) => line.format === SIGN_FORMAT && line.retained === true);
    openAtSigning.push([await cell.retained.open(sign.requestBytes), await cell.retained.open(sign.requestBytes + ' ')]);
  } }), unavailable = { code: UNAVAILABLE, capability: 'approval' };
  const ledgerLines = () => (existsSync(join(world.dataDirectory, APPROVAL_LEDGER)) ? world.ledger().lines.length : 0);
  const request = requestFor(), requestText = JSON.stringify(request), unknown = { ledgerId: 'TEST-unknown-id', requestText };
  let cell = null;
  const started = await world.start({ afterFactory: async (result) => {
    cell = walletSessionCalls().find((call) => call.result === result.walletSession).args[0].approve;
    const lines = ledgerLines(), signatures = world.signatures.length;
    for (const [member, call] of [['approve', () => cell(request)], ['confirm', () => cell.confirm({})], ['settle', () => cell.settle(request, 'released')],
      ['releaseUnsent', () => cell.releaseUnsent(request)], ['retained.prepare', () => cell.retained.prepare(request)], ['retained.reopen', () => cell.retained.reopen(unknown.ledgerId)],
      ['retained.confirm', () => cell.retained.confirm(unknown, {})]]) await assert.rejects(call(), unavailable, `${member} before the binding`);
    assert.equal(await cell.retained.open(requestText), null, 'open reads the ledger: no authorization holds these bytes');
    const generation = cell.retained.revocationGeneration();
    assert.ok(Number.isSafeInteger(generation));
    const releasing = cell.retained.settle(unknown, 'released', 'TEST restart recovery');
    assert.equal(cell.retained.revocationGeneration(), generation + 1, 'a release moves the generation as it starts');
    await assert.rejects(releasing, { code: 'approval_reservation_unavailable' }, 'the ledger, not the gate, answers an unknown id');
    assert.deepEqual([ledgerLines(), world.signatures.length], [lines, signatures], 'no approval line was appended and nothing was signed');
  } });
  assert.ok(sessionBuilds.some((call) => call.args[0].walletSession === started.walletSession), 'the start reached finalize and its hook');
  const { job } = await paidJob(started);
  assert.deepEqual(writeLines(world, 'Deliverable', job.jobId).map(ledgerStep).slice(0, 3), ['sign', 'asked', 'confirmed'], 'the bound policy approves a write');
  const signLine = world.ledger().lines.find((line) => line.format === SIGN_FORMAT && line.retained === true);
  const held = { ledgerId: signLine.reservationId, requestText: signLine.requestBytes };
  assert.deepEqual(openAtSigning, [[held, null]], 'only the exact request bytes find the open authorization at signing');
  assert.deepEqual(writeLines(world, 'SettlementEvidence', job.jobId).map(ledgerStep), ['sign', 'confirmed', 'spent']);
  assert.equal(await cell.retained.open(held.requestText), null, 'proven execution spent the authorization');
  const approvers = (await Promise.all(approverCalls().map((call) => call.result.catch(() => null)))).find((built) => built?.approve === cell);
  assert.throws(() => approvers.bindSourceBinding(started.binding), unavailable, 'a second bind');
});
