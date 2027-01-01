import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { scriptedDemosNode } = await import('./helpers/native-payment-node.mjs');
const { JOB, NOW, buyer, fixtureRecord } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

const rejected = { status: 'rejected', reason: 'demos-transfer-failed' };
const pending = { status: 'indeterminate', reason: 'demos-pending' };
const failed = (_hash, record) => ({ ...record, status: 'failed' });

async function seller(t, ordinary = false) {
  const f = await commitmentFixture(t, ordinary ? { vetMode: 'tp1-g3-orchestrator' }
    : { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const node = scriptedDemosNode(() => NOW, {
    buyer: { ...buyer, signWallet: bytes => '0x' + buyer.signBytes(Buffer.from(bytes)).toString('hex') },
  });
  node.script.transferRead = failed;
  const listed = t.mock.fn(() => true);
  if (!ordinary) f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), listed });
  f.config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({
    rpcUrl: node.rpcUrl, anchorEvidence: f.config.nativePaymentEvidence.anchorEvidence,
    async fetchImpl(url, init) {
      const answer = await node.fetchImpl(url, init);
      if (node.script.status === undefined || init.method !== 'POST' ||
          JSON.parse(init.body).params[0].message !== 'getTransactionStatus') return answer;
      return Response.json({ ...await answer.json(), response: node.script.status }, { headers: answer.headers });
    },
  });

  const { agent, agreement } = await f.prepare();
  async function commit(current, { jobId, terms }) {
    assert.equal((await current.commit({ jobId })).status, 'committed');
    const [whole, fraction = ''] = terms.price.amount.split('.');
    const txHash = node.pay({ from: buyer.address, to: terms.payoutBindings[0].payeeAddress,
      amountOs: (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString() });
    return { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  }
  const payment = await commit(agent, agreement);
  const effects = () => [f.signed.filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length,
    f.local.writes.length, node.applied.length];
  const before = effects();
  function unpaid(current) {
    const row = current.durableSessionOf(JOB);
    assert.ok(row.commitment);
    assert.equal(row.settlementBound, false);
    assert.equal(current.retainsPaymentWork(JOB), false);
    assert.deepEqual(effects(), before);
  }
  return { f, agent, payment, node, listed, unpaid, commit };
}

test('failed transfer rejects the two-sided report on first read, repeat and seller restart', async t => {
  const { f, agent, payment, node, listed, unpaid } = await seller(t);
  const reads = [];
  node.script.onRead = ({ hash, message }) => { if (message === 'getTransactionStatus') reads.push(hash); };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await agent.submitPayment(payment), rejected);
    unpaid(agent);
  }
  agent.close();
  const reopened = await f.open();
  assert.deepEqual(await reopened.submitPayment(payment), rejected);
  unpaid(reopened);
  assert.deepEqual(reads, Array(3).fill(payment.txHash));
  assert.equal(listed.mock.callCount(), 0);
});

test('the first failure after restart leaves the same buyer free to submit a separate purchase', async t => {
  const { f, agent, payment, node, listed, unpaid, commit } = await seller(t);
  node.script.transferRead = () => null;
  assert.deepEqual(await agent.submitPayment(payment), pending);
  agent.close();
  const reopened = await f.open();
  node.script.transferRead = failed;
  assert.deepEqual(await reopened.submitPayment(payment), rejected);
  unpaid(reopened);

  const nextId = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const request = await f.proposal(reopened, nextId);
  const response = await reopened.receiveProposal(request);
  assert.equal(response.disposition, 'complete');
  const next = await finalizeFixedPriceAgreementContributions(request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution], contributionVerifier);
  f.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(nextId), next, buyer);
  const another = await commit(reopened, next);
  assert.notEqual(another.txHash, payment.txHash);
  node.script.transferRead = (hash, record) => hash === payment.txHash ? failed(hash, record) : record;
  await verifyClaim(reopened, another);
  assert.equal(listed.mock.callCount(), 1);
  assert.equal(listed.mock.calls[0].arguments[0].jobId, nextId);
  assert.equal(reopened.durableSessionOf(JOB).settlementBound, false);
  assert.equal(reopened.retainsPaymentWork(JOB), false);
});

// The fixture's wallet cannot publish evidence. A valid claim reaches its durable
// checkpoint, at which point the wallet holds it without delivering anything.
async function verifyClaim(agent, payment) {
  const answer = await agent.submitPayment(payment);
  assert.equal(answer.status, 'held', JSON.stringify(answer));
  const row = agent.durableSessionOf(payment.jobId);
  assert.equal(row.settlementBound, true);
  assert.equal(row.nativeEvidenceWork.txHash, payment.txHash);
  assert.equal(row.nativeEvidenceWork.intake.disposition, 'verified');
  assert.equal(row.payment, undefined);
}

test('failed then included rechecks the same hash and still requires the two-sided block proof', async t => {
  const { agent, payment, node, listed, unpaid } = await seller(t);
  assert.deepEqual(await agent.submitPayment(payment), rejected);
  unpaid(agent);
  node.script.transferRead = null;
  listed.mock.mockImplementationOnce(() => false);
  assert.deepEqual(await agent.submitPayment(payment), pending);
  unpaid(agent);
  await verifyClaim(agent, payment);
  assert.deepEqual(listed.mock.calls.map(({ arguments: [claim] }) => claim.txHash), [payment.txHash, payment.txHash]);
});

test('missing, unreachable, wrong-hash and contradictory observations wait for a matching result', async t => {
  const { agent, payment, node, listed, unpaid } = await seller(t);
  for (const status of [null, { state: 'unrecognized' }, { state: 'not-found' }, { state: 'failed' }]) {
    node.script.status = status;
    assert.deepEqual(await agent.submitPayment(payment), pending, JSON.stringify(status));
    unpaid(agent);
  }
  delete node.script.status;
  for (const [label, read] of [
    ['unknown transaction', () => null],
    ['unreachable', () => { throw new Error('TEST node unavailable'); }],
    ['wrong hash', (_hash, record) => ({ ...record, hash: '0'.repeat(64), status: 'failed' })],
    ['failure with no matching body', (hash, record, message) => message === 'getTxByHash' ? null : failed(hash, record)],
    ['failed body alone', (hash, record, message) => message === 'getTxByHash' ? failed(hash, record) : record],
  ]) {
    node.script.transferRead = read;
    assert.deepEqual(await agent.submitPayment(payment), pending, label);
    unpaid(agent);
  }
  node.script.transferRead = failed;
  assert.deepEqual(await agent.submitPayment(payment), rejected);
  unpaid(agent);
  assert.equal(listed.mock.callCount(), 0);
});

test('only the saved request for the affected order can authorize the two-sided claim', async t => {
  const { f, agent, payment, node, unpaid } = await seller(t);
  const ordinary = await seller(t, true);
  const admission = f.config.sessionAdmission;
  const read = admission.readSavedRequest;
  const other = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const neighbor = read(other);
  const checks = t.mock.fn(jobId => jobId === other ? neighbor : { jobSaved: false, saved: null, admission: null });
  ordinary.f.config.sessionAdmission.readSavedRequest = checks;
  for (const broken of [
    () => { throw new Error('TEST request unreadable'); },
    () => neighbor,
    id => { const row = read(id); row.saved.bytes[0] ^= 1; return row; },
  ]) {
    admission.readSavedRequest = id => id === JOB ? broken(id) : read(id);
    const before = node.counts.transactionReads;
    const answer = await agent.submitPayment(payment);
    assert.equal(answer.status, 'indeterminate');
    assert.equal(answer.reason, 'seller_native_evidence_not_started');
    assert.equal(node.counts.transactionReads, before);
    unpaid(agent);
  }
  assert.deepEqual(await ordinary.agent.submitPayment(ordinary.payment), rejected);
  ordinary.unpaid(ordinary.agent);
  ordinary.node.script.transferRead = null;
  await verifyClaim(ordinary.agent, ordinary.payment);
  assert.equal(checks.mock.callCount(), 0);
  admission.readSavedRequest = read;
  assert.deepEqual(await agent.submitPayment(payment), rejected);
  unpaid(agent);
});

test('the observation callback can still hold a failed report before intake rejects it', async t => {
  const { f, agent, payment, unpaid } = await seller(t);
  agent.close();
  const afterPaymentObservation = t.mock.fn(() => { throw new Error('TEST observation refused'); });
  const held = await f.open({ afterPaymentObservation });
  assert.deepEqual(await held.submitPayment(payment), { status: 'indeterminate', reason: 'demos-observation-unavailable' });
  assert.equal(afterPaymentObservation.mock.callCount(), 1);
  const [{ jobId, txHash, observation }] = afterPaymentObservation.mock.calls[0].arguments;
  assert.deepEqual([jobId, txHash, observation.status], [JOB, payment.txHash, 'failed']);
  unpaid(held);
  held.close();
  const reopened = await f.open();
  assert.deepEqual(await reopened.submitPayment(payment), rejected);
  unpaid(reopened);
});
