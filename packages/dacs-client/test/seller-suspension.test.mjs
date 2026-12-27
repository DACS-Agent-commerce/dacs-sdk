import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Seller source loads after the kit guard fixture; every other module loads after both.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { DACS_SELLER_HTTP_HEADER, DACS_SELLER_RESUME_HEADER } = await import('@kynesyslabs/dacs/wire');
const { storedWorld, PATHS, bodyFor, errorCode, reader, suspension } = await import('./helpers/stored-request-fixture.mjs');
const { setPurchaseAdmission, T0, FIXTURE_RECEIPT_LIMITS } = await import('./helpers/wire-client-fixture.mjs');
const { delegatedStoredWorld } = await import('./helpers/stored-request-flows.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
beforeEach(t => t.mock.method(Date, 'now', () => T0));
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { STAGE_HELP, protocolStageHelp } = await import('../src/dacs/protocol-purchases.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const P = PATHS.proposals;
const stopped = s => s.client({ respond: init => s.reply(init, 503, { error: 'seller_stopped' }) });
const isSuspended = error => error.answerClass === 'suspended';
// Another flow's suspension: a request-only write, so it advances the revision and keeps the progress generation.
let stops = 0;
function stop(s) {
  const row = s.p.get(), protocol = row.state.protocol;
  const sellerSuspension = { id: `TEST-suspension-${++stops}`, cause: 'seller_stopped', path: P, at: new Date(s.w.state.time).toISOString() };
  return s.p.ops.transition(row.id, row.status, row.status, { state: { protocol: { ...protocol, sellerSuspension, revision: (protocol.revision ?? 0) + 1 } }, event: 'test_suspension', data: {} });
}

test('a signed seller_stopped answering a dispatched payment leaves the outcome unknown, never failed, records the suspension and suspends automatic retries (K8-G11)', async t => {
  const s = await storedWorld(t, { status: 'settled_verified', stage: 'payment-observed' });
  await assert.rejects(stopped(s).request(PATHS.payments, bodyFor(PATHS.payments)), isSuspended);
  assert.equal(s.p.get().status, 'settled_verified');
  assert.equal(s.p.get().state.protocol.stage, 'payment-observed');
  assert.deepEqual({ ...suspension(s), id: 'TEST-id' }, { id: 'TEST-id', cause: 'seller_stopped', path: PATHS.payments, at: new Date(s.w.state.time).toISOString() });
  assert.ok(suspension(s).id);
  assert.equal(s.record(PATHS.payments).lastClass, 'suspended');
  assert.equal(s.record(PATHS.payments).attempts, 1);
  assert.equal(s.record(PATHS.payments).clearAttempts, 0);
  assert.equal(s.fetches.length, 1);
});

test('only a verified seller_stopped answer whose own cause is explicit_resume_required records a withheld CREATE; another cause, the message text or an unsigned answer does not', async t => {
  const answers = [
    [{ error: 'seller_stopped', cause: 'explicit_resume_required' }, 'explicit_resume_required'],
    [{ error: 'seller_stopped', cause: 'TEST-other-cause' }, 'seller_stopped'],
    [{ error: 'seller_stopped', message: 'explicit_resume_required' }, 'seller_stopped'],
  ];
  for (const [answer, cause] of answers) {
    const s = await storedWorld(t, { status: 'settled_verified', stage: 'payment-observed' });
    await assert.rejects(s.client({ respond: init => s.reply(init, 503, answer) }).request(PATHS.payments, bodyFor(PATHS.payments)), isSuspended);
    assert.equal(suspension(s).cause, cause, JSON.stringify(answer));
  }
  const s = await storedWorld(t, { status: 'settled_verified', stage: 'payment-observed' });
  const unsigned = () => new Response(JSON.stringify({ error: 'seller_stopped', cause: 'explicit_resume_required' }), { status: 503, headers: { 'content-type': 'application/json' } });
  await assert.rejects(s.client({ respond: unsigned }).request(PATHS.payments, bodyFor(PATHS.payments)), error => error.answerClass === 'unknown' && error.causeCode === 'response-auth');
  assert.equal(suspension(s), undefined, 'an unsigned answer records no suspension');
});

const commitmentNotice = { error: 'seller_stopped',
  message: "explicit_resume_required: this request's CREATE was withheld before any possible transmission; send"
    + " an explicit resume once this attempt's lease has ended (an earlier one is answered seller_effect_pending and its proof is not used) (cause: explicit_resume_required)" };

test('only the complete signed direct commitment notice identifies a withheld CREATE', async t => {
  for (const path of [PATHS.commitments, PATHS.commitmentSignature]) {
    for (const answer of [
      { error: 'seller_stopped', cause: 'explicit_resume_required' },
      { ...commitmentNotice, cause: 'explicit_resume_required' },
      { ...commitmentNotice, message: commitmentNotice.message + ' ' },
      { error: 'seller_stopped', message: 'explicit_resume_refused: agreement_deadline_passed: the commitment is closed to transmission (cause: agreement_deadline_passed)' },
    ]) {
      const s = await storedWorld(t);
      await assert.rejects(s.client({ respond: init => s.reply(init, 503, answer) }).request(path, bodyFor(path)), isSuspended);
      assert.deepEqual([suspension(s).cause, suspension(s).path], ['seller_stopped', path]);
    }
  }
});

test('either commitment notice keeps the original request and names the ordinary commitment route for resume', async t => {
  for (const path of [PATHS.commitments, PATHS.commitmentSignature]) {
    const s = await storedWorld(t);
    await assert.rejects(s.client({ respond: init => s.reply(init, 503, commitmentNotice) }).request(path, bodyFor(path)), isSuspended);
    s.restart();
    assert.deepEqual([s.record(path).lastClass, suspension(s).cause, suspension(s).path],
      ['suspended', 'explicit_resume_required', PATHS.commitments]);
    if (path === PATHS.commitmentSignature) assert.equal(s.record(PATHS.commitments), undefined);
    assert.equal(s.fetches.length, 1);
  }
});

test('a paid payment-stage purchase stopped by KILL with no withheld CREATE resumes by a named bare seller_stopped request without a hint or proof after KILL lifts', async t => {
  const s = await storedWorld(t, { paid: true, status: 'settled_verified', stage: 'payment-observed' });
  // The seller under KILL answers a signed bare seller_stopped: no withheld CREATE and no narrower cause.
  await assert.rejects(stopped(s).request(PATHS.payments, bodyFor(PATHS.payments)), isSuspended);
  const held = suspension(s);
  assert.deepEqual([held.cause, held.path], ['seller_stopped', PATHS.payments]);
  s.restart();
  const { service, request } = reader(s);
  await service.protocolRecheck(request);
  assert.equal(suspension(s), undefined, 'the named resume clears the bare suspension');
  // KILL has lifted: the seller answers, and the stored request is sent once as an ordinary attempt.
  await s.client({ readbackReplay: true }).request(PATHS.payments, bodyFor(PATHS.payments));
  const paths = s.fetches.map(init => JSON.parse(Buffer.from(init.headers[DACS_SELLER_HTTP_HEADER], 'base64url')).payload.path);
  assert.deepEqual(paths, [PATHS.payments, PATHS.payments], 'no Agreement state (hint) read, and one ordinary attempt after the stop');
  assert.equal(DACS_SELLER_RESUME_HEADER in s.fetches[1].headers, false, 'no resume proof header');
  assert.equal(s.fetches[1].body, s.fetches[0].body, 'the stored request bytes');
  assert.equal(s.p.get().state.protocol.stage, 'payment-observed', 'the paid purchase is unchanged by the stop');
});

test('the suspension survives restart, readback works, and only the explicit resume followed by a readback replay sends again, with fresh admission', async t => {
  const s = await storedWorld(t, { paid: true });
  await assert.rejects(stopped(s).propose(bodyFor(P)), isSuspended);
  const held = suspension(s), record = s.record(P); s.restart();
  const { service, request } = reader(s);
  assert.equal((await service.verifyDeal(request)).operation.id, s.p.op.id);
  await s.p.service.recheck(s.p.get());
  assert.deepEqual(suspension(s), held); assert.equal(s.fetches.length, 1);
  s.w.state.failure = new Error('TEST-authority-refused');
  await assert.rejects(service.protocolRecheck(request), errorCode('profile_not_admitted'));
  assert.deepEqual(suspension(s), held);
  s.w.state.failure = null;
  await service.protocolRecheck(request);
  assert.equal(suspension(s), undefined); assert.deepEqual(s.record(P), record);
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('seller_request_readback_required'));
  await s.client({ readbackReplay: true }).propose(bodyFor(P));
  assert.equal(s.fetches.length, 2); assert.equal(s.fetches[1].body, s.fetches[0].body);
});

test('a re-hold observed with queued work suspends it, and re-admission alone resumes nothing', async t => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  setPurchaseAdmission('held');
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('profile_not_admitted'));
  assert.equal(suspension(s).cause, 'profile_not_admitted');
  const held = suspension(s); setPurchaseAdmission('testnet-tp1'); s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('invalid_state'));
  assert.deepEqual(suspension(s), held); assert.equal(s.fetches.length, 1);
});

test('an older resumption request racing a newer suspension loses its compare-and-set and leaves the newer suspension recorded', async t => {
  const s = await storedWorld(t, { paid: true }); stop(s);
  const older = s.p.get(), id = suspension(s).id;
  const { service, request } = reader(s);
  let newer;
  s.w.state.gate = async () => { s.w.state.gate = null; stop(s); newer = suspension(s); };
  await service.protocolRecheck(request);
  assert.notEqual(newer.id, id); assert.deepEqual(suspension(s), newer);
  await s.p.service.recheck(older, null, { resumeSuspensionId: id });
  assert.deepEqual(suspension(s), newer); assert.equal(s.fetches.length, 0);
});

test('verifyDeal on a durably suspended purchase returns its readback, with continueProtocol and seller, signer and broadcast counters at 0', async t => {
  const s = await storedWorld(t, { paid: true }); stop(s);
  let continuations = 0;
  const protocol = { ...s.p.service, recheck() { continuations++; throw Error('TEST-unexpected-continuation'); } };
  const { service, request, counters } = reader(s, protocol);
  const before = s.p.get();
  assert.equal((await service.verifyDeal(request)).operation.id, before.id);
  assert.equal(continuations, 0); assert.equal(s.fetches.length, 0); assert.equal(s.w.state.signs.length, 0);
  assert.equal(counters.broadcasts, 0);
  assert.deepEqual(s.p.get(), before); assert.equal(s.p.journalReads(), 0);
  assert.match(protocolStageHelp(s.p.get()), /suspend/i); assert.match(STAGE_HELP.suspended, /protocolRecheck/);
});

test('every save path keeps the suspension record and the stored request records', async t => {
  t.mock.restoreAll();
  // The seller's state answer turns the stop on inside the exchange: the suspension and the request records are saved together.
  const w = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(w);
  w.changeNext(PATHS.state, (answer) => { w.setStopped(true); return answer; });
  await p.call('agreementSubmit', { agreementSignature: w.walletSign(w.stored(p.id).state.protocol.planned.agreementMessage) });
  const held = w.stored(p.id).state.protocol.sellerSuspension, requests = w.stored(p.id).state.protocol.sellerRequests;
  assert.equal(held.cause, 'writes_stopped');
  assert.ok(Object.keys(requests).length);
  // Another save path keeps both: a final delivered purchase missing a pointer holds that pointer.
  w.seedProtocol(p.id, { stage: 'delivered', delivery: { status: 'delivered' } });
  w.writeStore("UPDATE operations SET status = 'settled_verified' WHERE id = ?", p.id);
  await w.internalProtocol.holdChainReadback(w.stored(p.id), 'TEST-key-retired');
  assert.ok(w.stored(p.id).state.protocol.chainReadbackHeld);
  assert.deepEqual(w.stored(p.id).state.protocol.sellerSuspension, held);
  assert.deepEqual(w.stored(p.id).state.protocol.sellerRequests, requests);

  // A completed purchase keeps every request record after another path records a suspension and a later save runs.
  const full = await delegatedBuyerWorld(t, { paid: true }), flow = await plannedPurchase(full);
  await flow.p.call('agreementSubmit', { agreementSignature: full.walletSign(full.stored(flow.p.id).state.protocol.planned.agreementMessage) });
  const records = full.stored(flow.p.id).state.protocol.sellerRequests;
  full.seedProtocol(flow.p.id, { sellerSuspension: { id: 'TEST-suspension', cause: 'seller_stopped', path: PATHS.proposals, at: T0 } });
  const seeded = full.stored(flow.p.id).state.protocol.sellerSuspension;
  full.seedProtocol(flow.p.id, { stage: 'delivered', delivery: { status: 'delivered' } });
  full.writeStore("UPDATE operations SET status = 'settled_verified' WHERE id = ?", flow.p.id);
  await full.internalProtocol.holdChainReadback(full.stored(flow.p.id), 'TEST-retired');
  assert.deepEqual(full.stored(flow.p.id).state.protocol.sellerSuspension, seeded);
  assert.deepEqual(full.stored(flow.p.id).state.protocol.sellerRequests, records);
});

test('no retry is sent until the suspension write is durable, and a failed write stops retries with its cause', async t => {
  for (const fail of [false, true]) {
    const s = await storedWorld(t); const failure = new Error('TEST-store-write-failed');
    const { transaction } = createSqlitePurchaseStore(); let observed = false;
    const records = s.records(s.holder, (db, work) => transaction(db, () => {
      const result = work();
      if (suspension(s)) { observed = true; assert.equal(s.fetches.length, 1); if (fail) throw failure; }
      return result;
    }));
    await assert.rejects(s.client({ requestRecords: records, respond: init => s.reply(init, 503, { error: 'seller_stopped' }) }).propose(bodyFor(P)), error => isSuspended(error) && (!fail || error.cause === failure));
    assert.equal(observed, true); assert.equal(Boolean(suspension(s)), !fail);
    assert.equal(s.fetches.length, 1);
  }
});

test('a suspension write racing a save of the same stage reloads and records', async t => {
  const s = await storedWorld(t); const { transaction } = createSqlitePurchaseStore(); let raced = false;
  const records = s.records(s.holder, (db, work) => {
    if (s.fetches.length && !raced) { raced = true; s.patch({ sameStageSave: 'TEST-retained' }); }
    return transaction(db, work);
  });
  await assert.rejects(s.client({ requestRecords: records, respond: init => s.reply(init, 503, { error: 'seller_stopped' }) }).propose(bodyFor(P)), isSuspended);
  assert.equal(s.p.get().state.protocol.sameStageSave, 'TEST-retained'); assert.ok(suspension(s));
  assert.equal(s.record(P).lastClass, 'suspended'); assert.equal(s.fetches.length, 1);
});

test('a signed seller_stopped is recorded on the latest row when another flow moved the stage during the request', async t => {
  const s = await storedWorld(t);
  const respond = init => { s.patch({ stage: 'agreement-anchored' }); return s.reply(init, 503, { error: 'seller_stopped' }); };
  await assert.rejects(s.client({ respond }).propose(bodyFor(P)), error => isSuspended(error) && error.cause === undefined);
  assert.equal(s.p.get().state.protocol.stage, 'agreement-anchored');
  assert.deepEqual({ ...suspension(s), id: 'TEST-id' }, { id: 'TEST-id', cause: 'seller_stopped', path: P, at: new Date(s.w.state.time).toISOString() });
  assert.equal(s.record(P).lastClass, 'suspended'); assert.equal(s.record(P).attempts, 1); assert.equal(s.fetches.length, 1);
});

test('a signed seller_stopped for an attempt that a newer attempt on the route has replaced records no suspension and leaves the newer record alone', async t => {
  for (const newerClass of ['result', 'unknown']) {
    const s = await storedWorld(t); let newer;
    const respond = init => {
      const row = s.p.get().state.protocol, older = row.sellerRequests[P];
      newer = { ...older, attemptId: `TEST-newer-${newerClass}`, attempts: older.attempts + 1, lastClass: newerClass };
      s.patch({ stage: 'payment-evidenced', sellerRequests: { ...row.sellerRequests, [P]: newer } });
      return s.reply(init, 503, { error: 'seller_stopped' });
    };
    await assert.rejects(s.client({ respond }).propose(bodyFor(P)), error => isSuspended(error) && error.cause === undefined);
    assert.equal(suspension(s), undefined);
    assert.deepEqual(s.record(P), newer);
    assert.equal(s.p.get().state.protocol.stage, 'payment-evidenced'); assert.equal(s.fetches.length, 1);
  }
});

test('a signed seller_stopped for a purchase that ended during the request records nothing and still suspends the call', async t => {
  const s = await storedWorld(t);
  const respond = init => { s.patch({}, 'cancelled'); return s.reply(init, 503, { error: 'seller_stopped' }); };
  await assert.rejects(s.client({ respond }).propose(bodyFor(P)), error => isSuspended(error) && error.cause === undefined);
  assert.equal(s.p.get().status, 'cancelled'); assert.equal(suspension(s), undefined); assert.equal(s.fetches.length, 1);
});

test('a re-hold seen from an older snapshot is recorded on the latest row, with or without queued work, and keeps its stage', async t => {
  for (const queued of [true, false]) {
    const s = await storedWorld(t), older = s.p.get();
    s.patch({ stage: 'agreement-anchored', ...(queued ? { signatures: { agreement: 'TEST-queued-contribution' } } : {}) });
    s.records({ get: () => older, set() {} }).suspend('profile_not_admitted');
    const protocol = s.p.get().state.protocol;
    assert.equal(protocol.stage, 'agreement-anchored', `${queued}`);
    assert.equal(protocol.sellerSuspension?.cause, 'profile_not_admitted', `${queued}`);
    assert.equal(protocol.signatures?.agreement, queued ? 'TEST-queued-contribution' : undefined, `${queued}`);
  }
});

test('a cut between clearing the suspension and the resumed send sends nothing until the next readback replay; a re-hold in the gap records a new suspension', async t => {
  const s = await storedWorld(t); await assert.rejects(stopped(s).propose(bodyFor(P)), isSuspended);
  const id = suspension(s).id; s.records().resume(id); s.restart();
  assert.equal(suspension(s), undefined); assert.equal(s.fetches.length, 1);
  setPurchaseAdmission('held');
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('profile_not_admitted'));
  const held = suspension(s); assert.ok(held); assert.notEqual(held.id, id);
  setPurchaseAdmission('testnet-tp1'); s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('invalid_state'));
  assert.equal(s.fetches.length, 1); assert.deepEqual(suspension(s), held);
  await s.p.service.recheck(s.p.get(), null, { resumeSuspensionId: held.id });
  await s.client({ readbackReplay: true }).propose(bodyFor(P)); assert.equal(s.fetches.length, 2);
  assert.equal(s.fetches[1].body, s.fetches[0].body);
});

test('a re-hold during verifyDeal admission records queued work and re-admission leaves it suspended', async t => {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
  const { OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
  const w = await compositionWorld(t);
  const p = w.seed({ status: 'agreement_pending', key: 'TEST-queued-rehold', protocolTerms: { profile: OFFLINE_AGREEMENT_PROFILE },
    state: { protocol: { stage: 'agreement-signing', signatures: { agreement: 'TEST-queued-contribution' } } } });
  const request = { accountId: ACCOUNT_ID, operationId: p.operation.id, token: p.token };
  w.authority.state.gate = async () => { setPurchaseAdmission('held'); };
  await w.service.verifyDeal(request);
  const held = w.ops.get(ACCOUNT_ID, p.operation.id).state.protocol.sellerSuspension;
  assert.equal(held.cause, 'profile_not_admitted');
  setPurchaseAdmission('testnet-tp1'); w.authority.state.gate = null;
  await w.service.verifyDeal(request);
  assert.deepEqual(w.ops.get(ACCOUNT_ID, p.operation.id).state.protocol.sellerSuspension, held);
  assert.equal(w.counters.sellerLookups, 0); assert.equal(w.native.calls.length, 0); assert.equal(w.chain.broadcasts, 0);
});

test('resumption validates retained buyer access before clearing the suspension', async t => {
  const s = await storedWorld(t, { paid: true }); stop(s); const held = suspension(s);
  const { createProtocolPurchases } = await import('../src/index.mjs');
  const failure = Object.assign(new Error('TEST-buyer-access-closed'), { code: 'buyer_access_closed', details: { buyerAccessMissing: true } });
  const protocol = createProtocolPurchases({ db: s.p.db, ops: s.p.ops, coordinates: {}, dacsProtocol: s.p.config, admission: s.w.admission,
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n },
    store: createSqlitePurchaseStore(), now: () => s.w.state.time, buyerAccess: { assertWallet() { throw failure; } }, ...FIXTURE_RECEIPT_LIMITS, ...s.p.factory });
  await assert.rejects(protocol.recheck(s.p.get(), null, { resumeSuspensionId: held.id }), error => error === failure);
  assert.deepEqual(suspension(s), held);
});

// Host stop: the purchase service and the protocol it drives are built with one stop check.
const hostStopRefusal = code => error => error.code === code && error.message === `host stop refused: ${code}`;
const queueWork = s => s.patch({ signatures: { agreement: 'TEST-queued-contribution' } });
const events = (s, type) => s.p.ops.history(s.p.op.id).filter(event => event.type === type);

// `publicService` builds the service through the public factory, whose admission wrapper reads the stop before each action.
// `chain` adds the reads of a chain double, and `coordinates` is the service's store of payment pointers (default: none is saved).
async function stoppedReader(s, stopped, { publicService = false, chain = {}, coordinates = { get: () => null } } = {}) {
  const { createProtocolPurchases, createPurchaseService: createPublicService } = await import('../src/index.mjs');
  const createService = publicService ? options => createPublicService({ ...options, admission: s.w.admission }) : createPurchaseService;
  // The seller is reached only at the retained Listing's endpoint, through its discovery read: counted apart from seller POSTs.
  const counters = { get discoveryReads() { return s.p.discovery.reads.length; } };
  const feeCeilingOs = '50000000000', getTransactionFees = async () => 1n;
  const protocol = createProtocolPurchases({ db: s.p.db, ops: s.p.ops, coordinates: { unresolvedForSender: () => [] }, dacsProtocol: s.p.config, admission: s.w.admission,
    store: createSqlitePurchaseStore(), now: () => s.w.state.time, buyerAccess: { assertWallet() {} }, stopped, feeCeilingOs, chain: { getTransactionFees }, ...FIXTURE_RECEIPT_LIMITS, ...s.p.factory });
  s.p.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(s.p.op.id);
  const service = createService({ db: s.p.db, ops: s.p.ops, coordinates, protocol, chain: { ...chain, getTransactionFees, broadcastTransaction() { counters.broadcasts = (counters.broadcasts ?? 0) + 1; } },
    config: {}, store: createSqlitePurchaseStore(), now: () => s.w.state.time, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, stopped, feeCeilingOs });
  const request = { accountId: s.p.op.accountId, operationId: s.p.op.id, token: s.p.ops.handoffTokenFor(s.p.op.id) };
  return { service, request, counters, protocol };
}

test('a host stop observed with queued work suspends it with cause writes_stopped, and lifting the stop alone resumes nothing', async t => {
  const s = await storedWorld(t); let stopped = false;
  await assert.rejects(s.client({ stopped: () => stopped, respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  stopped = true;
  await assert.rejects(s.client({ stopped: () => stopped }).propose(bodyFor(P)), hostStopRefusal('writes_stopped'));
  assert.equal(suspension(s).cause, 'writes_stopped');
  const held = suspension(s); stopped = false; s.restart();
  await assert.rejects(s.client({ stopped: () => stopped }).propose(bodyFor(P)), errorCode('invalid_state'));
  assert.deepEqual(suspension(s), held); assert.equal(s.fetches.length, 1);
});

test('a host stop seen when a request starts on a purchase with no queued work records the suspension and stores no bytes, and a stop no check observed records none', async t => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ stopped: () => true }).propose(bodyFor(P)), hostStopRefusal('writes_stopped'));
  assert.equal(suspension(s).cause, 'writes_stopped'); assert.equal(s.record(P), undefined); assert.equal(s.fetches.length, 0);
  const unobserved = await storedWorld(t);
  let stopped = true; stopped = false;
  await unobserved.client({ stopped: () => stopped }).propose(bodyFor(P));
  assert.equal(suspension(unobserved), undefined); assert.equal(unobserved.fetches.length, 1);
});

test('restart under a host stop with the client admitted: verifyDeal returns its readback with seller, session-signer and fetch counters at 0 and suspends queued work', async t => {
  const s = await storedWorld(t, { paid: true }); queueWork(s); s.restart();
  const { service, request, counters } = await stoppedReader(s, () => true);
  const result = await service.verifyDeal(request);
  assert.equal(result.operation.id, s.p.op.id);
  assert.equal(counters.discoveryReads, 0); assert.equal(s.w.state.signs.length, 0); assert.equal(s.fetches.length, 0);
  assert.equal(suspension(s).cause, 'writes_stopped'); assert.deepEqual(result.operation.state.protocol.sellerSuspension, suspension(s));
});

test('after the stop is lifted only protocolRecheck naming the suspension continues, once; the same request while still stopped is refused writes_stopped and keeps the suspension', async t => {
  const s = await storedWorld(t, { paid: true }); const stop = { now: false };
  await assert.rejects(s.client({ stopped: () => stop.now, respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  stop.now = true;
  await assert.rejects(s.client({ stopped: () => stop.now }).propose(bodyFor(P)), hostStopRefusal('writes_stopped'));
  const held = suspension(s), record = s.record(P); s.restart();
  const { service, request } = await stoppedReader(s, () => stop.now), named = { ...request, resumeSuspensionId: held.id };
  await assert.rejects(service.protocolRecheck(named), hostStopRefusal('writes_stopped'));
  assert.deepEqual(suspension(s), held);
  stop.now = false;
  await service.verifyDeal(request);
  assert.deepEqual(suspension(s), held); assert.equal(events(s, 'seller_resumed').length, 0);
  await service.protocolRecheck(named);
  assert.equal(suspension(s), undefined); assert.equal(events(s, 'seller_resumed').length, 1);
  assert.deepEqual(s.record(P), record); assert.equal(s.fetches.length, 1);
});

test('a stop check that throws or returns a non-boolean suspends queued work with cause stop_check_failed or stop_check_invalid', async t => {
  for (const [stopped, cause] of [[() => { throw new Error('TEST-stop-check-failure'); }, 'stop_check_failed'], [() => 'yes', 'stop_check_invalid']]) {
    const s = await storedWorld(t, { paid: true }); queueWork(s);
    const { service, request } = await stoppedReader(s, stopped);
    await service.verifyDeal(request);
    assert.equal(suspension(s).cause, cause);
  }
});

test('a stop check that throws mid-request while its suspension write fails keeps the stop error as cause and the write failure as details.suspensionWriteError', async t => {
  const s = await storedWorld(t); const stopError = new Error('TEST-stop-check-failure'), failure = new Error('TEST-store-write-failed');
  let stopping = false;
  const { transaction } = createSqlitePurchaseStore(), stopped = () => { if (stopping) throw stopError; return false; };
  const records = s.records(s.holder, (db, work) => transaction(db, () => { const result = work(); if (suspension(s)) throw failure; return result; }), createHostStop(stopped));
  await assert.rejects(s.client({ requestRecords: records, stopped, respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), e => e.answerClass === 'unknown');
  stopping = true;
  await assert.rejects(s.client({ requestRecords: records, stopped }).propose(bodyFor(P)),
    error => hostStopRefusal('stop_check_failed')(error) && error.cause === stopError && error.details?.suspensionWriteError === failure);
  assert.equal(suspension(s), undefined);
});

// A real wallet journal behind one object, so a purchase built with it keeps it when `reopen` opens the file again.
function reopenableJournal(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ended-payment-')), path = join(directory, 'wallet.sqlite');
  let opened = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { opened.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get: key => opened.get(key), put: (key, value) => opened.put(key, value), entries: () => opened.entries(),
    withWalletLock: (key, work) => opened.withWalletLock(key, work),
    reopen() { opened.close(); opened = openDurableWalletJournal({ path, mode: 'open' }); } };
}

// A purchase whose payment command was sent and whose answer was lost. `chain.landed` puts the reported payment on the chain double.
async function lostPayment(t) {
  const domain = { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: 'c'.repeat(64) };
  const journal = reopenableJournal(t), body = bodyFor(PATHS.payments), host = { stopped: false };
  const s = await storedWorld(t, { paid: true, status: 'broadcast_reported', stage: 'payment-observed', walletJournal: journal,
    configureTerms: terms => Object.assign(terms, { network: domain.network, domain }) });
  const { buyer, seller, price } = s.p.get().terms;
  const chain = { landed: false, reads: 0, network: domain.network, pinnedIdentity: domain.chainIdentity, evidenceMode: domain.mode, observer: 'TEST-chain',
    networkIdentity: async () => ({ mode: domain.mode, identity: domain.chainIdentity }), getTransaction: async () => null,
    async observePurchaseTransfer(txHash) {
      chain.reads++;
      return chain.landed ? { status: 'included', txHash, payer: buyer.wallet, payee: seller.payee, amountOs: price.amountOs, blockNumber: 9, includedAt: T0 } : { status: 'not-found' };
    } };
  const coordinates = () => createCoordinateStore({ db: s.p.db, now: () => s.w.state.time });
  coordinates().save({ operationId: s.p.op.id, kind: 'transfer', network: domain.network, from: buyer.wallet, nonceFence: 6, expectedNonce: 7, target: seller.payee, amountOs: price.amountOs, payload: {} });
  coordinates().reportHash(s.p.op.id, body.txHash);
  await journal.put('sr2/adapter/TEST-plan', { planId: 'TEST-plan', stage: 'handoff-issued' });
  Object.assign(s.p.config.walletAgreement, { bridgeFor: () => assert.fail('an ended purchase asked for a wallet'),
    readAgreementDelivery: ({ operationId }) => ({ operationId, complete: true, delivery: null }) });
  const request = (path, options) => s.client({ stopped: () => host.stopped, ...options }).request(path, bodyFor(path));
  await assert.rejects(request(PATHS.payments, { respond: () => { throw new TypeError('TEST-answer-lost'); } }), error => error.answerClass === 'unknown');
  assert.equal(s.record(PATHS.payments).lastClass, 'unknown');
  const end = status => {
    // The purchase that replaced this one settled with another transaction, as its verification saves it.
    if (status === 'superseded') coordinates().recordObservation(s.p.op.id, { txHash: 'e'.repeat(64), supersededBy: 'TEST-replacing-purchase', nativeLaneResolved: true }, false, body.txHash);
    s.holder.set(s.patch({}, status));
  };
  return { s, journal, chain, coordinates, host, request, end };
}

test('a stop after a payment was replaced or reported failed is saved, and a payment that lands after a restart is not paid again and frees no wallet', async t => {
  for (const status of ['superseded', 'payment_failed']) {
    // The stop is seen when the payment command is repeated, or on a read while the lost answer is queued.
    for (const seenOn of [PATHS.payments, PATHS.state]) {
      const { s, journal, chain, coordinates, host, request, end } = await lostPayment(t), label = `${status}, seen on ${seenOn}`;
      end(status);
      host.stopped = true;
      await assert.rejects(request(seenOn), hostStopRefusal('writes_stopped'), label);
      const held = suspension(s);
      assert.deepEqual([held?.cause, held?.path], ['writes_stopped', seenOn], label);
      const help = protocolStageHelp(s.p.get());
      assert.doesNotMatch(help, /To resume|protocolRecheck/);
      assert.match(help, /outcome stays unknown/);
      assert.match(help, /Do not pay again/);

      s.restart(); journal.reopen();
      assert.deepEqual(suspension(s), held, label);
      host.stopped = false; chain.landed = true;
      const before = { row: s.p.get(), entries: await journal.entries(), signs: s.w.state.signs.length };
      assert.equal(before.entries.length, 1);
      const { service, request: call, counters } = await stoppedReader(s, () => host.stopped, { chain, coordinates: coordinates() });
      assert.equal((await service.verifyDeal(call)).verification.outcome, status, label);
      // A replaced purchase answers from its saved evidence; one reported failed reads the chain again.
      assert.equal(chain.reads, status === 'payment_failed' ? 1 : 0, label);
      await service.protocolRecheck(call);
      await service.protocolRecheck({ ...call, resumeSuspensionId: held.id });
      await assert.rejects(request(PATHS.payments), errorCode('invalid_state'), label);
      const release = () => service.retireUnsentAgreementPlan({ accountId: call.accountId, operationId: call.operationId });
      await assert.rejects(release(), error => error.code === 'invalid_state' && error.details.status === status, label);
      assert.deepEqual(s.p.get(), before.row, label);

      s.records().resume(held.id); s.holder.set(s.p.get());
      assert.equal(suspension(s), undefined, label);
      await assert.rejects(request(PATHS.payments), errorCode('invalid_state'), label);
      await assert.rejects(release(), errorCode('invalid_state'), label);
      assert.deepEqual([s.fetches.length, s.w.state.signs.length, counters.broadcasts], [1, before.signs, undefined], label);
      assert.deepEqual(await journal.entries(), before.entries, label);
    }
  }
  const { s, host, request, end } = await lostPayment(t);
  host.stopped = true;
  for (const status of ['cancelled', 'expired', 'terms_changed', 'agreement_rejected', 'payment_mismatch']) {
    end(status);
    await assert.rejects(request(PATHS.payments), hostStopRefusal('writes_stopped'), status);
    assert.equal(suspension(s), undefined, status);
  }
});

test('a stop refusal from the effect boundary of the wallet that reaches the continuation suspends queued work and is rethrown unchanged', async t => {
  for (const code of ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    const s = await storedWorld(t, { paid: true }); queueWork(s);
    const failure = new OperationError(code, `effect refused: ${code}`);
    const { service, request } = reader(s, { ...s.p.service, recheck() { throw failure; } });
    await assert.rejects(service.verifyDeal(request), error => error === failure);
    assert.equal(suspension(s).cause, code);
  }
});

test('a stopped public protocolRecheck or agreementSubmit given {operationId, token} records the suspension before it refuses, with or without queued work, and lifting the stop alone starts none of it', async t => {
  for (const [method, queued] of [['protocolRecheck', true], ['agreementSubmit', true], ['protocolRecheck', false], ['agreementSubmit', false]]) {
    const s = await storedWorld(t, { paid: true }); if (queued) queueWork(s);
    // The queued agreement submit takes this lane first; without the suspension, verifyDeal would continue into it.
    const journal = s.p.config.walletAgreement.journal, lock = journal.withWalletLock, agreementLanes = [];
    journal.withWalletLock = (key, work) => { if (key.startsWith('plugin/agreement/')) agreementLanes.push(key); return lock(key, work); };
    const stop = { now: true }, { service, request } = await stoppedReader(s, () => stop.now, { publicService: true });
    const portal = { operationId: request.operationId, token: request.token };
    await assert.rejects(service[method](portal), hostStopRefusal('writes_stopped'));
    const held = suspension(s);
    assert.equal(held?.cause, 'writes_stopped', method);
    await assert.rejects(service.protocolRecheck({ ...portal, resumeSuspensionId: held.id }), hostStopRefusal('writes_stopped'));
    assert.deepEqual(suspension(s), held, method);
    stop.now = false;
    const outcome = await service.verifyDeal(request).then(() => 'resolved', error => error);
    assert.deepEqual(agreementLanes, [], method); assert.equal(outcome, 'resolved', method);
    assert.deepEqual(suspension(s), held, method); assert.equal(s.fetches.length, 0, method);
  }
});

test('a stopped token action whose token does not authenticate records nothing, even with the purchase\'s accountId; a stopped cancel suspends by account', async t => {
  for (const method of ['protocolRecheck', 'agreementSubmit', 'cancel']) {
    const s = await storedWorld(t, { paid: true }); queueWork(s);
    const { service, request } = await stoppedReader(s, () => true, { publicService: true });
    const before = s.p.get(), history = s.p.ops.history(s.p.op.id).length;
    const call = method === 'cancel' ? { accountId: request.accountId, operationId: request.operationId } : { ...request, token: 'TEST-wrong-token' };
    await assert.rejects(service[method](call), hostStopRefusal('writes_stopped'));
    if (method === 'cancel') { assert.equal(suspension(s).cause, 'writes_stopped'); continue; }
    assert.deepEqual(s.p.get(), before, method); assert.equal(s.p.ops.history(s.p.op.id).length, history, method);
  }
});

test('a stop that turns on while agreementSubmit waits on its network check suspends queued work before the call rejects', async t => {
  setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held'));
  const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
  const { OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
  const stop = { now: false }, w = await compositionWorld(t, { stopped: () => stop.now });
  const p = w.seed({ status: 'agreement_pending', key: 'TEST-queued-mid-call', protocolTerms: { profile: OFFLINE_AGREEMENT_PROFILE },
    state: { protocol: { stage: 'agreement-signing', signatures: { agreement: 'TEST-queued-contribution' } } } });
  w.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(p.operation.id);
  const networkIdentity = w.chain.networkIdentity;
  w.chain.networkIdentity = async (...args) => { stop.now = true; return networkIdentity(...args); };
  await assert.rejects(w.service.agreementSubmit({ operationId: p.operation.id, token: p.token }), hostStopRefusal('writes_stopped'));
  assert.equal(stop.now, true);
  assert.equal(w.ops.get(ACCOUNT_ID, p.operation.id).state.protocol.sellerSuspension?.cause, 'writes_stopped');
  assert.equal(w.counters.sellerLookups, 0);
});


test('a delegated suspended payment waits through recheck and reopen for its matching explicit resume', async (t) => {
  t.mock.restoreAll();
  // This case runs with a seller's own key object, which signs any answer: the key of the seller package signs no suspension, and the
  // buyer reads one a seller's own key signed.
  const s = await delegatedStoredWorld(t, { sendControl: { capabilities: withOwnKeyObject } }), { w, purchase: p } = s;
  await p.call('agreementSubmit', { agreementSignature: s.signature() });
  await w.handOff(p);
  w.approval.script.push('refuse');
  let received;
  const hostAnswer = new Promise((resolve) => { received = resolve; });
  w.changeNext(PATHS.payments, (answer) => { received(); return answer; });
  await p.call('reportWalletResult', { txHash: w.buyerPays(p) });
  await hostAnswer;
  if (!s.p.get().state.protocol.sellerSuspension) await p.call('protocolRecheck');
  const protocol = s.p.get().state.protocol, held = protocol.sellerSuspension;
  const [id, entry] = Object.entries(protocol.delegatedCommandHandoffs).find(([, saved]) => saved.route === PATHS.payments);
  assert.deepEqual([held.cause, held.path, entry.stage], ['explicit_resume_required', PATHS.payments, 'answered']);
  assert.equal(protocol.sellerRequests[`session:${id}`].lastClass, 'suspended');
  const paidNonce = w.native.node.accountNonce(w.address);
  s.snapshot();
  await p.call('protocolRecheck');
  s.restart();
  await p.call('protocolRecheck');
  await p.call('protocolRecheck', { resumeSuspensionId: 'TEST-another-suspension' });
  assert.deepEqual(s.commandSends(), [], 'readback and a nonmatching act send no commands');
  assert.deepEqual(s.p.get().state.protocol.sellerSuspension, held);
  const scope = await w.withheldScope(p.jobId);
  await p.call('protocolRecheck', { resumeSuspensionId: held.id });
  const [resume] = s.commandSends(PATHS.payments);
  assert.equal(s.commandSends(PATHS.payments).length, 1);
  assert.notEqual(resume.requestId, id);
  const resumed = s.p.get().state.protocol.delegatedCommandHandoffs[resume.requestId];
  assert.deepEqual([resumed.stage, resumed.resumeOf, resumed.resumeSuspension.id], ['answered', id, held.id]);
  assert.deepEqual(resumed.explicitResumeScope, scope);
  assert.deepEqual(JSON.parse(Buffer.from(resumed.bodyB64, 'base64url')).body, JSON.parse(Buffer.from(entry.bodyB64, 'base64url')).body);
  assert.equal(s.p.get().state.protocol.sellerSuspension, undefined);
  assert.equal(w.native.node.applied.filter((item) => item.artifactKind === 'Deliverable').length, 1);
  const sends = w.commandSends().length;
  await p.call('protocolRecheck', { resumeSuspensionId: held.id });
  assert.equal(w.commandSends().length, sends, 'a repeated act sends no second resume');
  assert.equal(w.native.node.accountNonce(w.address), paidNonce, 'the buyer pays once');
});
