import test from 'node:test';
import assert from 'node:assert/strict';
// Seller source loads after the kit guard fixture; every other module loads after both.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { storedWorld, PATHS, bodyFor, errorCode } = await import('./helpers/stored-request-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const wire = await import('@kynesyslabs/dacs/wire');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { SellerTlsUnusableError } = await import('../src/dacs/seller-http.mjs');

const P = PATHS.proposals;
test('lossy and unsupported JSON is refused before persistence, signing or transport', async t => {
  for (const value of [NaN, Infinity, [undefined], 1e21, '\ud800', { toJSON: () => ({ changed: true }) }, undefined]) {
    const s = await storedWorld(t);
    await assert.rejects(s.client().propose({ ...bodyFor(P), value }), undefined, `value=${String(value)}`);
    assert.equal(s.record(P), undefined); assert.equal(s.fetches.length, 0); assert.equal(s.w.state.signs.length, 0);
  }
});

test('equivalent reordered input reuses exact stored bytes on restart', async t => {
  const s = await storedWorld(t), body = bodyFor(P);
  await s.client().propose(body); s.restart();
  await s.client().propose(Object.fromEntries(Object.entries(body).reverse()));
  assert.equal(s.fetches[0].body, s.fetches[1].body);
  await assert.rejects(s.client().propose({ ...body, different: true }), errorCode('stored_request_mismatch'));
});

test('neutral deadline observation preserves the in-flight result and the next protocol save', async t => {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' }), p = w.purchase(), observation = { overdue: { at: 'TEST-observation' } };
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  // Another path writes the deadline observation while the bootstrap request is in flight.
  w.changeNext(wire.DACS_SELLER_SESSION_PATHS.bootstrap, (answer) => { w.seedProtocol(p.id, { deliveryDeadline: observation }); return answer; });
  await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  const record = Object.values(w.stored(p.id).state.protocol.sellerRequests ?? {}).find((candidate) => candidate.path === wire.DACS_SELLER_SESSION_PATHS.bootstrap);
  assert.equal(record.lastClass, 'result');
  const saved = await w.internalProtocol.identityRequest(w.stored(p.id), w.address);
  assert.deepEqual(saved.operation.state.protocol.deliveryDeadline, observation);
});

test('inherited revisions seed progress before record bookkeeping advances the revision', async t => {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' }), p = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const snapshot = w.stored(p.id), seeded = snapshot.state.protocol.progressGeneration ?? snapshot.state.protocol.revision ?? 0;
  w.requestRecords(p.id).start(PATHS.proposals, bodyFor(PATHS.proposals));
  assert.equal(w.stored(p.id).state.protocol.progressGeneration, seeded);
  const saved = await w.internalProtocol.identityRequest(snapshot, w.address);
  assert.ok(saved.operation.state.protocol.progressGeneration > seeded);
});

test('a delegated purchase keeps stored requests when the next protocol save advances', async (t) => {
  const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
  const before = w.stored(p.id).state.protocol.sellerRequests;
  assert.ok(Object.keys(before).length > 0);
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  const after = w.stored(p.id).state.protocol.sellerRequests;
  for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], `${key} survives the next save`);
  // A revision-neutral observation is kept by the next save and does not make it stale.
  const observation = { at: 'TEST-observation', block: 1 };
  w.seedProtocol(p.id, { deliveryDeadline: observation });
  const saved = await w.internalProtocol.recheck(w.stored(p.id), null);
  assert.deepEqual([w.stored(p.id).state.protocol.deliveryDeadline, saved.status], [observation, 'awaiting_approval']);
  // A save from a stale snapshot publishes nothing over the newer progress.
  const snapshot = w.stored(p.id);
  w.seedProtocol(p.id, { sameStageSave: 'TEST-rival' });
  await w.internalProtocol.holdChainReadback(snapshot, 'TEST-stale-hold');
  assert.deepEqual([w.stored(p.id).state.protocol.sameStageSave, w.stored(p.id).state.protocol.chainReadbackHeld], ['TEST-rival', undefined]);
});

test('failed record and outcome commits never publish an uncommitted holder', async t => {
  const s = await storedWorld(t), before = s.holder.get();
  const { transaction } = createSqlitePurchaseStore();
  const abort = (db, work) => transaction(db, () => { work(); throw new Error('TEST-rollback'); });
  await assert.rejects(s.client({ requestRecords: s.records(s.holder, abort) }).propose(bodyFor(P)), /TEST-rollback/);
  assert.deepEqual(s.holder.get(), before); assert.deepEqual(s.p.get(), before);
  let writes = 0;
  const abortOutcome = (db, work) => transaction(db, () => { const result = work(); if (++writes === 2) throw new Error('TEST-outcome'); return result; });
  await assert.rejects(s.client({ requestRecords: s.records(s.holder, abortOutcome) }).propose(bodyFor(P)), /TEST-outcome/);
  assert.deepEqual(s.holder.get(), s.p.get()); assert.equal(s.record(P).lastClass, 'unknown');
});

test('approval expiry fences only pending approval statuses', async t => {
  for (const status of ['agreement_pending', 'awaiting_approval', 'payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    const s = await storedWorld(t, { status }); s.advance(3600000);
    if (['agreement_pending', 'awaiting_approval'].includes(status)) await assert.rejects(s.client().commit(s.w.job.jobId), errorCode('invalid_state'));
    else { const attempt = s.records().start(PATHS.commitments, bodyFor(PATHS.commitments)); assert.ok(attempt.text); }
  }
});

test('retained payment bytes can replay from delivery-rejected', async t => {
  const s = await storedWorld(t, { stage: 'payment-observed' }), path = PATHS.payments;
  await s.client().request(path, bodyFor(path)); s.patch({ stage: 'delivery-rejected' }); s.restart();
  await s.client().request(path, bodyFor(path)); assert.equal(s.fetches[0].body, s.fetches[1].body);
});

test('stored TLS refusal clears only its own attempt and preserves earlier unknown work', async t => {
  for (const priorUnknown of [false, true]) {
    const s = await storedWorld(t, { accepted: false }), path = PATHS.context;
    if (priorUnknown) s.records().start(path, bodyFor(path));
    const authentication = { ...s.auth, async request() { throw new SellerTlsUnusableError('TEST-TLS'); } };
    await assert.rejects(s.client({ authentication, readbackReplay: priorUnknown }).request(path, bodyFor(path)), errorCode('seller_tls_unusable'));
    assert.equal(s.record(path).attempts, priorUnknown ? 2 : 1); assert.equal(s.record(path).clearAttempts, 1);
    assert.equal(s.records().start(path, bodyFor(path)).newPurchase, !priorUnknown);
    assert.equal(s.fetches.length, 0);
  }
});
