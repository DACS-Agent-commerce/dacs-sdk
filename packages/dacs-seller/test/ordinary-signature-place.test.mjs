import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { bindCommitmentExpiry } from '../src/dacs/seller-durable-state.mjs';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { buyer, JOB } from './helpers/protocol-fixture.mjs';

const B = JOB.slice(0, -1) + 'B', C = JOB.slice(0, -1) + 'C';
const who = buyer.claim;
const pending = jobId => ({
  jobId, buyerBundle: { presentedBy: who }, signatureCommitmentAttempt: true,
  demDeliveryContext: { vetMode: 'tp1-g3-orchestrator' },
});

test('saving expired A neither displaces B nor takes the free place after B releases it', async t => {
  const released = () => false;
  let expired = false;
  bindCommitmentExpiry(released, job => expired && job === JOB);
  const f = await durableFixture(t, { jobSlotReleased: released, twoSided: false });
  let store = f.store;
  t.after(() => store.close());
  const place = () => {
    const db = new Database(f.path, { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM seller_effects WHERE id=?').get('signature-buyer:' + who);
      return JSON.parse(row.value).payload.body;
    } finally { db.close(); }
  };
  const restart = async () => { store.close(); store = await f.reopen(); };
  const reserve = job => store.withJob(job, () => {
    store.reserveSignatureCommitment(who, job);
    store.saveSession(pending(job));
  });
  const blocked = job => assert.rejects(reserve(job), { code: 'seller_signature_buyer_unresolved' });
  const resave = () => store.withJob(JOB, session => store.saveSession({ ...session, signatureCommitmentHeld: true }));
  await reserve(JOB);
  await blocked(B);
  expired = true;
  await reserve(B);
  const held = { kind: 'signature-buyer', pending: true, jobId: B };
  assert.deepEqual(place(), held);
  await restart();
  await resave();
  assert.deepEqual(place(), held);
  await blocked(C);
  await restart();
  assert.equal(store.loadSession(JOB).signatureCommitmentHeld, true);
  await resave();
  assert.deepEqual(place(), held);
  await blocked(C);
  await store.withJob(B, () => store.releaseSignatureCommitment(who, B));
  await resave();
  await restart();
  assert.deepEqual(place(), { ...held, pending: false });
  await reserve(C);
  await blocked(B);
});
