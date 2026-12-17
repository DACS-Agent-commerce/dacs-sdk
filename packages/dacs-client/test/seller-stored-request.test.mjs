import test from 'node:test';
import assert from 'node:assert/strict';
// Seller source loads after the kit guard fixture; every other module loads after both.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { sha256Hex, finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const { storedWorld, PATHS, bodyFor, errorCode, nonce, sameBodies } = await import('./helpers/stored-request-fixture.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const wire = await import('@kynesyslabs/dacs/wire');
const { signatureCommitmentAnchor } = await import('../src/dacs/commit-on-signature.mjs');
const transport = await import('../src/dacs/seller-http.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const P = PATHS.proposals;
// The request ID of the last seller command of `p` on `route`, and the seller request record it stands for.
const handoffId = (w, p, route) => Object.entries(w.stored(p.id).state.protocol.delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry.route === route).at(-1)?.[0];
const recordOf = (w, p, requestId) => w.stored(p.id).state.protocol.sellerRequests?.[`session:${requestId}`];

test("route, stage, exact body bytes, body hash and attempt id are durable before the first send, written by compare-and-set on the purchase revision", async (t) => {
  const s = await storedWorld(t); const initial = s.p.get().state.protocol.revision ?? 0;
  const c = s.client({ respond: init => {
    const r = s.record(P); assert.equal(r.path, P); assert.equal(r.stage, 'agreement-signing');
    assert.equal(Buffer.from(r.bodyB64, 'base64url').toString(), init.body); assert.equal(r.bodyHash, sha256Hex(init.body));
    assert.equal(typeof r.attemptId, 'string'); assert.equal(r.attempts, 1); assert.equal(r.clearAttempts, 0);
    assert.ok(s.p.get().state.protocol.revision > initial); return s.reply(init);
  } }); await c.propose(bodyFor(P)); assert.equal(s.record(P).lastClass, 'result');
});

test("a crash after the record and before the send holds the route on restart, and a readback replay sends the stored bytes with a fresh nonce", async (t) => {
  const s = await storedWorld(t); const r = s.records().start(P, bodyFor(P));
  const held = await s.auth.request(P, bodyFor(P), r.text);
  s.advance(100); s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('seller_request_readback_required'));
  assert.equal(s.fetches.length, 0); assert.equal(s.record(P).attempts, 1);
  await s.client({ readbackReplay: true }).propose(bodyFor(P)); assert.equal(s.fetches[0].body, r.text);
  assert.notEqual(nonce(s.fetches[0]).nonce, held.payload.nonce); assert.ok(nonce(s.fetches[0]).expiresAt > held.payload.expiresAt);
  assert.equal(s.record(P).attempts, 2); assert.equal(s.record(P).clearAttempts, 0);
});

test("a timed-out send is recorded unknown, the next ordinary call is refused, and a readback replay resends the stored bytes", async (t) => {
  const s = await storedWorld(t); let expired = false;
  const respond = async init => { if (!expired) { expired = true; s.advance(15000); throw Object.assign(new Error('TEST-timeout'), { name: 'TimeoutError' }); } return s.reply(init); };
  await assert.rejects(s.client({ respond }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  assert.equal(s.record(P).lastClass, 'unknown'); assert.equal(s.fetches.length, 1);
  s.restart();
  await assert.rejects(s.client({ respond }).propose(bodyFor(P)), errorCode('seller_request_readback_required'));
  await s.client({ respond, readbackReplay: true }).propose(bodyFor(P)); sameBodies(s.fetches); assert.equal(s.fetches.length, 2);
});

test("a call whose answer is unknown sends once, with no retry and no delay inside the call", async (t) => {
  const s = await storedWorld(t); const times = [];
  await assert.rejects(s.client({ respond: init => { times.push(s.clock.now()); return s.reply(init, 503, { error: 'seller_effect_pending' }); } }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  assert.deepEqual(times, [0]); assert.equal(s.w.state.signs.length, 1);
  assert.equal('SELLER_UNKNOWN_RETRIES' in transport, false); assert.equal('SELLER_RETRY_DELAY_MS' in transport, false);
});

test("a late response for stage n after the row moved to n+1 is ignored (K5-C4)", async (t) => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: init => { s.patch({ stage: 'agreement-anchored' }); return s.reply(init); } }).propose(bodyFor(P)), errorCode('protocol_check_stale'));
  assert.equal(s.p.get().state.protocol.stage, 'agreement-anchored'); assert.notEqual(s.record(P).lastClass, 'result');
});

test("of two concurrent flows for one purchase one sends and the compare-and-set loser reloads and is refused while the first send is unresolved, and a different body for the same route is refused stored_request_mismatch", async (t) => {
  const s = await storedWorld(t); const other = { row: s.p.get() }; const h = { get: () => other.row, set: row => { other.row = row; } };
  const [first, second] = await Promise.allSettled([s.client().propose(bodyFor(P)), s.client({ requestRecords: s.records(h) }).propose(bodyFor(P))]);
  assert.equal(first.status, 'fulfilled'); assert.equal(second.reason?.code, 'seller_request_readback_required');
  assert.equal(s.record(P).attempts, 1); assert.equal(s.fetches.length, 1);
  await assert.rejects(s.client().propose({ ...bodyFor(P), changed: true }), errorCode('stored_request_mismatch')); assert.equal(s.fetches.length, 1);
});

test("a record write racing a stage advance loses the compare-and-set, reloads, and sends nothing for a stage the row no longer authorizes", async (t) => {
  const s = await storedWorld(t); const records = s.records(); s.patch({ stage: 'agreement-anchored' });
  await assert.rejects(s.client({ requestRecords: records }).propose(bodyFor(P)), errorCode('protocol_check_stale')); assert.equal(s.fetches.length, 0);
});

test("in each of the five seller flows the record write advances the revision and the flow's later stage save succeeds from the advanced row", async (t) => {
  const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
  for (const kind of ['agreement', 'commit', 'replay', 'payment', 'signature']) {
    const { s, result, path } = await sellerFlow(t, kind);
    assert.ok(s.fetches.length > 0, kind);
    assert.equal(s.record(path).lastClass, 'result', kind);
    assert.equal(result.state.protocol.revision, s.p.get().state.protocol.revision, kind);
    assert.ok(!result.state.protocol.notSaved, kind);
    if (kind !== 'replay') assert.ok(s.p.ops.history(s.p.op.id).some(event => event.type.startsWith('protocol_') && event.type !== 'protocol_check_not_saved'), kind);
  }
});

test("the fire-and-forget commitments/signature request records its bytes through the anchor flow's holder, and the anchor flow's later saves succeed", async (t) => {
  const s = await storedWorld(t); let notify; let pending;
  const client = s.client({ respond: async init => { await pending; return s.reply(init); } });
  let sent; const seller = { ...client, commitOnSignature(...args) { sent = client.commitOnSignature(...args); return sent; } };
  let release; pending = new Promise(resolve => { release = resolve; });
  const anchor = signatureCommitmentAnchor({ onCreateAuthorized(_input, fn) { notify = fn; }, async anchorAgreement() { notify({ version: 1 }); return {}; } }, seller, true);
  await anchor.anchorAgreement({ artifact: { jobId: s.w.job.jobId } });
  await Promise.resolve(); assert.ok(s.record(PATHS.commitmentSignature));
  assert.equal(s.holder.get().state.protocol.revision, s.p.get().state.protocol.revision);
  release(); await sent;
  assert.equal(s.holder.get().state.protocol.revision, s.p.get().state.protocol.revision);
  const saved = await s.p.service.identityRequest(s.holder.get(), s.w.buyer.address);
  assert.equal(saved.operation.state.protocol.sellerRequests[PATHS.commitmentSignature].lastClass, 'result');
});

test("a stored record whose bytes do not match its hash is refused stored_request_corrupt and never re-derived", async (t) => {
  const s = await storedWorld(t); s.records().start(P, bodyFor(P)); s.patch({ sellerRequests: { [P]: { ...s.record(P), bodyB64: Buffer.from('{}').toString('base64url') } } }); s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('stored_request_corrupt')); assert.equal(s.fetches.length, 0);
});

test("keepChainPointers, holdChainReadback, note and save keep every stored request record", async (t) => {
  const committed = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(committed);
  const { agreementMessage } = committed.stored(p.id).state.protocol.planned;
  await p.call('agreementSubmit', { agreementSignature: committed.walletSign(agreementMessage) });
  const commitmentAddress = finalityCommitmentAddress(committed.stored(p.id).terms.protocol.jobId);
  // The commitment CREATE and the commitment command are kept with the records the flow made.
  assert.ok(committed.stored(p.id).state.protocol.chainReadback[commitmentAddress]);
  assert.ok(Object.values(committed.stored(p.id).state.protocol.sellerRequests).some((record) => record.path === wire.DACS_SELLER_SESSION_PATHS.commands));

  // A direct state write by another path, then a note and save, keep every stored request record.
  const w = await delegatedBuyerWorld(t, { paid: true }), flow = await plannedPurchase(w);
  w.changeNext(PATHS.commitments, resignedAnswer(w, () => ({ error: 'seller_effect_pending', message: 'TEST the seller effect is pending' }), 503));
  await flow.p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(flow.p.id).state.protocol.planned.agreementMessage) });
  const proposal = handoffId(w, flow.p, PATHS.proposals), before = recordOf(w, flow.p, proposal);
  w.seedProtocol(flow.p.id, { chainReadback: { TEST: {} } });
  await w.internalProtocol.recheck(w.stored(flow.p.id), null);
  assert.deepEqual(recordOf(w, flow.p, proposal), before);

  // holdChainReadback keeps the records too: a final delivered purchase missing a pointer holds that pointer.
  w.seedProtocol(flow.p.id, { stage: 'delivered', delivery: { status: 'delivered' } });
  w.writeStore("UPDATE operations SET status = 'settled_verified' WHERE id = ?", flow.p.id);
  await w.internalProtocol.holdChainReadback(w.stored(flow.p.id), 'TEST-key-retired');
  assert.ok(w.stored(flow.p.id).state.protocol.chainReadbackHeld);
  assert.deepEqual(recordOf(w, flow.p, proposal), before);
});

test("a context-shaped body keeps generatedAt when a readback replay sends it again", async (t) => {
  const s = await storedWorld(t, { accepted: false });
  await assert.rejects(s.client({ respond: init => s.reply(init, 503, { error: 'context_attempt_pending' }) }).request(PATHS.context, bodyFor(PATHS.context)), e => e.answerClass === 'unknown');
  await s.client({ readbackReplay: true }).request(PATHS.context, bodyFor(PATHS.context));
  sameBodies(s.fetches); assert.equal(JSON.parse(s.fetches[1].body).scope.generatedAt, bodyFor(PATHS.context).scope.generatedAt);
});

test("a readback replay after an unknown answer re-checks admission and the row and signs nothing for a purchase cancelled, expired, re-held or suspended since", async (t) => {
  for (const mode of ['cancelled', 'expired', 'held', 'suspended']) {
    const s = await storedWorld(t);
    await assert.rejects(s.client({ respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
    if (mode === 'held') setPurchaseAdmission('held');
    else if (mode === 'expired') s.advance(3600000);
    else if (mode === 'suspended') s.patch({ sellerSuspension: { cause: 'TEST' } });
    else s.patch({}, 'cancelled');
    s.restart();
    await assert.rejects(s.client({ readbackReplay: true }).propose(bodyFor(P)), e => e.code !== 'seller_request_readback_required', mode);
    assert.equal(s.fetches.length, 1, mode); assert.equal(s.w.state.signs.length, 1, mode); setPurchaseAdmission('testnet-tp1');
  }
});

test("a purchase cancelled while its request is being signed sends nothing and keeps the refusal's cause", async (t) => {
  const s = await storedWorld(t);
  const authentication = { ...s.auth, async request(...args) { const signed = await s.auth.request(...args); s.patch({}, 'cancelled'); return signed; } };
  await assert.rejects(s.client({ authentication }).propose(bodyFor(P)), errorCode('protocol_check_stale'));
  assert.equal(s.fetches.length, 0);
});

test("two concurrent first requests: only the compare-and-set winner is a new-purchase request", async (t) => {
  const s = await storedWorld(t, { accepted: false }); let row = s.p.get(); const other = { get: () => row, set: next => { row = next; } };
  const a = s.records().start(PATHS.context, bodyFor(PATHS.context)); const b = s.records(other, undefined, undefined, true).start(PATHS.context, bodyFor(PATHS.context));
  assert.equal(a.newPurchase, true); assert.equal(b.newPurchase, false); assert.equal(s.record(PATHS.context).attempts, 2);
});

test("a record write by another route during an in-flight effect request does not lose that request's answer", async (t) => {
  const s = await storedWorld(t); let row = s.p.get(); const other = { get: () => row, set: next => { row = next; } };
  await s.client({ respond: init => { s.records(other).start(PATHS.commitments, bodyFor(PATHS.commitments)); return s.reply(init); } }).propose(bodyFor(P));
  assert.equal(s.record(P).lastClass, 'result'); assert.ok(s.record(PATHS.commitments)); assert.equal(s.holder.get().state.protocol.revision, s.p.get().state.protocol.revision);
});

test("a stage save from a snapshot that is stale only by another route's request record is saved", async (t) => {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' }), p = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const snapshot = w.stored(p.id);
  w.requestRecords(p.id).start(PATHS.commitments, bodyFor(PATHS.commitments));
  const saved = await w.internalProtocol.identityRequest(snapshot, w.address);
  assert.ok(!saved.operation.state.protocol.notSaved);
  assert.ok(saved.operation.state.protocol.sellerRequests[PATHS.commitments]);
});

test("a superseded CREATE after a stored commitments/signature record sends nothing new, the swallowed refusal is recorded, and the ordinary commit carries the current projection", async (t) => {
  const s = await storedWorld(t); const c = s.client(); await c.commitOnSignature(s.w.job.jobId, {}, { version: 1 }); s.restart();
  const anchor = signatureCommitmentAnchor({ onCreateAuthorized(_input, fn) { fn({ version: 2 }); }, async anchorAgreement() { return {}; } }, s.client(), true);
  await anchor.anchorAgreement({ artifact: { jobId: s.w.job.jobId } }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.fetches.length, 1); assert.ok(s.p.ops.history(s.p.op.id).some(e => JSON.stringify(e).includes('stored_request_mismatch')));
  await s.client().commit(s.w.job.jobId, { signedProjection: { version: 2 } }); assert.equal(JSON.parse(s.fetches[1].body).signedProjection.version, 2);
  s.patch({}, 'cancelled'); await assert.rejects(s.client().commitOnSignature(s.w.job.jobId, {}, { version: 1 })); assert.equal(s.fetches.length, 2);
});

test("stored request byte and metadata bounds fail closed before signing", async (t) => {
  const s = await storedWorld(t);
  await assert.rejects(s.client().propose({ jobId: s.w.job.jobId, oversized: 'x'.repeat(65537) }));
  assert.equal(s.fetches.length, 0); assert.equal(s.w.state.signs.length, 0); assert.equal(s.record(P), undefined);
  const path = PATHS.context, store = s.records(), attempt = store.start(path, bodyFor(path));
  attempt.finish('not-started'); attempt.finish('not-started');
  assert.equal(s.record(path).clearAttempts, 1);
  const kept = s.record(path), badUtf8 = Buffer.concat([Buffer.from('{"v":"'), Buffer.from([255]), Buffer.from('"}')]);
  for (const damage of [{ bodyB64: 'x'.repeat(100000) }, { attempts: Number.MAX_SAFE_INTEGER }, { attemptId: '' }, { bodyB64: '**' }, { bodyB64: badUtf8.toString('base64url'), bodyHash: sha256Hex(badUtf8) }]) {
    s.patch({ sellerRequests: { [path]: { ...kept, ...damage } } }); s.restart();
    await assert.rejects(s.client().request(path, bodyFor(path)), errorCode('stored_request_corrupt'));
  }
  assert.equal(s.fetches.length, 0); assert.equal(s.w.state.signs.length, 0);
});

// Budgets the seller client passed to AbortSignal.timeout while `work` runs; a committed request's chain source reads keep their own.
// The transport's clock is held still, so a send's budget is the whole route deadline.
const budgetsDuring = async (t, work) => {
  const now = t.mock.method(performance, 'now', () => 0);
  const spy = t.mock.method(AbortSignal, 'timeout');
  await work();
  const budgets = spy.mock.calls.filter(call => call.stack.stack.includes('/src/dacs/seller-http.mjs')).map(call => call.arguments[0]);
  spy.mock.restore();
  now.mock.restore();
  return budgets;
};

test("in each of the five seller flows an authenticated send gets the approval-capable default budget", async (t) => {
  const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
  for (const kind of ['agreement', 'commit', 'replay', 'payment', 'signature']) {
    let flow;
    const budgets = await budgetsDuring(t, async () => { flow = await sellerFlow(t, kind); });
    assert.ok(flow.s.fetches.length > 0, kind);
    assert.ok(budgets.length > 0 && budgets.every(budget => budget === 240000), `${kind}: ${budgets}`);
  }
});

test("a configured sellerRequestTimeoutMs is the send budget on every route but context, which keeps 240 through 300 seconds", async (t) => {
  const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
  for (const configured of [1000, 300000]) {
    const budgets = await budgetsDuring(t, () => sellerFlow(t, 'commit', undefined, { sellerRequestTimeoutMs: configured }));
    assert.ok(budgets.length > 0 && budgets.every(budget => budget === configured), `${configured}: ${budgets}`);
  }
  const s = await storedWorld(t);
  for (const [timeoutMs, expected] of [[1000, 240000], [400000, 300000]]) {
    const budgets = await budgetsDuring(t, () => s.client({ timeoutMs }).request(PATHS.context, bodyFor(PATHS.context)).catch(() => {}));
    assert.deepEqual(budgets, [expected], `${timeoutMs}`);
  }
});

test("the transport defaults to 15 seconds on every route but context, which defaults to 240 seconds", async (t) => {
  const s = await storedWorld(t);
  for (const [path, expected] of [[PATHS.context, 240000], [PATHS.state, 15000]]) {
    const budgets = await budgetsDuring(t, () => s.client().request(path, bodyFor(path)).catch(() => {}));
    assert.deepEqual(budgets, [expected], path);
  }
});


test("retained payment and commitment bytes stay replayable after their authorized stage advances", async (t) => {
  for (const [path, first, next] of [[PATHS.payments, 'payment-observed', 'payment-evidenced'], [PATHS.commitments, 'agreement-anchored', 'seller-committed']]) {
    const s = await storedWorld(t, { stage: first });
    await s.client().request(path, bodyFor(path)); const before = s.record(path);
    s.patch({ stage: next }); s.restart();
    await s.client().request(path, bodyFor(path));
    sameBodies(s.fetches); assert.equal(s.record(path).bodyHash, before.bodyHash); assert.equal(s.record(path).stage, first); assert.equal(s.p.get().state.protocol.stage, next);
  }
});

test("a stored proposals request is not resent once the row has moved past its stage", async (t) => {
  const s = await storedWorld(t);
  await s.client().propose(bodyFor(P));
  s.patch({ stage: 'agreement-anchored' }); s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('protocol_check_stale'));
  assert.equal(s.fetches.length, 1);
});

test("a failed record write rolls back and sends nothing, and a failed outcome write leaves an unknown attempt that only a readback replay after restart completes, once", async (t) => {
  const { transaction } = createSqlitePurchaseStore();
  const s = await storedWorld(t), before = s.p.get();
  const abortAll = (db, work) => transaction(db, () => { work(); throw new Error('TEST-record-commit-failed'); });
  await assert.rejects(s.client({ requestRecords: s.records(s.holder, abortAll) }).propose(bodyFor(P)), /TEST-record-commit-failed/);
  assert.equal(s.fetches.length, 0); assert.deepEqual(s.p.get(), before);
  let writes = 0; const abortOutcome = (db, work) => transaction(db, () => { const result = work(); if (++writes === 2) throw new Error('TEST-outcome-commit-failed'); return result; });
  const effects = new Set(), respond = init => { effects.add(init.body); return s.reply(init); };
  await assert.rejects(s.client({ requestRecords: s.records(s.holder, abortOutcome), respond }).propose(bodyFor(P)), /TEST-outcome-commit-failed/);
  assert.equal(s.record(P).lastClass, 'unknown');
  s.restart();
  await assert.rejects(s.client({ respond }).propose(bodyFor(P)), errorCode('seller_request_readback_required'));
  await s.client({ respond, readbackReplay: true }).propose(bodyFor(P));
  assert.equal(s.fetches.length, 2); assert.equal(effects.size, 1); assert.equal(s.record(P).lastClass, 'result'); sameBodies(s.fetches);
});
