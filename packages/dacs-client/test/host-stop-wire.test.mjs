// A host stop seen on the seller request path: nothing is signed or sent, and a stopped attempt is recorded not sent.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// Seller source loads after the kit guard fixture; every other module loads after both.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { storedWorld, PATHS, bodyFor, errorCode } = await import('./helpers/stored-request-fixture.mjs');
const { T0 } = await import('./helpers/wire-client-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
beforeEach(t => t.mock.method(Date, 'now', () => T0));
const { OperationError } = await import('../src/client-errors.mjs');
const { SellerUnavailableError } = await import('../src/dacs/seller-http.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');
const P = PATHS.proposals;
const protocolOf = (s) => s.p.get().state.protocol;
const isStopRefusal = (error) => error instanceof OperationError && error.code === 'writes_stopped' && error.message === 'host stop refused: writes_stopped'
  && !(error instanceof SellerUnavailableError) && error.answerClass === undefined;
const resume = (s) => s.records().resume(protocolOf(s).sellerSuspension.id);

for (const [point, signs] of [['before signing', 0], ['after signing', 1]]) {
  test(`a stop after the request is recorded and ${point} finishes the attempt not sent, and after resume the next call sends once`, async (t) => {
    const s = await storedWorld(t);
    const stopped = { on: true };
    const stopNow = () => stopped.on && s.record(P) !== undefined && s.w.state.signs.length >= signs;
    await assert.rejects(s.client({ stopped: stopNow }).propose(bodyFor(P)), isStopRefusal);
    assert.deepEqual([s.w.state.signs.length, s.fetches.length], [signs, 0]);
    assert.deepEqual([s.record(P).lastClass, s.record(P).attempts, s.record(P).clearAttempts], ['not-sent', 1, 1]);
    stopped.on = false; resume(s);
    await s.client().propose(bodyFor(P));
    assert.equal(s.fetches.length, 1); assert.equal(s.record(P).lastClass, 'result');
  });
}

test('a suspension another call records after signing makes the pre-send check refuse invalid_state with zero bytes, finishes the attempt not sent, and after resume the next call sends once', async (t) => {
  const s = await storedWorld(t);
  const authentication = { ...s.auth, async request(...args) { const signed = await s.auth.request(...args); s.records().suspend('TEST-other-call'); return signed; } };
  await assert.rejects(s.client({ authentication }).propose(bodyFor(P)), errorCode('invalid_state'));
  assert.deepEqual([s.w.state.signs.length, s.fetches.length], [1, 0]);
  assert.deepEqual([s.record(P).lastClass, s.record(P).attempts, s.record(P).clearAttempts], ['not-sent', 1, 1]);
  resume(s);
  await s.client().propose(bodyFor(P));
  assert.equal(s.fetches.length, 1);
});

test('a stop before the first byte whose not-sent write fails rejects with the stop itself, carries the write failure as details.finishWriteError, and leaves the route held', async (t) => {
  const s = await storedWorld(t), stopped = { on: true }, failure = new Error('TEST-finish-write-failed');
  const stopNow = () => stopped.on && s.w.state.signs.length > 0;
  const records = s.records(undefined, undefined, createHostStop(stopNow));
  const requestRecords = { ...records, start(...args) {
    const attempt = records.start(...args);
    return { ...attempt, finish(answerClass, cause) { if (answerClass === 'not-sent') throw failure; return attempt.finish(answerClass, cause); } };
  } };
  await assert.rejects(s.client({ stopped: stopNow, requestRecords }).propose(bodyFor(P)), error => isStopRefusal(error) && error.details?.finishWriteError === failure);
  assert.equal(s.record(P).lastClass, 'unknown'); assert.equal(s.fetches.length, 0);
  stopped.on = false; resume(s);
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('seller_request_readback_required'));
  assert.equal(s.fetches.length, 0);
});

test('a stop seen when a request starts stores no bytes and counts no attempt, and after resume the first call sends once as a new request', async (t) => {
  const s = await storedWorld(t), before = s.p.get(), stopped = { on: true };
  await assert.rejects(s.client({ stopped: () => stopped.on }).propose(bodyFor(P)), isStopRefusal);
  assert.equal(s.record(P), undefined);
  assert.deepEqual(s.p.get().state.protocol.sellerRequests, before.state.protocol.sellerRequests);
  assert.equal(s.p.get().state.protocol.revision, (before.state.protocol.revision ?? 0) + 1, 'the one write is the suspension');
  assert.equal(s.p.get().state.protocol.sellerSuspension.cause, 'writes_stopped');
  assert.equal(s.w.state.signs.length, 0);
  assert.equal(s.fetches.length, 0);
  stopped.on = false; resume(s);
  await s.client().propose(bodyFor(P));
  assert.equal(s.fetches.length, 1); assert.equal(s.record(P).attempts, 1);
});

test('a stop before the resume write keeps the suspension for the same buyer request', async (t) => {
  const s = await storedWorld(t);
  let stopped = true;
  const records = s.records(s.holder, undefined, createHostStop(() => stopped));
  records.suspend('writes_stopped');
  const before = s.p.get(), { id } = before.state.protocol.sellerSuspension;
  assert.throws(() => records.resume(id), isStopRefusal);
  assert.deepEqual(s.p.get(), before);
  stopped = false;
  records.resume(id);
  assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
  assert.equal(s.fetches.length, 0);
});

test('a stopped delegated purchase reaches the stop guard and sends no command', async (t) => {
  t.mock.restoreAll();
  // The control: the same delegated setup, not stopped, reaches the seller's proposal command.
  const control = await delegatedBuyerWorld(t, { paid: true }), flow = await plannedPurchase(control);
  await flow.p.call('agreementSubmit', { agreementSignature: control.walletSign(control.stored(flow.p.id).state.protocol.planned.agreementMessage) });
  assert.equal(control.commandSends(PATHS.proposals).length, 1, 'the control reaches the proposal');
  // The stop turns on inside the seller exchange, after the delegated setup and before the proposal is dispatched.
  const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
  const before = w.commandSends().length;
  w.changeNext(PATHS.state, (answer) => { w.setStopped(true); return answer; });
  const result = await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  const row = result.operation;
  assert.equal(row.status, 'agreement_pending');
  assert.equal(row.state.protocol.sellerSuspension.cause, 'writes_stopped');
  assert.equal(row.state.protocol.attempts.at(-1).reason, 'proposal-publication: host stop refused: writes_stopped');
  assert.deepEqual(w.commandSends().slice(before).filter(({ route }) => [PATHS.proposals, PATHS.commitments, PATHS.payments].includes(route)), [], 'no proposal, commitment or payment command was sent');
});

test('a stop that turns on inside the agreement exchange signs nothing, fetches nothing, records the suspension, and submitAgreement resolves with an indeterminate agreement note', async (t) => {
  t.mock.restoreAll();
  const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
  // The host's state answer turns the stop on inside the exchange: the proposal request is refused before it is sent.
  w.changeNext(PATHS.state, (answer) => { w.setStopped(true); return answer; });
  const result = await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  const row = result.operation;
  assert.equal(row.status, 'agreement_pending');
  const note = row.state.protocol.attempts.at(-1);
  assert.equal(note.step, 'agreement');
  assert.equal(note.outcome, 'indeterminate');
  assert.equal(note.causeCode, undefined);
  assert.equal('dispatched' in note, false);
  assert.equal(note.reason, 'proposal-publication: host stop refused: writes_stopped');
  assert.equal(row.state.protocol.sellerSuspension.cause, 'writes_stopped');
  assert.ok(w.events(p.id).filter((event) => event.type === 'seller_suspended').every((event) => event.data.cause === 'writes_stopped'));
  assert.deepEqual(w.commandSends().filter((sent) => [PATHS.proposals, PATHS.commitments, PATHS.payments].includes(sent.route)), [], 'no proposal, commitment or payment command was sent');
});
