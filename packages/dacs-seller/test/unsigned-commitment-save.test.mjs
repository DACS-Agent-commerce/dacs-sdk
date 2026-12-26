import test from 'node:test';
import assert from 'node:assert/strict';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { buyer, seller, JOB } from './helpers/protocol-fixture.mjs';
import { deadRefusedCreate, provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';

test('saving the unsigned session and releasing its early reservation commit together', async t => {
  let stopping = false;
  const f = await durableFixture(t, { integritySigner: { claim: seller.claim, sign(bytes) {
    if (stopping && Buffer.from(bytes).toString().includes('"kind":"session"')) throw new Error('TEST stop');
    return seller.signBytes(bytes);
  } } });
  const clean = { jobId: JOB, buyerBundle: { presentedBy: buyer.claim } };
  const pending = { ...clean, commitCreatedAt: 1, signatureCommitmentAttempt: true, commitmentPublishAsked: true };
  const next = JOB.slice(0, -1) + 'B';
  await f.store.withJob(JOB, () => {
    f.store.reserveSignatureCommitment(buyer.claim, JOB);
    f.store.saveSession(pending);
    stopping = true;
    assert.throws(() => f.store.saveSession(clean, provenUnsignedAbsence('no CREATE')), /TEST stop/);
    stopping = false;
  });
  f.store.close();
  const current = await f.reopen();
  t.after(() => current.close());
  assert.deepEqual(current.loadSession(JOB), pending);
  await assert.rejects(current.withJob(next, () => current.reserveSignatureCommitment(buyer.claim, next)), { code: 'seller_signature_buyer_unresolved' });
  await current.withJob(JOB, () => current.saveSession(clean, provenUnsignedAbsence('no CREATE')));
  assert.deepEqual(current.loadSession(JOB), clean);
  await current.withJob(next, () => current.reserveSignatureCommitment(buyer.claim, next));
});

test('the early reservation requires the authenticated proof of a dead CREATE', async t => {
  const { store } = await durableFixture(t);
  t.after(() => store.close());
  const clean = { jobId: JOB, buyerBundle: { presentedBy: buyer.claim } };
  const pending = { ...clean, commitCreatedAt: 1, signatureCommitmentAttempt: true, commitmentPublishAsked: true };
  const proof = deadRefusedCreate('another write used the number');
  const next = JOB.slice(0, -1) + 'B';
  await store.withJob(JOB, () => {
    store.reserveSignatureCommitment(buyer.claim, JOB);
    store.saveSession(pending);
    assert.throws(() => store.saveSession(clean, structuredClone(proof)), { code: 'seller_state_binding_invalid' });
  });
  assert.deepEqual(store.loadSession(JOB), pending);
  await assert.rejects(store.withJob(next, () => store.reserveSignatureCommitment(buyer.claim, next)), { code: 'seller_signature_buyer_unresolved' });
  await store.withJob(JOB, () => store.saveSession(clean, proof));
  assert.deepEqual(store.loadSession(JOB), clean);
  await store.withJob(next, () => store.reserveSignatureCommitment(buyer.claim, next));
});
