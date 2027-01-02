import test from 'node:test';
import assert from 'node:assert/strict';
import {commitmentFixture} from './helpers/commitment-fixture.mjs';
import { purchaseChecks } from './helpers/purchase-checks.mjs';
import {JOB,buyer,seller,NOW} from './helpers/protocol-fixture.mjs';
import {NATIVE_PAYMENT_EVIDENCE} from '../src/dacs/native-payment-evidence-consumer.mjs';
test('native commitment is registered with the native payment implementation',async t=>{
 const f=await commitmentFixture(t),{agent}=await f.prepare();
 assert.equal((await agent.commit({jobId:JOB})).status,'committed');assert.equal(f.local.writes.length,1);assert.equal((await agent.commit({jobId:JOB})).status,'committed');assert.equal(f.local.writes.length,1);
});

test('native commitment, replay and readback recovery need no native payment delivery capability',async t=>{
 const f=await commitmentFixture(t);
 f.config.nativeDemDelivery=null;
 const {agent}=await f.prepare();
 assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 const writes=f.local.writes.length;
 assert.equal((await agent.commit({jobId:JOB})).status,'committed');
 assert.equal((await agent.readCommitment({jobId:JOB})).status,'committed');
 await assert.rejects(agent.submitPayment({jobId:JOB,txHash:'a'.repeat(64),payerPayingKey:buyer.claim,nativePaymentEvidence:NATIVE_PAYMENT_EVIDENCE}),{code:'settlement_profile_unavailable'});
 assert.equal(f.local.writes.length,writes);
});

import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { twoSidedProfile } from '../src/dacs/session-admission.mjs';
import { heldNativeEvidence } from '../src/dacs/payment-evidence-refusal.mjs';
import { deliveryCheck, deliveryCheckRefused } from '../src/dacs/seller-payment-resume.mjs';
import { isEvidenceMissing } from '../src/dacs/seller-unsigned-step.mjs';
import { isRangeOrder } from '../src/dacs/negotiation/range-payment.mjs';
import { watchPaymentRecord } from '../src/dacs/payment-record-wait.mjs';
import { missingDeliveryRecords, retainedPaymentStore } from '../src/dacs/payment-phase.mjs';

// Run the payment functions with counted capabilities. Keep the reads at their agent boundaries
// so a paused reader can be observed independently of the HTTP journal and its lease.
const source = ts.createSourceFile('agent.mjs', readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
const agentBody = source.statements.find(node => node.name?.text === 'createSellerAgent').body;
function namedFunction(node, name) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node;
  return ts.forEachChild(node, child => namedFunction(child, name));
}
const paymentFunctions = ['submitNativePaymentEvidence', 'keepSentDeliveryOpen', 'differingEvidence', 'unresolvedDelivery', 'advanceNativePayment', 'readOrEnsurePaymentEvidence', 'reduceNativeEvidenceWork',
  'advanceAuthenticatedNativeDelivery', 'readPersistedNativeDelivery'].map(name =>
  namedFunction(agentBody, name).getText(source)).join('\n');

const ordinaryOrder = { jobId: JOB, profile: PUBLIC_PROFILE };
const savedOrder = request => JSON.parse(Buffer.from(request.saved.bytes).toString('utf8')).payload;

function orderReader(order) {
  return jobId => {
    assert.equal(jobId, order.jobId);
    assert.ok(order.profile);
    return twoSidedProfile(order.profile);
  };
}

function paymentWorld(commitOnSignature, order = savedOrder(purchaseChecks({ buyer, seller, now: () => NOW }).readSavedRequest(JOB))) {
  const events = [], controls = {};
  const read = async (name, value) => {
    events.push(name);
    try { return controls[name] ? await controls[name](value) : value; }
    finally { events.push(name + ' done'); }
  };
  const intake = { settlementId: 'settled', evidenceHash: 'evidence' };
  const work = { txHash: 'tx', payerPayingKey: 'buyer', nativeReceipt: {}, agreementHash: 'agreement', commitmentHash: 'commitment', intake };
  const session = { jobId: JOB, commitment: { record: 'commitment' }, agreementAnchor: {}, agreement: 'agreement', nativeEvidenceWork: work,
    deliverySentReport: { settlementId: intake.settlementId }, deliveryReady: { fulfilmentId: 'one', contentHash: 'report' } };
  const ports = {
    heldNativeEvidence, isEvidenceMissing, isRangeOrder, twoSidedOrder: orderReader(order),
    recordWait: null, // The host gives one in the counterparty Vet mode only (host.mjs); this payment has all its records.
    allowWork: async (state, action) => {
      assert.equal(state, session);
      assert.equal(action, 'send-saved-bytes-again');
    },
    commitOnSignature, NATIVE_PAYMENT_EVIDENCE, nativeEvidence: {}, deliveryContext: {}, nativeDelivery: {}, nativeDeliverySubstrate: 'fixture', deliveryEvidenceEnabled: false,
    paymentTxHash: hash => hash, contentHash: value => value, SellerAgentError: class extends Error {},
    commit: async (input, options) => {
      await read('commitment');
      if (options.saveCommit) options.saveCommit({ name: 'commitment saved' });
      else events.push('commitment saved');
    },
    updatePaymentsToCheck: async () => events.push('payment checked'),
    readNativeEvidenceWork: () => read('payment', { disposition: 'present', signedProjection: {}, receipt: {} }),
    checkPersistedNativeDelivery: () => read('delivery', { ready: session.deliveryReady, reread: { receipt: {} }, problem: null }),
    persist: state => events.push(state.name ?? 'saved'),
    nativeEvidenceResponse: (item, delivery) => ({ delivery }),
    finishDeliveryEvidence: (state, item, report, delivery) => ({ delivery }),
  };
  const submit = compileFunction(paymentFunctions + '\nreturn submitNativePaymentEvidence;', Object.keys(ports))(...Object.values(ports));
  return { events, controls, ask: () => submit({ session, jobId: JOB, txHash: 'tx', payerPayingKey: 'buyer', requestedEvidence: NATIVE_PAYMENT_EVIDENCE }) };
}

test('a late two-sided checkpoint missing both payment records tries only passive recovery', async () => {
  const request = { jobId: JOB, txHash: 'tx', payerPayingKey: 'buyer' };
  const intake = { settlementId: 'settled' };
  const work = { ...request, agreementHash: 'agreement', commitmentHash: 'commitment', intake,
    deliveryFirst: true, deliveryEvidenceRecord: 1, deliveryEvidenceRequired: true };
  const session = { jobId: JOB, commitment: { record: 'commitment' }, agreementAnchor: {}, agreement: 'agreement',
    nativeEvidenceWork: work, deliverySentReport: { settlementId: 'settled' }, deliveryReady: {},
    deliveryWalletJournal: 'wallet', deliverySubmitted: ['id'], deliveryEvidenceSigning: {}, deliveryAdapter: {} };
  const recovered = { status: 'held', reason: 'passive' };
  const ports = {
    NATIVE_PAYMENT_EVIDENCE, nativeEvidence: {}, twoSidedOrder: () => true, commitOnSignature: false,
    paymentTxHash: value => value, contentHash: value => value, deliveryEvidenceEnabled: true,
    agreementTerms: () => ({ paymentPhaseIndex: 0 }), missingDeliveryRecords,
    deliverableJournal: { journalId: 'wallet' }, ownFinish: { getStore: () => ({ first: true }) },
    commit: async (_, options) => assert.equal(options.readbackOnly, true),
    updatePaymentsToCheck: async () => {},
    recoverPaidDelivery(state, payment, permit) {
      assert.equal(state, session);
      assert.deepEqual(payment, request);
      assert.equal(permit, intake);
      return recovered;
    },
    checkNativePaymentWork: () => assert.fail('entered active delivery'),
  };
  const body = namedFunction(agentBody, 'advanceNativePayment').getText(source);
  const advance = compileFunction(body + '\nreturn advanceNativePayment;', Object.keys(ports))(...Object.values(ports));
  for (const stage of ['delivered', 'delivery-ready']) {
    session.stage = stage;
    session.phaseResults = [{ result: { anchorReceipt: {}, attestationRef: {} } }];
    assert.equal(await advance({ session, ...request, requestedEvidence: NATIVE_PAYMENT_EVIDENCE }), recovered);
    delete session.deliveryAdapter;
    session.phaseResults = [{ result: {} }];
    assert.equal(await advance({ session, ...request, requestedEvidence: NATIVE_PAYMENT_EVIDENCE }), recovered);
    session.deliveryAdapter = {};
    delete session.deliveryWalletJournal;
    assert.equal(await advance({ session, ...request, requestedEvidence: NATIVE_PAYMENT_EVIDENCE }), recovered);
    session.deliveryWalletJournal = 'wallet';
  }
});

// The first report of a payment whose record is saved and sent before the delivery. The record is in a block `blockMs` after it was sent, by
// the clock that only the injected pause moves.
function recordFirstWorld(pattern, blockMs) {
  const events = [], sleeps = [];
  let time = 0, sentAt = null;
  const session = { jobId: JOB, commitment: { record: { jobId: JOB, pattern } }, agreementAnchor: {}, agreement: { derivedFromPattern: pattern } };
  const ports = {
    heldNativeEvidence, isEvidenceMissing, isRangeOrder, watchPaymentRecord, twoSidedOrder: () => true,
    recordWait: { sleep: async ms => { sleeps.push(ms); time += ms; return true; } }, heldFor: () => () => true,
    commitOnSignature: false, NATIVE_PAYMENT_EVIDENCE, nativeEvidence: {}, deliveryContext: {}, nativeDelivery: {}, nativeDeliverySubstrate: 'fixture', deliveryEvidenceEnabled: false,
    SellerAgentError: class extends Error {}, paymentTxHash: hash => hash, contentHash: value => JSON.stringify(value), canonicalize: JSON.stringify, sha256Hex: value => value,
    ownFinish: { getStore: () => undefined }, resumeAdmission: { getStore: () => undefined }, deliverableJournal: null,
    commit: async () => {}, updatePaymentsToCheck: async () => {}, allowWork: async () => {}, persist() {}, recordAnchorError: (_work, error) => { throw error; },
    isPendingPaymentAnswer: answer => answer.status === 'held', rangeDeliveryHold: async () => null, recoverNativeDeliveryBinding: async () => ({ status: 'none' }),
    paymentRecheck: () => ({ refused: false }), withDeliveryCheck: (_check, run) => run(), nativeDeliveryBinding: () => ({}),
    startNativePaymentEvidence: async ({ hash, payerPayingKey }) => ({ work: session.nativeEvidenceWork = { txHash: hash, payerPayingKey, deliveryFirst: false, anchorOutcome: 'not-sent',
      agreementHash: JSON.stringify(session.agreement), commitmentHash: JSON.stringify(session.commitment.record), intake: { permitId: 'permit' } } }),
    ensureNativePaymentEvidence: async (_session, work) => { events.push('record sent'); sentAt = time; work.anchorOutcome = 'sent'; },
    readNativeEvidenceWork: async () => sentAt !== null && time >= sentAt + blockMs ? { disposition: 'present', signedProjection: {}, receipt: {} } : { disposition: 'absent', reason: 'TEST not in a block' },
    runSdkDeliveryReady: async () => {
      events.push('delivered');
      return { status: 'delivery-ready', ready: { finalisation: {}, result: { fulfilmentId: 'one', artifact: { anchoredValue: 'report' }, evidence: {}, anchorReceipt: {} } } };
    },
    checkPersistedNativeDelivery: async () => ({ ready: session.deliveryReady, reread: { receipt: {} }, problem: null }),
    finishDeliveryEvidence: (_session, _work, _report, delivery) => ({ status: 'payment-evidenced', delivery }),
  };
  const submit = compileFunction(paymentFunctions + '\nreturn submitNativePaymentEvidence;', Object.keys(ports))(...Object.values(ports));
  return { events, sleeps, ask: () => submit({ session, jobId: JOB, txHash: 'tx', payerPayingKey: 'buyer', requestedEvidence: NATIVE_PAYMENT_EVIDENCE }) };
}

test('an order with a price talk is delivered by its first report though its payment record enters a block 10 s after it was sent', async () => {
  const w = recordFirstWorld('rfq', 10_000), answer = await w.ask();
  assert.equal(answer.delivery?.status, 'delivery-ready', answer.reason);
  assert.deepEqual([w.events, w.sleeps], [['record sent', 'delivered'], [10_000]]);
  assert.equal((await w.ask()).delivery.fulfilmentId, answer.delivery.fulfilmentId);
  assert.deepEqual([w.events, w.sleeps], [['record sent', 'delivered'], [10_000]]);
  // Without a price talk, an order saved record first looks once and waits for the next report, as before.
  const fixed = recordFirstWorld('fixed-price', 10_000);
  assert.equal((await fixed.ask()).status, 'held');
  assert.deepEqual([fixed.events, fixed.sleeps], [['record sent'], []]);
});

test('the ordinary last answer reads the commitment, payment and delivery once in order', async () => {
  const w = paymentWorld(false, ordinaryOrder);
  assert.equal((await w.ask()).delivery.status, 'delivery-ready');
  assert.deepEqual(w.events, ['commitment', 'commitment done', 'commitment saved', 'payment checked',
    'payment', 'payment done', 'saved', 'delivery', 'delivery done']);
});

test('a lost final answer reads every source again and returns the same delivery after all three finish', async () => {
  const w = paymentWorld(true);
  const gates = ['commitment', 'payment', 'delivery'].map(() => Promise.withResolvers());
  const started = ['commitment', 'payment', 'delivery'];
  for (const [i, name] of started.entries()) w.controls[name] = async value => { await gates[i].promise; return value; };
  const lost = w.ask();
  assert.deepEqual(w.events, started);
  gates[2].resolve();
  gates[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(w.events, [...started, 'delivery done', 'commitment done']);
  gates[1].resolve();
  const first = await lost;
  assert.equal(first.delivery.status, 'delivery-ready');
  assert.deepEqual(w.events.slice(-4), ['payment done', 'commitment saved', 'payment checked', 'saved']);
  w.events.length = 0;
  assert.deepEqual(await w.ask(), first);
  for (const name of started) assert.equal(w.events.filter(event => event === name).length, 1);
});

test('a commitment refusal waits for the remaining readers and takes precedence over a payment refusal', async () => {
  const w = paymentWorld(true), pending = Promise.withResolvers();
  w.controls.commitment = () => { throw new Error('TEST commitment unavailable'); };
  w.controls.payment = () => { throw new Error('TEST payment unavailable'); };
  w.controls.delivery = () => pending.promise;
  let answered = false;
  const outcome = w.ask().finally(() => { answered = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, false);
  assert.equal(w.events.at(-1), 'delivery');
  pending.resolve();
  const result = await outcome;
  assert.equal(result.status, 'held');
  assert.match(result.reason, /commitment unavailable/);
  assert.equal(w.events.at(-1), 'delivery done');
});

test('a changed receipt holds the last answer until a fresh read authenticates it', async () => {
  const w = paymentWorld(true);
  w.controls.delivery = () => ({ problem: 'TEST different receipt' });
  assert.deepEqual((await w.ask()).delivery, { status: 'held', reason: 'TEST different receipt' });
  w.controls.payment = () => ({ disposition: 'indeterminate', reason: 'TEST unreadable payment' });
  assert.equal((await w.ask()).reason, 'TEST unreadable payment');
  delete w.controls.payment;
  delete w.controls.delivery;
  assert.equal((await w.ask()).delivery.status, 'delivery-ready');
  assert.equal(w.events.filter(event => event === 'delivery done').length, 3);
});

// Exercise the actual SDK callbacks with a counted runner. The profile gate
// issues a read-back scope for a started job until the payment proof is known.
function deliveryWorld({ paid = true, twoSided = true, checks, refuseClaim = false } = {}) {
  const events = [], savedScopes = new WeakMap();
  const { profileGate, local, readSavedRequest } = purchaseChecks({ buyer, seller, now: () => NOW });
  const payment = { started: { jobId: JOB }, proof: paid ? { jobId: JOB, txHash: 'a'.repeat(64) } : null };
  const request = readSavedRequest(JOB);
  const verified = profileGate.verify({ jobId: JOB, role: 'seller', buyer: buyer.claim, seller: seller.claim,
    local, ...request, payment });
  assert.equal(verified.value.scope, paid ? 'finish-paid' : 'read-back');
  const session = { jobId: JOB, proofStart: { height: 5 }, demDeliveryContext: {}, agreement: {} };
  const work = { payerPayingKey: buyer.claim, txHash: 'a'.repeat(64),
    intake: { settlementIdentity: { blockNumber: 7 }, evidenceInput: {}, settlementId: 'payment', permitId: 'permit', evidenceHash: 'evidence' } };
  const transfer = { disposition: 'verified', fulfilment: 'already-claimed', ...work.intake };
  const allow = (scope, act) => {
    events.push(act);
    const result = profileGate.allow(scope, act);
    if (!result.ok) throw Object.assign(new Error(act), result.error);
  };
  const ports = {
    twoSidedOrder: orderReader(twoSided ? savedOrder(request) : ordinaryOrder),
    hostChecks: () => checks ?? { finalResultFrom: 'not-active' },
    savedScopes, allow, allowWork: async (state, act) => {
      allow(verified.value, act);
      if (refuseClaim && act === 'claim-receipt') throw new Error('receipt refused');
      savedScopes.set(state, verified.value);
    },
    deliveryContext: {}, fulfilmentStore: {}, agreementTerms: () => ({}), deliveryReports: () => ({ currentReport: () => ({ value: 'ready' }), deliveryBinding: () => ({}) }),
    signedFixtureRef: () => ({}), recordPhase() {}, fulfilmentAgreement: () => ({ commitment: {} }),
    fulfilmentListing: () => ({}), fulfilmentAuditSource: () => ({}), listing: {}, negotiationMode: null, protocolSupport: () => ({ phases: {} }),
    vetMode: twoSided ? 'counterparty' : 'tp1-g3-orchestrator', receiptStore: {}, claim: seller.claim,
    finishingEvidenceOnly: () => false, acceptsPresenceOnlyForSession: () => false, now: () => NOW, deliverableJournal: null,
    canonicalize: JSON.stringify, sha256Hex: () => 'hash', heldFor: () => null,
    validCurrentFulfilmentFence: async () => true, candidateMatches: () => true,
    deliverableAddress: () => 'delivery', nativeDeliveryBinding: () => ({}), nativeDelivery: {},
    persist: () => events.push('save'), jobCreatePass: () => ({ currentAuthorization: () => true }),
    retainedPaymentStore, intakeDepsFor: () => ({}), SellerAgentError: class extends Error {},
    verifySellerPaymentIntake: async () => { events.push('payment read'); return transfer; },
    submitNativeDemDelivery: async () => {
      events.push('send');
      return { status: 'accepted', reconciliationId: 'published' };
    },
    unusedResumeFor: () => false, PAYMENT_PATHS: [], deliverableResendFor: () => ({}),
    deliveryCheck, deliveryCheckRefused,
    ownFinish: { getStore: () => null }, canContinueCreate: () => false, mayPublishAgain: () => false,
    readNativeDemDelivery: async () => {
      events.push('read delivery');
      return { status: 'present', artifact: { value: 'ready' }, receipt: { transactionRef: { value: 'published' } } };
    },
    signDeliveryEvidence: () => events.push('evidence signed'), sign: () => events.push('source signed'),
    runDurableFulfilmentToDeliveryReady: async (request, deps, durability) => {
      events.push('runner');
      return { status: 'delivery-ready', deps, durability };
    },
  };
  const callbacks = ['assertPaymentStillVerifies', 'recordPaymentPhase', 'runSdkDeliveryReady'].map(name =>
    namedFunction(agentBody, name).getText(source)).join('\n');
  const run = compileFunction(callbacks + '\nreturn runSdkDeliveryReady;', Object.keys(ports))(...Object.values(ports));
  return { events, session, transfer, start: async () => (await run(session, work, {})).ready };
}

test('re-entering the delivery runner requires permission to claim the receipt', async () => {
  const w = deliveryWorld({ refuseClaim: true });
  await assert.rejects(w.start(), /receipt refused/);
  assert.deepEqual(w.events, ['claim-receipt']);
  const ordinary = deliveryWorld({ twoSided: false, refuseClaim: true });
  await ordinary.start();
  assert.deepEqual(ordinary.events, ['runner']);
});

for (const [component, act, effect] of [
  ['evidenceSigner', 'sign-delivery-evidence', 'evidence signed'],
  ['auditSourceCommitmentSigner', 'sign-delivery-source', 'source signed'],
]) {
  test(`read-back cannot authorize ${act} even when the runner can resume`, async () => {
    const read = deliveryWorld({ paid: false });
    const { deps } = await read.start();
    assert.throws(() => deps[component].sign(new Uint8Array()), { code: 'PROFILE-ACT-NOT-ALLOWED' });
    assert.deepEqual(read.events.slice(-2), ['runner', act]);
    for (const twoSided of [true, false]) {
      const w = deliveryWorld({ twoSided });
      const { deps } = await w.start();
      await deps[component].sign(new Uint8Array());
      assert.deepEqual(w.events.slice(-2), [twoSided ? act : 'runner', effect]);
    }
  });
}

test('only a new two-sided delivery needs fresh payment before it is recorded and sent', async () => {
  const w = deliveryWorld(), { deps, durability } = await w.start();
  const report = { value: 'ready' };
  const input = { logicalAddress: 'delivery', fulfilmentId: 'one', artifact: { anchoredValue: report, cleartextPayload: report } };
  w.transfer.disposition = 'indeterminate';
  assert.deepEqual(await deps.submitDelivery(input), { status: 'indeterminate', reason: 'payment_readback_required' });
  w.transfer.disposition = 'verified';
  w.transfer.permitId = 'different';
  assert.deepEqual(await deps.submitDelivery(input), { status: 'indeterminate', reason: 'payment_readback_required' });
  assert.equal(w.session.deliverySentReport, undefined);
  assert.equal(w.session.deliverySubmitted, undefined);
  assert.equal(w.session.deliveryAdapter, undefined);
  assert.deepEqual(w.events.slice(-2), ['write-deliverable', 'payment read']);
  assert.equal((await durability.reconcileDeliverySubmission(input)).status, 'absent');

  w.transfer.permitId = 'permit';
  assert.equal((await deps.submitDelivery(input)).status, 'accepted');
  assert.deepEqual(w.events.slice(-5), ['write-deliverable', 'payment read', 'save', 'send', 'save']);
  w.transfer.disposition = 'indeterminate';
  assert.equal((await durability.reconcileDeliverySubmission(input)).status, 'accepted');
  assert.deepEqual(w.events.slice(-3), ['save', 'read delivery', 'save']);
  assert.equal(w.events.filter(event => event === 'send').length, 1);

  const ordinary = deliveryWorld({ twoSided: false });
  ordinary.transfer.disposition = 'indeterminate';
  assert.equal((await (await ordinary.start()).deps.submitDelivery(input)).status, 'accepted');
  assert.deepEqual(ordinary.events, ['runner', 'save', 'send', 'save']);
});

import { paymentResults } from '../../../test/kit-client/payment-results.mjs';

function intakeObserver(checks, twoSided) {
  function find(node) {
    if (ts.isVariableStatement(node) && node.declarationList.declarations[0].name.getText(source) === 'observeForClaim') return node;
    return ts.forEachChild(node, find);
  }
  const statement = find(agentBody);
  const session = { proofStart: { height: 5 } };
  const ports = {
    sessionFor: () => session, twoSidedOrder: () => twoSided, hostChecks: () => checks, savedScopes: new WeakMap(),
    recordedPayment: () => false, persist: state => assert.ok(state.proofReached.height >= session.proofStart.height),
    afterPaymentObservation: null, nativeEvidence: { observeDemosTransfer: async txHash => ({ status: 'included', txHash, blockNumber: 7 }) },
  };
  return compileFunction(statement.getText(source) + '\nreturn observeForClaim;', Object.keys(ports))(...Object.values(ports))(JOB);
}

test('results: seller intake checks the child before a claim, also on retry and restart', async t => {
  const hash = 'a'.repeat(64), proof = await paymentResults(t, hash);
  for (let restart = 0; restart < 2; restart++) {
    const observe = intakeObserver(proof.checks, true);
    for (const answer of ['failed', 404, 409, 'confirmed', 'confirmed']) {
      proof.answer = answer;
      proof.calls.length = 0;
      assert.equal((await observe(hash)).status, answer === 'confirmed' ? 'included' : 'pending');
      assert.equal(proof.calls.filter(m => m === 'getTransactionProof').length, 1);
    }
  }
  for (const [twoSided, from] of [[false, 7], [true, 8], [true, 'not-active']]) {
    proof.calls.length = 0;
    proof.from = from;
    assert.equal((await intakeObserver(proof.checks, twoSided)(hash)).status, 'included');
    assert.deepEqual(proof.calls, twoSided ? ['getBlockSegment', 'getValidatorSet'] : []);
  }
});

test('results: a saved payment never substitutes for the proof just before sending', async t => {
  const proof = await paymentResults(t, 'a'.repeat(64));
  const report = { value: 'ready' };
  const input = { logicalAddress: 'delivery', fulfilmentId: 'one', artifact: { anchoredValue: report, cleartextPayload: report } };
  for (let restart = 0; restart < 2; restart++) {
    const w = deliveryWorld({ checks: proof.checks });
    const { deps } = await w.start();
    for (const answer of ['failed', 404, 409, 'confirmed']) {
      proof.calls.length = 0;
      proof.answer = answer;
      const result = await deps.submitDelivery(input);
      assert.equal(result.status, answer === 'confirmed' ? 'accepted' : 'indeterminate');
      assert.equal(w.events.filter(e => e === 'send').length, Number(answer === 'confirmed'));
      assert.equal(proof.calls.filter(m => m === 'getTransactionProof').length, 1);
    }
  }
  for (const [twoSided, from] of [[false, 7], [true, 8], [true, 'not-active']]) {
    proof.calls.length = 0;
    proof.from = from;
    const w = deliveryWorld({ checks: proof.checks, twoSided });
    assert.equal((await (await w.start()).deps.submitDelivery(input)).status, 'accepted');
    assert.deepEqual(proof.calls, []);
  }
});

for (const source of ['commitment', 'payment', 'delivery']) {
  test(`a retained final answer waits for ${source} alone to recover`, async () => {
    const w = paymentWorld(true);
    w.controls[source] = () => {
      if (source === 'commitment') throw new Error('TEST commitment unavailable');
      if (source === 'payment') return { disposition: 'indeterminate', reason: 'TEST payment unavailable' };
      return { problem: 'TEST delivery unavailable' };
    };
    for (let i = 0; i < 2; i++) {
      const answer = await w.ask();
      const refusal = source === 'delivery' ? answer.delivery : answer;
      assert.equal(refusal.status, 'held');
      assert.match(refusal.reason, new RegExp(source + ' unavailable'));
      for (const name of ['commitment', 'payment', 'delivery']) {
        assert.equal(w.events.filter(event => event === name + ' done').length, i + 1);
      }
    }
    delete w.controls[source];
    assert.equal((await w.ask()).delivery.status, 'delivery-ready');
    assert.equal((await paymentWorld(true).ask()).delivery.status, 'delivery-ready');
  });
}

test('a stopped delivery signature needs the same input and fresh proof that signing never started', () => {
  function declaration(name, node = agentBody) {
    if (ts.isVariableDeclaration(node) && node.name.text === name) return 'const ' + node.getText(source) + ';';
    return ts.forEachChild(node, child => declaration(name, child));
  }
  const own = { first: true, unsignedEvidenceHash: 'exact' };
  let disposition = 'indeterminate', signatures = 0;
  const ports = {
    sha256Hex: bytes => bytes, ownFinish: { getStore: () => own },
    ownFinishRefused: reason => new Error(reason),
    durable: { signature(id) { assert.equal(id, 'signature:exact'); return { disposition }; } },
    sign(bytes, { beforeSignature }) { beforeSignature(); signatures++; },
  };
  const make = compileFunction(declaration('signDeliveryEvidence') +
    '\nreturn signDeliveryEvidence;', Object.keys(ports))(...Object.values(ports));
  const session = { jobId: JOB, nativeEvidenceWork: { deliveryFirst: true }, deliveryEvidenceSigning: { bytesHash: 'exact' } };
  assert.throws(() => make(session, 'exact'), /uncertain/);
  disposition = 'absent';
  assert.throws(() => make(session, 'other'), /signed before/);
  delete own.unsignedEvidenceHash;
  assert.throws(() => make(session, 'exact'), /uncertain/);
  assert.equal(signatures, 0);
  own.unsignedEvidenceHash = 'exact';
  make(session, 'exact');
  assert.equal(signatures, 1);
});
