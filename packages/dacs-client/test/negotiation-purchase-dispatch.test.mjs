import assert from 'node:assert/strict';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { digest, end, feeLimits, generatedAt, jobId, projection, start, terminal, through } = await import('./helpers/rfq-buyer.mjs');
const { chain, prepared: plainPrepared, sellerAnswer } = await import('./helpers/negotiation-purchase.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const prepared = (t, options) => plainPrepared(t, { ...options, talk });
const { answeredHandoffEntry, commandExpectation, delegatedCommandBody, pendingHandoffEntry, REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
const { negotiatedPurchase } = await import('../src/dacs/rfq-purchase.mjs');
const { createTalkPurchase } = await import('../../dacs-seller/src/dacs/negotiation/purchase.mjs');
const { checkCommitmentClock } = await import('../../dacs-seller/src/dacs/negotiation/commitment-checks.mjs');
const { createAbandonedPurchaseState } = await import('../../dacs-seller/src/dacs/abandoned-purchase.mjs');

const last = through + 1_260_000;
const ready = value => ({ ok: true, value });
const route = DACS_SELLER_HTTP_PATHS.commitments;
const unused = () => { throw new Error('unexpected effect'); };

function sellerHost(f, { job, value }) {
  const role = 'seller', id = 'one', agreementHash = value.agreementHash;
  const disk = { row: { storeVersion: 1, role, jobId, revision: 1, B: through, closedAt: generatedAt, lastClock: generatedAt,
    binding: { session: { id, expiresAt: end }, contextScopeHash: f.row.state.protocol.contextScopeHash },
    boundHash: agreementHash, boundGeneration: 1 },
  life: { storeVersion: 2, role, jobId, revision: 1, agreementProposal: { arrivedAt: generatedAt },
    session: job.lifecycle.session, agreement: { finalized: value.agreement } } };
  const load = record => ({ status: 'ok', record: structuredClone(record) });
  const host = {
    startWall: generatedAt, wall: () => f.time, elapsed: () => 0,
    talk: { withJob: (_, run) => run(), load: () => load(disk.row), compareAndSwap(_, name, revision, row) {
      assert.equal(name, jobId);
      assert.equal(disk.row.revision, revision);
      disk.row = structuredClone(row);
      return { status: 'written' };
    } },
    lifecycle: { load: () => load(disk.life) },
    directAgreement: () => ready({ ...value, live: false }),
    agent: { retainTalkAgreement: unused, transportAgreementOf: unused, readAdoptedSession: () => disk.session,
      saveAdoptedSession(_, patch) { disk.session = structuredClone(patch); return ready(true); } },
    capabilityStore: { readCapabilityJob: unused, bindDelegatedAgreement: unused },
    readEnds: () => ({ session: end, delegation: end, command: end }), readAuthority: () => job.authority,
    readValuesDigest: () => digest('adopt'), readStop: () => false, readPurchaseStop: () => false,
    talkAllowed: () => true, authorized: () => true, acquireLease: unused, readAcceptedPresentation: unused,
    verifyFinal: unused, verifyEndEvidence: unused, verifyTurn: unused, sendComplete: unused,
    inspect: () => ready({ noIssue: false, commitmentWork: true }), releasePlace: () => { f.released++; },
  };
  const restart = () => createTalkPurchase(host).value;
  const request = { sessionId: id, agreementHash, generation: 1, authenticated: true, body: { jobId },
    contextScopeHash: disk.row.binding.contextScopeHash, admittedAt: f.time };
  return { host, disk, request, restart };
}

async function setup(t) {
  const w = prepared(t), local = await terminal(w);
  const input = { ...projection, agreementHash: local.value.agreementHash };
  const f = { w, local, input, time: generatedAt + 2000, sent: [], saves: 0, admissions: 0, released: 0, trace: [] };
  const row = w.read();
  row.state.protocol.sessionCommandCapability.token = 'cap';
  w.replace(row);
  const at = point => {
    f.trace.push(point);
    if (point === f.crash) throw new Error('interrupted');
  };
  const holder = { withOperation: (_, id, run) => run((scope, fields) => {
    assert.deepEqual(fields, input);
    return scope.operationId === id;
  }) };
  const host = {
    adoption: w.adoption, holder, feeLimits, now: () => f.time, running: () => !f.stop, authorized: () => true,
    binding: { profile: { chainIdentity: chain } }, reader: Object.assign(() => 'valid', { chainIdentity: chain }),
    talkAllowed() { f.gates++; return !f.denied; },
    withOperation: (_, run) => run({ holder: { get: () => structuredClone(f.row) } }),
    admitCommand(_, path, payload, { agreementHash, patch, members }) {
      at('before command');
      const p = f.row.state.protocol, requestId = f.admissions ? 'ask' + f.admissions : 'single';
      const body = delegatedCommandBody(p, requestId, path, payload, agreementHash);
      p.delegatedCommandHandoffs ??= {};
      p.delegatedCommandHandoffs[requestId] = { ...pendingHandoffEntry(p, body), ...members, revision: f.admissions + 1 };
      Object.assign(p, patch?.(requestId, body));
      f.admissions++;
      at('after command');
    },
    reconcile() { at('readback'); return !f.unknown; },
    async runCommand(_, requestId, timeout, check) {
      at('before send');
      await check();
      const p = f.row.state.protocol, entry = p.delegatedCommandHandoffs[requestId];
      const body = JSON.parse(Buffer.from(entry.bodyB64, 'base64url'));
      f.sent.push(body);
      at('after send');
      if (f.onSend) await f.onSend(body);
      if (f.wait) return;
      const { request } = commandExpectation(p, body);
      at('before answer');
      if (f.refusal) {
        const [status, error] = f.refusal;
        const bytes = Buffer.from(JSON.stringify({ request, result: { answer: { error, message: 'wait' } } }));
        Object.assign(entry, answeredHandoffEntry(entry, request, bytes, status));
        p.sellerRequests ??= {};
        p.sellerRequests[sessionRequestKey(requestId)] = { sentAt: f.time };
      } else Object.assign(entry, { stage: 'answered', answer: { request, result: { answer: sellerAnswer(f.row) } } });
      at('after answer');
    },
    verifyAnswer(row, expected, entry) {
      assert.deepEqual(expected.request, entry.answer.request);
      if (!entry.refusal) assert.deepEqual(sellerAnswer(row), entry.answer.result.answer);
      return !f.invalid;
    },
    projectedCommitmentReceiptTime(commitment, fields, listing, reader, scope) {
      assert.deepEqual(fields, input);
      assert.deepEqual(listing, f.row.state.protocol.listing);
      assert.equal(scope.request.agreementHash, input.agreementHash);
      assert.equal(scope.request.jobId, jobId);
      assert.equal(scope.sellerReceipt.agreementHash, input.agreementHash);
      at('verify');
      if (reader(commitment) !== 'valid') throw new Error('unverified');
      return commitment.anchorReceipt.blockRef.timestamp;
    },
    save(before, patch, status) {
      at('before save');
      assert.deepEqual(before, f.row);
      f.saves++;
      f.row.status = status;
      Object.assign(f.row.state.protocol, structuredClone(patch));
      at('after save');
      return true;
    },
  };
  f.gates = 0;
  const restart = () => negotiatedPurchase(host);
  const adopted = await restart().adopt(w.operation, input);
  assert.equal(adopted.ok, true, adopted.code);
  f.row = w.read();
  return Object.assign(f, { host, restart, commit: () => restart().commit(w.operation), recheck: () => restart().recheck(w.operation) });
}

test('Commitment recovery keeps a single scoped command and one verified transition', async t => {
  for (const point of ['before command', 'after command', 'before send', 'after send', 'before answer', 'after answer', 'before save', 'after save']) {
    const f = await setup(t);
    f.crash = point;
    assert.equal((await f.commit()).ok, false, point);
    assert.ok(f.trace.includes(point));
    f.row = structuredClone(f.row);
    f.crash = null;
    assert.equal((await f.commit()).ok, true, point);
    assert.equal(f.row.status, 'awaiting_approval');
    assert.equal(f.row.state.protocol.stage, 'seller-committed');
    assert.equal(f.admissions, 1);
    assert.equal(f.saves, 1);
    const [body] = f.sent;
    assert.deepEqual(body.body, { route, jobId, payload: { jobId } });
    assert.equal(body.scope.agreementHash, f.input.agreementHash);
    for (const replay of f.sent) assert.deepEqual(replay, body);
    assert.deepEqual(Object.keys(f.row.state.protocol.agreement).sort(), ['hash', 'terms']);
    const calls = f.gates;
    f.denied = true;
    f.time = end + 1;
    assert.equal((await f.recheck()).ok, true);
    assert.equal(f.gates, calls);
    assert.equal(f.saves, 1);
    assert.equal(f.trace.at(-1), 'verify');
  }
});

test('Pending retries reconcile first and stop at the request cutoff while verified answers remain readable', async t => {
  const f = await setup(t);
  f.wait = true;
  f.time = last - 1;
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.sent.length, 1);
  f.unknown = true;
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.sent.length, 1);
  f.unknown = false;
  f.time = last;
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[0], f.sent[1]);
  f.time++;
  assert.equal((await f.commit()).code, 'late');
  assert.equal(f.trace.at(-1), 'readback');
  assert.equal(f.sent.length, 2);
  assert.equal(f.saves, 0);
  const g = await setup(t);
  g.crash = 'after answer';
  assert.equal((await g.commit()).ok, false);
  g.time = end + 1;
  assert.equal((await g.commit()).ok, true);
  assert.equal(g.sent.length, 1);
});

test('Authenticated temporary refusals allow a scoped retry after reconciliation and the send gap', async t => {
  for (const refusal of [[408, 'peer_expired'], [503, 'unavailable'], [409, 'peer_request_replayed'], [422, 'agreement_not_anchored']]) {
    const f = await setup(t);
    f.time = last - REASK_GAP_MS;
    f.refusal = refusal;
    assert.equal((await f.commit()).ok, false);
    f.refusal = null;
    f.time--;
    assert.equal((await f.commit()).ok, false);
    f.time = last - 1;
    assert.equal((await f.commit()).ok, false);
    assert.equal(f.admissions, 1);
    f.time++;
    f.unknown = true;
    assert.equal((await f.commit()).ok, false);
    assert.equal(f.trace.at(-1), 'readback');
    f.unknown = false;
    f.invalid = true;
    assert.equal((await f.commit()).ok, false);
    f.invalid = false;
    assert.equal(f.admissions, 1);
    f.row = structuredClone(f.row);
    assert.equal((await f.commit()).ok, true, String(refusal));
    const [first, next] = f.sent;
    assert.notEqual(first.requestId, next.requestId);
    assert.deepEqual(first.body, next.body);
    assert.deepEqual(first.scope, next.scope);
    const p = f.row.state.protocol;
    assert.equal(p.delegatedCommandHandoffs[next.requestId].reaskOf, first.requestId);
    assert.deepEqual(p.commitmentRequest, { requestId: first.requestId, generation: 1 });
    assert.equal((await f.recheck()).ok, true);
  }
});

test('Retry history stays bound to the first command and the cutoff', async t => {
  const f = await setup(t);
  f.refusal = [503, 'unavailable'];
  assert.equal((await f.commit()).ok, false);
  f.time += REASK_GAP_MS;
  assert.equal((await f.commit()).ok, false);
  const p = f.row.state.protocol, entries = p.delegatedCommandHandoffs;
  assert.equal(f.admissions, 2);
  f.refusal = null;
  f.time += REASK_GAP_MS;
  for (const [entry, field] of [[entries.ask1, 'reaskOf'], [entries.single, 'bodyHash'], [entries.ask1, 'route']]) {
    const saved = entry[field];
    entry[field] = 'other';
    assert.equal((await f.commit()).ok, false);
    entry[field] = saved;
  }
  assert.equal(f.admissions, 2);
  f.time = last + 1;
  assert.equal((await f.commit()).code, 'late');
  assert.equal(f.sent.length, 2);
  const g = await setup(t);
  g.refusal = [403, 'denied'];
  assert.equal((await g.commit()).ok, false);
  g.time = last;
  g.refusal = null;
  assert.equal((await g.commit()).ok, false);
  assert.equal(g.admissions, 1);
});

test('The saved clock limits sends and the verified transition requires a durable save', async t => {
  const f = await setup(t);
  f.row.updatedAt = new Date(last + 1).toISOString();
  assert.equal((await f.commit()).code, 'late');
  assert.equal(f.admissions, 0);
  const g = await setup(t);
  g.host.save = () => false;
  assert.equal((await g.commit()).code, 'store');
  assert.equal(g.row.state.protocol.commitment, undefined);
});

test('A fresh commitment check requires the current operation and transfer', async t => {
  const f = await setup(t);
  assert.equal((await f.commit()).ok, true);
  f.row.state.protocol.transfer = { txHash: digest('transfer'), blockNumber: 12 };
  assert.equal((await f.restart().recheck(f.row)).ok, true);
  for (const change of [
    row => { row.status = 'other'; },
    row => { row.termsHash = digest('other'); },
    row => { row.state.protocol.transfer.blockNumber++; },
    row => { row.state.protocol.agreementBinding.generation++; },
  ]) {
    const row = structuredClone(f.row);
    change(row);
    assert.equal((await f.restart().recheck(row)).ok, false, String(change));
  }
});

test('The authenticated commitment request transfers the seller pointer once and leaves payment open', async t => {
  const f = await setup(t);
  f.time = last;
  const s = sellerHost(f, f.local);
  assert.equal((await s.restart().closeExpired(jobId)).code, 'not_expired');
  assert.equal(s.disk.row.purchase, undefined);
  for (const change of [{ authenticated: false }, { body: { jobId, signedProjection: {} } }, { generation: 2 }, { agreementHash: digest('other') }]) {
    assert.equal((await s.restart().adoptOnCommitmentRequest(jobId, { ...s.request, ...change })).ok, false);
    assert.equal(s.disk.row.purchase, undefined);
  }
  f.onSend = async body => {
    const adopted = await s.restart().adoptOnCommitmentRequest(jobId, { ...s.request, body: body.body.payload, agreementHash: body.scope.agreementHash });
    assert.equal(adopted.ok, true, adopted.code);
    const clock = checkCommitmentClock({ nowMs: f.time, generatedAt, deadline: projection.deadline });
    assert.equal(clock.ok, true);
  };
  const committed = await f.commit();
  assert.equal(committed.ok, true, committed.code);
  assert.deepEqual(s.disk.row.purchase, { operationId: jobId, jobId, agreementHash: f.input.agreementHash });
  assert.equal(s.disk.session.agreementHash, f.input.agreementHash);
  assert.equal(s.disk.row.placeReleased, true);
  assert.equal(f.released, 1);
  f.time = end + 3_600_000;
  assert.equal((await s.restart().closeExpired(jobId)).code, 'changed');
  assert.equal(s.disk.row.terminalCause, undefined);
  const abandoned = createAbandonedPurchaseState({ admissionRecord: () => ({ state: 'settled', admittedAt: start }), now: () => f.time,
    operationState: () => null, retainsCommitmentWork: () => Boolean(f.row.state.protocol.commitment), holdsPayment: () => false, agreementDeadline: () => null });
  assert.equal(abandoned({ jobId }), null);
  assert.equal(f.row.state.protocol.delivery, undefined);
  f.time = last + 1;
  const late = sellerHost(f, f.local);
  assert.equal((await late.restart().adoptOnCommitmentRequest(jobId, late.request)).ok, false);
  assert.equal(late.disk.row.purchase, undefined);
});

test('Stop and changes in approval, handoff, receipt or chain hold the request and its answer', async t => {
  const f = await setup(t);
  for (const name of ['verifyAnswer', 'projectedCommitmentReceiptTime', 'reader', 'runCommand', 'save', 'reconcile']) {
    const h = { ...f.host, [name]: undefined };
    assert.equal((await negotiatedPurchase(h).commit(f.w.operation)).code, 'runtime');
  }
  f.denied = true;
  assert.equal((await f.commit()).code, 'denied');
  assert.equal(f.admissions, 0);
  f.denied = false;
  f.crash = 'after command';
  assert.equal((await f.commit()).ok, false);
  f.stop = true;
  assert.equal((await f.commit()).code, 'stopped');
  f.stop = false;
  const saved = structuredClone(f.row);
  for (const change of [
    p => { p.agreementBinding.generation++; },
    p => { p.valuesDigest = digest('other'); },
    p => { p.commitmentRequest.generation++; },
    p => { p.delegatedCommandHandoffs.single.bodyHash = digest('other'); },
  ]) {
    change(f.row.state.protocol);
    assert.equal((await f.commit()).ok, false);
    f.row = structuredClone(saved);
  }
  assert.equal(f.sent.length, 0);
  f.invalid = true;
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.saves, 0);
  f.invalid = false;
  f.host.reader = Object.assign(() => 'indeterminate', { chainIdentity: chain });
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.saves, 0);
  f.host.reader = Object.assign(() => 'valid', { chainIdentity: 'other' });
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.saves, 0);
  f.host.reader.chainIdentity = chain;
  assert.equal((await f.commit()).ok, true);
  assert.equal(f.sent.length, 1);
});

test('Adoption dispatch keeps the page projection unchanged across skew and local Stop wins at the pointer', async t => {
  const page = prepared(t, { time: start });
  const calls = [];
  const holder = { withOperation: (_, id, run) => run((scope, input) => {
    calls.push(input);
    return id === scope.operationId;
  }) };
  const submit = w => negotiatedPurchase({ holder, adoption: w.adoption }).adopt(w.operation, projection);
  page.state.time = generatedAt - 30_001;
  assert.equal((await submit(page)).code, 'offline');
  assert.equal(page.read().terms.price, undefined);
  const resumed = page.reopen('first');
  resumed.state.time = generatedAt - 30_000;
  assert.equal((await submit(resumed)).ok, true);
  assert.deepEqual(calls, [projection, projection]);
  assert.equal(page.events().length, 1);
  for (const point of ['before', 'between', 'after', 'inactive', 'refusal', 'late']) {
    const w = prepared(t);
    const { host, value, job } = await terminal(w);
    const startLocal = () => negotiatedPurchase({ adoption: w.adoption, local: host }).adopt(w.operation, value.agreementHash);
    const swap = host.swap;
    if (point === 'inactive') value.live = false;
    if (point === 'late') w.state.time = through + 1;
    if (point === 'refusal') host.resolve = () => ({ ok: true, refusalOnly: true, value });
    if (point === 'before') job.stopped = true;
    if (point === 'between') host.swap = (...args) => { const result = swap(...args); job.stopped = true; return result; };
    const result = await startLocal();
    assert.equal(result.ok, point === 'after', point);
    assert.equal(Boolean(job.talk.purchase), ['after', 'between'].includes(point), point);
    if (point === 'after') job.stopped = true;
    if (job.stopped) assert.equal((await startLocal()).ok, false);
    assert.equal(w.events().length, point === 'after' ? 1 : 0);
  }
});

test('The seller waits on the original command and rejects a stop, failure or incomplete resolution before its pointer', async t => {
  const f = await setup(t);
  for (const change of [
    s => { s.host.readStop = () => true; },
    s => { s.host.readPurchaseStop = () => true; },
    s => { s.disk.row.terminalCause = 'late'; },
    s => { s.disk.life.failure = {}; },
    s => { s.host.directAgreement = () => ({ ok: false, code: 'agreement' }); },
    s => { s.disk.row.closedAt = null; },
  ]) {
    const s = sellerHost(f, f.local);
    change(s);
    assert.equal((await s.restart().adoptOnCommitmentRequest(jobId, s.request)).ok, false);
    assert.equal(s.disk.row.purchase, undefined);
  }
  f.time = generatedAt;
  const s = sellerHost(f, f.local);
  f.onSend = async () => {
    const adopted = await s.restart().adoptOnCommitmentRequest(jobId, s.request);
    assert.equal(adopted.ok, true, adopted.code);
    const checked = checkCommitmentClock({ nowMs: f.time - 1, generatedAt, deadline: projection.deadline });
    f.wait = checked.pending === true;
  };
  assert.equal((await f.commit()).ok, false);
  assert.equal(f.wait, true);
  f.time = last;
  assert.equal((await f.commit()).ok, true);
  assert.equal(f.admissions, 1);
  assert.deepEqual(f.sent[0], f.sent[1]);
  assert.equal(f.released, 1);
});
