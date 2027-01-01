import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { canonicalize } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { JOB, NOW, buyer } = await import('./helpers/protocol-fixture.mjs');

test('a live committed order keeps its own profile through payment, delivery and retries', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const { agent } = await f.prepare();
  const order = { jobId: JOB };
  const payment = { ...order, txHash: 'a'.repeat(64), payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const committed = await agent.commit(order);
  assert.equal(committed.status, 'committed');
  const saved = agent.durableSessionOf(JOB);
  const db = new Database(f.storePath);
  t.after(() => db.close());
  const write = (job, text) => db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, text, NOW);
  const next = '01M5YKPJG0248H248H248H248H';
  const request = await f.proposal(agent, next);
  write(next, canonicalize(PUBLIC_PROFILE));
  const held = { code: 'PROFILE-JOB-HELD' };
  for (const damaged of [null, canonicalize(PUBLIC_PROFILE), '{', '{}',
    canonicalize({ ...FIXTURE_PROFILE, chainIdentity: 'a'.repeat(64) })]) {
    if (damaged === null) db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(JOB);
    else write(JOB, damaged);
    await assert.rejects(agent.refuseHeldJob(JOB), held);
    await assert.rejects(agent.submitPayment(payment), held);
    await assert.rejects(agent.bundleRequest(order), held);
    await assert.rejects(agent.submitPayment(payment), held);
    await assert.rejects(agent.refuseHeldJob(JOB), held);
    await agent.refuseHeldJob(next);
    assert.equal((await agent.receiveProposal(request)).disposition, 'complete');
    write(JOB, canonicalize(FIXTURE_PROFILE));
    assert.deepEqual(await agent.commit(order), { ...committed, resumed: true });
    await agent.refuseHeldJob(JOB);
    assert.deepEqual(agent.durableSessionOf(JOB), saved);
  }
  await agent.close();
  const restarted = await f.open();
  assert.deepEqual(await restarted.commit(order), { ...committed, resumed: true });
  assert.equal((await restarted.receiveProposal(request)).disposition, 'complete');
});
