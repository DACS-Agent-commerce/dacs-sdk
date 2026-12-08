// A host stop seen on the seller request path: nothing is signed or sent, and a stopped attempt is recorded not sent.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { storedWorld, PATHS, bodyFor, errorCode } from './helpers/stored-request-fixture.mjs';
import { T0, JOB } from './helpers/wire-client-fixture.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
beforeEach(t => t.mock.method(Date, 'now', () => T0));
const { OperationError } = await import('../src/client-errors.mjs');
const { SellerUnavailableError } = await import('../src/dacs/seller-http.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await import('../src/dacs/listing.mjs');
const { planAgreement, exchangeAgreement } = await import('../src/dacs/purchase-protocol.mjs');
const { acceptingProposalResultGate } = await import('./helpers/accepting-proposal-result-gate.mjs');
const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const P = PATHS.proposals;
const recordOf = (row) => row.state.protocol.sellerRequests?.[P];
const protocolOf = (s) => s.p.get().state.protocol;

// A stop check that answers `false` until the purchase row holds a request record for the proposal route.
const stopsOnceRecorded = (flow, { falseReadsAfterRecord = 0 } = {}) => {
  let reads = 0;
  return () => {
    if (!flow.s || !recordOf(flow.s.p.get())) return false;
    return ++reads > falseReadsAfterRecord;
  };
};
const rememberFlow = (flow) => (s) => { flow.s = s; };
const isStopRefusal = (error) => error instanceof OperationError && error.code === 'writes_stopped' && error.message === 'host stop refused: writes_stopped'
  && !(error instanceof SellerUnavailableError) && error.answerClass === undefined;

function assertRefusedAtTheWire(flow) {
  const { s } = flow;
  assert.equal(s.w.state.signs.length, 0);
  assert.equal(s.fetches.length, 0);
  const record = recordOf(s.p.get());
  assert.equal(record.lastClass, 'not-sent');
  assert.equal(record.attempts, 1);
  assert.equal(record.clearAttempts, 1);
  assert.equal(protocolOf(s).sellerSuspension.cause, 'writes_stopped');
}
// Clears the purchase's suspension, as an explicit resume does, so the next call can be sent.
const resume = (s) => s.records().resume(protocolOf(s).sellerSuspension.id);

test('stopped at request entry: submitAgreement rejects with the OperationError writes_stopped itself, the session signer is called 0 times, nothing is fetched, and the attempt of the proposal route is finished not sent', async (t) => {
  const flow = {};
  await assert.rejects(sellerFlow(t, 'agreement', rememberFlow(flow), {}, { stopped: stopsOnceRecorded(flow) }), isStopRefusal);
  assertRefusedAtTheWire(flow);
});

test('stopped between the authority read of the wire and the signature: submitAgreement rejects with the OperationError writes_stopped itself, the session signer is called 0 times and the attempt is finished not sent', async (t) => {
  const flow = {};
  await assert.rejects(sellerFlow(t, 'agreement', rememberFlow(flow), {}, { stopped: stopsOnceRecorded(flow, { falseReadsAfterRecord: 1 }) }), isStopRefusal);
  assertRefusedAtTheWire(flow);
});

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

test('a stop that turns on inside the agreement exchange signs nothing, fetches nothing, records the suspension, and submitAgreement resolves with an indeterminate agreement note', async (t) => {
  const stop = { on: false };
  const beforeRun = (_s, state) => {
    // The real exchange runs with a real plan and signatures; only the stop turns on first.
    state.exchange = async ({ seller, anchorAdapter, retainTransportIdentity }) => {
      stop.on = true;
      const wallet = createEphemeralWallet(), sellerWallet = createEphemeralWallet();
      const listing = fixtureListing(sellerWallet, { listingId: 'host-stop-exchange', price: '1', now: T0 });
      const unsigned = buildUnsignedIdentityBundle({ address: wallet.address, presentedAt: T0, sessionNonce: 'e'.repeat(64) });
      const buyerBundle = attachIdentityPresentation(unsigned, wallet.signHex(unsigned.message));
      const planned = planAgreement({ jobId: JOB, listing, buyerBundle, generatedAt: T0 });
      const agreementSignature = wallet.signHex(planned.agreementMessage);
      return exchangeAgreement({ plan: planned.plan, draft: planned.draft, buyerClaim: wallet.claim, buyerBundle,
        agreementSignature, seller, anchorAdapter, retainTransportIdentity, proposalResultGate: acceptingProposalResultGate({ plan: planned.plan, agreementSignature }) });
    };
  };
  const { s, result } = await sellerFlow(t, 'agreement', beforeRun, {}, { stopped: () => stop.on });
  assert.equal(s.w.state.signs.length, 0);
  assert.equal(s.fetches.length, 0);
  assert.equal(result.status, 'agreement_pending');
  const note = result.state.protocol.attempts.at(-1);
  assert.equal(note.step, 'agreement');
  assert.equal(note.outcome, 'indeterminate');
  assert.equal(note.causeCode, undefined);
  assert.equal('dispatched' in note, false);
  assert.equal(note.reason, 'proposal-publication: host stop refused: writes_stopped');
  assert.equal(result.state.protocol.sellerSuspension.cause, 'writes_stopped');
  const suspensions = s.p.ops.history(s.p.op.id).filter((event) => event.type === 'seller_suspended');
  assert.ok(suspensions.length > 0);
  assert.ok(suspensions.every((event) => event.data.cause === 'writes_stopped'));
  assert.equal(recordOf(s.p.get()), undefined);
});
