import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { buyer, JOB } from './helpers/protocol-fixture.mjs';

test('a saved two-sided counterparty attempt enforces its place with the switch off and refuses a changed or corrupt row', async t => {
  const f = await durableFixture(t, { twoSided: false });
  const { store } = f;
  t.after(() => store.close());
  const a = { twoSidedProfile: true, jobId: JOB, buyerBundle: { presentedBy: buyer.claim },
    demDeliveryContext: { vetMode: 'counterparty' }, signatureCommitmentAttempt: true };
  const b = JOB.slice(0, -1) + 'B';
  const save = row => store.withJob(JOB, () => store.saveSession(row));
  await save(a);
  const reserve = () => store.withJob(b, () => store.reserveSignatureCommitment(buyer.claim, b));
  await assert.rejects(reserve(), { code: 'seller_signature_buyer_unresolved' });
  await assert.rejects(save({ ...a, demDeliveryContext: { vetMode: 'tp1-g3-orchestrator' } }), { code: 'seller_state_binding_invalid' });
  await assert.rejects(reserve(), { code: 'seller_signature_buyer_unresolved' });
  await save({ ...a, commitment: { present: true } });
  await reserve();
  await assert.rejects(save(a), { code: 'seller_signature_buyer_unresolved' });
  const db = new Database(f.path);
  try { db.prepare("UPDATE seller_jobs SET value='{}' WHERE job=?").run(JOB); }
  finally { db.close(); }
  await assert.rejects(save(a), { code: 'seller_state_corrupt' });
});
