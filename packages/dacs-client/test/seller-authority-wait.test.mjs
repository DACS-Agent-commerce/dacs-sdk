// The authority reader's own deadline and the buyer's durable wait, with a controlled clock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as routes, DACS_SELLER_SESSION_PATHS as sessions, assertTp1Authority } from '@kynesyslabs/dacs/wire';
import { TEST_CONNECTION, authorityReader } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { delegatedCommandBody, pendingHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');
const { createSellerRequestRecords, protocolStageHelp } = await import('../src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { purchaseNext, purchaseHelp } = await import('../src/purchases.mjs');
const { openSellerStages } = await import('../../dacs-seller/src/dacs/host-stages.mjs');
const { createDelegatedCommands } = await import('../../dacs-seller/src/dacs/seller-delegated-commands.mjs');
const { SellerTransportError } = await import('../../dacs-seller/src/dacs/seller-transport-auth.mjs');

const START = 1_800_000_000_000, END = START + 1_800_000;
const uncertain = { status: 503, headers: {}, body: Buffer.from('{"error":"operation_uncertain"}') };

async function hostStages(t, sellerClaim, connectionAuthority) {
  const stages = await openSellerStages({ sellerClaim, listingPin: {}, maxConcurrent: 1, retainedJob: () => null,
    participantImplementations: { entriesFor: () => [] },
    walletSession: { authority: { context: () => TEST_CONNECTION, connectionGeneration: () => 1, authorityRpc: assert.fail },
      connectionAuthority, finalize: assert.fail } });
  t.after(stages.close);
  return stages;
}

test('the delegated mount answers a ten-second authority timeout with unsigned 503 operation_uncertain', async (t) => {
  const read = authorityReader();
  let stall = false;
  const stages = await hostStages(t, 'TEST-seller', (scope) => stall ? new Promise(() => {}) : read(scope));
  const check = () => assertTp1Authority(stages.binding, stages.local(), [], null);
  stall = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failure;
  const pending = check().catch((error) => { failure = error; });
  t.mock.timers.tick(9_999);
  await new Promise(setImmediate);
  assert.equal(failure, undefined);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual([failure.code, failure.status], ['tp1_authority_timeout', 500]);
  const answers = [];
  for (const error of [failure, new SellerTransportError('seller_endpoint_proof_unavailable', 503, { cause: failure }),
    new SellerTransportError('session_scope_refused', 403)]) {
    const mount = createDelegatedCommands({ delegatedCommands: { handlers: {}, command: () => { throw error; } },
      write: assert.fail, refuseUnsigned: (_res, refusal) => answers.push([refusal.status, refusal.code]) });
    await mount.serve({}, Buffer.from('{}'), {}, {});
  }
  stall = false;
  await check();
  assert.deepEqual(answers, [[503, 'operation_uncertain'], [503, 'operation_uncertain'], [403, 'session_scope_refused']]);
});

function purchase(t, { status = 'agreement_pending', stage = 'identity', answer = uncertain } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  let time = START, row = { id: 'TEST', accountId: 'TEST', status, expiresAt: new Date(END).toISOString(),
    terms: { approvalExpiresAt: new Date(END).toISOString(), protocol: {} }, state: { protocol: { stage, attempts: [],
      sessionBegin: { scope: { expiresAt: END }, approvalSnapshot: { valuesDigest: 'a'.repeat(64), originalDeadline: END, currentDeadline: END } } } } };
  const ops = { get: () => row, transition: (_id, from, to, { state }) => {
    assert.deepEqual([from, to], [status, status]);
    row = { ...row, state };
    return row;
  } };
  const now = () => time, sent = [];
  const connect = () => {
    const requestRecords = createSellerRequestRecords({ ops, holder: { get: ops.get, set: (current) => { row = current; } }, transaction: (_db, run) => run(), now });
    return createSellerSessionCommandClient({ endpoint: 'https://seller.example.invalid', seller: 'TEST-seller', requestRecords, now,
      admission: { binding: {}, currentLocal: () => TEST_CONNECTION }, assertNotStopped() {},
      connector: { send(request) { request.beforeTransmit(); sent.push([time, request.body.toString()]); return answer; } } });
  };
  return { connect, sent, at: (at) => { time = at; }, row: ops.get, help: () => protocolStageHelp(row, { now }) };
}

for (const name of ['begin', 'bootstrap', 'identity']) {
  test(`an undecided ${name} waits five seconds across a restart and keeps the original request`, async (t) => {
    const w = purchase(t), body = { requestId: 'TEST-session' };
    const ask = () => w.connect()[name]({ body });
    await assert.rejects(ask(), { code: 'seller_session_answer_invalid' });
    const record = w.row().state.protocol.sellerRequests['session:TEST-session'];
    assert.deepEqual([record.path, record.undecided, record.answer], [sessions[name], true, undefined]);
    w.at(START + 4_999);
    await assert.rejects(ask(), { code: 'seller_session_answer_invalid' });
    assert.equal(w.sent.length, 1);
    w.at(START + 5_000);
    await assert.rejects(ask(), { code: 'seller_session_answer_invalid' });
    assert.deepEqual(w.sent, [[START, JSON.stringify(body)], [START + 5_000, JSON.stringify(body)]]);
    assert.match(w.help(), /ask again/i);
    assert.ok(w.help().includes(new Date(END).toISOString()));
  });
}

test('a different unsigned session error leaves the request open without a timed wait', async (t) => {
  const w = purchase(t, { answer: { ...uncertain, status: 500 } });
  for (let n = 0; n < 2; n++) await assert.rejects(w.connect().begin({ body: { requestId: 'TEST-session' } }), { code: 'seller_session_answer_invalid' });
  assert.equal(w.sent.length, 2);
});

for (const [status, stage, route] of [['agreement_pending', 'agreement-anchored', routes.commitments], ['settled_verified', 'payment-observed', routes.payments]]) {
  test(`the ${stage} view names the deadline and retains the purchase after an undecided answer`, async (t) => {
    const w = purchase(t, { status, stage }), body = { requestId: 'TEST-command', body: { route } };
    await assert.rejects(w.connect().command({ body }), { code: 'seller_command_answer_invalid' });
    assert.equal(w.row().state.protocol.sellerRequests['session:TEST-command'].undecided, true);
    assert.match(w.help(), /ask again/i);
    assert.ok(w.help().includes(new Date(END).toISOString()));
    if (status === 'agreement_pending') {
      const row = w.row(), expiresAt = END - 1;
      const protocol = { ...row.state.protocol, sessionCommandCapability: { expiresAt } };
      const help = (time) => protocolStageHelp({ ...row, state: { protocol } }, { now: () => time });
      assert.ok(help(expiresAt - 1).includes(`ask again until ${new Date(expiresAt).toISOString()}`));
      assert.doesNotMatch(help(expiresAt), /ask again|ended unpaid/i);
    }
    w.at(END);
    if (status === 'settled_verified') assert.match(w.help(), /^paid, delivery not confirmed yet; do not pay again .*ask again/i);
    else {
      const expired = { ...w.row(), status: 'expired' };
      assert.match(protocolStageHelp(expired, { now: () => END }), /expired.*unpaid/i);
      assert.match(purchaseNext(expired), /expired.*unpaid/i);
    }
    assert.deepEqual([w.row().status, w.row().state.protocol.stage], [status, stage]);
  });
}

for (const route of [routes.proposals, routes.state, routes.commitmentSignature, routes.bundleRequest, routes.bundleCountersignature, routes.bundleBuyerCopy, routes.payments]) {
  test(`an undecided ${route} waits before another send`, async (t) => {
    const late = route === routes.payments;
    const w = purchase(t, late ? { status: 'settled_verified', stage: 'payment-observed' } : {});
    const first = 'TEST-command', next = [routes.state, routes.bundleBuyerCopy].includes(route) ? 'TEST-new' : first;
    const protocol = w.row().state.protocol;
    const scope = { jobId: 'TEST', buyer: 'TEST-buyer', seller: 'TEST-seller', expiresAt: END };
    protocol.sessionBegin.scope = scope;
    const session = { sessionBegin: protocol.sessionBegin, sessionCommandCapability: { token: 'TEST-capability' },
      sessionDelegation: { payload: scope, signature: 'TEST-signature' } };
    const command = (id) => delegatedCommandBody(session, id, route, { jobId: scope.jobId });
    const body = command(first);
    assert.deepEqual(body.scope, { ...scope, route, agreementHash: null });
    protocol.delegatedCommandHandoffs = { [first]: { ...pendingHandoffEntry(protocol, body), revision: 1 } };
    const ask = (requestId) => w.connect().command({ body: command(requestId), late });
    await assert.rejects(ask(first), { code: 'seller_command_answer_invalid' });
    w.at(START + 4_999);
    await assert.rejects(ask(next), { code: 'seller_command_answer_invalid' });
    assert.equal(w.sent.length, 1);
    w.at(START + 5_000);
    await assert.rejects(ask(next), { code: 'seller_command_answer_invalid' });
    assert.deepEqual(w.sent.map(([at, text]) => [at, JSON.parse(text).requestId]), [[START, first], [START + 5_000, next]]);
  });
}

test('a late report remains paid and open after both the approval and the order deadline', async (t) => {
  const w = purchase(t, { status: 'settled_verified', stage: 'payment-observed' }), deadline = END + 60_000;
  w.row().state.protocol.agreement = { artifact: { terms: { deadline } } };
  w.row().state.protocol.sessionBegin.scope = { jobId: 'TEST', buyer: 'TEST-buyer', seller: 'TEST-seller', expiresAt: END };
  w.at(END);
  const body = { requestId: 'TEST-report', body: { route: routes.payments, payload: { jobId: 'TEST' } } };
  await assert.rejects(w.connect().command({ body, late: true }), { code: 'seller_command_answer_invalid' });
  assert.ok(w.help().includes(new Date(deadline).toISOString()));
  w.at(deadline);
  assert.match(w.help(), /^paid, delivery not confirmed yet; do not pay again .*ask again/i);
  assert.doesNotMatch(w.help(), /failed|finished|refused/i);
  assert.deepEqual([w.row().status, w.sent.length], ['settled_verified', 1]);
});

test('an expired purchase without a pending answer keeps its approval guidance', async (t) => {
  const w = purchase(t);
  const expired = { ...w.row(), status: 'expired' };
  assert.equal(purchaseNext(expired), purchaseHelp('expired'));
});

test('a session without a digest keeps its request open without recording a wait', async (t) => {
  const w = purchase(t);
  delete w.row().state.protocol.sessionBegin.approvalSnapshot.valuesDigest;
  const body = { requestId: 'TEST-session' };
  for (let n = 0; n < 2; n++) await assert.rejects(w.connect().begin({ body }), { code: 'seller_session_answer_invalid' });
  assert.equal(w.sent.length, 2);
  const record = w.row().state.protocol.sellerRequests['session:TEST-session'];
  assert.deepEqual([record.undecided, record.answer], [undefined, undefined]);
});

test('a newer answered payment and a verified delivery each supersede an earlier waiting message', async (t) => {
  const w = purchase(t, { status: 'settled_verified', stage: 'payment-observed' });
  const body = { requestId: 'TEST-first', body: { route: routes.payments } };
  await assert.rejects(w.connect().command({ body }), { code: 'seller_command_answer_invalid' });
  const p = w.row().state.protocol, entry = { route: routes.payments, stage: 'pending', revision: 1 };
  p.delegatedCommandHandoffs = { 'TEST-first': entry };
  assert.ok(w.help().includes(new Date(END).toISOString()));
  p.delegatedCommandHandoffs.second = { ...entry, stage: 'answered', revision: 2 };
  assert.doesNotMatch(w.help(), /ask again until/);
  p.stage = 'delivered';
  assert.doesNotMatch(w.help(), /ask again until/);
});

test('the seller key signs a staged identity answer once after its authority returns', async (t) => {
  const { countedKeyRoles } = await import('../../dacs-seller/test/helpers/counted-key-roles.mjs');
  const { BUYER, JOB } = await import('../../dacs-seller/test/helpers/seller-key-fixture.mjs');
  const roles = await countedKeyRoles(t);
  const { completeSessionAnswer } = await import('../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const { verifySessionAnswer } = await import('../src/dacs/session-answer-proof.mjs');
  const read = authorityReader(), seller = roles.key.claim, path = sessions.identity, requestId = 'TEST-identity';
  const requestBytes = Buffer.from(canonicalize({ jobId: JOB, requestId })), bodyBytes = Buffer.from('{"capability":"TEST-capability"}');
  const publicEndpoint = 'https://seller.example.invalid', now = () => START;
  let stall = false, writes = 0;
  const stages = await hostStages(t, seller, (scope) => stall ? new Promise(() => {}) : read(scope));
  const wire = { signer: { claim: seller }, readSigner: (purpose, body, live, evidence) => roles.readOnlyAnswerSigner({
    purpose, body, live, evidence, binding: stages.binding, local: stages.local() }) };
  const row = { state: 'answer-pending', revision: 1, bodyHash: sha256Hex(requestBytes), status: 200, bodyBytes,
    request: { path, requestId, jobId: JOB, buyer: BUYER.claim } };
  const store = { readAnswerRow: () => row, completeAnswerRow({ expectedRevision, proofHeader }) {
    assert.equal(expectedRevision, row.revision);
    writes++;
    Object.assign(row, { state: 'completed', proofHeader });
    return { status: row.status, bodyBytes: row.bodyBytes, proofHeader };
  } };
  // The answer first reads the saved kind of its order: this one is ordinary.
  const db = { prepare: () => ({ get: () => ({ jobId: null, profile: null }) }) };
  const complete = () => completeSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes, now, store, internals: { db, transaction: (run) => run({}) } });
  stall = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = assert.rejects(complete(), (error) => error.code === 'seller_session_answer_unavailable'
    && error.cause?.code === 'seller_key_role_refused' && error.cause.cause?.code === 'tp1_authority_timeout');
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  await pending;
  assert.deepEqual([row.state, writes, roles.counts.readOnly], ['answer-pending', 0, 0]);
  stall = false;
  const answer = await complete();
  verifySessionAnswer({ ...answer, header: answer.proofHeader, requestBytes, requestId, path, endpoint: publicEndpoint, seller, now });
  assert.deepEqual(await complete(), answer);
  assert.deepEqual([row.state, writes, roles.counts.readOnly], ['completed', 1, 1]);
});

test('only the five proposal body refusals are final and a timeout decides no route', async () => {
  const { isFinalRefusal } = await import('../../dacs-seller/src/dacs/final-command-refusal.mjs');
  const proposals = [[409, 'peer_job_mismatch'], [409, 'peer_proposal_mismatch'], [422, 'peer_proposal_invalid'],
    [422, 'buyer_bundle_invalid'], [422, 'buyer_bundle_unauthenticated']];
  for (const route of Object.values(routes)) {
    assert.equal(isFinalRefusal(route, 500, { error: 'tp1_authority_timeout' }), false);
    assert.equal(isFinalRefusal(route, 503, { error: 'operation_uncertain' }), false);
    for (const [status, error] of proposals) assert.equal(isFinalRefusal(route, status, { error }), route === routes.proposals);
  }
});
