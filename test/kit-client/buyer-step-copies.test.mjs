import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const sent = record => ({ from: 'evaluator', record });
const list = w => JSON.parse(w.db.prepare("SELECT value FROM directed_vet_rows WHERE key LIKE '%/copies'").get().value);
const pass = w => w.step(mutual => assert.deepEqual(mutual.sellerAboutBuyer.record, w.remote));
const unproven = w => Array.from({ length: 19 }, (_, i) => sent({ ...w.remote, generatedAt: w.at - i - 1 }));

test('one rejected copy never blocks the saved finalized record', async t => {
  const w = await world(t);
  const proven = list(w).proven;
  for (const bad of [null, { from: 'chain', record: null }, sent({}), sent({ ...w.remote, jobId: 'other' }),
    sent({ ...w.remote, evaluatedParty: w.seller.claim }),
    sent({ ...w.remote, signature: { ...w.remote.signature, signer: w.buyer.claim } }),
    sent({ ...w.remote, note: 'x'.repeat(1_048_577) }), ...unproven(w)]) {
    w.arrivals = [bad];
    await pass(w);
  }
  assert.deepEqual(list(w).proven, proven);
  assert.ok(list(w).unproven.length <= 16);
  w.arrivals = [];
  await w.reopen();
  await pass(w);
});

test('a later genuine copy passes even at the tail of a full batch, and persists', async t => {
  const w = await world(t);
  w.db.prepare("DELETE FROM directed_vet_rows WHERE key LIKE '%/copies%'").run();
  const noise = unproven(w);
  w.arrivals = noise;
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.equal(w.get().status, 'agreement_pending');
  w.arrivals = [...noise, sent(w.remote), sent({ jobId: 'other' })];
  await pass(w);
  assert.equal(list(w).proven.length, 1);
  assert.ok(list(w).unproven.length <= 16);
  assert.ok(list(w).unproven.reduce((sum, item) => sum + item.bytes, 0) <= 1_048_576);
  assert.ok(w.db.prepare("SELECT count(*) AS n FROM directed_vet_rows WHERE key LIKE '%/copies/%'").get().n <= 17);
  w.arrivals = [];
  await w.reopen();
  await pass(w);
});

test('a second signed content after surplus copies still blocks the order', async t => {
  const w = await world(t);
  const { contentHash } = await import('@kynesyslabs/dacs');
  const body = { ...w.remote, generatedAt: w.at - 1 };
  delete body.signature;
  const value = w.seller.signBytes(Buffer.from('dacs-composite:v1:' + contentHash(body))).toString('base64url');
  w.arrivals = [...unproven(w), sent({ ...body, signature: { ...w.remote.signature, value } })];
  await assert.rejects(w.step(assert.fail), { code: 'vet_not_passed' });
  assert.equal(list(w).proven.length, 2);
  assert.equal(w.get().status, 'cancelled');
  assert.match(w.get().state.protocol.endReason, /undecided records/);
  assert.deepEqual([w.signatures, w.claims, w.writes], [0, 0, 0]);
});

test('a genuine arrival is kept once without an unproven copy of its wrapper', async t => {
  const w = await world(t);
  w.db.prepare("DELETE FROM directed_vet_rows WHERE key LIKE '%/copies%'").run();
  w.arrivals = [sent(w.remote)];
  await w.protocol.vetStep(w.get());
  assert.equal(list(w).proven.length, 1);
  assert.deepEqual(list(w).unproven, []);
  assert.equal(list(w).leftOut, false);
});
