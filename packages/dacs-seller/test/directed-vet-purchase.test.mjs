import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { challengeDigest } = await import('@kynesyslabs/dacs');
const { T0, contextWireWorld, deferred, directed } = await import('./helpers/context-wire-world.mjs');
const { saveTwoSidedChallenge } = await import('./helpers/saved-two-sided-order.mjs');
// Only an order with its saved two-sided profile, on a host with the directed check, waits for the other side.
const twoSidedSender = (w, req) => {
  saveTwoSidedChallenge(w, req);
  const send = directed(w, () => {});
  return async (request) => { const answer = await send(request); return { ...answer, body: JSON.parse(answer.text) }; };
};
import Database from 'better-sqlite3';

// A second writer holds the database until the selected retry. Keep the fixture clock and timer in step.
function lockStore(t, w, releaseAt) {
  const other = new Database(w.path), waits = [];
  t.after(() => other.close());
  w.internals.db.pragma('busy_timeout = 0');
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!other.inTransaction || ms > 250) return schedule(callback, ms, ...args);
    waits.push(ms);
    w.advance(ms);
    if (waits.length === releaseAt) other.exec('ROLLBACK');
    return schedule(callback, 0, ...args);
  });
  return { waits, lock() { other.exec('BEGIN IMMEDIATE'); return null; } };
}

for (const delegated of [false, true]) {
  const kind = delegated ? 'delegated' : 'direct';
  test(`a busy ${kind} acceptance saves the checked answer once under the original hold`, async (t) => {
    const w = await contextWireWorld(t), req = await w.startContext({ signOptions: { delegated } });
    const decisions = [], send = directed(w, async (answer) => {
      decisions.push([w.rowOf().state, w.challengeOf(req.nonce).state, answer.presented.bundle, answer.claims]);
    });
    const busy = lockStore(t, w, 3);
    w.behaviour.policyReserve = busy.lock;
    const answer = await send(req);
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(busy.waits, [250, 250, 250]);
    assert.deepEqual(decisions, [['admitted', 'accepted', req.bundle, [{ ref: req.bundle.presentedBy, standing: 'control proved' }]]]);
    assert.deepEqual([w.counts.validations, w.counts.holds.length, w.counts.resolves], [1, 1, 1]);
    assert.equal(w.challengeOf(req.nonce).failure, null);
  });

  test(`a busy ${kind} admission stops at its first deadline without failing the challenge`, async (t) => {
    const w = await contextWireWorld(t), lifetimeMs = 60_000;
    const req = await w.startContext({ signOptions: { delegated }, delegation: w.delegationFor({ lifetimeMs }) });
    const deadline = delegated ? T0 + lifetimeMs : w.challengeOf(req.nonce).expiresAt;
    const busy = lockStore(t, w, 2);
    w.behaviour.policyReserve = () => { w.state.time = deadline - 375; return busy.lock(); };
    const answer = await w.post(req);
    assert.deepEqual([answer.status, answer.body.error], [503, 'operation_uncertain']);
    assert.deepEqual(busy.waits, [250, 125]);
    assert.equal(w.state.time, deadline);
    assert.equal(w.challengeOf(req.nonce).state, 'attempted');
    assert.deepEqual([w.openHolds().length, w.counts.resolves, w.counts.vetWrites], [1, 0, 0]);
  });
}

test('a busy intent retries just the store write before the policy hold', async (t) => {
  const w = await contextWireWorld(t), req = await w.startContext(), busy = lockStore(t, w, 1);
  w.behaviour.admit = busy.lock;
  const answer = await w.post(req);
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(busy.waits, [250]);
  assert.deepEqual([w.counts.validations, w.counts.holds.length, w.counts.resolves], [1, 1, 1]);
});

test('a repeated context waits for the admitted answer to be decided', async (t) => {
  const w = await contextWireWorld(t), req = await w.startContext(), entered = deferred(), release = deferred();
  let calls = 0;
  const send = directed(w, async () => { calls++; entered.resolve(); await release.promise; });
  const first = send(req);
  await Promise.race([entered.promise, first.then((answer) => assert.fail(answer.text))]);
  try {
    const repeat = await send(await w.startContext({ nonce: req.nonce }));
    assert.deepEqual([repeat.status, JSON.parse(repeat.text).error], [503, 'context_attempt_pending']);
    assert.deepEqual([w.counts.resolves, w.openHolds().length, calls], [0, 1, 1]);
  } finally { release.resolve(); }
  assert.equal((await first).status, 200);
});

test('an unanswered counterparty question keeps the admitted scope for the next attempt', async (t) => {
  const w = await contextWireWorld(t), req = await w.startContext(), questions = [], send = twoSidedSender(w, req);
  w.behaviour.records = new Set();
  w.behaviour.provider = (body) => {
    questions.push(body);
    if (questions.length === 1) throw Object.assign(new Error(), { code: 'counterparty_vet_unavailable' });
  };
  const first = await send(req);
  await w.settleJob();
  assert.equal(first.status, 503);
  assert.deepEqual([w.rowOf().state, w.openHolds().length, w.counts.vetWrites], ['running', 1, 0]);
  const again = async () => send({ ...await w.sign({ path: req.url, body: req.body }), url: req.url });
  assert.equal((await again()).body.error, 'seller_effect_pending');
  w.advance(300_001);
  const resumed = await again();
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual(questions, [req.body, req.body]);
  assert.deepEqual([w.counts.holds.length, w.counts.validations, w.counts.vetWrites], [1, 1, 2]);
});

for (const code of ['counterparty_vet_unavailable', 'other']) {
  test(`a provider failure with ${code} follows normal compensation outside the wait`, async (t) => {
    const w = await contextWireWorld(t), req = await w.startContext();
    w.behaviour.provider = () => {
      if (code === 'counterparty_vet_unavailable') w.state.time = w.challengeOf(req.nonce).expiresAt;
      throw Object.assign(new Error(), { code });
    };
    assert.equal((await w.post(req)).status, 503);
    await w.settleJob();
    assert.deepEqual([w.rowOf().state, w.openHolds().length, w.counts.vetWrites], ['aborted', 0, 0]);
  });
}

test('a missing challenge row during a provider timeout keeps the first cause and leaves the row open', async (t) => {
  const w = await contextWireWorld(t), req = await w.startContext(), send = twoSidedSender(w, req);
  w.behaviour.provider = () => {
    w.internals.db.prepare('DELETE FROM kit_challenges WHERE nonce = ?').run(req.nonce);
    throw Object.assign(new Error('TEST provider timed out'), { code: 'counterparty_vet_unavailable' });
  };
  const answer = await send(req);
  await w.settleJob();
  assert.deepEqual([answer.status, answer.body.error], [503, 'operation_uncertain']);
  assert.match(answer.body.message, /counterparty_vet_unavailable/);
  assert.doesNotMatch(answer.body.message, /TypeError/);
  assert.deepEqual([w.rowOf().state, w.openHolds().length, w.counts.vetWrites], ['running', 1, 0]);
});

const child = fileURLToPath(new URL('./helpers/directed-vet-stop.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./helpers/kit-guard-fixture.mjs', import.meta.url));
test('a first directed decision receives the checked presentation before credentials are saved', async t => {
  const w = await contextWireWorld(t), req = await w.startContext();
  const evaluation = w.behaviour.savedEvaluation(req.scope.jobId);
  const challenge = challengeDigest({ for: evaluation, nonce: req.nonce, until: w.challengeOf(req.nonce).expiresAt });
  const events = [];
  w.behaviour.admit = () => { events.push('admit'); };
  const send = directed(w, answer => {
    events.push('decide');
    assert.deepEqual(answer.presented, { for: evaluation, challenge, bundle: req.bundle });
    assert.deepEqual(answer.claims, [{ ref: req.bundle.presentedBy, standing: 'control proved' }]);
    assert.deepEqual([w.rowOf().state, w.counts.resolves], ['admitted', 0]);
  }, () => { events.push('save'); });
  const answer = await send(req);
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(events, ['admit', 'decide', 'save']);
  assert.equal(w.counts.resolves, 1);
});

test('a missing presentation fails the challenge before admission or a directed decision', async t => {
  const w = await contextWireWorld(t), req = await w.startContext({ bundleTamper(bundle) { delete bundle.presentation; } });
  const send = directed(w, assert.fail, assert.fail);
  const answer = await send(req);
  assert.deepEqual([answer.status, JSON.parse(answer.text).error], [409, 'buyer_bundle_unauthenticated']);
  assert.equal(w.challengeOf(req.nonce).state, 'failed');
  assert.equal(w.rowOf(), null);
  assert.deepEqual([w.counts.validations, w.counts.holds.length, w.counts.resolves, w.counts.vetWrites], [0, 0, 0, 0]);
});

test('an accepted challenge without a saved directed decision stays held across restart', async t => {
  const w = await contextWireWorld(t), req = await w.startContext();
  const resume = { directory: w.directory, generation: w.state.generation };
  w.store.close();
  w.wire.journal.close?.();
  const cut = spawnSync(process.execPath, ['--import', fixture, '--import', privateProfile, child, 'decision'], { encoding: 'utf8', input: JSON.stringify({ resume, req }) });
  assert.equal(cut.signal, 'SIGKILL', cut.stderr);
  const next = await contextWireWorld(t, { resume: { ...resume, generation: resume.generation + 1 } });
  assert.equal(next.challengeOf(req.nonce).state, 'accepted');
  const hold = next.privateRow().holdId;
  assert.ok(hold);
  const send = directed(next, assert.fail, assert.fail);
  // The route hands the held order to its host as this refusal, which keeps the reason (seller-context-restart.mjs).
  await assert.rejects(send(req), { code: 'PROFILE-JOB-HELD', status: 503, message: /could not confirm that its saved check was never sent/ });
  assert.deepEqual([next.rowOf().state, next.privateRow().holdId], ['admitted', hold]);
  assert.deepEqual([next.counts.validations, next.counts.holds.length, next.counts.releases.length, next.counts.resolves, next.counts.vetWrites], [0, 0, 0, 0, 0]);
});

for (const [step, state, challenge] of [
  ['attempt', undefined, 'attempted'], ['intent', 'intent', 'attempted'], ['hold', 'intent', 'attempted'],
  ['acceptance', 'admitted', 'accepted'], ['reservation', 'running', 'accepted'], ['completion', 'settled', 'accepted'],
]) {
  test(`a restart after saving the ${step} keeps one admission history`, async (t) => {
    const w = await contextWireWorld(t), req = await w.startContext();
    const resume = { directory: w.directory, generation: w.state.generation };
    w.store.close();
    w.wire.journal.close?.();
    const cut = spawnSync(process.execPath, ['--import', fixture, '--import', privateProfile, child, step], { encoding: 'utf8', input: JSON.stringify({ resume, req }) });
    assert.equal(cut.signal, 'SIGKILL', cut.stderr);
    const next = await contextWireWorld(t, { resume: { ...resume, generation: resume.generation + 1 } });
    assert.equal(next.challengeOf(req.nonce).state, challenge);
    assert.equal(next.rowOf()?.state, state);
    if (challenge === 'attempted') {
      await next.admission.sweep({ startup: true });
      assert.equal(next.challengeOf(req.nonce).state, 'failed');
      assert.equal((await next.post(req)).status, 409);
    }
    if (state === 'settled') assert.equal((await next.post(req)).status, 200);
    assert.deepEqual([next.counts.validations, next.counts.holds.length, next.counts.resolves, next.counts.vetWrites], [0, 0, 0, 0]);
    if (step === 'acceptance' || step === 'reservation') {
      next.behaviour.records = new Set();
      if (step === 'reservation') {
        const replayed = await next.post(req);
        assert.deepEqual([replayed.status, replayed.body.error, next.counts.vetWrites], [409, 'peer_request_replayed', 0]);
        const fresh = await next.sign({ path: req.url, body: req.body });
        const repeat = await next.post({ ...fresh, url: req.url });
        assert.deepEqual([repeat.status, repeat.body.error, next.counts.vetWrites], [503, 'seller_effect_pending', 0]);
        next.advance(300_001);
        const retry = await next.sign({ path: req.url, body: req.body });
        assert.equal((await next.post({ ...retry, url: req.url })).status, 200);
      } else {
        const repeat = await next.post(req);
        assert.equal(repeat.status, 200, repeat.text);
      }
      await next.settleJob();
      assert.deepEqual([next.rowOf().state, next.counts.validations, next.counts.holds.length, next.counts.releases.length], ['settled', 0, 0, 1]);
      assert.deepEqual(next.counts.writesByRole, { seller: 1, buyer: 1 });
    }
  });
}

for (const expired of [false, true]) {
  test(`an accepted command keeps its provider cause ${expired ? 'at' : 'before'} the delegation deadline across restart`, async t => {
    const w = await contextWireWorld(t), lifetimeMs = 60_000;
    const req = await w.startContext({ signOptions: { delegated: true }, delegation: w.delegationFor({ lifetimeMs }) });
    const resume = { directory: w.directory, generation: w.state.generation };
    w.store.close();
    w.wire.journal.close?.();
    const cut = spawnSync(process.execPath, ['--import', fixture, '--import', privateProfile, child, 'acceptance'], { encoding: 'utf8', input: JSON.stringify({ resume, req }) });
    assert.equal(cut.signal, 'SIGKILL', cut.stderr);
    const next = await contextWireWorld(t, { resume: { ...resume, generation: resume.generation + 1 } });
    const { holdId, delegationExpiresAt } = next.privateRow();
    assert.equal(delegationExpiresAt, T0 + lifetimeMs);
    next.behaviour.provider = () => {
      next.state.time = delegationExpiresAt - (expired ? 0 : 1);
      throw Object.assign(new Error(), { code: 'counterparty_vet_unavailable' });
    };
    const answer = await next.post(req);
    await next.settleJob();
    assert.deepEqual([answer.status, answer.body.error], [503, 'operation_uncertain']);
    assert.match(answer.body.message, /counterparty_vet_unavailable/);
    const slot = next.internals.db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(req.body.scope.jobId);
    assert.deepEqual([next.rowOf().state, slot.state], expired ? ['aborted', 'released'] : ['running', 'live']);
    assert.deepEqual(next.counts.releases.map(r => r.hold), expired ? [holdId] : []);
    if (!expired) {
      // The deadline and its grace free the place without another request.
      next.state.time = delegationExpiresAt + 30_000;
      await next.admission.sweep({ startup: false });
      assert.deepEqual([next.rowOf().state, next.counts.releases.map(r => r.hold)], ['aborted', [holdId]]);
    }
    assert.deepEqual([next.counts.validations, next.counts.holds.length, next.counts.vetWrites], [0, 0, 0]);
  });
}
