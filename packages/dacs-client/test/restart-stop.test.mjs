import test from 'node:test';
import assert from 'node:assert/strict';
import { world, outstanding } from './helpers/restart-world.mjs';
import { approvalRenewalOf } from '../src/dacs/protocol-purchases.mjs';
import { restartReview } from '../src/dacs/restart-stop.mjs';
import { DIAGNOSTIC_LIMITS, DIAGNOSTIC_OMITTED } from '../src/diagnostic-projection.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { check, stopped, store, open, start, view, seeded } from './helpers/restart-process.mjs';

const warning = ' The seller may still hold the place for a while.';

for (const format of [null, 'separate-start/v1']) {
  test('status keeps guidance before a long history for ' + (format ?? 'legacy'), t => {
    let diagnostic = true;
    const current = open(t, store(t), { diagnostic: () => diagnostic });
    const request = current.seed('sign', format), short = current.status(request);
    assert.equal(short.approvalUrl, null);
    assert.match(short.next, /Purchase actions are held/);
    assert.equal(short.protocol.historical, true);
    const part = 'x'.repeat(900);
    for (let i = 0; i < 32; i++) current.ops.record(request.operationId, 'protocol_step', { a: part, b: part, c: part });
    const long = current.status(request);
    for (const field of ['approvalUrl', 'next', 'protocol']) assert.deepEqual(long[field], short[field], field);
    assert.ok(JSON.stringify(long).length <= DIAGNOSTIC_LIMITS.outputChars);
    assert.ok(JSON.stringify(long.history).includes(DIAGNOSTIC_OMITTED));
    diagnostic = false;
    assert.equal(Object.keys(current.status(request)).at(-1), 'history');
  });
}

function checkPrepared(current, request) {
  const status = current.status(request), portal = current.service.portalEvidence(request.operationId, request.token);
  assert.equal(status.operation.status, 'agreement_pending');
  assert.equal(status.operation.state.protocol.sessionBegin, undefined);
  assert.equal(status.stoppedAfterRestart, undefined);
  assert.ok(status.approvalUrl.endsWith('/' + request.operationId + '#t=' + request.token));
  assert.equal(portal.stoppedAfterRestart, undefined);
  assert.equal(portal.actionable, true);
  assert.deepEqual(portal.protocol, status.protocol);
  return [status.next, portal.next];
}

test('preparation alone keeps the ordinary purchase actions and cancel result', async t => {
  async function run(format) {
    const current = open(t, store(t)), request = current.seed('prepared', format);
    const guidance = checkPrepared(current, request);
    const { operation, ...result } = await current.service.cancel(request);
    assert.deepEqual(result, { cancelled: true });
    assert.equal(operation.status, 'cancelled');
    assert.equal(current.status(request).stoppedAfterRestart, undefined);
    return { guidance, events: current.ops.history(operation.id).map(({ type, data }) => ({ type, data })) };
  }
  assert.deepEqual(await run('separate-start/v1'), await run(null));
});

test('preparation survives process death and one owner cancellation', async t => {
  const path = store(t), first = start(t, path, 'prepared'), { request } = await first.next();
  await first.kill('exit');
  const current = open(t, path);
  checkPrepared(current, request);
  assert.equal((await current.service.protocolRecheck(request)).verification.outcome, 'readback_only');
  await start(t, path, 'kill-close').kill(request);
  const next = open(t, path), status = next.status(request);
  assert.equal(status.operation.status, 'cancelled');
  assert.equal(status.stoppedAfterRestart, undefined);
  assert.equal(status.coordinates, null);
  assert.deepEqual(status.history.map(e => e.type), ['created', 'cancelled']);
  assert.equal(status.history[1].data.stoppedAfterRestart, undefined);
});

test('a saved begin request without its session stays held across process death', async t => {
  const path = store(t), first = start(t, path, 'requested'), { request } = await first.next();
  await first.kill('exit');
  const current = open(t, path);
  view(current, request, 'lookAgain', check);
  const result = await current.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(result.operation.status, 'agreement_pending');
  assert.match(result.message, /Not known yet/);
  const next = open(t, path);
  view(next, request, 'lookAgain', check);
  assert.deepEqual(next.ops.history(request.operationId).map(e => e.type), ['created', 'protocol_seller_session_begin_requested']);
  assert.deepEqual(current.counted, { reads: 0, commitment: 0, sends: 0, signs: 0, handoffs: 0 });

  const race = open(t, store(t)), pending = race.seed('prepared');
  const closing = race.service.cancel(pending);
  race.ops.record(pending.operationId, 'protocol_seller_session_begin_requested', {});
  assert.equal((await closing).cancelled, false);
  view(race, pending, 'lookAgain', check);
});

test('the saved format alone selects restart advice and keeps the existing challenge for other purchases', async t => {
  for (const format of [null, {}, 'another', 'separate-start/v1']) {
    const { request, second } = seeded(t, 'sign', {}, format);
    const result = second.status({ ...request, approvalFormat: 'separate-start/v1' });
    const renewal = approvalRenewalOf(second.protocol, result.operation);
    if (format === 'separate-start/v1') {
      assert.equal(renewal, null);
      view(second, request, 'cancel', check);
      await assert.rejects(second.service.issueApprovalChallenge(request), { message: check });
    } else {
      assert.equal(result.stoppedAfterRestart, undefined);
      assert.match(renewal['seller-session'], /^continue on connection [a-f0-9]{64}$/);
    }
  }
});

test('a live holder blocks a second program and an exited holder permits automatic continuation', async t => {
  const path = store(t), first = start(t, path, 'sign'), { request } = await first.next();
  const second = open(t, path, { detect: true });
  view(second, request, 'lookAgain', check);
  assert.equal((await second.service.cancel(request)).cancelled, false);
  const row = second.status(request).operation;
  assert.equal(row.status, 'agreement_pending');
  assert.throws(() => second.protocol.signRequest(row), { message: check });
  await first.kill('exit');
  assert.equal(second.status(request).stoppedAfterRestart, undefined);
  assert.equal(second.protocol.signRequest(row).agreementMessage, 'fixture');
});

function endSession(current, request, mismatch = false) {
  const row = current.ops.get(request.accountId, request.operationId);
  const { sessionBegin } = row.state.protocol;
  sessionBegin.scope.expiresAt = Date.now() - 1;
  if (!mismatch) sessionBegin.approvalSnapshot.expiresAt = sessionBegin.scope.expiresAt;
  current.ops.transition(row.id, row.status, row.status, { state: row.state, event: 'protocol_step' });
}

test('only explicit owner cancellation can close an unpaid purchase after its session ends', async t => {
  for (const format of [null, 'separate-start/v1']) {
    const options = {}, { second, request } = seeded(t, 'sign', options, format);
    endSession(second, request);
    if (format) {
      view(second, request, 'lookAgain', check);
      assert.equal((await second.service.protocolRecheck(request)).cancelled, false);
      options.holder = 'refused';
      assert.equal((await second.service.cancel(request)).cancelled, false);
      options.holder = 'unproven';
    }
    assert.equal(second.ops.get(request.accountId, request.operationId).status, 'agreement_pending');
    const result = await second.service.cancel(request);
    assert.equal(result.cancelled, true);
    assert.equal(result.operation.status, 'cancelled');
    assert.equal(second.ops.history(request.operationId).filter(e => e.type === 'cancelled').length, 1);
    if (format) view(second, request, 'start', stopped);
  }
  const { second, request } = seeded(t, 'sign');
  endSession(second, request, true);
  assert.equal((await second.service.cancel(request)).cancelled, false);
  endSession(second, request);
  second.ops.record(request.operationId, 'payment_handoff', {});
  assert.equal((await second.service.cancel(request)).cancelled, false);
});

test('an ordinary legacy approval still allows handoff after the non-delegated session deadline', async t => {
  const { second, request } = seeded(t, 'payment', { elapsed: 600001 }, null);
  const handed = await second.service.prepareHandoff(request);
  assert.equal(handed.operation.status, 'payment_handoff');
  assert.equal(handed.expectedNonce, 11);
  assert.deepEqual(handed.payload, second.coordinates.get(request.operationId).payload);
});

test('an unused approval past the session deadline can be explicitly closed across restarts', async t => {
  for (const format of [null, 'separate-start/v1']) {
    const path = store(t), first = start(t, path, 'payment', format);
    const { request } = await first.next(), id = request.operationId;
    await first.kill('exit');
    const late = { elapsed: 600001 }, second = open(t, path, late);
    assert.equal(second.status(request).operation.status, 'approved');
    if (format) await assert.rejects(second.pay(request), { code: 'session_key_expired' });
    // The legacy handoff above spends the approval. Leave this one unused for the close.
    assert.equal(second.coordinates.get(id), null);
    await start(t, path, 'kill-late').kill(request);
    const next = open(t, path, late);
    assert.equal(next.status(request).operation.status, 'cancelled');
    if (format) assert.equal((await next.service.cancel(request)).stoppedAfterRestart, 'start');
    else await assert.rejects(next.service.cancel(request), { code: 'invalid_state' });
    assert.deepEqual(next.ops.history(id).filter(e => ['payment_handoff', 'cancelled'].includes(e.type)).map(e => e.type), ['cancelled']);
    assert.equal(next.coordinates.get(id), null);
    assert.deepEqual(next.counted, { reads: 0, commitment: 0, sends: 0, signs: 0, handoffs: 0 });
  }
});

test('a session ending before approval allows one explicit close across process death', async t => {
  const { second, request, path } = seeded(t, 'write');
  endSession(second, request);
  await start(t, path, 'kill-close').kill(request);
  const next = open(t, path);
  view(next, request, 'start', stopped);
  assert.equal((await next.service.cancel(request)).stoppedAfterRestart, 'start');
  const history = next.ops.history(request.operationId);
  for (const type of ['protocol_restart_read_back', 'cancelled']) assert.equal(history.filter(e => e.type === type).length, 1);
  assert.equal(next.counted.reads, 0);
});

test('payment handoff checks the saved session again inside its transaction', async t => {
  const current = open(t, store(t), { beforePayment() { endSession(current, request); } });
  const request = current.seed('payment');
  await assert.rejects(current.pay(request), { code: 'session_key_expired' });
  assert.equal(current.coordinates.get(request.operationId), null);
  assert.equal(current.ops.history(request.operationId).some(e => e.type === 'payment_handoff'), false);
});

test('a passive restart leaves the original approval window to expire', async t => {
  const options = {}, { second, request } = seeded(t, 'sign', options);
  view(second, request, 'cancel', check);
  options.elapsed = 3600001;
  assert.equal(second.status(request).operation.status, 'expired');
  assert.equal(second.service.portalOperation(request.operationId, request.token).status, 'expired');
  assert.equal(second.status(request).stoppedAfterRestart, undefined);
  assert.ok(!second.ops.history(request.operationId).some(e => e.type === 'cancelled'));
});

for (const step of ['sign', 'write', 'seller', 'payment']) {
  test('two programs exclude signing and handoff after explicit cancellation at ' + step, async t => {
    const path = store(t), first = start(t, path, step), { request } = await first.next();
    const options = {}, second = open(t, path, options);
    const notice = ['seller', 'payment'].includes(step) ? warning : '';
    if (step === 'write' || step === 'seller') {
      options.fail = step === 'write' ? 'agreement' : 'seller';
      view(second, request, 'lookAgain', check);
      const unknown = await second.service.cancel(request);
      assert.equal(unknown.cancelled, false);
      assert.equal(unknown.operation.status, 'agreement_pending');
      assert.equal(unknown.stoppedAfterRestart, 'lookAgain');
      options.fail = null;
    } else view(second, request, 'cancel', check + notice);
    const result = await second.service.cancel(request);
    assert.equal(result.cancelled, true);
    assert.equal(result.stoppedAfterRestart, 'start');
    assert.equal(result.message, stopped + notice);
    assert.equal(second.counted.reads, step === 'write' ? 2 : 0);
    assert.equal(second.counted.commitment, step === 'seller' ? 2 : 0);
    const awake = await first.ask('wake');
    assert.equal(awake.retried, 'invalid_state');
    assert.equal(awake.result, step === 'payment' ? 'invalid_state' : null);
    assert.deepEqual(awake.counted, { signs: 0, sends: 0, handoffs: 0, reads: 0, commitment: 0 });
    assert.deepEqual(await first.done, [0, null]);
    view(second, request, 'start', stopped + notice);
    assert.equal(second.coordinates.get(request.operationId), null);
    assert.equal(second.db.prepare('SELECT count(*) AS n FROM operations').get().n, 1);
  });
}

test('a handoff that wins the race keeps the purchase and its wallet held', async t => {
  const path = store(t), first = start(t, path, 'payment'), { request } = await first.next();
  const second = open(t, path, { relay: true });
  assert.equal((await first.ask('issue')).issued, true);
  const result = await second.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(result.operation.status, 'payment_handoff');
  assert.equal(result.message, 'This payment is still unresolved. The wallet remains held.');
  assert.equal(second.coordinates.unresolvedForSender(result.operation.terms.buyer.wallet, '', ['payment_handoff']).length, 1);
  assert.equal(second.status(request).stoppedAfterRestart, undefined);
  await first.kill('exit');
});

for (const status of ['expired', 'payment_handoff', 'payment_uncertain', 'broadcast_reported', 'settled_verified', 'terms_changed',
  'payment_failed', 'payment_mismatch', 'superseded', 'agreement_rejected', 'expires during cancel']) {
  test('cancel gives both approval formats the same answer and events for ' + status, async t => {
    const payment = ['payment_handoff', 'payment_uncertain'].includes(status);
    async function run(format) {
      const options = {}, current = open(t, store(t), options);
      const request = current.seed(payment ? 'payment' : 'sign', format), id = request.operationId;
      if (payment) assert.equal(await current.pay(request), true);
      if (status === 'expires during cancel') options.elapsed = 3600001;
      else if (status !== 'payment_handoff') current.ops.transition(id, payment ? 'payment_handoff' : 'agreement_pending', status);
      const before = current.ops.history(id).length;
      const answer = await current.service.cancel(request).then(({ operation, ...rest }) => ({ status: operation.status, ...rest }),
        ({ code, message }) => ({ code, message }));
      if (payment || status === 'broadcast_reported') answer.message = answer.message.replace(id, '<purchase>');
      const events = current.ops.history(id).slice(before).map(({ seq, type, data }) => ({ seq, type, data }));
      return { answer, events };
    }
    const original = await run(null);
    const expected = status === 'expires during cancel' ? 'expired' : status;
    if (payment) {
      assert.equal(original.answer.cancelled, false);
      assert.equal(original.answer.status, 'payment_uncertain');
    } else if (status === 'broadcast_reported') assert.deepEqual(original.answer, { code: 'invalid_state',
      message: "Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: <purchase>." });
    else assert.deepEqual(original.answer, { code: 'invalid_state', message: 'purchase is ' + expected + ' and cannot be cancelled' });
    assert.deepEqual(original.events.map(e => e.type), status === 'payment_handoff' ? ['payment_uncertain'] : status === 'expires during cancel' ? ['expired'] : []);
    assert.deepEqual(await run('separate-start/v1'), original);
  });
}

test('a saved handoff with missing coordinates keeps the wallet held', async t => {
  const { second, request } = seeded(t, 'payment');
  second.ops.transition(request.operationId, 'approved', 'payment_handoff');
  const result = await second.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(result.operation.status, 'payment_handoff');
  assert.equal(result.stoppedAfterRestart, undefined);
});

test('expiry and payment uncertainty survive process death with one saved transition', async t => {
  for (const status of ['expired', 'payment_uncertain']) {
    const path = store(t), first = world(path), payment = status === 'payment_uncertain';
    const request = first.seed(payment ? 'payment' : 'sign');
    if (payment) assert.equal(await first.pay(request), true);
    first.close();
    await start(t, path, payment ? 'kill-close' : 'kill-expiry').kill(request);
    const next = open(t, path);
    assert.equal(next.status(request).operation.status, status);
    if (payment) assert.equal((await next.service.cancel(request)).cancelled, false);
    else await assert.rejects(next.service.cancel(request), { code: 'invalid_state', message: /purchase is expired/ });
    const history = next.ops.history(request.operationId);
    assert.equal(history.filter(e => e.type === status).length, 1);
    assert.equal(history.filter(e => e.type === 'payment_handoff').length, Number(payment));
    assert.equal(history.some(e => e.type === 'cancelled'), false);
  }
});

test('unreadable evidence, a new seller request or a historical handoff holds the purchase', async t => {
  const options = {}, { second, request } = seeded(t, 'sign', options);
  for (const fail of ['holder', 'history', 'coordinates']) {
    options.fail = fail;
    view(second, request, 'lookAgain', check);
    assert.equal((await second.service.cancel(request)).cancelled, false);
  }
  options.fail = 'access';
  await assert.rejects(second.service.cancel(request), /access/);
  options.fail = null;
  second.ops.record(request.operationId, 'payment_handoff', {});
  view(second, request, 'lookAgain', check);
  assert.equal((await second.service.cancel(request)).cancelled, false);
  const race = seeded(t, 'write', { duringRead() {
    const { operation } = race.second.status(race.request);
    const state = { protocol: { ...operation.state.protocol, ...outstanding() } };
    race.second.ops.transition(operation.id, operation.status, operation.status, { state });
  } });
  assert.equal((await race.second.service.cancel(race.request)).cancelled, false);
  assert.equal(race.second.status(race.request).operation.status, 'agreement_pending');
});

test('only a closed holder answer can offer a new start after cancellation', async t => {
  const { second, request } = seeded(t, 'sign');
  const { operation } = await second.service.cancel(request);
  const history = second.ops.history(operation.id);
  for (const holder of ['unknown', 'unproven', 'refused', 'own', 'ended', undefined]) {
    const result = restartReview(operation, null, history, { holder: () => holder });
    assert.equal(result.guidance?.stoppedAfterRestart, 'lookAgain');
    assert.ok(!result.cancellable);
  }
});

test('a gap in the saved history prevents cancellation and a fresh start', async t => {
  for (const closed of [false, true]) {
    const { second, request } = seeded(t, 'sign');
    if (closed) await second.service.cancel(request);
    else second.ops.record(request.operationId, 'protocol_step', {});
    second.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND seq = 2').run(request.operationId);
    view(second, request, 'lookAgain', check);
    const result = await second.service.cancel(request);
    assert.equal(result.cancelled, closed);
    assert.equal(result.stoppedAfterRestart, 'lookAgain');
  }
});

test('a pending command needs evidence even with a first unsent request', async t => {
  for (const lastClass of ['not-started', 'not-sent']) {
    const { second, request } = seeded(t, 'seller');
    const { operation } = second.status(request), { protocol } = operation.state;
    Object.values(protocol.sellerRequests)[0].lastClass = lastClass;
    second.ops.transition(operation.id, operation.status, operation.status, { state: { protocol } });
    view(second, request, 'lookAgain', check);
    assert.equal((await second.service.cancel(request)).cancelled, false);
    assert.equal(second.counted.commitment, 0);
  }
});

test('a failed restart read retains the readable purchase records only in account status', async t => {
  const options = {}, { second, request } = seeded(t, 'payment', options);
  const id = request.operationId;
  const known = second.status(request);
  assert.ok(known.approval);
  for (const fail of ['coordinates', 'history', 'holder']) {
    options.fail = fail;
    const result = second.status(request);
    assert.equal(result.stoppedAfterRestart, 'lookAgain');
    assert.equal(result.approvalUrl, null);
    for (const field of ['operation', 'approval', 'coordinates', 'history']) {
      assert.deepEqual(result[field], field === fail ? undefined : known[field], field);
    }
    const portal = second.service.portalEvidence(id, request.token);
    assert.equal(portal.actionable, false);
    assert.ok(!portal.operation && !portal.approval && !portal.coordinates && !portal.history);
  }
});

test('a fresh closed read checks the history and coordinates before offering Start', async t => {
  const options = {}, { request, second } = seeded(t, 'sign', options);
  assert.equal((await second.service.cancel(request)).cancelled, true);
  view(second, request, 'start', stopped);
  for (const fail of ['holder', 'history', 'coordinates']) {
    options.fail = fail;
    view(second, request, 'lookAgain', check);
  }
  options.fail = null;
  second.ops.record(request.operationId, 'payment_nonce_used', { usedNonce: 11 });
  view(second, request, 'lookAgain', check);
});

test('process death before commit, after passive readback and after close preserves one answer', async t => {
  for (const step of ['write', 'seller']) {
    const { path, request, second } = seeded(t, step);
    for (const event of ['protocol_restart_read_back', 'cancelled']) {
      await start(t, path, 'kill-' + event).kill(request);
      assert.equal(second.status(request).operation.status, 'agreement_pending');
      view(second, request, 'lookAgain', check);
    }
    await start(t, path, 'kill-read').kill(request);
    const notice = step === 'seller' ? warning : '';
    view(second, request, 'cancel', check + notice);
    await start(t, path, 'kill-close').kill(request);
    const reopened = open(t, path);
    view(reopened, request, 'start', stopped + notice);
    assert.equal((await reopened.service.cancel(request)).stoppedAfterRestart, 'start');
    const events = reopened.ops.history(request.operationId);
    for (const type of ['protocol_restart_read_back', 'cancelled']) assert.equal(events.filter(e => e.type === type).length, 1);
    assert.equal(reopened.counted.reads + reopened.counted.commitment, 0);
  }
});

test('2000 schedules keep one purchase per Start and exclude payments from closed purchases', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let seed = 937, closed = 0, handed = 0;
  const draw = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % n; };
  const time = { instance: 'first' }, options = {};
  const old = world(db, time);
  let current = world(db, options);
  for (let course = 0; course < 2000; course++) {
    const key = String(course), step = ['sign', 'write', 'seller', 'payment'][draw(4)];
    options.start = time.start = course * 30000000;
    options.elapsed = time.elapsed = 0;
    options.fail = null;
    options.holder = 'unproven';
    const request = old.seed(step, undefined, key), id = request.operationId;
    let issued = false, cancelled = false, requested = false;
    const history = () => old.ops.history(id);
    for (let i = 0; i < 7; i++) {
      const action = draw(8);
      if (action === 0) {
        options.instance = 'restart-' + course + '-' + i;
        current = world(db, options);
        assert.equal(current.seed(step, undefined, key).operationId, id);
      } else if (action === 1) options.elapsed = time.elapsed = time.elapsed + draw(step === 'payment' ? 120000 : 4000000);
      else if (action === 2) options.fail = [null, 'agreement', 'seller', 'holder', null][draw(5)];
      else if (action === 3) options.holder = ['refused', 'unproven', 'ended'][draw(3)];
      else if (action === 4 && !cancelled && !issued && time.elapsed < 3600000) {
        if (step === 'payment') {
          const row = old.ops.get(request.accountId, id);
          old.ops.transition(id, row.status, 'payment_handoff');
          issued = true;
          handed++;
        } else if (!history().some(e => e.type === 'payment_handoff')) {
          old.ops.record(id, 'payment_handoff', {});
          issued = true;
        }
      } else if (action === 5 && !issued && !cancelled && options.holder === 'unproven' && time.elapsed < 3600000) {
        await current.service.protocolRecheck(request);
      } else if (action >= 6) {
        requested = true;
        if (current.status(request).operation.status === 'expired') {
          await assert.rejects(current.service.cancel(request), { code: 'invalid_state', message: /purchase is expired/ });
          assert.equal(old.ops.get(request.accountId, id).status, 'expired');
        } else {
          const outcome = await current.service.cancel(request);
          if (options.holder === 'refused' && !cancelled) assert.equal(outcome.cancelled, false);
        }
      }
      const result = current.status(request), row = old.ops.get(request.accountId, id);
      if (row.status === 'cancelled') {
        assert.ok(requested && !issued, 'closed only on an explicit request without handoff');
        if (!cancelled) closed++;
        cancelled = true;
      }
      if (result.stoppedAfterRestart === 'start') assert.ok(cancelled && !issued);
      if (issued) assert.ok(!['cancel', 'start'].includes(result.stoppedAfterRestart));
      if (cancelled) assert.equal(row.status, 'cancelled');
    }
    for (const type of ['cancelled', 'protocol_restart_read_back']) assert.ok(history().filter(e => e.type === type).length <= 1);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 2000);
  assert.ok(closed > 100 && handed > 50);
});
