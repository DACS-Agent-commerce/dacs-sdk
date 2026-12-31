import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { scriptedDemosNode } = await import('./helpers/native-payment-node.mjs');
const { JOB, NOW, buyer } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const effects = f => f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;

test('a refused checked start leaves no early commitment attempt', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', early: true, recoveryProfile: RECOVERY_PROFILE });
  const refusal = Object.assign(new Error('no checked start'), { code: 'PROFILE-JOB-HELD', status: 503 });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart() { throw refusal; } });
  const { agent, agreement } = await f.prepare();
  const before = effects(f);
  await assert.rejects(agent.commitOnSignature({ jobId: JOB, agreement, signedProjection: agreementCreateProjection(agreement) }),
    error => error === refusal);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(agent.durableSessionOf(JOB).commitmentPublishAsked, undefined);
  assert.deepEqual([effects(f), f.local.writes.length], [before, 0]);
});

test('an included transfer without block proof stays pending across restart, even with no observation callback', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const node = scriptedDemosNode(() => NOW, { buyer: { ...buyer, signWallet: bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex') } });
  f.config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({
    rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: f.config.nativePaymentEvidence.anchorEvidence,
  });
  const start = { height: 0 }, reached = { height: 1 }, calls = [];
  let starts = 0;
  f.config.twoSided = () => ({
    beforeSigning() {},
    commitmentStart() { starts++; return start; },
    async listed({ jobId, txHash, blockNumber, proofStart, reached: previous, onReached }) {
      calls.push([jobId, txHash, blockNumber, proofStart, previous]);
      onReached(reached);
      return false;
    },
  });
  const { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
  const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
    amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
  const payment = { jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const expected = [JOB, txHash, node.inclusion(txHash).blockNumber, start];
  for (const previous of [undefined, reached]) {
    const current = previous ? await f.open() : agent, before = effects(f);
    assert.deepEqual(await current.submitPayment(payment), { status: 'indeterminate', reason: 'demos-pending' });
    assert.deepEqual(calls.splice(0), [[...expected, previous]]);
    assert.deepEqual(current.durableSessionOf(JOB).proofReached, reached);
    assert.equal(current.retainsPaymentWork(JOB), false);
    assert.deepEqual([effects(f), f.local.writes.length, starts], [before, 1, 1]);
    current.close();
  }
});

test('payment progress is saved only while the saved profile still permits it', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const node = scriptedDemosNode(() => NOW, { buyer: { ...buyer, signWallet: bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex') } });
  f.config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({
    rpcUrl: node.rpcUrl, fetchImpl: node.fetchImpl, anchorEvidence: f.config.nativePaymentEvidence.anchorEvidence,
  });
  const { profileGate } = f.config.sessionAdmission;
  let closed = false, refusal = null;
  f.config.sessionAdmission = { ...f.config.sessionAdmission, profileGate: { ...profileGate, allow(scope, act) {
    return closed && act === 'save-result' ? { ok: false, error: { code: 'PROFILE-JOB-HELD' } } : profileGate.allow(scope, act);
  } } };
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), async listed({ onReached }) {
    closed = true;
    try { onReached({ height: 1 }); } catch (error) { refusal = error.code; }
    closed = false;
    return false;
  } });
  const { agent, agreement } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const [whole, fraction = ''] = agreement.terms.price.amount.split('.');
  const txHash = node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress,
    amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
  await agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  assert.equal(refusal, 'PROFILE-JOB-HELD');
  assert.equal(agent.durableSessionOf(JOB).proofReached, undefined);
});

test('ordinary TP-1 commit and readback use one write and save no block checkpoint', async t => {
  const f = await commitmentFixture(t, { vetMode: 'tp1-g3-orchestrator' });
  const { agent } = await f.prepare();
  for (let i = 0; i < 2; i++) assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(f.local.writes.length, 1);
  assert.equal(agent.durableSessionOf(JOB).proofStart, undefined);
});
