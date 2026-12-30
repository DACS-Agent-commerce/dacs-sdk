// The seller's effect paths. The CREATE lanes at the artifact anchor's publish, over the production wallet session: every
// refusal is raised before publish reaches the wallet, with no stored intent and no signature, and a refusal before the admitted
// binding check makes no node read.
// The agent's signatures and the answer that carries its Agreement co-signature, through the host's effect boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, ENDPOINT, T0, evidenceInput, inWalletPass, jsonResponse, privateDataDirectory, replyTo, runWalletChild, sellerApproval, sellerWalletWorld,
  spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { answerDropped } from './helpers/dropped-write-node.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { shippedBuildEvidence } from './helpers/shipped-build-evidence.mjs';
import { approvingChainJournal, causeCodes, heldOperator, holdableStop, journalOverAdapter, journalOverPass, manualSellerApproval,
  PAYMENT_EVIDENCE_JOURNAL } from './helpers/payment-evidence-test-journals.mjs';
import { evidenceInput as chainEvidenceInput, newWalletChainState, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { recordingApproval } from '../../dacs-client/test/helpers/payment-evidence-approval-double.mjs';

// Static imports are all resolved before any module runs, so a module that reaches the client's admission state must be imported
// after the world helper above has installed the purchase-admission hook.
const { anchorFixture, signSdkCreate } = await import('./helpers/anchor-isolated-fixture.mjs');
const { agentFixture, fixtureProposal, firstPayment, secondPayment, thirdPayment } = await import('./helpers/seller-agent-isolated-fixture.mjs');
const { countedKeyRoles } = await import('./helpers/counted-key-roles.mjs');
const { proposalWireWorld } = await import('./helpers/proposal-wire-world.mjs');
const { resumeAllSuspended } = await import('./helpers/effect-boundary-fixture.mjs');
const { PATHS } = await import('./helpers/wire-routes-world.mjs');
const { contestSettlement } = await import('./helpers/settlement-contest.mjs');
const { losingNode } = await import('./helpers/lost-write-node.mjs');
const { recordedCreateApproval } = await import('./helpers/recorded-create-approval.mjs');
const { MONOTONIC_CLOCK, TEST_BINDING, TEST_PASS_SESSION, integrityRoleOf, readOnlyRoleOf, testEffectBoundary, testRunCreate } = await import('./helpers/agent-signing.mjs');
const { createSellerCreatePass, isSellerCreatePass, lateSellerCreatePass } = await import('../src/devnet-demo/create-pass.mjs');
const { signInPass, signRetainedInPass } = await import('../src/devnet-demo/wallet-signature-pass.mjs');
const { createAnswerSigners } = await import('../src/dacs/answer-signers.mjs');
const { createStopCheck } = await import('../src/kill-switch.mjs');
const { createSellerAgentClient } = await import('../src/dacs/seller-http.mjs');
const { createWireContext } = await import('../src/dacs/seller-wire-requests.mjs');
const { orchestratorFixture } = await import('./helpers/vet-orchestrator-fixture.mjs');
const { productionFixture } = await import('./helpers/vet-production-fixture.mjs');
const { contextHostFixture } = await import('./helpers/host-context-client.mjs');
const { seller: protocolSeller } = await import('./helpers/protocol-fixture.mjs');
const { default: Database } = await import('better-sqlite3');
const { world: wireWorld, proposeJob, identityBody } = await import('./helpers/wire-routes-world.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { LOCAL: KEY_LOCAL, discoveryPayload, testBinding: keyTestBinding, wire: wireApi } = await import('./helpers/seller-key-fixture.mjs');
const { TEST_CONNECTION } = await import('./helpers/wire-authority-fixture.mjs');
const { JOBS } = await import('./helpers/bilateral-vet-fixture.mjs');
const guard = await import('../src/kit-operation-guard.mjs');
const { createDevnetDemoArtifactAnchor } = await import('../src/devnet-demo/artifact-anchor.mjs');
const { createDevnetDemoListingPublisher } = await import('../src/devnet-demo/listing.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../src/devnet-demo/native-delivery.mjs');
const { submitNativeDemDelivery } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { createSellerAgent } = await import('../src/dacs/seller-agent.mjs');
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { WRITE_FEE_CEILING_OS, createEffectBoundary } = await import('../src/dacs/effect-boundary.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { createDemDeliveryContext } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { anchorWriteMessage } = await import('../src/dacs/fixture-anchors.mjs');
const { pauseGate } = await import('./helpers/composed-vet-host.mjs');
const { EFFECT_ANSWER, JOB_ID, LISTING_WALLET, PUBLISHED, evidenceAt, executeCounts, finalPauseSubcases, heldBefore, inventory, killedDirectory, passOver, railAuthority, settled, stoppingListing } = await import('./helpers/effect-path-controls.mjs');

const LISTING_ADDRESS = 'dacs1:listing:fixture-report:1';
const PASS = Object.freeze({ operationClass: 'job-create', currentAuthorization: () => true });
const JOB_LANES = [
  ['commitment', { logicalAddress: `dacs3:commit:${JOB_ID}`, artifactKind: 'FinalityCommitmentRecord', artifact: {} }],
  ['delivery SettlementEvidence', { logicalAddress: `dacs4:evidence:${JOB_ID}`, artifactKind: 'SettlementEvidence', artifact: {} }],
  ['counterparty Vet', { logicalAddress: `dacs2:composite:${JOB_ID}:counterparty`, artifactKind: 'CompositeVerificationRecord', artifact: {}, verifier: 'did:demos:agent:TEST' }],
  ['seller\'s own Vet', { logicalAddress: `dacs2:composite:${JOB_ID}:seller`, artifactKind: 'CompositeVerificationRecord', artifact: {} }],
];

// The production port finalized over the scripted node, with authority reads counted; `baseline()` zeroes every counter.
// `options` replace port options.
async function finalizedWorld(t, options = {}) {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t, { countAuthority: true, options });
  const { session } = await world.finalize();
  world.baseline = () => { world.authorityReads = 0; world.node.reads.length = 0; signatures.length = 0; };
  world.effects = () => ({ authorityReads: world.authorityReads, nodeReads: [...world.node.reads], signatures: signatures.length });
  return { world, session, anchor: world.port.artifactAnchor };
}
const NOTHING = Object.freeze({ authorityReads: 0, nodeReads: [], signatures: 0 });
// The host's deployment evidence of a commit no reviewed build has: the publish preflight refuses it before any node read.
const UNREVIEWED_BUILD = Object.freeze({ readDeploymentEvidence: () => ({ ...shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }), commit: 'c'.repeat(40) }) });
// An admitted publish makes one authority read, the node's block read behind the binding check, and then refuses the unqualified
// deployment, before any nonce read or signature.
const BINDING_READ_ONLY = Object.freeze({ authorityReads: 1, nodeReads: ['getBlockByNumber'], signatures: 0 });
// The Listing's own signature pass checks the binding three times before its signer (the boundary's pre-checks, the session
// pass's refresh and signPass's pre-checks), each with one authority read and its block read; then its publish reads as above.
const SIGNED_LISTING_BINDING_READS = Object.freeze({ authorityReads: 4, nodeReads: Array(4).fill('getBlockByNumber'), signatures: 0 });

// The Listing publisher over `anchor`, with the world's signer and the port's runCreate, and the Listing draft it publishes.
function listingPublisher(world, anchor) {
  const publish = createDevnetDemoListingPublisher({ anchor, sign: (bytes) => world.signer.signBytes(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
    loadRailResolution: railAuthority, runCreate: world.port.runCreate });
  const draft = fixtureListing(world.signer, { now: T0 });
  delete draft.signature;
  return { publish, draft };
}

test('the artifact anchor is built only with runCreate: without it construction throws a TypeError before the wallet factory is asked', async (t) => {
  const { session } = await finalizedWorld(t);
  let walletFactoryCalls = 0;
  assert.throws(() => createDevnetDemoArtifactAnchor({ sourceCapability: session.transport, walletFactory: () => { walletFactoryCalls += 1; } }),
    { name: 'TypeError', message: 'runCreate from createSellerCreatePass is required' });
  assert.equal(walletFactoryCalls, 0);
});

test('with the guard off, the Listing and the five job CREATE lanes refuse kit_operation_guard_off at publish or in their caller, before any read, with no intent stored and nothing signed', async (t) => {
  const { world, anchor } = await finalizedWorld(t);
  const { publish: publishListing, draft } = listingPublisher(world, anchor);
  const delivery = createDevnetDemoDeliveryCapability({ authority: anchor.authority, anchor });
  world.baseline();
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  await assert.rejects(publishListing(draft), { code: 'kit_operation_guard_off' }, 'the Listing publisher');
  await assert.rejects(submitNativeDemDelivery(delivery, { logicalAddress: `dacs4:deliverable:${JOB_ID}` }, () => true), { code: 'kit_operation_guard_off' }, 'the Deliverable');
  for (const [label, input] of JOB_LANES) await assert.rejects(anchor.publish({ ...input, ...PASS }), { code: 'kit_operation_guard_off' }, label);
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.deepEqual(world.effects(), NOTHING);
  for (const address of [LISTING_ADDRESS, `dacs4:deliverable:${JOB_ID}`, ...JOB_LANES.map(([, input]) => input.logicalAddress)]) {
    assert.equal(await anchor.hasIntent(address), false, `no intent for ${address}`);
  }
});

test('a publish without its pass operationClass or currentAuthorization check refuses at publish\'s parameter check, before any read, storing no intent and signing nothing', async (t) => {
  const { world, anchor } = await finalizedWorld(t, UNREVIEWED_BUILD);
  const input = { logicalAddress: LISTING_ADDRESS, artifact: fixtureListing(world.signer, { now: T0 }), artifactKind: 'Listing' };
  world.baseline();
  for (const [label, pass] of [['neither', {}], ['no check', { operationClass: 'job-create' }], ['no class', { currentAuthorization: () => true }],
    ['a check that is not a function', { operationClass: 'job-create', currentAuthorization: true }]]) {
    await assert.rejects(anchor.publish({ ...input, ...pass }), { code: 'invalid', message: /operationClass and currentAuthorization/ }, label);
  }
  await assert.rejects(anchor.publish({ ...input, ...PASS }), { code: 'deployment_unqualified' }, 'with both it passes the parameter check');
  assert.deepEqual(world.effects(), BINDING_READ_ONLY);
  assert.equal(await anchor.hasIntent(LISTING_ADDRESS), false);
});

test('the Listing publisher passes operationClass job-create and its publication check: over the real session its publish passes publish\'s parameter check and stops at deployment_unqualified, storing no intent, while a publish without them refuses at the parameter check', async (t) => {
  const { world, anchor } = await finalizedWorld(t, UNREVIEWED_BUILD);
  const inputs = [];
  const recording = Object.freeze({ ...anchor, publish: (input) => { inputs.push(input); return anchor.publish(input); } });
  const { publish, draft } = listingPublisher(world, recording);
  world.baseline();
  const refusal = await publish(draft).then(() => assert.fail('expected a refusal'), (error) => error);
  const codes = [];
  for (let link = refusal; link instanceof Error; link = link.cause) codes.push(link.code);
  assert.ok(codes.includes('deployment_unqualified'), `the publish passed the parameter check: ${codes} ${refusal}`);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].operationClass, 'job-create');
  assert.equal(inputs[0].currentAuthorization(), true);
  const withoutPass = { ...inputs[0] };
  delete withoutPass.operationClass;
  delete withoutPass.currentAuthorization;
  await assert.rejects(anchor.publish(withoutPass), { code: 'invalid' }, 'the same publish without them');
  assert.deepEqual(world.effects(), SIGNED_LISTING_BINDING_READS);
  assert.equal(await anchor.hasIntent(inputs[0].logicalAddress), false, 'no intent was stored');
});

// A runCreate that refuses before it calls its work, as the kit boundary's pre-checks do when the seller is stopping.
const refusingRunCreate = async () => { throw Object.assign(new Error('TEST-seller-stopping'), { code: 'seller_stopped' }); };
const FIXTURE_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

test('a runCreate refusal after publish stored its intent makes no CREATE, and the intent it leaves is read as unsigned, so the next publish asks the wallet once from the same nonce', async () => {
  const f = await anchorFixture();
  f.controls.runCreate = refusingRunCreate;
  await assert.rejects(f.publish(f.open(), FIXTURE_JOB), { code: 'seller_stopped' });
  assert.equal(f.captured.length, 1, 'the wallet was asked only for its approval, before the pass');
  assert.deepEqual([...f.journal.rows.values()].map(({ stage }) => stage), ['intent'], 'only the intent is stored');
  f.controls.runCreate = undefined;
  await f.publish(f.open(), FIXTURE_JOB);
  assert.deepEqual(f.captured.map(({ transaction }) => transaction.content.nonce), [1, 1], 'the retry asked the wallet once more, from the nonce the refused attempt never used');
});

test('a runCreate stop refusal before a retained CREATE\'s resend leaves the read answering its readback, records no recovery intent and sends nothing, so the one resend stays open for the next read', async () => {
  let at = 1_800_000_000_000, signed;
  const f = await anchorFixture({ signRpc: async () => 'TEST-rpc-auth', now: () => at }), resends = [];
  f.source.binding = async () => ({ disposition: 'pending' });
  f.source.recoverStorageWrite = async ({ signedTransaction }) => { resends.push(signedTransaction.hash); return {}; };
  f.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction), hash = signedTransaction.hash;
    signed = signedTransaction;
    await f.journal.put(`demo/wallet/${request.jobId}`, { stage: 'broadcast-started', hash, signedTransaction });
    await f.sourceJournal.put(`source/${request.jobId}`, { stage: 'signed', hash, signedTransaction });
    return { success: false, error: { code: 'internal_error' } };
  };
  await f.publish(f.open(), FIXTURE_JOB);
  f.controls.approvedCreateRequests = async () => [recordedCreateApproval(signed, f.seller)];
  const { input } = [...f.journal.rows.values()].find((row) => row.input);
  const resend = { resend: true, authorizeResend: () => true };
  await f.open().read(input, resend);
  assert.deepEqual(resends, [], 'nothing is resent before the saved wait ends');
  at += 600_000;
  f.controls.runCreate = refusingRunCreate;
  assert.equal(typeof (await f.open().read(input, resend)).status, 'string', 'the stopped read answers its readback');
  assert.deepEqual(resends, [], 'nothing was resent');
  assert.equal([...f.journal.rows.keys()].some((key) => key.startsWith('demo/recovery/')), false, 'no recovery intent was recorded');
  f.controls.runCreate = undefined;
  await f.open().read(input, resend);
  assert.equal(resends.length, 1, 'the next read used the one resend');
});

// ---- The agent's signatures and the answer that carries its Agreement co-signature ----

const AGREEMENT_PREFIX = 'dacs-payee-bound-agreement:v1:';
const ANCHOR_PREFIX = anchorWriteMessage('', '').slice(0, -1);
const isAgreement = (bytes) => Buffer.from(bytes).toString().startsWith(AGREEMENT_PREFIX);
const isAnchorWrite = (bytes) => Buffer.from(bytes).toString().startsWith(ANCHOR_PREFIX);
const laneStates = async (directory, jobId) => (await createEffectHistory({ dataDirectory: directory }).read(`job-${jobId}`)).map((record) => record.state);
const signedOperations = async (directory, jobIds) => {
  const history = createEffectHistory({ dataDirectory: directory });
  return (await Promise.all(jobIds.map((jobId) => history.read(`job-${jobId}`)))).flat().filter((record) => record.state === 'signed').map((record) => record.operationId);
};
// The world's next proposal answer is computed and signed as a response, then `change(w)` runs before its answer pass writes it.
const changeBeforeAnswerWritten = (w, change) => {
  const receive = w.agent.receiveProposal;
  w.agent.receiveProposal = (...args) => {
    w.agent.receiveProposal = receive;
    w.signing.before = (bytes) => {
      assert.ok(Buffer.from(bytes).toString().startsWith(DACS_SELLER_HTTP_DOMAINS.response), 'the next signature is the answer\'s');
      change(w);
    };
    return receive(...args);
  };
};
// Moves the wire's clock past the open attempt's lease, so the next request recovers it.
const pastLease = (w) => { w.state.time += w.leaseMs + 1; };
const readState = async (w) => w.send(PATHS.state, await w.buyerWire.signRequest(PATHS.state, { transportIdentity: w.body.transportIdentity },
  { jobId: w.jobId, agreementHash: w.body.transportIdentity.agreementHash }));

test('an answer that carries a new co-signature is withheld when the stop check or the guard flips before it is written, and a signed refusal goes out instead', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  for (const [label, flip, unflip, code] of [
    ['the stop check', (w) => { w.f.stop.requested = true; }, (w) => { w.f.stop.requested = false; }, 'seller_stopped'],
    ['the guard', () => guard.setKitOperationGuardForTest('off'), () => guard.setKitOperationGuardForTest('testnet-tp1'), 'kit_operation_guard_off'],
  ]) {
    const w = await proposalWireWorld(t);
    changeBeforeAnswerWritten(w, flip);
    const withheld = await w.post();
    unflip(w);
    assert.deepEqual([withheld.body.error, withheld.signed, withheld.body.contribution], [code, true, undefined], `${label}: a signed refusal, with no co-signature`);
    assert.equal(w.agreementSignatures(), 1, `${label}: the Agreement was signed once`);
    assert.deepEqual(await laneStates(w.f.effectsDirectory, w.jobId), ['signed'], `${label}: the signature is held, never dispatched`);
    pastLease(w);
    const suspended = await w.post();
    assert.deepEqual([suspended.status, suspended.body.error, suspended.body.contribution], [503, 'seller_stopped', undefined], `${label}: the stop suspended the answer, so the next request is refused`);
    assert.equal((await resumeAllSuspended(w.f.effectsDirectory)).length, 1, `${label}: one operation was suspended`);
    const answered = await w.post();
    assert.deepEqual([answered.status, answered.body.disposition], [200, 'complete'], `${label}: after an explicit resume the next request answers the held signature`);
    assert.equal(w.agreementSignatures(), 1, `${label}: nothing new was signed`);
    assert.equal((await laneStates(w.f.effectsDirectory, w.jobId)).at(-1), 'dispatch-acknowledged', label);
  }
});

test('an agent composed without the host\'s effect boundary refuses at construction; the non-durable branch signs only as the boundary\'s inner signer, refusing a wrong identity and signing the approved control', async (t) => {
  const counted = { agreementSignatures: 0 };
  const w = await agentFixture({ memory: true });
  t.after(() => w.close());
  const effectSigner = { claim: w.seller.claim, sign: (bytes) => { if (isAgreement(bytes)) counted.agreementSignatures++; return w.seller.sign(bytes); } };
  const integritySigner = integrityRoleOf(effectSigner);
  const history = mkdtempSync(join(tmpdir(), 'TEST-agent-identity-'));
  t.after(() => rmSync(history, { recursive: true, force: true }));
  const boundaryOver = (connection) => createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped: () => false, binding: TEST_BINDING, currentLocal: () => ({ ...connection }), feeCeilingOs: String(WRITE_FEE_CEILING_OS),
    history: createEffectHistory({ dataDirectory: history }), clock: MONOTONIC_CLOCK, suspensions: createOperationSuspensions({ dataDirectory: history, now: Date.now }) });
  for (const [label, signing] of [
    ['no boundary', { effectSigner, integritySigner }],
    ['an object that is not the host\'s boundary', { effectSigner, integritySigner, effectBoundary: { signPass: () => {} } }],
    ['no effect role', { integritySigner, effectBoundary: boundaryOver(TEST_CONNECTION) }],
    ['no integrity role', { effectSigner, effectBoundary: boundaryOver(TEST_CONNECTION) }],
  ]) await assert.rejects(createSellerAgent({ ...w.config, ...signing }), TypeError, label);
  const negotiate = async (effectBoundary) => {
    const agent = await createSellerAgent({ ...w.config, effectSigner, integritySigner, readOnlyAnswerSigner: readOnlyRoleOf(effectSigner), effectBoundary });
    try { return await agent.receiveProposal((await fixtureProposal(w.listing, JOBS[0])).body); } finally { agent.close(); }
  };
  const refused = await negotiate(boundaryOver({ ...TEST_CONNECTION, connectionId: 'TEST-other-connection' }));
  assert.notEqual(refused.disposition, 'complete', 'a connection other than the bound identity signs nothing');
  assert.equal(counted.agreementSignatures, 0, 'the effect role was never called');
  const approved = await negotiate(boundaryOver(TEST_CONNECTION));
  assert.equal(approved.disposition, 'complete', 'the approved control signs');
  assert.equal(counted.agreementSignatures, 1, 'once');
});

test('journal-authentication signatures sign only their local domain, never enter the effect boundary, and persisting boundary evidence starts no nested pass; the durable state is built with the integrity role only and holds no effect signer; integrity signatures are counted apart from effect signatures, and the integrity role refuses Agreement, commitment, evidence and wire bytes with no cryptographic signer call', async (t) => {
  const roles = await countedKeyRoles(t);
  const w = await agentFixture({ roles });
  t.after(() => w.close());
  assert.equal((await w.agent.commit({ jobId: JOBS[0] })).status, 'committed');
  const effectSignatures = roles.counts.effect;
  assert.ok(roles.counts.integrity > 0 && effectSignatures > 0, 'both roles signed, each counted on its own');
  assert.deepEqual((await signedOperations(w.effectsDirectory, JOBS)).sort(), roles.effectBytes.map((bytes) => `signature-${core.sha256Hex(bytes)}`).sort(),
    'the boundary recorded each effect signature once and no journal signature, and the run finished with no nested pass waiting on its fence');

  const directory = mkdtempSync(join(tmpdir(), 'TEST-integrity-only-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const integrityBefore = roles.counts.integrity;
  const state = await createSellerDurableState({ dir: directory, integritySigner: roles.integritySigner, listingPin: w.pin });
  t.after(() => state.close());
  assert.ok(roles.counts.integrity > integrityBefore, 'a new store signs its journal with the integrity role');
  const agreementBytes = roles.effectBytes.find(isAgreement), beforeSignOnce = { ...roles.counts };
  await state.withJob(JOBS[0], () => {
    assert.throws(() => state.signOnce(`signature:${core.sha256Hex(agreementBytes)}`, agreementBytes), /seller_effect_signer_required/, 'the store has no effect signer of its own');
    assert.deepEqual(roles.counts, beforeSignOnce, 'refused before its intent: nothing was signed');
    assert.throws(() => state.signOnce(`signature:${core.sha256Hex(agreementBytes)}`, agreementBytes, roles.integritySigner.sign), { code: 'seller_key_role_refused' }, 'the integrity role signs no effect');
  });
  assert.deepEqual(roles.counts, { effect: beforeSignOnce.effect, integrity: beforeSignOnce.integrity + 1, readOnly: 0 }, 'the only signature was the intent\'s journal record');
  const counts = { ...roles.counts };
  const wireBytes = Buffer.from(`${DACS_SELLER_HTTP_DOMAINS.response}{}`);
  for (const bytes of [...roles.effectBytes, wireBytes]) assert.throws(() => roles.integritySigner.sign(bytes), { code: 'seller_key_role_refused' });
  assert.deepEqual(roles.counts, counts, 'none of the refusals made a cryptographic call');
});

test('durable and non-durable simulated fixture anchoring awaits the shared authorization under the effect boundary before the synchronous validation transaction, whose closure returns the retained signature bytes synchronously; a settlement change refuses before anchoring, the unchanged controls anchor once, no promise reaches the signature bytes, and effect and integrity calls are counted apart', async (t) => {
  const roles = await countedKeyRoles(t);
  // After an anchor authorization is signed, the pass's next stop check runs `beforeAnchor`, while the pass is still open.
  const hook = { armed: false, beforeAnchor: null };
  const effectSigner = { claim: roles.effectSigner.claim, sign: (bytes) => { const signature = roles.effectSigner.sign(bytes); if (isAnchorWrite(bytes) && hook.beforeAnchor) hook.armed = true; return signature; } };
  const stopped = async () => { if (hook.armed) { hook.armed = false; await hook.beforeAnchor(); } return false; };
  const w = await agentFixture({ roles: { effectSigner, integritySigner: roles.integritySigner }, stopped });
  t.after(() => w.close());
  const pay = (jobId, txHash) => w.agent.submitPayment({ jobId, txHash, payerPayingKey: w.buyer.claim });
  const anchorSignatures = () => roles.effectBytes.filter(isAnchorWrite).length;

  const integrityBefore = roles.counts.integrity, buyerWrites = w.anchors.writes.length;
  assert.equal((await w.agent.commit({ jobId: JOBS[0] })).status, 'committed');
  assert.equal((await pay(JOBS[0], firstPayment)).status, 'delivered', 'the durable control anchors');
  // The local anchor accepts a write only when its writer signature verifies over the exact write message.
  const sellerWrites = w.anchors.writes.slice(buyerWrites);
  assert.ok(sellerWrites.length > 0 && sellerWrites.every((address) => w.anchors.rows.get(address)?.receipt.evidence.kind === 'fixture-writer-signature'), 'every anchor write carries a verified signature');
  assert.equal(anchorSignatures(), sellerWrites.length, 'one authorization per anchor write');
  assert.ok(roles.counts.integrity > integrityBefore && roles.counts.effect === roles.effectBytes.length, 'the journal writes used the integrity role; each effect signature one call');

  assert.equal((await w.agent.commit({ jobId: JOBS[1] })).status, 'committed');
  const writes = w.anchors.writes.length, authorized = anchorSignatures();
  hook.beforeAnchor = async () => { contestSettlement({ path: join(w.dir, 'seller-state.sqlite'), sign: roles.integritySigner.sign }, JOBS[1]); };
  const contested = await pay(JOBS[1], secondPayment).catch((error) => ({ status: error.code }));
  hook.beforeAnchor = null;
  assert.notEqual(contested.status, 'delivered');
  assert.equal(anchorSignatures(), authorized + 1, 'the authorization was signed under its pass');
  assert.equal(w.anchors.writes.length, writes, 'the settlement change refused before the anchor transaction');

  const memory = await agentFixture({ memory: true, roles: { effectSigner, integritySigner: roles.integritySigner } });
  t.after(() => memory.close());
  const memoryWrites = memory.anchors.writes.length;
  assert.equal((await memory.agent.commit({ jobId: JOBS[0] })).status, 'committed');
  assert.equal((await memory.agent.submitPayment({ jobId: JOBS[0], txHash: thirdPayment, payerPayingKey: memory.buyer.claim })).status, 'delivered', 'the non-durable control anchors');
  const added = memory.anchors.writes.slice(memoryWrites);
  assert.ok(added.length > 0 && added.every((address) => memory.anchors.rows.get(address)?.receipt.evidence.kind === 'fixture-writer-signature'), 'every non-durable anchor write carries a verified signature');
});

test('an answer withheld after its co-signature was retained leaves held evidence in its job\'s history; after a restart neither the retried proposal nor the Agreement state read returns the held signature while the seller is stopped, and a lost answer makes no new Agreement signature', async (t) => {
  const w = await proposalWireWorld(t);
  changeBeforeAnswerWritten(w, () => { w.f.stop.requested = true; });
  assert.equal((await w.post()).body.error, 'seller_stopped');
  assert.deepEqual(await laneStates(w.f.effectsDirectory, w.jobId), ['signed'], 'the signature is held, never dispatched');
  await w.restart();
  pastLease(w);
  const retried = await w.post(), read = await readState(w);
  assert.deepEqual([retried.body.contribution, read.body.contribution], [undefined, undefined], 'no answer carries the held signature');
  assert.deepEqual([retried.body.error, read.body.error], ['seller_stopped', 'seller_stopped']);
  w.f.stop.requested = false;
  assert.equal((await readState(w)).body.error, 'seller_stopped', 'the stop suspended the answer: the state read stays refused once the stop is lifted');
  await resumeAllSuspended(w.f.effectsDirectory);
  const state = await readState(w);
  assert.equal(state.status, 200);
  assert.equal(typeof state.body.contribution?.signature?.value, 'string', 'after an explicit resume, the state read returns the retained signature');
  assert.equal(w.agreementSignatures(), 1, 'the lost answer made no new Agreement signature');
});

test('a repeated proposal answered from the completed-answer cache carries its co-signature only through its answer pass: while the seller is stopped it is refused with no co-signature and nothing recorded, and once admitted the same answer is sent with its dispatch recorded and no new signature', async (t) => {
  const w = await proposalWireWorld(t);
  const first = await w.post();
  assert.deepEqual([first.status, typeof first.body.contribution?.signature?.value], [200, 'string']);
  const recorded = await laneStates(w.f.effectsDirectory, w.jobId);
  w.f.stop.requested = true;
  const stopped = await w.post();
  assert.deepEqual([stopped.body.error, stopped.signed, stopped.body.contribution], ['seller_stopped', true, undefined], 'a signed refusal, with no co-signature');
  assert.deepEqual(await laneStates(w.f.effectsDirectory, w.jobId), recorded, 'the refused repeat recorded nothing');
  w.f.stop.requested = false;
  // The observed stop suspended the answer's operation; an explicit resume clears it.
  await resumeAllSuspended(w.f.effectsDirectory);
  const repeated = await w.post();
  assert.deepEqual([repeated.status, repeated.text], [200, first.text], 'the completed answer, as it was first sent');
  assert.deepEqual((await laneStates(w.f.effectsDirectory, w.jobId)).slice(recorded.length), ['dispatch-started', 'dispatch-acknowledged']);
  assert.equal(w.agreementSignatures(), 1, 'nothing new was signed');
});

test('a repeated proposal whose cached answer carries a co-signature the agent no longer names for that proposal is refused, never sent without its answer pass', async (t) => {
  const w = await proposalWireWorld(t);
  assert.equal((await w.post()).status, 200);
  const recorded = await laneStates(w.f.effectsDirectory, w.jobId);
  w.agent.agreementState = () => ({ proposal: null, contribution: null });
  const refused = await w.post();
  assert.deepEqual([refused.status, refused.body.error, refused.body.contribution], [409, 'cosignature_answer_unavailable', undefined]);
  assert.deepEqual(await laneStates(w.f.effectsDirectory, w.jobId), recorded);
});

// The state of the job's last boundary record, read synchronously at the moment an answer is written.
const lastLaneState = (directory, jobId) => {
  const lane = join(directory, 'effects', `job-${jobId}`);
  return JSON.parse(readFileSync(join(lane, readdirSync(lane).filter((name) => name.endsWith('.json')).sort().at(-1)), 'utf8')).state;
};

test('a co-signature answer sent outside the agent\'s job lock (a repeated proposal served from the cache, and a state read) is written inside its answer pass, after the pass\'s checks and before its acknowledgement is recorded', async (t) => {
  const w = await proposalWireWorld(t);
  assert.equal((await w.post()).status, 200);
  const atWrite = [];
  const handler = w.handle.handler;
  w.handle.handler = (req, res) => {
    const end = res.end;
    res.end = function (text) { atWrite.push(lastLaneState(w.f.effectsDirectory, w.jobId)); return end.call(this, text); };
    return handler(req, res);
  };
  const answers = [await w.post(), await readState(w)];
  assert.deepEqual(answers.map((answer) => [answer.status, typeof answer.body.contribution?.signature?.value]), [[200, 'string'], [200, 'string']]);
  assert.deepEqual(atWrite, ['dispatch-started', 'dispatch-started'], 'each answer went out while its pass held the dispatch open');
  assert.equal((await laneStates(w.f.effectsDirectory, w.jobId)).at(-1), 'dispatch-acknowledged');
});

// Wraps the world's handler: `at.states` collects the job's last boundary record at each write of an answer, and `at.response` is the
// response being answered.
const watchResponses = (w) => {
  const at = { states: [], response: null };
  const handler = w.handle.handler;
  w.handle.handler = (req, res) => {
    at.response = res;
    const end = res.end;
    res.end = function (text) { at.states.push(lastLaneState(w.f.effectsDirectory, w.jobId)); return end.call(this, text); };
    return handler(req, res);
  };
  return at;
};

test('a first proposal answer and a recovered one are written inside their answer pass, while the dispatch is recorded as started and before it is acknowledged', async (t) => {
  const first = await proposalWireWorld(t);
  const atFirst = watchResponses(first);
  assert.deepEqual([(await first.post()).status], [200]);
  assert.deepEqual(atFirst.states, ['dispatch-started'], 'the first answer went out while its pass held the dispatch open');
  assert.equal((await laneStates(first.f.effectsDirectory, first.jobId)).at(-1), 'dispatch-acknowledged');

  const recovered = await proposalWireWorld(t);
  changeBeforeAnswerWritten(recovered, (w) => { w.f.stop.requested = true; });
  assert.equal((await recovered.post()).body.error, 'seller_stopped');
  recovered.f.stop.requested = false;
  await resumeAllSuspended(recovered.f.effectsDirectory);
  pastLease(recovered);
  const atRecovered = watchResponses(recovered);
  const answered = await recovered.post();
  assert.deepEqual([answered.status, typeof answered.body.contribution?.signature?.value], [200, 'string']);
  assert.deepEqual(atRecovered.states, ['dispatch-started'], 'the recovered answer went out while its pass held the dispatch open');
  assert.equal(recovered.agreementSignatures(), 1, 'nothing new was signed');
});

test('an answer carrying the co-signature whose response is already closed is never acknowledged: a first proposal, a cached repeat and a state read are refused inside their pass and the next request is answered', async (t) => {
  const answeredLater = async (w, request) => {
    assert.equal((await laneStates(w.f.effectsDirectory, w.jobId)).includes('dispatch-acknowledged'), false, 'a closed response is never acknowledged as sent');
    pastLease(w);
    const answered = await request();
    assert.deepEqual([answered.status, typeof answered.body.contribution?.signature?.value], [200, 'string']);
    assert.equal(w.agreementSignatures(), 1, 'nothing new was signed');
  };

  const first = await proposalWireWorld(t);
  const atFirst = watchResponses(first);
  changeBeforeAnswerWritten(first, () => { atFirst.response.destroyed = true; });
  await first.post().catch(() => {});
  assert.deepEqual(atFirst.states, [], 'nothing was written to the closed response');
  await answeredLater(first, () => first.post());

  for (const [label, request] of [['a cached repeat', (w) => w.post()], ['a state read', readState]]) {
    const w = await proposalWireWorld(t);
    assert.equal((await w.post()).status, 200);
    const recorded = (await laneStates(w.f.effectsDirectory, w.jobId)).length;
    const state = w.agent.agreementState;
    const at = watchResponses(w);
    w.agent.agreementState = (...args) => { const answer = state(...args); at.response.destroyed = true; return answer; };
    await request(w).catch(() => {});
    w.agent.agreementState = state;
    assert.deepEqual(at.states, [], `${label}: nothing was written to the closed response`);
    assert.equal((await laneStates(w.f.effectsDirectory, w.jobId)).slice(recorded).includes('dispatch-acknowledged'), false, `${label}: a closed response is never acknowledged as sent`);
    assert.equal(w.agreementSignatures(), 1, label);
  }
});

for (const [label, change, refusal] of [
  ...['aborted-by-other', 'finalised', 'aborted-by-self'].map((terminal) => [`the context session ending as ${terminal}`, (w) => { w.state.session = terminal; }, 'context_session_terminal']),
  ['the transport reservation lapsing to a new owner', pastLease, 'peer_reconciliation_conflict'],
]) {
  test(`an authenticated proposal through the real route and stores refuses its Agreement signature at the signing-time recheck when ${label} during its held context read, and withholds the answer when it happens after the signature and before the answer is written; the unchanged control signs once and answers 200`, async (t) => {
    // The proposal's context read is held open while `hold.during(w)` runs.
    const hold = { during: null };
    const heldContext = (f) => {
      f.config.demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-held-context', resolveBuyer: async () => null, resolveSeller: async ({ jobId }) => {
        await hold.during?.();
        return { disposition: 'present', value: structuredClone(f.contexts.get(jobId)) };
      } });
    };
    const during = await proposalWireWorld(t, { configure: heldContext });
    hold.during = () => { hold.during = null; change(during); };
    const refused = await during.post();
    assert.deepEqual([refused.status, refused.body.contribution], [503, undefined], 'the attempt answers no co-signature');
    assert.equal(during.agreementSignatures(), 0, 'no cryptographic signer call for the Agreement');
    const kept = during.realAgent().durableSessionOf(during.jobId);
    assert.deepEqual([kept?.agreementSignatureKey, kept?.railPinSigned, kept?.sellerContribution], [undefined, undefined, undefined], 'no signing pointer, rail pin or contribution is kept');
    assert.deepEqual(await laneStates(during.f.effectsDirectory, during.jobId), [], 'the boundary kept no signature');

    const after = await proposalWireWorld(t);
    changeBeforeAnswerWritten(after, change);
    const withheld = await after.post();
    assert.deepEqual([withheld.body.error, withheld.body.contribution], [refusal, undefined], 'the answer is withheld');
    assert.equal(after.agreementSignatures(), 1);
    assert.deepEqual(await laneStates(after.f.effectsDirectory, after.jobId), ['signed'], 'the retained signature stays evidence only, never dispatched');

    const control = await proposalWireWorld(t);
    const answered = await control.post();
    assert.deepEqual([answered.status, answered.body.disposition], [200, 'complete']);
    assert.equal(control.agreementSignatures(), 1);
  });
}

// ---- The Listing, Vet and presentation signatures and the seller's answers through the boundary ----

const historyOf = (directory) => createEffectHistory({ dataDirectory: directory });
const listingLanes = (directory) => { try { return readdirSync(join(directory, 'effects')).filter((name) => name.startsWith('listing-signature-')).sort(); } catch { return []; } };
const statesOf = async (directory, lane) => (await historyOf(directory).read(lane)).map((record) => record.state);
// Asserts that `promise` rejects with `code` somewhere in its cause chain (the Listing core wraps its callbacks' errors).
const rejectsWith = async (promise, code, label) => {
  const { value, codes = [] } = await settled(promise);
  assert.ok(value === undefined && codes.includes(code), `${label ?? 'refused'}: expected ${code} in ${codes}`);
};

// A monotonic test clock that moves only when the test moves it, firing the timers that come due.
function manualClock() {
  let now = 0;
  const timers = new Set();
  return { now: () => now, after(ms, callback) { const timer = { at: now + ms, callback }; timers.add(timer); return () => timers.delete(timer); },
    advance(ms) { now += ms; for (const timer of [...timers].sort((a, b) => a.at - b.at)) if (timer.at <= now && timers.delete(timer)) timer.callback(); } };
}

test('the Listing signature and the identity presentation are retained by signPass: each leaves one signed record with the signed bytes on its lane before the call returns, a second call for the same Listing returns those bytes with zero signer calls, a refusal after the signature keeps the signed record and adds signed-held, a signer that has not answered within 10 s on the test clock refuses eb_sign_timeout and retains nothing, and a signer that answers after the pass window but within its own 10 s is retained and refused stop_check_timeout with signed-held, after which the Listing retry reuses it with zero signer calls; two Listing drafts use two lanes; the Vet component signatures add no effect-history record', async (t) => {
  const retained = testEffectBoundary();
  const listing = stoppingListing(testRunCreate({ effectBoundary: retained.effectBoundary }).runCreate);
  await rejectsWith(listing.publish(listing.draft), PUBLISHED);
  const [lane] = listingLanes(retained.dataDirectory);
  assert.equal(lane, `listing-signature-${core.sha256Hex(listing.counts.signed[0])}`, 'the lane is the signature\'s own operation');
  const [record, ...more] = await historyOf(retained.dataDirectory).read(lane);
  assert.deepEqual([record.state, record.operationId, more.length], ['signed', lane, 0]);
  assert.equal(Buffer.from(record.bytes, 'base64').toString(), LISTING_WALLET.signBytes(listing.counts.signed[0]).toString('base64url'), 'the record holds the wallet\'s signature');
  assert.equal(listing.counts.publishes, 1, 'the publication went on only after the signature was retained');
  await rejectsWith(listing.publish(listing.draft), PUBLISHED);
  assert.deepEqual([listing.counts.signs, listing.counts.publishes, (await statesOf(retained.dataDirectory, lane)).length], [1, 2, 1], 'the second call reused the retained bytes');
  const other = stoppingListing(testRunCreate({ effectBoundary: retained.effectBoundary }).runCreate, { now: T0 + 1000 });
  await rejectsWith(other.publish(other.draft), PUBLISHED);
  assert.equal(listingLanes(retained.dataDirectory).length, 2, 'two drafts, two lanes');

  let stop = false;
  const held = testEffectBoundary({ stopped: () => stop });
  const heldListing = stoppingListing(testRunCreate({ effectBoundary: held.effectBoundary }).runCreate, { sign: (bytes) => { stop = true; return LISTING_WALLET.signBytes(bytes); } });
  await rejectsWith(heldListing.publish(heldListing.draft), 'seller_stopped');
  assert.deepEqual(await statesOf(held.dataDirectory, listingLanes(held.dataDirectory)[0]), ['signed', 'signed-held'], 'a refusal after the signature keeps it and records signed-held');
  stop = false;
  await rejectsWith(heldListing.publish(heldListing.draft), 'seller_stopped');
  assert.equal(heldListing.counts.signs, 1, 'the stop suspended the Listing signature: the retry is refused and signs nothing');
  await resumeAllSuspended(held.dataDirectory);
  await rejectsWith(heldListing.publish(heldListing.draft), PUBLISHED);
  assert.equal(heldListing.counts.signs, 1, 'after an explicit resume the retry reused the held signature');

  const late = manualClock(), timing = testEffectBoundary({ clock: late });
  let called = false, notifyCall;
  const signerCalled = new Promise((resolve) => { notifyCall = resolve; });
  const silent = stoppingListing(testRunCreate({ effectBoundary: timing.effectBoundary }).runCreate, { sign: () => { called = true; notifyCall(); return new Promise(() => {}); } });
  const timedOut = settled(silent.publish(silent.draft));
  await Promise.race([signerCalled, timedOut]);
  assert.equal(called, true, 'the signer was called');
  late.advance(10_000);
  assert.ok((await timedOut).codes.includes('eb_sign_timeout'), `refused eb_sign_timeout: ${(await timedOut).codes}`);
  assert.deepEqual(listingLanes(timing.dataDirectory).length === 0 ? [] : await statesOf(timing.dataDirectory, listingLanes(timing.dataDirectory)[0]), [], 'nothing was retained');

  const between = manualClock(), window = testEffectBoundary({ clock: between });
  let lateStart = true, answer, notifyWaiting;
  const signerWaiting = new Promise((resolve) => { notifyWaiting = resolve; });
  // The session pass starts 6 s into the kit pass window, so the signer is called inside the window and answers 5 s later, after it ends.
  const session = { ...TEST_PASS_SESSION, runInEffectPass: async (handle, work) => { if (lateStart) { lateStart = false; between.advance(6_000); } return TEST_PASS_SESSION.runInEffectPass(handle, work); } };
  const { runCreate: betweenRunCreate } = createSellerCreatePass({ effectBoundary: window.effectBoundary, session, stopped: () => false, feeCeilingOs: String(WRITE_FEE_CEILING_OS), clock: between });
  const slow = stoppingListing(betweenRunCreate, { sign: (bytes) => new Promise((resolve) => { answer = () => resolve(LISTING_WALLET.signBytes(bytes)); notifyWaiting(); }) });
  const outcome = settled(slow.publish(slow.draft));
  await Promise.race([signerWaiting, outcome]);
  assert.equal(typeof answer, 'function', 'the signer is waiting for its answer');
  between.advance(5_000);
  answer();
  assert.ok((await outcome).codes.includes('stop_check_timeout'), `refused stop_check_timeout: ${(await outcome).codes}`);
  assert.deepEqual(await statesOf(window.dataDirectory, listingLanes(window.dataDirectory)[0]), ['signed', 'signed-held'], 'the late answer is retained, then held');
  await rejectsWith(slow.publish(slow.draft), PUBLISHED);
  assert.equal(slow.counts.signs, 1, 'the Listing retry reused it with zero signer calls');

  const presentation = productionFixture();
  t.after(() => presentation.base.close());
  await presentation.run();
  assert.equal(presentation.controls.presentationSigns, 1);
  const jobLanes = readdirSync(join(presentation.effectsDirectory, 'effects'));
  const presentations = (await Promise.all(jobLanes.map((name) => historyOf(presentation.effectsDirectory).read(name)))).flat().filter((entry) => entry.operationId.startsWith('presentation-'));
  assert.deepEqual(presentations.map((entry) => entry.state), ['signed'], 'one signed record of the presentation');
  assert.match(Buffer.from(presentations[0].bytes, 'base64').toString(), /^[A-Za-z0-9_-]+$/, 'it holds the wallet\'s signature string');

  const vet = await orchestratorFixture(t);
  assert.equal((await vet.run()).disposition, 'present');
  assert.equal(vet.controls.signatures.length, 2, 'both Vet component signatures were made');
  const vetLanes = existsSync(join(vet.effectsDirectory, 'effects')) ? readdirSync(join(vet.effectsDirectory, 'effects')) : [];
  const vetRecords = (await Promise.all(vetLanes.map((name) => historyOf(vet.effectsDirectory).read(name)))).flat();
  assert.deepEqual(vetRecords, [], 'the Vet component signatures add no effect-history record');
});

test('a restart between the Listing signature and its CREATE intent reuses the retained Listing signature, calls the signer zero times and stores one intent, and a restart after the intent issues no second CREATE', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-listing-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await anchorFixture({ writer: { claim: LISTING_WALLET.claim, sign: LISTING_WALLET.signBytes }, artifactKinds: ['Listing'], now: () => T0 });
  // The wallet signs the CREATE and journals its broadcast, then the process loses the answer.
  f.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction, { writer: protocolSeller }), hash = signedTransaction.hash;
    await f.journal.put(`demo/wallet/${request.jobId}`, { stage: 'broadcast-started', hash, signedTransaction });
    await f.sourceJournal.put(`source/${request.jobId}`, { stage: 'signed', hash, signedTransaction });
    return { success: false, error: { code: 'internal_error' } };
  };
  const signs = { count: 0 };
  // One process: a new boundary over the same data directory, an issued runCreate and a publisher over `anchor`.
  const processOver = (anchor) => createDevnetDemoListingPublisher({ anchor, runCreate: testRunCreate({ effectBoundary: testEffectBoundary({ dataDirectory: directory }).effectBoundary }).runCreate,
    scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority, sign: (bytes) => { signs.count++; return LISTING_WALLET.signBytes(bytes); } });
  const draft = fixtureListing(LISTING_WALLET, { now: T0 });
  delete draft.signature;
  const intents = () => [...f.journal.rows.values()].filter((row) => row.input?.artifactKind === 'Listing').length;
  const crashing = { ...f.open(), publish: async () => { throw Object.assign(new Error('TEST the process dies before the CREATE intent is stored'), { code: 'TEST_crash' }); } };
  await rejectsWith(processOver(crashing)(draft), 'TEST_crash');
  assert.deepEqual({ signs: signs.count, intents: intents(), lanes: listingLanes(directory).length }, { signs: 1, intents: 0, lanes: 1 }, 'signed and retained, no intent');
  await assert.rejects(processOver(f.open())(draft));
  assert.deepEqual({ signs: signs.count, intents: intents(), creates: f.captured.length }, { signs: 1, intents: 1, creates: 1 }, 'the restart reused the signature and stored one intent');
  await assert.rejects(processOver(f.open())(draft));
  assert.deepEqual({ signs: signs.count, intents: intents(), creates: f.captured.length }, { signs: 1, intents: 1, creates: 1 }, 'a restart after the intent issued no second CREATE');
});

// A runCreate the kit did not issue: one that calls `work` with a bare signer, a wrapper around an issued one, and a non-function.
const unissuedRunCreates = (issued) => [
  ['a pass-through substitute', async (op, work) => work({ guardedSigner: (sign) => sign, signPass: async (inner) => inner() })],
  ['a wrapper around an issued runCreate', (op, work) => issued(op, work)],
  ['a non-function', Object.freeze({ runCreate: issued })],
];

test('the Vet provider, the Listing publisher and the signature helpers refuse a runCreate the kit did not issue: a pass-through substitute that calls work with a bare signer, a wrapper around an issued runCreate and a non-function each throw a TypeError at construction or call, and the wallet and Listing signers are called zero times; the port\'s runCreate and createSellerCreatePass\'s runCreate are accepted', async (t) => {
  const { runCreate: issued } = testRunCreate();
  const f = await orchestratorFixture(t);
  let walletCalls = 0;
  const wallet = { claim: f.config.wallet.claim, signBytes: (bytes) => { walletCalls++; return f.config.wallet.signBytes(bytes); } };
  const op = (runCreate) => ({ runCreate, operationId: 'TEST-signature', lane: 'TEST-signature', operationClass: 'job-create', currentAuthorization: () => true });
  for (const [label, runCreate] of unissuedRunCreates(issued)) {
    assert.equal(isSellerCreatePass(runCreate), false, label);
    assert.throws(() => f.provider({ runCreate, wallet }), TypeError, `${label}: the provider`);
    assert.throws(() => stoppingListing(runCreate), TypeError, `${label}: the publisher`);
    await assert.rejects(signRetainedInPass(op(runCreate), async () => { walletCalls++; return 'TEST'; }), TypeError, `${label}: signRetainedInPass`);
    await assert.rejects(signInPass(op(runCreate), wallet.signBytes, Buffer.from('TEST')), TypeError, `${label}: signInPass`);
  }
  assert.equal(walletCalls, 0, 'no signer was called');
  const { world } = await finalizedWorld(t);
  for (const [label, runCreate] of [['the port\'s runCreate', world.port.runCreate], ['createSellerCreatePass\'s runCreate', issued], ['a late-bound issued runCreate', lateSellerCreatePass(() => issued)]]) {
    assert.equal(isSellerCreatePass(runCreate), true, label);
    assert.doesNotThrow(() => f.provider({ runCreate }), label);
    assert.doesNotThrow(() => stoppingListing(runCreate), label);
  }
  assert.equal(await signRetainedInPass(op(issued), async () => 'TEST-signature-value'), 'TEST-signature-value', 'the issued runCreate signs');
  await assert.rejects(lateSellerCreatePass(() => async () => {})(op(issued), () => {}), TypeError, 'a late-bound pass that resolves an unissued runCreate refuses at call');
});

test('createSellerAgent without readOnlyAnswerSigner, createWireContext with a signer that has no read-only role, and the host with a signer that lacks one of the three roles each throw a TypeError before any state of the host itself is opened', async (t) => {
  const agent = await agentFixture({ memory: true });
  t.after(() => agent.close());
  const durableDirectory = join(mkdtempSync(join(tmpdir(), 'TEST-three-roles-')), 'seller');
  t.after(() => rmSync(dirname(durableDirectory), { recursive: true, force: true }));
  const { effectSigner, integritySigner, effectBoundary } = { effectSigner: agent.config.signer, integritySigner: integrityRoleOf(agent.config.signer), effectBoundary: testEffectBoundary().effectBoundary };
  await assert.rejects(createSellerAgent({ ...agent.config, durableDirectory, effectSigner, integritySigner, effectBoundary }), { name: 'TypeError', message: /readOnlyAnswerSigner/ });
  assert.equal(existsSync(durableDirectory), false, 'the agent opened no durable state');

  const w = await wireWorld(t);
  const { binding, journal, store, readCommitmentReceipt } = w.handle.wire;
  const bindings = [];
  const watched = { ...store, bind: (input) => { bindings.push(input); return store.bind(input); } };
  assert.throws(() => createWireContext({ binding, tp1Network: { connection: () => ({ ...TEST_CONNECTION }) }, signer: { claim: protocolSeller.claim, sign: protocolSeller.signBytes },
    effectBoundary: w.effectBoundary, journal, store: watched, ready: () => true, stopped: () => false, now: w.clock, agent: w.agent, requireDelegation: false, readCommitmentReceipt }), TypeError);
  assert.deepEqual(bindings, [], 'the wire context bound no store');

  const host = await contextHostFixture(t);
  const { signer } = host.config;
  for (const missing of ['sign', 'integritySigner', 'readOnlyAnswerSigner']) {
    const partial = { ...signer };
    delete partial[missing];
    await assert.rejects(host.start({ signer: partial }), { name: 'TypeError', message: /signing roles \(sign, integritySigner and readOnlyAnswerSigner\)/ }, missing);
    // The factory ran under the lock and opened the payment-evidence journal; the refusal closes it and releases the lock, and the host opened nothing of its own.
    assert.deepEqual(readdirSync(host.dataDirectory).sort(), ['TEST-payment-evidence.sqlite', 'holders'], `${missing}: only the factory's journal and the lock's holders entry remain`);
    assert.equal(existsSync(join(host.dataDirectory, 'seller-state.lock')), false, `${missing}: the lock was released`);
  }
});

test('a success answer on an effect route is signed by the effect role in its own short pass before the co-signature answer pass opens, and never waits on the fence that pass holds', async (t) => {
  const w = await proposalWireWorld(t);
  const roles = { effect: 0, readOnly: 0 }, sellerSigner = w.f.config.signer;
  const counted = { claim: sellerSigner.claim, sign: (bytes) => { roles.effect++; return sellerSigner.sign(bytes); },
    readOnlyAnswerSigner: async (request) => { const signer = await sellerSigner.readOnlyAnswerSigner(request); return { claim: signer.claim, sign: (bytes) => { roles.readOnly++; return signer.sign(bytes); } }; } };
  // The wire signs in the agent's own boundary, as the host composes them: one fence for the co-signature pass and the answer's pass.
  await w.withWire({ binding: TEST_BINDING, effectBoundary: w.f.effectBoundary, signer: counted }, async () => {
    const atResponse = [];
    w.signing.before = null;
    const sign = counted.sign;
    counted.sign = (bytes) => {
      if (Buffer.from(bytes).toString().startsWith(DACS_SELLER_HTTP_DOMAINS.response)) atResponse.push(lastLaneState(w.f.effectsDirectory, w.jobId));
      return sign(bytes);
    };
    const started = Date.now();
    const answer = await w.post();
    assert.deepEqual([answer.status, typeof answer.body.contribution?.signature?.value], [200, 'string'], 'the co-signature answer is sent');
    assert.deepEqual(atResponse, ['signed'], 'the response was signed by the effect role after the co-signature was retained and before its answer pass opened');
    assert.ok(Date.now() - started < 10_000, 'the answer never waited out the fence');
    assert.equal(roles.readOnly, 0, 'the read-only role signed nothing for an effect-route success');
    assert.equal((await laneStates(w.f.effectsDirectory, w.jobId)).at(-1), 'dispatch-acknowledged');
  });
});

// ---- The seller inventory paths this composition signs on ----

// The identity records no binding may be made from, each as a copy of the test binding carrying the record's digest:
// bindTp1Profile never made such a binding, so a boundary over it refuses tp1_binding_required.
const REFUSED_RECORDS = [
  ['a mainnet-labelled record', { ...TP1_APPROVED_IDENTITY_RECORD, network: 'demos-mainnet' }],
  ['a self-approved record', { ...TP1_APPROVED_IDENTITY_RECORD, recordId: 'dacs-demos-testnet-identity/TEST-self-approved',
    provenance: { ...TP1_APPROVED_IDENTITY_RECORD.provenance, approvedBy: protocolSeller.claim } }],
  ['an approved-but-refused record', { ...TP1_APPROVED_IDENTITY_RECORD, refused: true }],
];
const forgedBinding = (record) => ({ ...structuredClone(TEST_BINDING), recordDigest: core.sha256Hex(core.canonicalize(record)) });

const countingClient = () => {
  const posts = { count: 0 };
  const client = createSellerAgentClient({ url: 'http://127.0.0.1:1', fetchImpl: async () => { posts.count++; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); } });
  return { posts, client };
};

test('zero signatures and transmissions on every seller inventory path, returned methods and Vet component signatures included, for a mainnet-labelled, self-approved or approved-but-refused record; the same inventory table, Listing publication included, with the in-process stop flag set before the call makes zero cryptographic signer calls and zero wallet requests, counted on the signer, not on anchor.publish; repeat with a re-hold; the closed read-only and integrity roles are tested separately', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const conditions = [
    ...REFUSED_RECORDS.map(([label, record]) => [label, () => passOver({ binding: forgedBinding(record) }), () => {}]),
    ['the stop flag set before the call', () => passOver({ stopped: () => true }), () => {}],
    ['a KILL file present before the call', () => passOver({ stopped: createStopCheck(killedDirectory(t)) }), () => {}],
    ['a re-hold', () => passOver(), () => guard.setKitOperationGuardForTest('off')],
  ];
  for (const [condition, makePass, before] of conditions) {
    const rows = await inventory(t, makePass());
    const client = countingClient();
    before();
    for (const row of rows) {
      const outcome = await row.attempt();
      assert.ok(outcome.error !== undefined || outcome.value?.disposition !== 'present', `${condition}, ${row.label}: refused`);
      assert.deepEqual([row.signatures(), row.transmissions()], [0, 0], `${condition}, ${row.label}: zero signatures and transmissions`);
    }
    if (condition === 'a re-hold') {
      assert.throws(() => client.client.propose({}), { code: 'kit_operation_guard_off' }, 'the kit client\'s returned method');
      assert.equal(client.posts.count, 0, 'the kit client sent nothing');
    }
    guard.setKitOperationGuardForTest('testnet-tp1');
  }
  await paymentEvidenceRefusals(t);
});

// The payment-evidence entries of the inventory: the journal's ensureEvidence (signature and send) and the pass's signature and
// send, for each refused record and after a re-hold, over the real wallet; then the session's journal with its stop flag set.
async function paymentEvidenceRefusals(t) {
  const signatures = await spyTransactionSignatures(t.mock), signal = new AbortController().signal, authorize = () => true;
  const conditions = [...REFUSED_RECORDS.map(([label, record]) => [label, record]), ['a re-hold', null]];
  for (const [condition, record] of conditions) {
    const world = await sellerWalletWorld(t), input = evidenceInput(world), ledger = world.approval;
    const binding = record === null ? world.admission.binding : { ...structuredClone(world.admission.binding), recordDigest: core.sha256Hex(core.canonicalize(record)) };
    const { journal, pass } = journalOverPass(world, { binding });
    if (record === null) guard.setKitOperationGuardForTest('off');
    const entries = { ensureEvidence: () => evidenceAt(journal, input), 'paymentEvidence.signCreate': () => pass.signCreate(input, { signal, approval: STAND_IN_HOLD, authorize }),
      'paymentEvidence.broadcast': () => pass.broadcast(STAND_IN_RETAINED, { signal, approval: STAND_IN_HOLD, authorize, jobId: input.jobId }) };
    for (const [entry, run] of Object.entries(entries)) assert.ok((await settled(run())).error, `${condition}, ${entry}: refused`);
    guard.setKitOperationGuardForTest('testnet-tp1');
    assert.deepEqual({ signatures: signatures.length, ...executeCounts(world.node) }, { signatures: 0, confirmTx: 0, broadcastTx: 0 }, `${condition}: zero signatures and transmissions`);
    // The approval is asked ahead of the pass, outside every fence; under a refused record the pass then refuses and the hold is released unused.
    const asked = record === null ? { asked: 0, released: 0 } : { asked: 1, released: 1 };
    assert.deepEqual({ asked: ledger.prepared.length, released: releasesOf(ledger, 'TEST-ledger-1') }, asked, `${condition}: approvals`);
    await world.wallet.close();
  }
  // The session's journal over each stop: the in-process flag, and the data directory's real KILL file read by the kit's check.
  for (const stop of ['the stop flag', 'a KILL file']) {
    let stopped = false;
    const stopping = await walletSessionWorld(t);
    const { session } = await stopping.finalize(stop === 'the stop flag' ? () => stopped : createStopCheck(stopping.directory));
    if (stop === 'the stop flag') stopped = true;
    else writeFileSync(join(stopping.directory, 'KILL'), '');
    const input = evidenceInput({ wallet: session });
    for (const run of [() => evidenceAt(session.paymentEvidence, input), () => session.paymentEvidence.anchorEvidence(input)]) assert.ok((await settled(run())).error, `${stop} refuses`);
    assert.deepEqual({ signatures: signatures.length, asked: stopping.options.approve.retained.prepared.length, ...executeCounts(stopping.node) },
      { signatures: 0, asked: 0, confirmTx: 0, broadcastTx: 0 }, `with ${stop} set nothing is asked, signed or sent`);
  }
}

test('the approved record signs and transmits on every seller inventory path', async (t) => {
  for (const row of await inventory(t, passOver())) {
    await row.attempt();
    assert.ok(row.signatures() >= 1, `${row.label}: signed`);
    if (row.label !== 'an effect-route answer') assert.ok(row.transmissions() >= 1, `${row.label}: transmitted after signing`);
  }
  const { posts, client } = countingClient();
  await client.propose({});
  assert.equal(posts.count, 1, 'the kit client\'s returned method sends');

  // The payment-evidence lane: the journal signs and sends once, and so do the pass's four members called in turn.
  const signatures = await spyTransactionSignatures(t.mock), signal = new AbortController().signal, authorize = () => true;
  for (const through of ['the journal', 'the pass']) {
    const world = await sellerWalletWorld(t), input = evidenceInput(world), { journal, pass } = journalOverPass(world), before = signatures.length;
    if (through === 'the journal') await evidenceAt(journal, input);
    else {
      const signed = await pass.signCreate(input, { signal, approval: (await pass.approveAhead(input, { signal, authorize })).approval, authorize });
      const retained = { signedTransaction: signed.signedTransaction, txHash: signed.txHash };
      await pass.broadcast(retained, { signal, approval: (await pass.approveSendAhead(retained, { signal, authorize })).approval, authorize, jobId: input.jobId });
    }
    assert.deepEqual({ signatures: signatures.length - before, ...executeCounts(world.node) }, { signatures: 1, confirmTx: 1, broadcastTx: 1 }, `${through}: signed and sent once`);
    await world.wallet.close();
  }
});

test('with the guard off, every seller effect path refuses kit_operation_guard_off before any read; effect, permitted read-only and integrity signatures are counted separately', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const roles = await countedKeyRoles(t);
  const f = await orchestratorFixture(t);
  const reads = { store: 0, scans: 0 };
  const store = { ...f.store, read: (...args) => { reads.store++; return f.store.read(...args); }, entries: (...args) => { reads.store++; return f.store.entries(...args); } };
  const provider = f.provider({ store });
  const { runCreate, effectBoundary } = passOver();
  const listing = createDevnetDemoListingPublisher({ anchor: { publish: async () => {}, read: async () => {}, verifyReceipt: async () => {} }, runCreate, sign: roles.effectSigner.sign,
    scanOwnListings: async () => { reads.scans++; return { status: 'ok', anchors: [] }; }, loadRailResolution: () => { reads.scans++; return railAuthority(); } });
  const answers = createAnswerSigners({ roles: { claim: roles.key.claim, sign: roles.effectSigner.sign, readOnlyAnswerSigner: roles.readOnlyAnswerSigner }, effectBoundary, binding: TEST_BINDING,
    local: () => ({ ...TEST_CONNECTION }) });
  const { posts, client } = countingClient();
  const op = { runCreate, operationId: 'TEST-off', lane: 'TEST-off', operationClass: 'job-create', currentAuthorization: () => true };
  const discoveryBinding = await keyTestBinding();
  // The payment-evidence lane, built while the guard is on: the pass's and the wallet adapter's four effect members, and the journal's entries.
  const evidenceWorld = await sellerWalletWorld(t), evidence = evidenceInput(evidenceWorld), { journal: evidenceJournal, pass: evidencePass } = journalOverPass(evidenceWorld);
  const evidenceCall = { signal: new AbortController().signal, approval: STAND_IN_HOLD, authorize: () => true, jobId: evidence.jobId };
  const evidenceReads = evidenceWorld.node.reads.length;
  guard.setKitOperationGuardForTest('off');
  const refusals = {
    'agreementContextProvider.resolveBuyer': () => provider.resolveBuyer(f.input, { writable: () => true }),
    'agreementContextProvider.recoverBuyer': () => provider.recoverBuyer(f.input),
    'agreementContextProvider.resolveSeller': () => provider.resolveSeller(f.sellerRequest()),
    'agreementContextProvider.resumeWithheldVet': () => provider.resumeWithheldVet(f.input, { writable: () => true, admitResume: async () => assert.fail('TEST the guard refuses before any proof is used') }),
    createDevnetDemoListingPublisher: () => listing(fixtureListing(LISTING_WALLET, { now: T0 })),
    'signRetainedInPass (effectBoundary)': () => signRetainedInPass(op, async () => roles.effectSigner.sign(Buffer.from('TEST'))),
    'signInPass (effectBoundary)': () => signInPass(op, roles.effectSigner.sign, Buffer.from('TEST')),
    'signAnswer (effectBoundary)': () => answers.signAnswer(EFFECT_ANSWER, (signer) => signer.sign(Buffer.from('TEST-answer'))),
    ...Object.fromEntries(['propose', 'agreementState', 'commit', 'submitPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy', 'agreementContext', 'contextChallenge']
      .map((method) => [`sellerAgentClient.${method}`, () => client[method]({})])),
    ...Object.fromEntries(['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'].flatMap((member) => [
      [`paymentEvidence.${member}`, () => evidencePass[member](evidence, evidenceCall)],
      [`paymentEvidenceAdapter.${member}`, () => evidenceWorld.wallet.paymentEvidenceAdapter[member](evidence, evidenceCall)]])),
    ...Object.fromEntries(['anchorEvidence', 'ensureEvidence', 'reconcilePaymentEvidence']
      .map((entry) => [entry, () => evidenceJournal[entry]({ ...evidence, expectedJournalId: evidenceJournal.journalId, authorize: () => true })])),
  };
  for (const [entry, run] of Object.entries(refusals)) {
    const outcome = await settled(Promise.resolve().then(run));
    assert.ok(outcome.codes?.includes('kit_operation_guard_off'), `${entry}: refused kit_operation_guard_off, got ${outcome.codes}`);
  }
  assert.deepEqual({ ...reads, posts: posts.count, effect: roles.counts.effect }, { store: 0, scans: 0, posts: 0, effect: 0 },
    'refused before any read, POST or signature');
  assert.deepEqual({ nodeReads: evidenceWorld.node.reads.length - evidenceReads, asked: evidenceWorld.approval.prepared.length }, { nodeReads: 0, asked: 0 },
    'the payment-evidence entries refused before any read or approval');
  roles.integritySigner.sign(Buffer.concat([Buffer.from(SELLER_STATE_SIGNING_DOMAIN), Buffer.from('TEST-journal-record')]));
  await (await roles.readOnlyAnswerSigner({ purpose: 'discovery', binding: discoveryBinding, local: KEY_LOCAL }))
    .sign(wireApi.discoverySigningBytes(discoveryPayload(discoveryBinding, { seller: roles.key.claim })));
  assert.deepEqual(roles.counts, { effect: 0, integrity: 1, readOnly: 1 }, 'while off the integrity role signs journal bytes and the read-only role a ready:false document, each counted on its own');
});

test('with the guard off, the seller wallet\'s withheld-broadcast reopen refuses register, registerListingSignedHeld and reopen with kit_operation_guard_off and reads nothing from the node, while its eligibility read still answers', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const world = await sellerWalletWorld(t), { withheldReopen } = world.wallet, reads = world.node.reads.length;
  const scope = { operationId: 'TEST-no-operation', lane: 'TEST-no-lane', hash: '0'.repeat(64) };
  guard.setKitOperationGuardForTest('off');
  assert.throws(() => withheldReopen.register({ ...scope, operationClass: 'job-resume', currentAuthorization: () => true }), { code: 'kit_operation_guard_off' });
  assert.throws(() => withheldReopen.registerListingSignedHeld({ ...scope, operationClass: 'job-create', currentAuthorization: () => true }), { code: 'kit_operation_guard_off' });
  await assert.rejects(withheldReopen.reopen({ capability: {}, signRpc: () => 'TEST-rpc-signature' }), { code: 'kit_operation_guard_off' });
  assert.equal((await withheldReopen.eligibility(scope)).status, 'unavailable', 'the read answers for an operation with no history');
  assert.equal(world.node.reads.length, reads, 'nothing was read from the node');
});

test('the kit\'s createSellerAgentClient refuses authentication at construction, and a client built while admitted sends zero POSTs after a re-hold', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const adapterCalls = { count: 0 };
  const authentication = { request: async () => { adapterCalls.count++; return { header: 'TEST', payload: {} }; }, verifyResponse: () => { adapterCalls.count++; } };
  const posts = { count: 0 };
  const fetchImpl = async () => { posts.count++; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); };
  assert.throws(() => createSellerAgentClient({ url: 'http://127.0.0.1:1', fetchImpl, authentication }), { code: 'seller_client_signing_unsupported' });

  const client = createSellerAgentClient({ url: 'http://127.0.0.1:1', fetchImpl, commitOnSignature: true });
  const methods = Object.keys(client).filter((name) => typeof client[name] === 'function');
  assert.equal(methods.length, 10, 'every request method, commitOnSignature included');
  guard.setKitOperationGuardForTest('off');
  for (const method of methods) assert.throws(() => client[method]({}), { code: 'kit_operation_guard_off', entry: `sellerAgentClient.${method}` }, method);
  assert.deepEqual({ posts: posts.count, adapterCalls: adapterCalls.count }, { posts: 0, adapterCalls: 0 }, 'nothing signed or sent after the re-hold');

  guard.setKitOperationGuardForTest('testnet-tp1');
  await client.propose({});
  assert.equal(posts.count, 1, 'admitted again, the same client sends');
});

test('read-only and refusal answers are signed after the binding check only, through the read-only role, never through effect sign', async (t) => {
  const roles = await countedKeyRoles(t);
  const w = await wireWorld(t);
  const signer = { claim: roles.key.claim, sign: roles.effectSigner.sign, readOnlyAnswerSigner: roles.readOnlyAnswerSigner };
  await w.withWire({ signer }, async () => {
    const job = await proposeJob(w, 'read-only-answers');
    const proposed = await job.post();
    assert.equal(proposed.status, 200);
    assert.deepEqual([roles.counts.effect, roles.counts.readOnly], [1, 0], 'an effect-route success is the effect role\'s');
    const read = await w.post(PATHS.state, identityBody(job.jobId, job.agreementHash), { jobId: job.jobId, agreementHash: job.agreementHash });
    assert.equal(read.status, 200);
    assert.ok(await w.verified(read), 'the read answer verifies under the binding');
    assert.deepEqual([roles.counts.effect, roles.counts.readOnly], [1, 1], 'a read answer is the read-only role\'s');
    w.state.ready = false;
    const refused = await (await proposeJob(w, 'read-only-refusal')).post();
    w.state.ready = true;
    assert.ok(refused.status >= 400 && refused.signed, `a signed refusal: ${refused.status} ${refused.text}`);
    assert.ok(await w.verified(refused), 'the refusal verifies under the binding');
    assert.deepEqual([roles.counts.effect, roles.counts.readOnly], [1, 2], 'a refusal is the read-only role\'s');
  });
});

const KEPT_UNSENT = 'payment-evidence approvals have ended because the seller host or this journal is closing: this call did not send the signed, kept evidence CREATE; '
  + 'it keeps the seller wallet reserved until it executes, and an authorized claim can send it';
const GATE_REFUSED = 'the effect gate refused; nothing was signed or sent';
const PASSIVE_PENDING = 'the original demo CREATE has no authenticated inclusion readback (pending: no reason)';
// The wait between the first send of a CREATE and the first time its same bytes may go out again.
const FIRST_GAP_MS = 600_000;
const lifetimeMargin = 3000, delegationMargin = 4000;

// The payment-evidence leg over the production port, a fresh world per subcase, every count scoped to the job's evidence CREATE.
async function paymentEvidenceLeg(t) {
  const { paymentEvidenceHostWorld, evidenceCut, otherChainAnswer: otherChain } = await import('./helpers/payment-evidence-host-world.mjs');
  await t.test('issuance and reclamation: an approval taken and spent, and an unused one released', async (t) => {
    await t.test('the claim ends unsigned', async (t) => {
      const world = await paymentEvidenceHostWorld(t);
      const [job] = world.jobs, txHash = await job.pay(), hold = world.holdNext(evidenceCut('signature', txHash));
      const claim = job.claim(txHash);
      await hold.reached;
      hold.release(otherChain());
      assert.equal((await claim).status, 'held');
      assert.deepEqual(world.ledgerLines(job.jobId).map((line) => line.outcome), ['released']);
    });
    await t.test('the claim signs', async (t) => {
      const world = await paymentEvidenceHostWorld(t, { purchases: 2 });
      const [one, two] = world.jobs;
      assert.equal((await one.claim(await one.pay())).status, 'payment-evidenced');
      // The signer's next reservation ends the executed one, and settles its approval spent.
      assert.equal((await two.claim(await two.pay())).status, 'payment-evidenced');
      assert.deepEqual(world.ledgerLines(one.jobId).map((line) => line.outcome), ['spent']);
    });
  });

  await t.test('rollback: the round that needs the operator\'s approval is rolled back and redone after it', async (t) => {
    const world = await paymentEvidenceHostWorld(t, { approvalMode: 'manual' });
    const [job] = world.jobs, txHash = await job.pay(), asked = world.nextAsk(job.jobId), claim = job.claim(txHash);
    await asked;
    assert.deepEqual([world.counts(job.jobId).transactionSignatures, world.counts(job.jobId).evidenceRows], [0, 0], 'round 1 signed and kept nothing');
    world.answer(job.jobId, true);
    assert.equal((await claim).status, 'payment-evidenced');
    assert.deepEqual([world.counts(job.jobId).transactionSignatures, world.counts(job.jobId).evidenceRows], [1, 1]);
  });

  await t.test('closure: a close during the signature pass, during the send pass, and after the signature', async (t) => {
    await t.test('a held signature pass', async (t) => {
      const world = await paymentEvidenceHostWorld(t);
      const [job] = world.jobs, txHash = await job.pay(), hold = world.holdNext(evidenceCut('signature', txHash));
      const claim = job.claim(txHash);
      await hold.reached;
      const closing = world.host.close();
      hold.release();
      assert.equal((await claim).status, 'held');
      await closing;
      assert.equal(world.counts(job.jobId).transactionSignatures, 0);
      assert.deepEqual(world.ledgerLines(job.jobId).map((line) => line.outcome), ['released'], 'the hold was taken and released once');
      const { anchorError } = await world.work(job);
      assert.deepEqual([anchorError.code, anchorError.message], ['operator_closing', GATE_REFUSED], 'the gate\'s own refusal, which does not say a CREATE was kept');
      assert.equal((await job.claim(txHash)).status, 'payment-evidenced');
      assert.equal(world.ledgerLines(job.jobId).length, 2, 'asked once more');
      assert.deepEqual([world.counts(job.jobId).transactionSignatures, world.counts(job.jobId).broadcasts], [1, 1]);
    });
    await t.test('a held send pass', async (t) => {
      const world = await paymentEvidenceHostWorld(t);
      const [job] = world.jobs, txHash = await job.pay(), hold = world.holdNext(evidenceCut('confirm', txHash));
      const claim = job.claim(txHash);
      await hold.reached;
      const closing = world.host.close();
      hold.release();
      await claim;
      await closing;
      assert.deepEqual([world.counts(job.jobId).confirms, world.counts(job.jobId).broadcasts], [1, 1], 'the send runs and the close finishes after it');
    });
    await t.test('a signature already past its last check', async (t) => {
      let closing = null, world;
      // Runs after the inner signature and before the bytes are stored; the close is started, not awaited.
      const closeAfterSignature = (transaction) => {
        if (closing === null && world !== undefined && transaction.content.data[1].metadata.logicalAddress === world.evidenceAddress(world.jobs[0].jobId)) closing = world.host.close();
      };
      await spyTransactionSignatures(t.mock, closeAfterSignature);
      world = await paymentEvidenceHostWorld(t, { purchases: 2 });
      const [one, two] = world.jobs, txHash = await one.pay();
      assert.equal((await one.claim(txHash)).status, 'held');
      await closing;
      const prepared = world.ledgerLines(one.jobId).length;
      assert.deepEqual([world.counts(one.jobId).transactionSignatures, world.counts(one.jobId).evidenceRows, world.counts(one.jobId).broadcasts], [1, 1, 0]);
      assert.equal(prepared, 1, 'no send ask was made after the signature');
      const { anchorError } = await world.work(one);
      assert.deepEqual([anchorError.code, anchorError.message], ['operator_closing', KEPT_UNSENT]);
      await world.reopen();
      const otherTx = await two.pay();
      assert.equal((await two.claim(otherTx)).status, 'held');
      assert.equal((await world.work(two)).anchorError.code, 'signer_lane_busy');
      assert.deepEqual([world.ledgerLines(two.jobId).length, world.counts(two.jobId).transactionSignatures, world.counts(two.jobId).broadcasts], [0, 0, 0]);
      assert.equal((await one.claim(txHash)).status, 'payment-evidenced');
      assert.deepEqual([world.counts(one.jobId).transactionSignatures, world.counts(one.jobId).broadcasts], [1, 1], 'the kept bytes are sent once, with no new signature');
      assert.equal((await two.claim(otherTx)).status, 'payment-evidenced');
      assert.deepEqual([world.counts(two.jobId).transactionSignatures, world.counts(two.jobId).broadcasts], [1, 1]);
    });
  });

  await t.test('restart: a reopen sends nothing new', async (t) => {
    const world = await paymentEvidenceHostWorld(t);
    const [job] = world.jobs;
    assert.equal((await job.claim(await job.pay())).status, 'payment-evidenced');
    const effects = () => world.events.filter((event) => event.kind !== 'request' || event.stage === 'broadcastTx').length;
    const before = effects();
    await world.reopen();
    assert.equal(effects(), before, 'no transaction or RPC-authentication signature and no broadcastTx');
  });
}

// The two artifact CREATEs a buyer's request makes through the port's anchor: the commitment, made by the commit step of a purchase
// stopped after its Agreement, and the Deliverable, made by the payment claim after its evidence CREATE. `send()` is that request;
// `retry()` sends it again after the open attempt's lease, as a buyer's retry does; `lapsing(d)` is the same request signed to end
// `d + 3000` ms after signing (the commit, with no delegation) or with a delegation that ends `d + 4000` ms after signing (the
// claim), and `endsAt()` is that end. `repeatAdopts` is whether a repeat of a request whose CREATE was stopped before its
// broadcast adopts the retained CREATE and sends it once it is due: the claim's repeat does, while the commit's repeat is a readback
// of the retained hash only and never resends. `goesOnAfterStop` is whether the retry after a stop before the signature signs
// the CREATE: the paid Deliverable's does, while the commitment's stays refused until an explicit resume.
const MATRIX_KINDS = Object.freeze({
  commitment: { purchases: 0, artifactKind: 'FinalityCommitmentRecord', lapseCode: 'peer_expired', repeatAdopts: false, goesOnAfterStop: false, build: async (world) => {
    const job = await world.purchase({ commit: false });
    return { address: `dacs3:commit:${job.jobId}`, startAfter: null, send: () => job.commitOnWire({ lapse: false }), retry: () => job.commitOnWire(), lapsing: (d) => {
      let endsAt;
      return { answer: job.commitOnWire({ lapse: false, lifetimeMs: d + lifetimeMargin, onSigned: ({ expiresAt }) => { endsAt = expiresAt; } }), endsAt: () => endsAt };
    } };
  } },
  deliverable: { purchases: 1, artifactKind: 'Deliverable', repeatAdopts: true, goesOnAfterStop: true, build: async (world) => {
    const [job] = world.jobs, txHash = await job.pay();
    return { txHash, address: `dacs4:deliverable:${job.jobId}`, startAfter: world.evidenceAddress(job.jobId), send: () => job.claimOnWire(txHash, { lapse: false }),
      retry: () => job.claimOnWire(txHash), lapsing: (d) => {
      const endsAt = world.clock() + d + delegationMargin;
      return { answer: job.sign(txHash, { delegated: true, lapse: false, lifetimeMs: d + lifetimeMargin, delegationEndsAt: endsAt }).then((request) => job.post(request)), endsAt: () => endsAt };
    } };
  } },
});
// A payment the seller accepted outlasts its request and the delegation behind it: its Deliverable is signed and sent once. Nothing is
// signed for the lapsed request (its `answer` came unsigned), and the buyer's next request reads the stored result.
async function deliveredPastItsRequest(world, create, answer) {
  assert.deepEqual([answer.status, answer.body.error, answer.header], [408, 'peer_expired', null]);
  assert.deepEqual(effectsAt(world, create.address), [1, 1, 1]);
  assert.equal((await anchorReads(world, create.address)).row.stage, 'verified');
  const next = await create.retry();
  assert.deepEqual([next.status, next.body.status, next.body.delivery.status], [200, 'payment-evidenced', 'delivery-ready']);
  assert.deepEqual(effectsAt(world, create.address), [1, 1, 1], 'the next request signs and sends nothing');
}
// A payment the node does not show as executed is not accepted, so its order ends with its request: nothing is signed or sent for the
// order, neither its payment evidence nor its Deliverable. Once the node shows the payment, the buyer's next request is served, once.
const NOT_PAID = [['still pending', { state: 'pending', checkedThroughBlock: 99 }], ['not found', { state: 'not-found' }]];
async function unpaidPastItsRequest(t, fresh) {
  for (const [what, status] of NOT_PAID) await t.test(what, async (t) => {
    const { world, create } = await fresh(t), addresses = [create.startAfter, create.address], reply = world.node.reply;
    const callOf = (row) => row.body?.params?.[0], readsPayment = (row) => callOf(row)?.data?.hash === create.txHash;
    let paid = false;
    // The order's first CREATE lands in a block after the payment was shown, at a whole second as blocks have it.
    const lands = (row) => {
      if (!paid || callOf(row)?.extra !== 'broadcastTx' || world.node.blockAt !== undefined) return;
      world.advanceHost(1000 - (world.clock() % 1000));
      world.node.blockAt = world.clock();
    };
    world.node.reply = async (row) => {
      lands(row);
      const answer = await reply(row);
      if (paid || !readsPayment(row)) return answer;
      return jsonResponse({ result: 200, response: callOf(row).message === 'getTransactionStatus' ? status : null, require_reply: false, extra: null });
    };
    const hold = world.holdNext(readsPayment), { answer, endsAt } = create.lapsing(0);
    await hold.reached;
    await world.lapseAcross(hold, endsAt());
    const result = await answer;
    assert.deepEqual([result.status, result.body, result.header], [408, { error: 'peer_expired', message: 'peer_expired' }, null], 'the refusal names no result');
    assert.deepEqual(addresses.map((address) => effectsAt(world, address)), [[0, 0, 0], [0, 0, 0]], 'nothing signed or sent for an order not proven paid');
    assert.equal((await anchorReads(world, create.address)).row, null, 'no intent for its Deliverable');
    const unpaid = await create.retry();
    assert.deepEqual([unpaid.status, unpaid.body.status], [200, 'indeterminate']);
    assert.deepEqual(addresses.map((address) => effectsAt(world, address)), [[0, 0, 0], [0, 0, 0]], 'the same for a new request while the payment is not shown');
    paid = true;
    const next = await create.retry();
    assert.deepEqual([next.status, next.body.status, next.body.delivery?.status], [200, 'payment-evidenced', 'delivery-ready']);
    assert.deepEqual(addresses.map((address) => effectsAt(world, address)), [[1, 1, 1], [1, 1, 1]], 'one of each once the payment is shown');
  });
}

// The anchor's row for `address`, the packaged wallet's retained signed rows for it and its resend slots, read on a second handle.
async function anchorReads(world, address) {
  const entries = await world.journalEntries(ARTIFACT_JOURNAL);
  const row = entries.find(([key, value]) => key.startsWith('demo/artifact/') && value?.input?.logicalAddress === address)?.[1] ?? null;
  const wallet = entries.filter(([key, value]) => key.startsWith('demo/wallet/') && value?.signedTransaction?.content?.data?.[1]?.metadata?.logicalAddress === address).map(([, value]) => value);
  return { row, wallet, recovery: Object.fromEntries(entries.filter(([key]) => key.startsWith('demo/recovery/'))) };
}
// The transport's own record of the signed CREATE `hash` and the dispatch history of the artifact `artifactHash`.
async function transportReads(world, hash, artifactHash) {
  const entries = await world.journalEntries(COMPOSITION_JOURNAL);
  return { record: entries.find(([key]) => key === `devnet/native-transfer/${hash}`)?.[1] ?? null,
    history: entries.filter(([, value]) => value?.state !== undefined && value.artifactHash === artifactHash).map(([, value]) => value.state) };
}
const effectsAt = (world, address) => { const counts = world.createCounts(address); return [counts.transactionSignatures, counts.confirms, counts.broadcasts + counts.resends]; };
const unsignedRow = (row, error) => { assert.deepEqual([row.stage, row.error], ['unsigned', error]); assert.equal(row.hash, undefined); };

// The through-publish CREATE-lane matrix, per kind: an unheld pass measures the kind's cuts, then each row runs in a fresh world.
async function createLaneMatrix(t) {
  const { paymentEvidenceHostWorld, createCut, otherChainAnswer: otherChain } = await import('./helpers/payment-evidence-host-world.mjs');
  for (const [name, kind] of Object.entries(MATRIX_KINDS)) {
    const fresh = async (t) => { const world = await paymentEvidenceHostWorld(t, { purchases: kind.purchases, readableApprovals: true, live: null }); return { world, create: await kind.build(world) }; };
    const cut = (create, which, pair) => createCut(create.address, { cut: which, pair, startAfter: create.startAfter });
    let pairs, reach;
    await t.test(`${name}: the unheld pass the cuts are measured on`, async (t) => {
      const world = await paymentEvidenceHostWorld(t, { purchases: kind.purchases, live: null });
      const from = world.trace.length, create = await kind.build(world);
      await create.send();
      pairs = world.calibrate(create.address, { from, startAfter: create.startAfter });
      t.diagnostic(`${name} cut pairs: ${JSON.stringify(pairs)}`);
    });
    await t.test(`${name}: the authorized control signs only after its last authority read, and once`, async (t) => {
      const { world, create } = await fresh(t);
      const hold = world.holdNext(cut(create, 'signature', pairs.signature)), nonce = cut(create, 'nonce');
      const signedAt = world.clock();
      let nonceAt = null;
      world.holdNext((row) => { if (nonceAt === null && nonce(row)) nonceAt = world.clock() - signedAt; return false; });
      const answer = create.send();
      await hold.reached;
      reach = { signature: world.clock() - signedAt, nonce: nonceAt };
      assert.ok(reach.signature + lifetimeMargin <= 30_000 && reach.nonce + lifetimeMargin <= 30_000, JSON.stringify(reach));
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0], 'nothing signed or sent while the read is held');
      hold.release();
      await answer;
      assert.deepEqual(effectsAt(world, create.address), [1, 1, 1]);
      const { row } = await anchorReads(world, create.address), [sent] = world.events.filter((event) => event.stage === 'broadcastTx' && event.address === create.address);
      assert.deepEqual([row.stage, row.hash], ['verified', sent.hash]);
      const retained = await world.artifactAnchor().readRetained({ logicalAddress: create.address, artifactKind: kind.artifactKind });
      assert.deepEqual([retained.status, retained.receipt.transactionRef.value], ['present', sent.hash]);
    });
    await t.test(`${name}: an authority read that names another chain refuses before the signature`, async (t) => {
      const { world, create } = await fresh(t);
      const hold = world.holdNext(cut(create, 'signature', pairs.signature)), answer = create.send();
      await hold.reached;
      const { row: intent } = await anchorReads(world, create.address);
      hold.release(otherChain());
      await answer;
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0]);
      const { row } = await anchorReads(world, create.address);
      unsignedRow(row, row.error);
      assert.match(row.error, /^tp1_/);
      assert.deepEqual(row.transaction, intent.transaction);
      await create.retry();
      const { row: resumed } = await anchorReads(world, create.address);
      assert.deepEqual([resumed.stage, resumed.transaction.content.nonce], ['verified', intent.transaction.content.nonce], 'a new intent at the same account nonce');
      assert.deepEqual(effectsAt(world, create.address), [1, 1, 1]);
    });
    await t.test(`${name}: a stop at the final stop check refuses before the signature`, async (t) => {
      const { world, create } = await fresh(t);
      const hold = world.holdNext(cut(create, 'signature', pairs.signature)), answer = create.send(), kill = join(world.dataDirectory, 'KILL');
      await hold.reached;
      writeFileSync(kill, '');
      hold.release();
      await answer;
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0]);
      unsignedRow((await anchorReads(world, create.address)).row, 'seller_stopped');
      rmSync(kill);
      if (!kind.goesOnAfterStop) {
        await create.retry();
        assert.notEqual((await anchorReads(world, create.address)).row.stage, 'verified', 'the stop suspended the CREATE: the retry once KILL is removed is refused');
        assert.deepEqual(effectsAt(world, create.address), [0, 0, 0], 'the refused retry signed and sent nothing');
        assert.equal((await resumeAllSuspended(world.dataDirectory)).length, 1, 'one operation was suspended');
      }
      await create.retry();
      assert.equal((await anchorReads(world, create.address)).row.stage, 'verified', 'the retry sends it, for a commitment after an explicit resume');
      assert.deepEqual(effectsAt(world, create.address), [1, 1, 1]);
      assert.deepEqual(await resumeAllSuspended(world.dataDirectory), [], 'no operation is left suspended');
    });
    await t.test(`${name}: the request lapses while the signature pass holds its last authority read`, async (t) => {
      const { world, create } = await fresh(t);
      const hold = world.holdNext(cut(create, 'signature', pairs.signature)), { answer, endsAt } = create.lapsing(reach.signature);
      await hold.reached;
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0], 'nothing signed or sent while the read is held');
      await world.lapseAcross(hold, endsAt());
      const result = await answer;
      if (kind.artifactKind === 'Deliverable') return deliveredPastItsRequest(world, create, result);
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0]);
      assert.deepEqual([result.status, result.code], [503, 'operation_uncertain']);
      unsignedRow((await anchorReads(world, create.address)).row, kind.lapseCode);
      assert.deepEqual(world.writeApprovals(create.address), ['released'], 'the approval was taken and released, none spent');
    });
    await t.test(`${name}: the request lapses while the account nonce is read, before the intent is stored`, async (t) => {
      const { world, create } = await fresh(t);
      const hold = world.holdNext(cut(create, 'nonce')), { answer, endsAt } = create.lapsing(reach.nonce);
      await hold.reached;
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0], 'nothing signed or sent while the read is held');
      await world.lapseAcross(hold, endsAt());
      const result = await answer;
      if (kind.artifactKind === 'Deliverable') return deliveredPastItsRequest(world, create, result);
      assert.deepEqual(effectsAt(world, create.address), [0, 0, 0]);
      assert.deepEqual([result.status, result.code], [503, 'operation_uncertain']);
      assert.deepEqual(await anchorReads(world, create.address), { row: null, wallet: [], recovery: {} }, 'no intent and no wallet record');
      assert.deepEqual(world.writeApprovals(create.address), [], 'nothing was asked for the CREATE');
    });
    if (kind.artifactKind === 'Deliverable') await t.test(`${name}: the request of an order not yet proven paid lapses while its payment is read: nothing is signed`, (t) => unpaidPastItsRequest(t, fresh));
    await t.test(`${name}: a stop before the broadcast leaves the signed CREATE retained, never sent, and ${kind.repeatAdopts ? 'after a resume a request sends its same bytes once they are due' : 'sent by no later request'}`, (t) => stoppedBeforeBroadcast(t, { fresh, cut, pairs, kind }));
  }
}

// A stop at the send pass's last check, then a reopen, repeats of the same buyer request, and one more past the gap.
async function stoppedBeforeBroadcast(t, { fresh, cut, pairs, kind }) {
  const { world, create } = await fresh(t);
  const { address } = create, hold = world.holdNext(cut(create, 'broadcast', pairs.broadcast)), answer = create.send(), kill = join(world.dataDirectory, 'KILL');
  await hold.reached;
  writeFileSync(kill, '');
  hold.release();
  await answer;
  const reads = async () => {
    const anchor = await anchorReads(world, address);
    assert.equal(anchor.wallet.length, 1, 'one retained signed row for the address');
    const [{ hash, signedTransaction }] = anchor.wallet;
    return { ...anchor, transport: await transportReads(world, hash, core.sha256Hex(JSON.stringify(signedTransaction))) };
  };
  const passive = () => world.artifactAnchor().readRetained({ logicalAddress: address, artifactKind: kind.artifactKind });
  const stopped = await reads(), [wallet] = stopped.wallet;
  assert.deepEqual([stopped.row.stage, stopped.row.error], ['issued', 'outcome_unknown']);
  assert.deepEqual([stopped.row.hash, stopped.row.signedTransaction, stopped.row.issuedAt], [undefined, undefined, undefined]);
  assert.deepEqual([wallet.stage, wallet.signedTransaction.content.nonce], ['broadcast-started', stopped.row.transaction.content.nonce]);
  assert.deepEqual([stopped.transport.record.stage, stopped.transport.record.hash, stopped.transport.record.failure], ['broadcast-started', wallet.hash, undefined]);
  assert.deepEqual(stopped.transport.record.signedTransaction, wallet.signedTransaction);
  assert.deepEqual(stopped.transport.history.filter((state) => state.startsWith('dispatch-')), ['dispatch-started', 'dispatch-unknown']);
  assert.equal(await world.artifactAnchor().retainedSignedCreate({ logicalAddress: address, artifactKind: kind.artifactKind }), null);
  const { count, lastAt } = stopped.transport.record.storageWriteTries;
  assert.equal(count, 0, 'no try was made');
  const waiting = `${PASSIVE_PENDING}; write ${wallet.hash}; its same bytes may be sent again after ${new Date(lastAt + FIRST_GAP_MS).toISOString()}; last try: none`;
  assert.deepEqual(await passive(), { status: 'indeterminate', reason: waiting, noResend: true });
  assert.deepEqual(effectsAt(world, address), [1, 1, 0]);

  rmSync(kill);
  await world.reopen();
  assert.deepEqual(await reads(), stopped, 'a reopen alone changes nothing');
  assert.deepEqual(effectsAt(world, address), [1, 1, 0]);
  const readbacks = () => world.trace.filter((entry) => entry.stage === 'getTransactionStatus' && entry.row.body.params[0].data.hash === wallet.hash).length;
  const readBefore = readbacks();
  const again = await create.retry();
  assert.ok(readbacks() > readBefore, 'the repeat reaches the anchor and reads the retained CREATE\'s hash back from the node');
  let repeated = await reads();
  if (kind.repeatAdopts) {
    // The claim's repeat adopts the one retained hash and its bytes and reads it back pending. The stop suspended the publication, so
    // the repeat resends nothing until an explicit resume, and then only once the bytes are due.
    assert.deepEqual([repeated.row.stage, repeated.row.error, repeated.row.hash], ['issued', 'outcome_unknown', wallet.hash]);
    assert.deepEqual(repeated.row.signedTransaction, wallet.signedTransaction);
    assert.deepEqual(repeated.recovery, {}, 'the suspended publication starts no resend');
    assert.equal((await resumeAllSuspended(world.dataDirectory)).length, 1, 'one operation was suspended');
    await create.retry();
    repeated = await reads();
    assert.deepEqual(repeated.recovery, {}, 'also after an explicit resume no resend starts before the bytes are due');
  } else {
    // The commit's repeat is the reconcile of the retained operation: it reads the one retained hash back and, while the node does
    // not report it, is answered uncertain. It resends nothing, and the anchor's row is untouched.
    assert.deepEqual([again.status, again.code], [503, 'operation_uncertain']);
    assert.deepEqual(repeated, stopped);
    // The retained CREATE keeps its one hash and its exact bytes, and no resend is recorded for it.
    assert.deepEqual([repeated.wallet.length, repeated.wallet[0].hash, repeated.wallet[0].signedTransaction], [1, wallet.hash, wallet.signedTransaction]);
    assert.deepEqual(repeated.recovery, {}, 'a commit readback starts no resend');
  }
  assert.deepEqual([repeated.wallet, repeated.transport], [stopped.wallet, stopped.transport]);
  assert.equal(await world.artifactAnchor().retainedSignedCreate({ logicalAddress: address, artifactKind: kind.artifactKind }), null);
  assert.deepEqual(await passive(), { status: 'indeterminate', reason: waiting, noResend: true });
  await create.retry();
  assert.deepEqual(await reads(), repeated, 'a third identical request changes nothing');
  assert.deepEqual(effectsAt(world, address), [1, 1, 0], 'one signature, one confirmation, and no broadcastTx body for the address');
  const sends = () => world.node.broadcasts.filter((transaction) => transaction.content.data[1]?.metadata?.logicalAddress === address);
  assert.equal(sends().length, 0);

  losingNode(world, { next: 'lands', unsent: wallet.hash });
  world.advanceSession(FIRST_GAP_MS);
  await create.retry();
  if (kind.repeatAdopts) {
    assert.deepEqual([effectsAt(world, address), sends()], [[1, 2, 1], [wallet.signedTransaction]], 'once due, the kept bytes are confirmed again and sent, with no new signature');
    assert.equal((await anchorReads(world, address)).row.stage, 'verified');
  } else {
    assert.deepEqual([await reads(), effectsAt(world, address)], [repeated, [1, 1, 0]], 'a commit readback resends nothing after the gap either');
  }
}

for (const kind of ['authority', 'stop']) {
  test(`the final ${kind} check can pause after slow setup`, async () => {
    const gate = pauseGate();
    gate.pause(kind, 2);
    const attempt = (async () => {
      await gate.hold(kind);
      // A fixture read can take more than 500 event-loop turns before the final check.
      for (let turn = 0; turn < 501; turn++) await new Promise((resolve) => setImmediate(resolve));
      await gate.hold(kind);
    })();
    await heldBefore(gate, attempt, kind);
    assert.equal(gate.calls[kind], 2);
    gate.resume();
    await attempt;
  });
}

test('a completed attempt cannot stand in for the final pause', async () => {
  const gate = pauseGate();
  gate.pause('authority', 1);
  await assert.rejects(heldBefore(gate, Promise.resolve(), 'authority'), assert.AssertionError);
});

test('run the final pause-and-resume subcases at the real final authority and stop awaits through the composed host and the real seller routes: issuance and reclamation, rollback, closure and restart, each with its expected outcome and refusal cause; closed authority grants no signature or transmission, and the unchanged authorized control succeeds; the payment-evidence leg and reachable CREATE-lane matrix included',
  { timeout: 1_800_000 }, async (t) => {
    await t.test('the Vet component signature subcases', (t) => finalPauseSubcases(t, 'the stop flag'));
    await t.test('the payment-evidence leg', paymentEvidenceLeg);
    // The matrix runs over the scripted node only: a live-node run makes no funded transfer for it.
    const { liveFromEnvironment } = await import('./helpers/live-node-forwarder.mjs');
    if (await liveFromEnvironment() === null) await t.test('the CREATE-lane matrix through publish', createLaneMatrix);
  });

// Runs `change(w)` at the boundary's stop read inside the dispatch pass of the world's next answer: after the answer is stored,
// while the pass awaits its reads, and before its synchronous callback.
const changeDuringDispatch = (w, change) => {
  let flipped = false;
  const stateNow = () => { try { return lastLaneState(w.f.effectsDirectory, w.jobId); } catch { return null; } };
  Object.defineProperty(w.f.stop, 'requested', { configurable: true, get: () => {
    if (!flipped && stateNow() === 'dispatch-started') { flipped = true; change(w); }
    return false;
  } });
};

test('an answer carrying the co-signature is withheld when the context session ends during its answer pass, after the answer was stored: a first proposal, a recovered one and a stored answer never acknowledged, while a repeat of an acknowledged answer is still returned', async (t) => {
  for (const terminal of ['aborted-by-other', 'finalised', 'aborted-by-self']) {
    const ends = (w) => { w.state.session = terminal; };
    const first = await proposalWireWorld(t);
    changeDuringDispatch(first, ends);
    const refused = await first.post();
    assert.deepEqual([refused.status, refused.body.error, refused.body.contribution], [409, 'context_session_terminal', undefined], `${terminal}: a first proposal's answer is withheld`);
    assert.equal((await laneStates(first.f.effectsDirectory, first.jobId)).includes('dispatch-acknowledged'), false, `${terminal}: never acknowledged as sent`);
    assert.equal(first.agreementSignatures(), 1, terminal);

    const recovered = await proposalWireWorld(t);
    changeBeforeAnswerWritten(recovered, (w) => { w.f.stop.requested = true; });
    assert.equal((await recovered.post()).body.error, 'seller_stopped');
    recovered.f.stop.requested = false;
    await resumeAllSuspended(recovered.f.effectsDirectory);
    pastLease(recovered);
    changeDuringDispatch(recovered, ends);
    const withheld = await recovered.post();
    assert.deepEqual([withheld.status, withheld.body.error, withheld.body.contribution], [409, 'context_session_terminal', undefined], `${terminal}: a recovered proposal's answer is withheld`);
    assert.equal((await laneStates(recovered.f.effectsDirectory, recovered.jobId)).includes('dispatch-acknowledged'), false, `${terminal}: never acknowledged as sent`);
    assert.equal(recovered.agreementSignatures(), 1, terminal);

    // A repeat of an answer that was acknowledged only reads it back, so the session ending during its pass does not withhold it.
    const cached = await proposalWireWorld(t);
    const delivered = await cached.post();
    assert.equal(delivered.status, 200);
    const recorded = await laneStates(cached.f.effectsDirectory, cached.jobId);
    changeDuringDispatch(cached, ends);
    const repeat = await cached.post();
    assert.deepEqual([repeat.status, repeat.text], [200, delivered.text], `${terminal}: a cached repeat returns the retained answer`);
    assert.deepEqual((await laneStates(cached.f.effectsDirectory, cached.jobId)).slice(recorded.length), ['dispatch-started', 'dispatch-acknowledged'], terminal);
    assert.equal(cached.agreementSignatures(), 1, `${terminal}: no new signature`);

    // A stored answer that was never acknowledged is a first transmission: a retry is refused while the session has ended,
    // both when it ends during the retry's pass and when it had ended before the retry.
    for (const [when, endBefore] of [['during the retry', false], ['before the retry', true]]) {
      const unsent = await proposalWireWorld(t);
      changeDuringDispatch(unsent, ends);
      assert.equal((await unsent.post()).body.error, 'context_session_terminal', terminal);
      if (endBefore) assert.equal(unsent.state.session, terminal);
      else { unsent.state.session = null; changeDuringDispatch(unsent, ends); }
      const retry = await unsent.post();
      assert.deepEqual([retry.status, retry.body.error, retry.body.contribution], [409, 'context_session_terminal', undefined], `${terminal}: a retry of an unsent answer ${when} is refused`);
      assert.equal((await laneStates(unsent.f.effectsDirectory, unsent.jobId)).includes('dispatch-acknowledged'), false, `${terminal}: never acknowledged as sent`);
      assert.equal(unsent.agreementSignatures(), 1, terminal);
    }
  }
});

// ---- The payment-evidence lane through the boundary ----

const REFUSED_BROADCAST = () => jsonResponse({ result: 400, response: 'TEST-refused' });
// The node names the block it searched through for a transaction it does not hold, in the recorded form of its build.
const searchedThroughHead = (node) => (row) => {
  const { message, data } = row.body?.params?.[0] ?? {}, checkedThroughBlock = node.head;
  if (!['getTransactionStatus', 'getTxByHash'].includes(message) || node.applied.has(data.hash)) return undefined;
  const [response, extra] = message === 'getTxByHash' ? [null, { checkedThroughBlock }] : [{ state: 'unknown', checkedThroughBlock }, {}];
  return jsonResponse({ result: 404, response, require_reply: false, extra: { reason: 'not_found', ...extra } });
};
// Runs `call` while the node refuses every broadcast, so the CREATE it signs is kept and unsent. The node then answers for it as not found.
async function keptUnsent(node, call) {
  replyTo(node, 'broadcastTx', REFUSED_BROADCAST);
  await settled(call());
  node.reply = searchedThroughHead(node);
}
const releasesOf = (ledger, ledgerId) => ledger.settlements.filter((entry) => entry.ledgerId === ledgerId && entry.outcome === 'released').length;
// A hold no adapter issued: the pass accepts its shape, and the boundary or the adapter refuses it before any signature or send.
const STAND_IN_HOLD = Object.freeze({ revision: () => 'TEST-hold', release: async () => {} });
const STAND_IN_RETAINED = Object.freeze({ signedTransaction: '{}', txHash: 'a'.repeat(64) });
const REPLACEMENT_CHILD = new URL('./helpers/payment-evidence-replacement-child.mjs', import.meta.url);
// The node answers each block read as another chain's node.
const otherChainBlocks = (row) => (row.body?.params[0].message === 'getBlockByNumber'
  ? jsonResponse({ result: 200, response: { number: row.body.params[0].data.blockNumber, status: 'confirmed', hash: 'd'.repeat(64), content: { previousHash: 'd'.repeat(64) } } }) : undefined);
// Inner transaction signatures, counted beneath the client gate.
async function innerTransactionSignatures(t) {
  const counted = { signatures: 0 };
  await spyTransactionSignatures(t.mock, () => {}, { onInnerSign: ({ inTransaction }) => { if (inTransaction) counted.signatures++; } });
  return counted;
}

test('the payment-evidence journal runs the boundary\'s tail inside signCreate and the final check inside the adapter broadcast reaches, with no microtask between the final check and the call', async (t) => {
  const events = [], late = [];
  let microtaskRan = true;
  const effect = (label) => { if (microtaskRan) late.push(label); events.push(label); };
  await spyTransactionSignatures(t.mock, () => {}, { onInnerSign: ({ inTransaction }) => { if (inTransaction) effect('inner-sign'); } });
  const world = await walletSessionWorld(t);
  // The scripted fetch records each request in its first step after the body parse, reached with no await from the gate.
  const calls = world.node.calls, push = calls.push;
  calls.push = (row) => {
    const call = row.body?.params?.[0];
    const transaction = call?.extra === 'confirmTx' ? call.data : call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null;
    if (transaction?.content?.type === 'storageProgram') effect(call.extra);
    return Reflect.apply(push, calls, [row]);
  };
  const { session } = await world.finalize();
  const authorize = () => { events.push('authorization'); microtaskRan = false; queueMicrotask(() => { microtaskRan = true; }); return true; };
  assert.equal((await evidenceAt(session.paymentEvidence, evidenceInput({ wallet: session }), authorize)).status, 'submitted');
  const effects = events.filter((event) => event !== 'authorization');
  assert.deepEqual(effects, ['inner-sign', 'confirmTx', 'broadcastTx'], 'one signature, one confirmation and one broadcast');
  for (const label of effects) assert.equal(events[events.indexOf(label) - 1], 'authorization', `${label} comes right after the pass's last authorization check`);
  assert.deepEqual(late, [], 'no microtask ran between the last check and the signer or the request');
});

test('the payment-evidence lane sends again only the exact retained CREATE under fresh checks, and the wallet CREATE lane never resends a native broadcast; after an authenticated applied observation both retry paths make zero broadcast calls, a duplicate-rejecting broadcaster is called once in total, and the row and hash stay unchanged; an unobserved or pending CREATE still replays its exact bytes once; a refusal before sending (the node\'s chain check, journal-busy) leaves the row unchanged and counts as nothing sent', async (t) => {
  // The applied skip, the chain-check refusal and the native-broadcast half rest on rules this lane does not change: regression coverage.
  const world = await walletSessionWorld(t);
  const { session } = await world.finalize();
  const journal = session.paymentEvidence, input = evidenceInput({ wallet: session }), ledger = world.options.approve.retained;
  await keptUnsent(world.node, () => evidenceAt(journal, input));
  const kept = await journal.readSignedProjection(input);
  const counts = () => ({ ...executeCounts(world.node), asked: ledger.prepared.length });
  const before = counts();
  assert.equal((await journal.reconcilePaymentEvidence(input)).status, 'pending', 'the reconcile resend has no authorization check: pending');
  assert.deepEqual(counts(), before, 'it asked and sent nothing');
  world.node.reply = otherChainBlocks;
  assert.ok((await settled(evidenceAt(journal, input))).error, 'the node\'s chain check refuses before sending');
  world.node.reply = searchedThroughHead(world.node);
  assert.deepEqual(executeCounts(world.node), { confirmTx: before.confirmTx, broadcastTx: before.broadcastTx }, 'nothing was sent');
  await assert.rejects(evidenceAt(journal, input), { code: 'retained_transaction_invalid' }, 'unknown is not a drop on this build');
  assert.deepEqual(executeCounts(world.node), { confirmTx: before.confirmTx + 1, broadcastTx: before.broadcastTx });
  assert.deepEqual(await journal.readSignedProjection(input), kept);
  answerDropped(world.node);
  const dropped = counts();
  assert.deepEqual(await evidenceAt(journal, input), { status: 'submitted', txHash: kept.hash }, 'under fresh checks the kept CREATE goes out again');
  assert.deepEqual(executeCounts(world.node), { confirmTx: dropped.confirmTx + 1, broadcastTx: dropped.broadcastTx + 1 }, 'once');
  assert.deepEqual(world.node.broadcasts.at(-1), kept, 'as its exact bytes');
  let duplicates = 0;
  replyTo(world.node, 'broadcastTx', () => { duplicates++; return jsonResponse({ result: 400, response: 'TEST-duplicate' }); });
  const applied = counts();
  assert.deepEqual(await evidenceAt(journal, input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual(await journal.reconcilePaymentEvidence(input), { status: 'applied', txHash: kept.hash });
  assert.deepEqual({ ...counts(), duplicates }, { ...applied, duplicates: 0 }, 'after the applied observation neither retry path broadcasts');
  assert.deepEqual(await journal.readSignedProjection(input), kept, 'the row and hash are unchanged');
  assert.ok(world.node.broadcasts.every((transaction) => transaction.content.type === 'storageProgram'), 'every broadcast was a storage CREATE, never a native transfer');
  await session.close();

  // The send is bound to the exact live kept row: each case changes the row's file in the caller's own re-check, after the approval
  // and before the journal takes its lock for the send. The journal reads the live row under that lock, so the send pass never
  // opens: its final stop is not asked.
  const cases = [['superseded', (raw, hash) => raw.prepare('UPDATE evidence_creates SET superseded_at = 1 WHERE tx_hash = ?').run(hash), 'wallet_journal_conflict'],
    ['busy', (raw) => raw.exec('BEGIN EXCLUSIVE'), 'wallet_journal_busy']];
  for (const [label, change, code] of cases) {
    const sellerWorld = await sellerWalletWorld(t), evidence = evidenceInput(sellerWorld);
    let stops = 0, row, sent, stopsBefore;
    const { journal: direct } = journalOverPass(sellerWorld, { stopped: async () => { stops += 1; return false; } });
    const raw = new Database(join(sellerWorld.directory, PAYMENT_EVIDENCE_JOURNAL));
    const recheck = async () => {
      row = await direct.readSignedProjection(evidence);
      [sent, stopsBefore] = [executeCounts(sellerWorld.node), stops];
      change(raw, row.hash);
    };
    const call = settled(direct.ensureEvidence({ ...evidence, expectedJournalId: direct.journalId, authorize: () => true, recheck }));
    assert.ok(causeCodes((await call).error).includes(code), `${label}: refused ${code}`);
    assert.equal(stops, stopsBefore, `${label}: the send pass never opened`);
    assert.deepEqual(executeCounts(sellerWorld.node), sent, `${label}: nothing was confirmed or sent`);
    if (label === 'busy') {
      raw.exec('ROLLBACK');
      assert.deepEqual(await direct.readSignedProjection(evidence), row, 'busy: the row is unchanged');
      assert.deepEqual(await evidenceAt(direct, evidence), { status: 'submitted', txHash: row.hash }, 'busy: the next authorized call sends the kept bytes');
      assert.deepEqual(executeCounts(sellerWorld.node), { confirmTx: sent.confirmTx + 1, broadcastTx: sent.broadcastTx + 1 }, 'busy: once');
    }
    raw.close();
    await sellerWorld.wallet.close();
  }
});

test('a payment-evidence signature pass that waits for the effect fence past the journal\'s deadline signs nothing: its approval is released, and the next authorized call asks the ledger once more and signs once', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await sellerWalletWorld(t), input = evidenceInput(world), ledger = world.approval;
  const { journal, runCreate } = journalOverPass(world, { readTimeoutMs: 300 });
  // Another runCreate of the same boundary holds its one fence (one per boundary, not per lane) until the row frees it.
  let free, holding;
  const holds = new Promise((resolve) => { holding = resolve; });
  const holder = runCreate({ operationId: 'TEST-fence-holder', lane: 'TEST-fence-holder', operationClass: 'job-create', currentAuthorization: () => true },
    () => { holding(); return new Promise((resolve) => { free = resolve; }); });
  await holds;
  assert.equal((await settled(evidenceAt(journal, input))).error?.code, 'wallet_sign_timeout');
  assert.deepEqual({ signatures: signatures.length, asked: ledger.prepared.length, released: releasesOf(ledger, 'TEST-ledger-1') }, { signatures: 0, asked: 1, released: 1 },
    'asked once outside the fence, signed nothing, and the untaken approval was released once');
  // Granted the fence late, the pass stops at its work's first step: its signal was aborted, so the adapter is never reached.
  free();
  await holder;
  assert.equal((await evidenceAt(journal, input)).status, 'submitted');
  assert.deepEqual({ signatures: signatures.length, asked: ledger.prepared.length, ...executeCounts(world.node) }, { signatures: 1, asked: 2, confirmTx: 1, broadcastTx: 1 });
});

test('a payment-evidence signature that finishes after the journal\'s deadline grants no send: the journal keeps nothing, and its reservation and approval stay held, so the next authorized call asks for nothing, signs nothing and sends nothing', async (t) => {
  let hold = null;
  const signatures = await spyTransactionSignatures(t.mock, () => { const held = hold; hold = null; return held; });
  const world = await sellerWalletWorld(t), input = evidenceInput(world), ledger = world.approval;
  const { journal } = journalOverPass(world, { readTimeoutMs: 300 });
  let finish;
  hold = new Promise((resolve) => { finish = resolve; });
  assert.equal((await settled(evidenceAt(journal, input))).error?.code, 'wallet_sign_timeout', 'the first signature finishes after the deadline');
  assert.equal(await journal.readSignedProjection(input), null, 'the journal kept nothing');
  // The expired call and the reconciliation each leave the approval and number held.
  const held = async (when) => {
    assert.ok(causeCodes((await settled(evidenceAt(journal, input))).error).includes('signer_lane_busy'), when);
    assert.deepEqual([ledger.prepared.length, releasesOf(ledger, 'TEST-ledger-1'), signatures.length], [1, 0, 1], when);
    assert.deepEqual(executeCounts(world.node), { confirmTx: 0, broadcastTx: 0 }, when);
  };
  await held('while the signature is pending');
  finish();
  await new Promise(setImmediate);
  await held('after the late signature');
  assert.equal(await journal.readSignedProjection(input), null);
});

for (const observation of ['unsent', 'used number', 'pending', 'number changes at confirmation']) {
  test(`late payment evidence on 0.9.8 keeps the same CREATE across restart with ${observation}`, async t => {
    const wait = Promise.withResolvers();
    let original;
    const signatures = await spyTransactionSignatures(t.mock, ({ hash, content, signature }) => {
      original = structuredClone({ hash, content, signature: { type: signature.type, data: signature.data } });
      return wait.promise;
    });
    const world = await sellerWalletWorld(t), input = evidenceInput(world), { node, approval } = world;
    assert.equal(node.version, '0.9.8');
    const { journal } = journalOverPass(world, { readTimeoutMs: 300 });
    await assert.rejects(evidenceAt(journal, input), { code: 'wallet_sign_timeout' });
    assert.equal(signatures.length, 1);
    wait.resolve();
    await new Promise(setImmediate);
    node.head += 1;
    await assert.rejects(evidenceAt(journal, input), error => causeCodes(error).includes('signer_lane_busy'));
    assert.equal(await journal.readSignedProjection(input), null);
    assert.deepEqual(executeCounts(node), { confirmTx: 0, broadcastTx: 0 });
    await world.restart();
    const next = journalOverPass(world).journal;
    await assert.rejects(evidenceAt(next, input, () => false));
    assert.deepEqual(executeCounts(node), { confirmTx: 0, broadcastTx: 0 });
    assert.equal(await next.readSignedProjection(input), null);
    if (observation === 'used number') node.nonce = original.content.nonce;
    if (observation === 'pending') replyTo(node, 'getTransactionStatus', () => jsonResponse({ result: 200, response: { state: 'pending' }, extra: null }));
    if (observation === 'number changes at confirmation') replyTo(node, 'confirmTx', () => { node.nonce = original.content.nonce; });
    if (observation === 'unsent') {
      assert.deepEqual(await evidenceAt(next, input), { status: 'submitted', txHash: original.hash });
      assert.deepEqual(node.broadcasts, [original]);
      assert.deepEqual(executeCounts(node), { confirmTx: 1, broadcastTx: 1 });
      assert.deepEqual(await evidenceAt(next, input), { status: 'applied', txHash: original.hash });
      assert.deepEqual(node.broadcasts, [original]);
    } else {
      await assert.rejects(evidenceAt(next, input));
      assert.deepEqual(executeCounts(node), { confirmTx: Number(observation === 'number changes at confirmation'), broadcastTx: 0 });
      assert.equal(releasesOf(approval, 'TEST-ledger-1'), 0);
    }
    assert.deepEqual(await next.readSignedProjection(input), original);
    assert.deepEqual([approval.prepared.length, signatures.length], [1, 1]);
  });
}

test('a failed or lost commit between signCreate and the stored row sends nothing; a committed row is replayed only as the identical CREATE under fresh authorization', async (t) => {
  let path = null, reader = null;
  // From inside the signature, a raw handle starts a read transaction on the journal file, so the round's commit fails busy.
  const signatures = await spyTransactionSignatures(t.mock, () => {
    if (path === null || reader !== null) return;
    reader = new Database(path, { readonly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) AS kept FROM evidence_creates').get();
  });
  const world = await sellerWalletWorld(t), input = evidenceInput(world), ledger = world.approval;
  const { journal } = journalOverPass(world);
  path = join(world.directory, PAYMENT_EVIDENCE_JOURNAL);
  assert.ok((await settled(evidenceAt(journal, input))).error, 'the round\'s commit failed');
  reader.exec('COMMIT');
  reader.close();
  assert.equal(await journal.readSignedProjection(input), null, 'no row was kept');
  assert.deepEqual(executeCounts(world.node), { confirmTx: 0, broadcastTx: 0 }, 'nothing was sent');
  // The next call takes the bytes the adapter stored: no new ask and no new signature. The node refuses its broadcast.
  const asked = ledger.prepared.length;
  await keptUnsent(world.node, () => evidenceAt(journal, input));
  const kept = await journal.readSignedProjection(input);
  assert.ok(kept, 'the stored bytes are kept');
  assert.deepEqual({ asked: ledger.prepared.length, signatures: signatures.length }, { asked, signatures: 1 }, 'no ledger ask and no new signature');
  answerDropped(world.node);
  assert.deepEqual(await evidenceAt(journal, input), { status: 'submitted', txHash: kept.hash }, 'the committed row is sent again under fresh authorization');
  assert.deepEqual(world.node.broadcasts, [kept, kept], 'as the identical CREATE each time');
  assert.equal(signatures.length, 1);
});

test('an applied row never broadcasts again; supersession needs the proof for the kept hash; a crash during replacement leaves at most one executable CREATE', async (t) => {
  // The journal's rules through its approve-ahead rounds over the stand-in wallet chain.
  const directory = privateDataDirectory(t), path = join(directory, PAYMENT_EVIDENCE_JOURNAL), chainFile = join(directory, 'chain.json');
  writeFileSync(chainFile, JSON.stringify(newWalletChainState()));
  // The children run on the real clock, so the first sends lie before it.
  let wallet, later = -1_800_000;
  const reopen = () => { wallet = walletChain({ file: chainFile }); return approvingChainJournal(path, wallet, { now: () => Date.now() + later }); };
  const sent = () => wallet.chain.sent ?? [];
  let journal = reopen();
  const appliedInput = chainEvidenceInput(wallet.claim, { logicalAddress: 'dacs4:payment:TEST-applied:demos-native:DEM:2', jobId: 'TEST-applied' });
  const landed = await evidenceAt(journal, appliedInput);
  wallet.land(landed.txHash);
  const sends = sent().length;
  assert.deepEqual(await evidenceAt(journal, appliedInput), { status: 'applied', txHash: landed.txHash });
  assert.deepEqual(await journal.reconcilePaymentEvidence(appliedInput), { status: 'applied', txHash: landed.txHash });
  assert.equal(sent().length, sends, 'an applied row is never broadcast again');

  const input = chainEvidenceInput(wallet.claim);
  const original = await evidenceAt(journal, input);
  await assert.rejects(evidenceAt(journal, input), { code: 'outcome_unknown', message: /waiting for its next confirmation/ }, 'before its saved wait ends the CREATE is not sent again');
  later = -1_200_000;
  assert.deepEqual(await evidenceAt(journal, input), original, 'while its nonce is free, a fenced absence supersedes nothing: the same CREATE goes out again');
  wallet.other();
  await assert.rejects(evidenceAt(journal, input), { code: 'wallet_journal_conflict', message: /stays held, nothing is signed again/ }, 'a used nonce with a fenced absence supersedes nothing');
  wallet.proveOver(original.txHash);
  journal.close();
  const replace = (cut) => runWalletChild(cut, directory, directory, { child: { url: REPLACEMENT_CHILD, args: [cut, path, chainFile] } });
  for (const cut of ['update', 'insert']) {
    const child = await replace(cut);
    assert.equal(child.signal, 'SIGKILL', `${cut}: ${child.stderr}`);
    journal = reopen();
    assert.equal((await journal.readSignedProjection(input)).hash, original.txHash, `${cut}: the killed transaction left the original CREATE live`);
    assert.deepEqual(sent().filter((hash) => ![landed.txHash, original.txHash].includes(hash)), [], `${cut}: no successor was sent`);
    journal.close();
  }
  const committed = await replace('kept');
  assert.equal(committed.signal, 'SIGKILL', committed.stderr);
  later = 0;
  journal = reopen();
  const successor = await journal.readSignedProjection(input);
  assert.notEqual(successor.hash, original.txHash, 'after the commit the replacement is the live CREATE');
  assert.equal(sent().includes(successor.hash), false, 'and it was not sent');
  // The stand-in wallet confirms and sends in the same call.
  const sign = t.mock.method(wallet, 'signCreate');
  const before = [...sent()];
  await assert.rejects(evidenceAt(journal, input), { code: 'outcome_unknown' });
  assert.equal(sign.mock.callCount(), 0);
  assert.deepEqual(sent(), before, 'nothing confirmed or sent');
  later = 600_000;
  assert.deepEqual(await evidenceAt(journal, input), { status: 'submitted', txHash: successor.hash });
  assert.deepEqual(sent(), [...before, successor.hash]);
  assert.equal(sign.mock.callCount(), 0);
  const executable = [...new Set(sent())].filter((hash) => wallet.chain.signed[hash] > wallet.accountNonce());
  assert.deepEqual(executable, [successor.hash], 'at most one executable CREATE was sent: the committed replacement, as its exact bytes');
  assert.equal(sent().filter((hash) => hash === successor.hash).length, 1, 'sent once');
  journal.close();
});

test('the operator\'s payment-evidence approval is asked before the effect pass opens: an approval that waits longer than the pass window holds no effect fence and still signs once it is given', async (t) => {
  // While the operator decides no lock is held and nothing waits on this call, as the client's default reads "no lane held";
  // the signer's next nonce stays reserved. The port's clock moves 30 s while the answer is pending: a pass open across it
  // would be refused as late.
  const signatures = await spyTransactionSignatures(t.mock);
  const directory = privateDataDirectory(t), operator = heldOperator();
  let offset = 0;
  const clock = { now: () => T0 + offset };
  const world = await walletSessionWorld(t, { directory, options: { approvalMode: 'manual', clock,
    approve: manualSellerApproval({ directory, operator: operator.operator, now: clock.now, t }) } });
  const { session } = await world.finalize();
  const asked = operator.nextAsk();
  const call = settled(evidenceAt(session.paymentEvidence, evidenceInput({ wallet: session })));
  await asked;
  const other = { operationId: 'TEST-other', lane: 'TEST-other', operationClass: 'job-create', currentAuthorization: () => true };
  assert.equal(await world.port.runCreate(other, async () => 'TEST-granted'), 'TEST-granted', 'another operation is granted the kit fence');
  (await session.acquireConnectionFence()).release();
  const raw = new Database(join(directory, PAYMENT_EVIDENCE_JOURNAL), { timeout: 0 });
  raw.exec('BEGIN IMMEDIATE; COMMIT');
  raw.close();
  offset += 30_000;
  operator.asked[0].answer(true);
  assert.equal((await call).value?.status, 'submitted', 'the CREATE signs once the operator answers, in a pass that meets its deadline');
  assert.deepEqual({ signatures: signatures.length, asked: operator.asked.length }, { signatures: 1, asked: 1 });
});

test('an approval taken while another journal handle keeps a CREATE for the same evidence is released unused: one signature, one kept row, and the approval\'s authorization released once', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock);
  // World 1's operator decides alone and answers only when the row says so.
  const operator = recordingApproval({ manual: true });
  let answer, asking;
  const asked = new Promise((resolve) => { asking = resolve; });
  operator.script.push(async () => { asking(); await new Promise((resolve) => { answer = resolve; }); });
  const world1 = await sellerWalletWorld(t, { options: { approvalMode: 'manual', approve: sellerApproval(operator) } });
  const world2 = await sellerWalletWorld(t, { node: world1.node });
  const input = evidenceInput(world1), path = join(world1.directory, PAYMENT_EVIDENCE_JOURNAL);
  const { journal } = journalOverPass(world1);
  const first = settled(evidenceAt(journal, input));
  await asked;
  // Meanwhile a second handle on the same file, over world 2's wallet with its own signer reservation, keeps a CREATE unsent.
  await keptUnsent(world1.node, () => inWalletPass(world2, () => journalOverAdapter(world2, { path }).anchorEvidence(input)));
  const kept = await journal.readSignedProjection(input);
  answer();
  const { error } = await first;
  assert.ok(causeCodes(error).includes('wallet_journal_conflict'), `world 1's adapter does not hold those bytes, so nothing is sent: ${causeCodes(error)}`);
  assert.equal(signatures.length, 1, 'one signature in total, world 2\'s');
  const raw = new Database(path, { readonly: true });
  assert.equal(raw.prepare('SELECT COUNT(*) AS kept FROM evidence_creates').get().kept, 1, 'one kept row');
  raw.close();
  assert.deepEqual(await journal.readSignedProjection(input), kept);
  assert.deepEqual(operator.settlements.map(({ outcome }) => outcome), ['released'], 'the unused approval was released once');
});

test('a payment-evidence approval withdrawn at the ledger while the signature pass awaits its final stop makes no inner signature, and neither does a release of another binding started at its final stop: the gate\'s last synchronous run refuses it, nothing is kept, and the next authorized call asks the ledger once more and signs once', async (t) => {
  const counted = await innerTransactionSignatures(t);
  // Only the last synchronous run can see the release: the refresh compares the approval's revision before the binding's await,
  // and the final stop comes after the refresh.
  for (const withdrawn of ['the evidence approval', 'another binding']) {
    const world = await sellerWalletWorld(t), stop = holdableStop(), input = evidenceInput(world), ledger = world.approval;
    const { journal } = journalOverPass(world, { stopped: stop.stopped });
    // A release of another binding refuses too: the ledger's count of started releases is ledger-wide, the giver's conservative
    // contract. In shipped flows it moves only on this lane's own releases.
    const unrelated = withdrawn === 'another binding' ? (await ledger.prepare({ content: { kind: 'TEST-unrelated' } })).ledgerId : null;
    const before = counted.signatures;
    const held = stop.holdNext();
    const call = settled(evidenceAt(journal, input));
    const { release } = await held;
    const evidenceLedgerId = ledger.entries.find((entry) => entry.ledgerId !== unrelated).ledgerId;
    await ledger.settle(ledger.bindingOf(unrelated ?? evidenceLedgerId), 'released', 'TEST-operator');
    release();
    const { error } = await call;
    assert.ok(causeCodes(error).includes('write-fee-cap'), `${withdrawn}: refused at the last synchronous run: ${causeCodes(error)}`);
    assert.equal(counted.signatures, before, `${withdrawn}: no inner signature`);
    assert.equal(await journal.readSignedProjection(input), null, `${withdrawn}: nothing was kept`);
    assert.equal(executeCounts(world.node).confirmTx, 0, `${withdrawn}: nothing was confirmed`);
    if (unrelated) assert.equal(releasesOf(ledger, evidenceLedgerId), 1, 'the evidence approval was released once, by the adapter\'s retirement');
    const asks = ledger.prepared.length;
    assert.equal((await evidenceAt(journal, input)).status, 'submitted', `${withdrawn}: the next authorized call signs and sends`);
    assert.deepEqual({ asked: ledger.prepared.length - asks, signed: counted.signatures - before }, { asked: 1, signed: 1 }, `${withdrawn}: asked once more and signed once`);
    await world.wallet.close();
  }
});
