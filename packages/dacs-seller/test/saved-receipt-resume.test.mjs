import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

// Only the fixture negotiates the private revision.
const hook = registerHooks({ load(url, context, next) {
  if (url === new URL('../../../dist/wire/revision.js', import.meta.url).href)
    return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
  return next(url, context);
} });
const { accountingFixture, JOB, JOB2, SELLER, BUYER, PIN } = await import('./helpers/reservation-accounting-fixture.mjs');
const { ORDINARY_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { integrityRoleOf } = await import('./helpers/agent-signing.mjs');
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createOpenPaymentPass } = await import('../src/dacs/seller-open-payments.mjs');
const { completeWireEffect } = await import('@kynesyslabs/dacs/wire');
const { deliverySweep } = await import('../src/devnet-demo/delivery-sweep.mjs');
const { twoSidedProfile } = await import('../src/dacs/session-admission.mjs');
const { isEvidenceMissing } = await import('../src/dacs/seller-unsigned-step.mjs');
const { paymentEvidenceProblem } = await import('../src/dacs/payment-evidence-retry.mjs');
const { PASSIVE_RETAINED_READ } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { hasEveryPaymentRecord, missingDeliveryRecords } = await import('../src/dacs/payment-phase.mjs');
const { withDeliveryCheck } = await import('../src/dacs/seller-payment-resume.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { sellerDiagnostic, writeDiagnosticLine } = await import('../src/seller-diagnostics.mjs');
const { default: paymentReviewCodes } = await import('../src/dacs/payment-evidence-review-codes.mjs');
const { isRangeOrder } = await import('../src/dacs/negotiation/range-payment.mjs');
hook.deregister();

// As in native-payment-stage, run the agent functions with counted capabilities.
// The sweep, wire journal, signed sessions and competing job owners use their real stores.
const source = ts.createSourceFile('agent.mjs', readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
const body = source.statements.find(node => node.name?.text === 'createSellerAgent').body;
const functions = ['recoveryCall', 'resume', 'openProblem', 'readOpenDelivery', 'readDeliveryFirst', 'finishOpenDelivery',
  'submitPayment', 'submitNativePaymentEvidence', 'finishPaidDelivery', 'reduceNativeEvidenceWork', 'drivesDeliveryEvidence', 'finishDeliveryEvidence',
  'advanceNativePayment', 'recoverPaidDelivery', 'paymentRecheck', 'candidateMatches', 'sameNativeDeliveryReceipt',
  'sameNativeEvidenceProjection', 'retainedNativeEvidenceProjection', 'keepSentDeliveryOpen', 'differingEvidence', 'unresolvedDelivery',
  'paymentWarning', 'tellOnce', 'linesBeingWritten', 'firstDiagnostic', 'localDiagnostics'];
function find(node, name) {
  if ((ts.isFunctionDeclaration(node) && node.name?.text === name) ||
      (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(source) === name))) return node;
  return ts.forEachChild(node, child => find(child, name));
}
const code = functions.map(name => find(body, name).getText(source)).join("\n");
// These two stand outside createSellerAgent. They compare sessions by their real hash, not by this world's fixed one.
const sweepReportProblem = compileFunction(['sessionFingerprint', 'sweepReportProblem'].map(name => find(source, name).getText(source)).join("\n") +
  '\nreturn sweepReportProblem;', ['sha256Hex', 'canonicalize'])(sha256Hex, canonicalize);

const EVIDENCE = { deliverableContentHash: 'hash', signature: { value: 'signature' } };
const deliveryReceipt = jobId => ({ job: jobId, transactionRef: { value: 'delivery ' + jobId } });

async function world(t, enabled) {
  const f = await accountingFixture(t);
  const options = { dir: join(f.dir, 'seller'), integritySigner: integrityRoleOf({ claim: SELLER.claim, sign: SELLER.signBytes }), listingPin: PIN, twoSided: false };
  let durable = await createSellerDurableState(options);
  t.after(() => durable.close());
  const events = [], controls = {};
  const seed = async (jobId, completed = false, ordinary = false) => {
    const store = sellerStoreInternals(f.store());
    const input = completed && await f.payment(jobId);
    store.transaction(() => store.keepPurchaseProfileWithin(jobId, ordinary ? ORDINARY_PROFILE : f.payload().profile));
    if (completed) {
      const effect = await f.reserve(input);
      completeWireEffect(f.journal, effect, { status: 200, text: '{}' });
    }
    await durable.withJob(jobId, () => durable.saveSession({
      jobId, ...(!ordinary && { twoSidedProfile: true }), stage: 'delivery-ready', buyerBundle: { presentedBy: BUYER.claim },
      deliveryReady: { evidence: EVIDENCE, evidenceHash: 'hash', anchorReceipt: deliveryReceipt(jobId), paymentPermitId: 'permit' },
      commitment: { record: {} }, agreementAnchor: {},
      nativeEvidenceWork: { agreementHash: 'hash', commitmentHash: 'hash', deliveryFirst: true, deliveryEvidenceRecord: 1, deliveryEvidenceRequired: enabled,
        txHash: 'tx', payerPayingKey: BUYER.claim, evidenceSignRecord: 1, journalVersion: 1, walletJournal: 'wallet',
        anchorAttempts: 0, anchorOutcome: 'not-sent', intake: { permitId: 'permit', settlementId: 'settled' } },
      ...(enabled && { deliveryEvidenceWork: { evidenceHash: 'hash', address: jobId } }),
    }));
  };
  const restart = async () => {
    durable.close();
    f.reopen();
    durable = await createSellerDurableState(options);
    const sessions = new Map(), ownFinish = new AsyncLocalStorage();
    const persist = session => durable.saveSession(session);
    const readNativeEvidenceWork = async session => {
      if (ownFinish.getStore()) await controls.onRead?.();
      else if (sessions.has(session.jobId)) await controls.buyerRead?.();
      return controls.missing ? { disposition: 'absent' } :
        { disposition: 'present', receipt: { job: session.jobId }, signedProjection: {} };
    };
    const dependencies = {
      // These orders read no Vet record.
      runVetStep: run => run(), commitOnSignature: false,
      // A fixed price: the seller has no talk mode, and the agent's own check says that no order here is a talk's.
      negotiationMode: undefined, isRangeOrder,
      recordPaymentPhase(session, _work, receipt) { session.phaseResults = [{ result: receipt ? { anchorReceipt: receipt, attestationRef: {} } : {} }]; },
      // The recovery of a paid delivery reads the SDK checkpoint and both wallet journals. None of these can write.
      missingDeliveryRecords, hasEveryPaymentRecord, withDeliveryCheck, isPendingPaymentAnswer: answer => answer?.status === 'held',
      openDeliveryAnswers: new WeakSet(), savedScopes: new WeakMap(), paidReadbacks: new WeakSet(), RETAINED_READBACK_FAILURES: new Set(),
      SellerAgentError: class extends Error {}, DELIVERY_READS_DIFFER: 'delivery_reads_differ',
      fulfilmentStore: {}, listing: {}, pin: PIN, protocolSupport: () => ({ phases: { delivery: 1 } }),
      getDeliveryFinalisationStatus: async () => ({ milestone: 'delivery-ready' }), paymentEvidenceAddress: id => id,
      deliverableJournal: { journalId: 'wallet', readSignedProjection: async ({ logicalAddress: jobId }) => ({ hash: 'delivery ' + jobId,
        content: { data: [null, { data: { jobId, agreementHash: 'hash', settlementId: 'settled' }, metadata: { deliveryBinding: { fulfilmentId: 'one', payloadHash: 'hash' } } }] } }) },
      nativeDeliveryBinding: (_session, _report, fulfilmentId) => ({ fulfilmentId, payloadHash: 'hash' }), reportProblem: () => null,
      readNativeDemDelivery: async (_delivery, { jobId, report }, mode) => {
        events.push(['delivery read', mode.resend]);
        return { status: 'present', artifact: report, receipt: deliveryReceipt(jobId) };
      },
      verifyNativeDemDeliveryReceipt: async () => 'valid', fulfilmentAuditSource: () => ({}), nativeDeliverySubstrate: 'fixture',
      runSdkDeliveryReady: async ({ jobId }) => ({ status: 'delivery-ready', ready: { finalisation: {},
        result: { fulfilmentId: 'one', logicalAddress: jobId, anchorReceipt: deliveryReceipt(jobId), evidence: EVIDENCE, evidenceHash: 'hash' } } }),
      signingBytesFor: () => ({ ok: true, value: { bytes: 'bytes' } }), isSettlementEvidence: () => true, deliverySignature: () => 'signature',
      durable, sessions, ownFinish, deliverySweep, PASSIVE_RETAINED_READ, paymentEvidenceProblem, isEvidenceMissing,
      restore: session => sessions.set(session.jobId, session), sessionFor: id => sessions.get(id), sessionView: s => s,
      twoSidedOrder: id => twoSidedProfile(f.store().challenges.purchaseProfile(id)),
      nativeProfile: true, paymentTxHash: value => value, NATIVE_PAYMENT_EVIDENCE: 'native', updatePaymentsToCheck() {},
      persist, jobSlotReleased: () => false, anchors: null, assertBuyer() {}, assertPaymentChain() {}, assertRailPin() {},
      transportAuthority: new AsyncLocalStorage(), resumeAdmission: new AsyncLocalStorage(), admissionFor() {},
      withheldAnswer: (_path, _id, result) => result, delegatedWithheldAnswer: (_id, result) => result,
      continuingPayment: (_job, run) => run(), commit() {}, assertPaymentStillVerifies() {},
      deliveryEvidenceEnabled: enabled, nativeDelivery: {}, deliveryContext: {}, nativeEvidence: {}, readNativeEvidenceWork,
      checkPersistedNativeDelivery: async (_session, _work, mode) => {
        events.push(['delivery read', mode?.resend]);
        return { problem: controls.problem };
      },
      walletJournal: { journalId: 'wallet', readSignedProjection: async () => ({}) }, waitsForBuyerApproval: () => false,
      checkNativePaymentWork: async () => null, deliveryIsUnsigned: async () => false, unsignedCreate: async () => true,
      ensureNativePaymentEvidence(session) { events.push(['file', session.jobId]); controls.missing = false; },
      heldNativeEvidence: (_work, read) => read, nativeEvidenceResponse: (_work, result) => result,
      preparedDelivery: { sessionEnded: () => false }, allowWork() {}, nativeArtifactAnchor: {},
      deliverableAddress: id => id, deliveryEvidenceAddress: id => id, claim: SELLER.claim, contentHash: () => 'hash', sha256Hex: () => 'hash',
      canonicalize: JSON.stringify, isNativeDeliveryEvidence: () => true, signedFixtureRef() {}, ed25519Deps: {},
      agreementTerms: () => ({ price: {}, paymentPhaseIndex: 0 }), verifySettlementEvidence: () => ({ decision: 'pass' }),
      jobCreatePass() {}, unusedResumeFor: () => false, PAYMENT_PATHS: [], heldFor: () => () => true,
      mayPublishAgain: () => false, canContinueCreate: () => false,
      readRetainedBounded: (_anchor, query, mode) => {
        events.push(['evidence read', mode.resend]);
        return { status: 'present', artifact: EVIDENCE, receipt: { job: query.logicalAddress } };
      },
      readAdmissionCapability: () => 'valid', sweepReportProblem, sellerDiagnostic, writeDiagnosticLine, paymentReviewCodes,
    };
    const agent = compileFunction(code + `
      const settlementOperations = { payment: submitNativePaymentEvidence };
      const advanceAuthenticatedNativeDelivery = (s,w) => finishDeliveryEvidence(s,w,{},s.deliveryReady);
      return { durableSessionOf: id => durable.loadSession(id), openDeliveryProblem: id => openProblem(id, false),
        submitPayment: recoveryCall(submitPayment), resume: recoveryCall(resume) };`, Object.keys(dependencies))(...Object.values(dependencies));
    controls.repeat = jobId => agent.submitPayment({ jobId, txHash: 'tx', payerPayingKey: BUYER.claim, nativePaymentEvidence: 'native' });
    return createOpenPaymentPass({ agent, commands: { jobs: () => [] }, trackWork: start => start(),
      wire: { journal: f.journal, store: f.store(), stopped: () => false, signer: SELLER, now: f.now, ready: () => true } });
  };
  return { seed, restart, events, controls, read: id => durable.loadSession(id), store: () => durable, f };
}

test('after delivery the seller recovers the payment receipt without delivery publication, then the next order', async t => {
  const w = await world(t, false);
  await w.seed(JOB, true);
  const sweep = await w.restart();
  await sweep();
  assert.deepEqual(w.read(JOB).nativeEvidenceWork.nativeReceipt, { job: JOB });
  await sweep();
  await w.seed(JOB2);
  w.controls.missing = true;
  w.controls.problem = 'delivery read unavailable';
  await (await w.restart())();
  assert.equal(w.read(JOB2).nativeEvidenceWork.nativeReceipt, undefined);
  w.controls.problem = null;
  let competing;
  w.controls.onRead = async () => {
    competing ??= await w.controls.repeat(JOB2).catch(error => error.code);
  };
  await (await w.restart())();
  assert.equal(competing, 'seller_state_busy');
  assert.deepEqual(w.read(JOB2).nativeEvidenceWork.nativeReceipt, { job: JOB2 });
  await (await w.restart())();
  assert.deepEqual(w.events.filter(([event]) => event === 'file'), [['file', JOB2]]);
  assert.ok(w.events.every(([event, resend]) => event === 'file' || resend === false));
});

test('an ordinary payment that no kept command asks about is left as it was saved', async t => {
  const w = await world(t, false);
  await w.seed(JOB, false, true);
  const saved = JSON.stringify(w.read(JOB));
  await (await w.restart())();
  assert.equal(JSON.stringify(w.read(JOB)), saved);
  assert.deepEqual(w.events, []);
});

test('a saved delivery evidence receipt is recovered passively even when a buyer wins the next job first', async t => {
  const w = await world(t, true);
  await w.seed(JOB);
  await (await w.restart())();
  assert.ok(w.events.every(([, resend]) => resend === false), JSON.stringify(w.events));
  assert.deepEqual(w.read(JOB).deliveryEvidenceWork.receipt, { job: JOB });
  assert.deepEqual(w.read(JOB).nativeEvidenceWork.nativeReceipt, { job: JOB });
  assert.ok(w.events.some(([event]) => event === 'evidence read'));
  await w.seed(JOB2);
  const sweep = await w.restart();
  w.controls.buyerRead = () => { delete w.controls.buyerRead; return sweep(); };
  await w.controls.repeat(JOB2);
  assert.deepEqual(w.read(JOB2).deliveryEvidenceWork.receipt, { job: JOB2 });
  const count = w.events.length;
  await (await w.restart())();
  assert.equal(w.events.length, count);
});

test('a possibly signed payment waits for authenticated readback, even after the timer and restart', async t => {
  const w = await world(t, false);
  await w.seed(JOB);
  await w.store().withJob(JOB, session => {
    session.nativeEvidenceWork.evidenceSigning = true;
    w.store().saveSession(session);
  });
  w.controls.missing = true;
  const sweep = await w.restart();
  await sweep();
  assert.equal(w.read(JOB).nativeEvidenceWork.nativeReceipt, undefined);
  w.f.setTime(w.f.now() + 61_000);
  await sweep();
  assert.equal(w.read(JOB).nativeEvidenceWork.nativeReceipt, undefined);
  w.controls.missing = false;
  await (await w.restart())();
  assert.deepEqual(w.read(JOB).nativeEvidenceWork.nativeReceipt, { job: JOB });
  assert.equal(w.events.filter(([event]) => event === 'file').length, 0);
});
