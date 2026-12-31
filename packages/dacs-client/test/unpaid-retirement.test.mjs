await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
const { contentHash } = await import('@kynesyslabs/dacs');
const { agreementCreateWorld } = await import('./helpers/agreement-create-world.mjs');

const { transferClaimsKey } = await import('../src/wallet/devnet-native-transport.mjs');

// The Agreement plan is made before the mark, because this world has no seller that could pass the check. From then on the saved
// order is two-sided, and only its ending and the release of its plans are asked for.
const markTwoSided = (w, id) => {
  const terms = { ...w.row(id).terms, protocol: { ...w.row(id).terms.protocol, partyCheck: 'two-sided' } };
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), id);
};

test('a live claim holds both prepared plans across reopening until the claim ends', async t => {
  const w = agreementCreateWorld(t, { twoSidedStore: true }), id = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST stop before handoff'); };
  await w.submit(id);
  w.onPut = undefined;
  assert.equal((await w.planOf(id)).stage, 'prepared');
  markTwoSided(w, id);
  assert.equal((await w.cancel(id)).cancelled, true);
  const jobId = w.row(id).terms.protocol.jobId, key = 'TEST/prepared-pass';
  const pass = { stage: 'prepared', artifactKind: 'CompositeVerificationRecord', artifact: { jobId, overallDecision: 'pass' } };
  await w.journal.put(key, pass);
  const claimsKey = transferClaimsKey(w.source.pins, w.buyer.address);
  await w.journal.put(claimsKey, { claims: [{ expiresAt: new Date(Date.now() + 600000).toISOString() }] });
  const calls = [], held = { operationId: id, code: 'unresolved_payment' };
  const clean = () => w.protocol.freeEndedPlans(async request => {
    calls.push(request.id);
    await w.journal.put(key, { ...request.plan, stage: 'denied-unsigned' });
  });
  // A program with another wire revision needs the proof that this order is unpaid. The live claim prevents it.
  assert.throws(() => w.checkRestart([]), { code: 'previous_purchase_open' });
  w.reopen(undefined, { sameRevision: true });
  assert.deepEqual(await clean(), [held, held]);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  assert.deepEqual(await w.journal.get(key), pass);
  assert.deepEqual(calls, []);
  await w.journal.put(claimsKey, { claims: [{ expiresAt: new Date(0).toISOString() }] });
  assert.doesNotThrow(() => w.checkRestart([]));
  w.reopen();
  assert.deepEqual(await clean(), []);
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  w.reopen();
  assert.deepEqual(await clean(), []);
  assert.deepEqual(calls, [id]);
  assert.equal(w.row(id).status, 'cancelled');
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});

test('changed terms keep a prepared plan while a transfer claim has an unreadable expiry', async t => {
  const w = agreementCreateWorld(t, { twoSidedStore: true }), id = w.purchase();
  w.host.answer = () => false;
  await w.submit(id);
  markTwoSided(w, id);
  w.ops.transition(id, 'agreement_pending', 'terms_changed');
  const key = transferClaimsKey(w.source.pins, w.buyer.address);
  await w.journal.put(key, { claims: [{ expiresAt: 'unreadable' }] });
  await assert.rejects(w.retire(id), { code: 'unresolved_payment' });
  assert.equal((await w.planOf(id)).stage, 'prepared');
  await w.journal.put(key, { claims: [{ expiresAt: new Date(0).toISOString() }] });
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});
