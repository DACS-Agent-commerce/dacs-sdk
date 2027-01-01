import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

// Like native-payment-stage.test.mjs, run the agent's own callbacks with counted ports.
const source = ts.createSourceFile('agent.mjs', readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
function find(node, name) {
  if (node.name?.text === name) {
    if (ts.isFunctionDeclaration(node)) return node;
    if (ts.isPropertyAssignment(node)) return node.initializer;
  }
  return ts.forEachChild(node, child => find(child, name));
}
const agent = find(source, 'createSellerAgent');
const delivery = find(agent, 'runSdkDeliveryReady');
const callbacks = [find(agent, 'allowWork'), find(agent, 'ensureNativePaymentEvidence')].map(fn => fn.getText(source)).join('\n')
  + '\nreturn { ensureNativePaymentEvidence, submitDelivery: ' + find(delivery, 'submitDelivery').getText(source) + ' };';

function prepare(twoSided) {
  const calls = [], session = { jobId: 'job' }, work = { walletJournal: 'journal', anchorAttempts: 1,
    intake: { settlementId: 'settled', evidenceHash: 'hash' }, evidence: {} };
  const ports = {
    session, work, twoSidedOrder: () => twoSided, ownFinish: { getStore: () => undefined },
    savedScopes: new WeakMap(), deliveryCheck: () => undefined, deliveryCheckRefused: () => false,
    readFacts: job => { calls.push('read ' + job); return { current: false }; },
    profileInput: () => ({}), gate: { verify: facts => ({ ok: true, value: facts }) },
    allow: (facts, act) => { calls.push(act); if (!facts.current) throw new Error('profile held'); },
    durable: { assertHeld() {} }, assertSettlementCredit() {}, assertPaymentStillVerifies: () => calls.push('payment'),
    paymentEvidenceProblem: () => false, claim: 'seller', walletJournal: { journalId: 'journal', ensureEvidence() { calls.push('evidence'); return {}; } },
    walletAnswer: answer => answer, persist: () => calls.push('save'),
    finishingEvidenceOnly: () => false, validCurrentFulfilmentFence: () => true, deliverableAddress: () => 'address',
    candidateMatches: () => true, preparedCanonical: null, canonicalize: JSON.stringify,
    heldFor: () => () => calls.push('held'), deliverableJournal: null, nativeDeliveryBinding: () => ({}),
    jobCreatePass: () => ({}), nativeDelivery: {}, sha256Hex: () => 'hash',
    submitNativeDemDelivery: () => { calls.push('deliverable'); return { status: 'indeterminate' }; },
  };
  const api = compileFunction(callbacks, Object.keys(ports))(...Object.values(ports));
  return { calls, session, work,
    evidence: () => api.ensureNativePaymentEvidence(session, work),
    deliver: () => api.submitDelivery({ logicalAddress: 'address', fulfilmentId: 'id', artifact: { anchoredValue: {}, cleartextPayload: {} } }),
  };
}

test('a saved payment with a refused profile cannot start another evidence attempt', async () => {
  const w = prepare(true);
  await assert.rejects(w.evidence, /profile held/);
  assert.deepEqual(w.calls, ['payment', 'read job', 'write-payment-evidence']);
  assert.equal(w.work.anchorAttempts, 1);
});

test('a refused profile stops the Deliverable before saving its intent or submitting it', async () => {
  const w = prepare(true);
  await assert.rejects(w.deliver, /profile held/);
  assert.deepEqual(w.calls, ['held', 'read job', 'write-deliverable']);
  assert.deepEqual(w.session, { jobId: 'job' });
});

test('ordinary attempts keep their payment, persistence and submission order', async () => {
  const w = prepare(false);
  await w.evidence();
  assert.equal(w.work.anchorAttempts, 2);
  assert.deepEqual(await w.deliver(), { status: 'indeterminate' });
  assert.deepEqual(w.calls, ['payment', 'save', 'evidence', 'save', 'held', 'save', 'deliverable']);
});
