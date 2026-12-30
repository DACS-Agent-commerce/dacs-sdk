import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import { BASE_REQUIREMENT, canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS as paths, DACS_SELLER_HTTP_PATHS as routes } from '@kynesyslabs/dacs/wire';
import { openWorld, presentationOf } from './helpers/buyer-presentation-world.mjs';

const { createSellerReplies } = await import('../../dacs-seller/src/dacs/seller-replies.mjs');
const { createBuyerReplies } = await import('../src/dacs/seller-replies.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
const endpoint = 'https://seller.example.test';

async function setup(t, requirement = BASE_REQUIREMENT, admitted = false) {
  const dir = mkdtempSync(join(tmpdir(), 'replies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = await openWorld({ path: join(dir, 'purchase.sqlite') }).present();
  t.after(() => w.close());
  const { db, ops, time, parties: { seller, buyer } } = w;
  const { id, jobId, deadline: expiresAt } = await w.open();
  const scope = { jobId, buyer: buyer.claim, seller: seller.claim };
  const now = () => time.now, clock = () => time;
  // Seed the pending command that the disabled two-sided branch would supply.
  const row = ops.get('TEST-one', id), command = randomUUID(), begin = randomUUID();
  const state = structuredClone(row.state);
  Object.assign(state.protocol, {
    session: 'vet-pending', sessionBegin: { scope: { ...scope, expiresAt }, requestId: begin,
      approvalSnapshot: { purchaseId: id, buyer: buyer.claim, bindingDigest: 'a'.repeat(64), signedRev: null,
        approved: null, originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt } },
    sessionCommandCapability: { token: 'TEST-capability', expiresAt }, sessionDelegation: { payload: { expiresAt }, signature: 'TEST-delegation' },
    delegatedCommandHandoffs: { [command]: { stage: 'pending', route: routes.context } }, contextAcceptance: { requestId: command },
    sellerRequests: { ['session:' + command]: { path: paths.commands, bodyB64: Buffer.from('{}').toString('base64url') } },
  });
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  const read = () => {
    const op = structuredClone(ops.get('TEST-one', id));
    op.terms.protocol.partyCheck = 'two-sided';
    op.terms.protocol.requirement = structuredClone(requirement);
    return op;
  };
  const operation = read();
  const sellerDb = new DatabaseSync(':memory:');
  t.after(() => sellerDb.close());
  sellerDb.exec(`CREATE TABLE seller_replies (jobId PRIMARY KEY, requestId, requestHash, status, body);
    CREATE TABLE kit_purchase_profiles (job PRIMARY KEY, profile);
    CREATE TABLE seller_delegated_answers (seller, jobId, route, job_hold, requestId)`);
  sellerDb.prepare('INSERT INTO seller_delegated_answers VALUES (?,?,?,1,?)').run(seller.claim, jobId, paths.begin, begin);
  const route = createSellerReplies({
    internals: { db: sellerDb, transaction: fn => fn(), assertLease() {} }, publicEndpoint: endpoint, now,
    wire: { stopped: () => false, signer: seller, readSigner: async () => ({ sign: bytes => Buffer.from(seller.sign(bytes), 'base64url') }) },
    capabilityStore: { requireDelegatedCapability(request) {
      assert.equal(request.capability, 'TEST-capability');
      assert.equal(request.route, routes.context);
      assert.deepEqual(request.delegation, state.protocol.sessionDelegation);
      return { jobId, scope };
    } },
    messageLimit: { enter: () => ({ answered() {} }) },
  });
  const control = new AbortController(), sent = [];
  t.after(() => control.abort());
  const test = { ...w, scope, route, sent, operation, control, expiresAt, signed: 0 };
  const connector = { async send(call) {
    test.before?.();
    call.beforeTransmit();
    sent.push(call.body);
    const { status, bodyBytes, proofHeader } = await route.handler({
      body: JSON.parse(call.body), rawBody: call.body, signal: call.signal, connection: endpoint,
    });
    test.after?.();
    return { status, body: bodyBytes, headers: { 'x-dacs-session-answer': proofHeader } };
  } };
  function clientFor(initial) {
    let current = initial;
    const holder = { get: () => current, set: value => { current = value; } };
    const requestRecords = createSellerRequestRecords({ db, ops, holder, now, transaction: (_, fn) => w.transaction(fn) });
    return createSellerSessionCommandClient({ endpoint, seller: seller.claim, connector, requestRecords, now,
      admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
  }
  const replies = createBuyerReplies({ db, ops: { get: read }, clock, clientFor: admitted ? async op => clientFor(op) : clientFor });
  test.run = () => replies({ operation, signal: control.signal, presentation: w, signedRecord() {
    test.signed++;
    return test.record = { jobId, evaluatedParty: seller.claim, bundleHash: identityBundleHash(w.accepted(jobId).presented.bundle),
      signature: { signer: buyer.claim, value: 'TEST-record' } };
  }, savedRecord: () => test.record ?? null });
  return test;
}

test('prepared purchase, real request records and buyer presentation answer the seller route in process', { timeout: 15000 }, async t => {
  const w = await setup(t);
  const { counterparty } = w.route;
  const ask = counterparty.issueChallenge({ ...w.scope, idempotencyKey: randomUUID() });
  const loop = w.run();
  try {
    const challenge = await ask;
    assert.equal(challenge.issuer, w.scope.buyer);
    const identityBundle = presentationOf(w.parties.seller, challenge.sessionNonce);
    const question = { ...w.scope, identityBundle, requirement: BASE_REQUIREMENT };
    assert.deepEqual(await counterparty.readRecord(question), { status: 'unattempted', issuer: w.scope.buyer,
      jobId: w.scope.jobId, bundleHash: identityBundleHash(identityBundle), requirementHash: sha256Hex(canonicalize(BASE_REQUIREMENT)) });
    const answer = await counterparty.evaluate(question);
    assert.deepEqual(answer, w.record);
    assert.deepEqual(await counterparty.evaluate(question), answer);
    assert.deepEqual(await counterparty.readRecord(question), { status: 'present', record: answer });
    assert.equal(w.signed, 1);
    assert.equal(w.sent.length, 6);
    for (const bytes of w.sent) {
      const row = w.ops.get('TEST-one', w.operation.id).state.protocol.sellerRequests['session:' + JSON.parse(bytes).requestId];
      assert.equal(row.bodyB64, bytes.toString('base64url'));
    }
  } finally { w.control.abort(); await loop; }
});

for (const [label, change] of [
  ['foreign job', w => { w.operation.terms.protocol.jobId = randomUUID(); }],
  ['foreign buyer', w => { w.operation.terms.buyer.wallet = w.parties.stranger.address; }],
  ['foreign seller', w => { w.operation.terms.seller.claim = w.parties.stranger.claim; }],
  ['foreign requirement', w => { w.operation.terms.protocol.requirement = { ...BASE_REQUIREMENT, required: [] }; }],
  ['expired purchase', w => { w.time.now = w.expiresAt; }],
  ['time uncertainty', w => { w.time.uncertainty = w.expiresAt - w.time.now; }],
  ['withdrawn', w => w.db.prepare("UPDATE operations SET withdrawn_at = 'TEST'").run()],
  ['stopped', w => w.control.abort()],
  ['stop before first byte', w => { w.before = () => w.control.abort(); }],
]) test(label + ' cannot send or ask for a signature', async t => {
  const w = await setup(t);
  change(w);
  await w.run();
  assert.equal(w.sent.length, 0);
  assert.equal(w.signed, 0);
});

test('a proved question arriving at expiry is discarded before issue', async t => {
  const w = await setup(t);
  const pending = w.route.counterparty.issueChallenge({ ...w.scope, idempotencyKey: randomUUID() }, { signal: w.control.signal });
  w.after = () => { w.time.now = w.expiresAt; };
  await w.run();
  w.control.abort();
  await assert.rejects(pending);
  assert.equal(w.sent.length, 1);
  assert.equal(w.db.prepare('SELECT count(*) n FROM identity_challenges').get().n, 0);
});

test('both questions use the requirement saved for this order', { timeout: 5000 }, async t => {
  const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
  const w = await setup(t, requirement);
  const { counterparty } = w.route;
  const ask = counterparty.issueChallenge({ ...w.scope, idempotencyKey: randomUUID() });
  const loop = w.run();
  try {
    const identityBundle = presentationOf(w.parties.seller, (await ask).sessionNonce);
    const question = { ...w.scope, identityBundle, requirement };
    assert.equal((await counterparty.readRecord(question)).requirementHash, sha256Hex(canonicalize(requirement)));
    assert.deepEqual(await counterparty.evaluate(question), w.record);
    assert.equal(w.signed, 1);
  } finally { w.control.abort(); await loop; }
});

test('record lookup sees acceptance before reading the decision mark', { timeout: 20000 }, async t => {
  const w = await setup(t);
  const { counterparty } = w.route;
  const ask = counterparty.issueChallenge({ ...w.scope, idempotencyKey: randomUUID() });
  const loop = w.run();
  try {
    const identityBundle = presentationOf(w.parties.seller, (await ask).sessionNonce);
    const question = { ...w.scope, identityBundle, requirement: BASE_REQUIREMENT };
    const prepare = w.db.prepare.bind(w.db);
    let competed = false;
    w.db.prepare = sql => {
      if (!competed && /vet_operation_id/.test(sql)) {
        competed = true;
        const steps = [{ call: 'receive', claim: w.scope.seller, message: question }];
        const path = prepare('PRAGMA database_list').get().file;
        const worker = fileURLToPath(new URL('./helpers/buyer-presentation-world.mjs', import.meta.url));
        const other = spawnSync(process.execPath, [worker], { encoding: 'utf8', timeout: 10000,
          input: JSON.stringify({ steps, path, time: w.time, parties: w.parties }) + '\n' });
        assert.equal(other.status, 0, other.stderr);
        assert.equal(prepare('SELECT state FROM identity_challenges').get().state, 'accepted', other.stdout);
      }
      return prepare(sql);
    };
    const reply = await counterparty.readRecord(question);
    assert.ok(competed);
    assert.equal(reply.status, 'indeterminate');
    assert.equal(w.signed, 0);
  } finally { w.control.abort(); await loop; }
});

test('delegation margin includes uncertainty and stops before reserving a poll', async t => {
  const w = await setup(t);
  w.time.now = w.expiresAt - 9 * 60000 - 1;
  w.time.uncertainty = 1;
  w.before = () => w.control.abort();
  await w.run();
  const p = w.ops.get('TEST-one', w.operation.id).state.protocol;
  assert.equal(p.sellerRequests['session:' + p.sessionBegin.requestId + '-reply-1'], undefined);
  assert.equal(w.sent.length, 0);
});

test('verified polls finish without pinning a changing question as a replay', { timeout: 10000 }, async t => {
  const w = await setup(t);
  const ask = w.route.counterparty.issueChallenge({ ...w.scope, idempotencyKey: randomUUID() });
  const loop = w.run();
  try {
    await ask;
    const protocol = w.ops.get('TEST-one', w.operation.id).state.protocol;
    const row = protocol.sellerRequests['session:' + protocol.sessionBegin.requestId + '-reply-1'];
    assert.equal(row.lastClass, 'result');
    assert.equal(row.answer, undefined);
  } finally { w.control.abort(); await loop; }
});

for (const limit of ['count', 'bytes']) test('polls leave command request space by ' + limit, async t => {
  const w = await setup(t);
  const { state, id } = w.operation;
  const rows = state.protocol.sellerRequests;
  const count = limit === 'count' ? 1022 : 190;
  const bodyB64 = Buffer.from('a'.repeat(limit === 'count' ? 1 : 65536)).toString('base64url');
  for (let i = 0; i < count; i++) rows['session:test-' + i] = { path: paths.replies, bodyB64 };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  w.before = () => w.control.abort();
  await assert.rejects(w.run(), { code: 'seller_request_limit' });
  assert.equal(w.sent.length, 0);
});

test('real buyer presentation and request records stop repeated still-open polls without closing the order', async t => {
  const w = await setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: w.time.now });
  const { db, ops, time, parties: { seller }, scope, operation, expiresAt } = w;
  const clock = () => time, now = () => time.now;
  let challengeNonce, phase = 0, answered = 0;
  const question = () => ({ ...scope, kind: 'identity', requirement: BASE_REQUIREMENT, identityBundle: presentationOf(seller, challengeNonce) });
  const readQuestion = () => ({ ...question(), kind: 'record' });
  const script = [
    { ...scope, kind: 'challenge', idempotencyKey: randomUUID() },
    ...Array.from({ length: 20 }, () => [
      { ...scope, kind: 'challenge', idempotencyKey: randomUUID() },
      () => readQuestion(),
    ]).flat(),
    { ...scope, kind: 'challenge', idempotencyKey: randomUUID() },
  ];
  const signReply = (rawBody, payload) => {
    const body = Buffer.from(canonicalize(payload));
    const requestId = JSON.parse(rawBody).requestId;
    const proof = { version: '1', seller: seller.claim, endpoint, path: paths.replies, requestId,
      requestHash: sha256Hex(rawBody), bodyHash: sha256Hex(body), status: 200, issuedAt: time.now, expiresAt: time.now + 10_000 };
    const signature = seller.sign('dacs-session-answer:v1:' + canonicalize(proof));
    return { status: 200, body, headers: { 'x-dacs-session-answer': canonicalize({ ...proof, signature }) } };
  };
  const connector = { async send(call) {
    call.beforeTransmit();
    const req = JSON.parse(call.body);
    if (req.answer?.body?.sessionNonce) challengeNonce = req.answer.body.sessionNonce;
    if (phase === 1) {
      if (answered === 0) { answered = 1; return signReply(call.body, readQuestion()); }
      if (answered === 1) { answered = 2; return signReply(call.body, question()); }
      w.control.abort();
      return signReply(call.body, { kind: 'none', jobId: scope.jobId });
    }
    const next = script.shift();
    return signReply(call.body, typeof next === 'function' ? next() : next ?? { kind: 'none', jobId: scope.jobId });
  } };
  const read = () => {
    const op = structuredClone(ops.get('TEST-one', operation.id));
    op.terms.protocol.partyCheck = 'two-sided';
    op.terms.protocol.requirement = structuredClone(BASE_REQUIREMENT);
    return op;
  };
  function clientFor(initial) {
    let current = initial;
    const holder = { get: () => current, set: value => { current = value; } };
    const requestRecords = createSellerRequestRecords({ db, ops, holder, now, transaction: (_, fn) => w.transaction(fn) });
    return createSellerSessionCommandClient({ endpoint, seller: seller.claim, connector, requestRecords, now,
      admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
  }
  const replies = createBuyerReplies({ db, ops: { get: read }, clock, clientFor });
  const runOnce = () => replies({ operation, signal: w.control.signal, presentation: w, signedRecord() {
    w.signed++;
    return w.record = { jobId: scope.jobId, evaluatedParty: seller.claim, bundleHash: identityBundleHash(w.accepted(scope.jobId).presented.bundle),
      signature: { signer: scope.buyer, value: 'TEST-record' } };
  }, savedRecord: () => w.record ?? null });
  let rejected;
  const first = runOnce().catch(error => { rejected = error; });
  for (let i = 0; i < 45 && !rejected; i++) {
    await flush();
    t.mock.timers.tick(5000);
    time.now += 5000;
    await flush();
  }
  if (!rejected) w.control.abort();
  await first;
  assert.equal(rejected?.code, 'seller_reply_repeat_limit');
  assert.ok(time.now < expiresAt);
  const afterLimit = ops.get('TEST-one', operation.id);
  assert.equal(afterLimit.status, 'agreement_pending');
  assert.equal(afterLimit.state.protocol.session, 'vet-pending');
  assert.equal(db.prepare('SELECT state FROM identity_challenges').get().state, 'issued');
  assert.equal(db.prepare('SELECT count(*) n FROM identity_refusals').get().n, 0);
  assert.ok(Object.keys(afterLimit.state.protocol.sellerRequests).length < 50);
  // A new check proceeds cleanly with honest readRecord + evaluate.
  phase = 1;
  const retry = runOnce();
  await flush();
  t.mock.timers.tick(5000);
  time.now += 5000;
  await flush();
  await retry;
  assert.equal(w.signed, 1);
  assert.equal(db.prepare('SELECT state FROM identity_challenges').get().state, 'accepted');
});

test('a persisted order that lost its requirement ends read instead of throwing canonical error', async t => {
  const w = await setup(t);
  const { db, operation, control, time } = w;
  const lost = structuredClone(operation);
  delete lost.terms.protocol.requirement;
  const replies = createBuyerReplies({ db, ops: { get: () => lost }, clock: () => time, clientFor: () => { throw new Error('must not send'); } });
  const result = await replies({ operation, signal: control.signal, presentation: w, signedRecord() { throw new Error('must not sign'); }, savedRecord() { return null; } });
  assert.equal(result, null);
  assert.equal(w.sent.length, 0);
});

test('the public asynchronous client admission completes before the first reply poll', async t => {
  const w = await setup(t, BASE_REQUIREMENT, true);
  let reached = false;
  const timer = setTimeout(() => w.control.abort(), 2000);
  t.after(() => clearTimeout(timer));
  w.before = () => { reached = true; w.control.abort(); };
  await w.run();
  assert.equal(reached, true);
  assert.equal(w.sent.length, 0);
});

test('twenty replies signed by another key fill the connection but the genuine open nonce is still accepted', async t => {
  const w = await setup(t);
  // Advance the retry timers independently of the presentation store's one-minute window.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { db, ops, scope, operation, parties: { seller, buyer }, control } = w;
  const now = () => w.time.now;
  const read = () => {
    const current = structuredClone(ops.get('TEST-one', operation.id));
    current.terms.protocol = operation.terms.protocol;
    return current;
  };
  const sent = [];
  let nonce;
  const connector = { async send(call) {
    call.beforeTransmit();
    sent.push(call.body);
    const { requestId, answer } = JSON.parse(call.body);
    if (sent.length === 2) nonce = answer.body.sessionNonce;
    if (sent.length > 22) control.abort();
    const forged = sent.length > 1 && sent.length < 22;
    const message = sent.length === 1 ? { ...scope, kind: 'challenge', idempotencyKey: randomUUID() }
      : { ...scope, kind: 'identity', requirement: BASE_REQUIREMENT, identityBundle: presentationOf(seller, forged ? 'wrong' : nonce) };
    const body = Buffer.from(canonicalize(message));
    const proof = { version: '1', seller: scope.seller, endpoint, path: paths.replies, requestId,
      requestHash: sha256Hex(call.body), bodyHash: sha256Hex(body), status: 200, issuedAt: now(), expiresAt: now() + 10_000 };
    const signature = (forged ? buyer : seller).sign('dacs-session-answer:v1:' + canonicalize(proof));
    return { status: 200, body, headers: { 'x-dacs-session-answer': canonicalize({ ...proof, signature }) } };
  } };
  const clientFor = initial => {
    let current = initial;
    const holder = { get: () => current, set: value => { current = value; } };
    const requestRecords = createSellerRequestRecords({ db, ops, holder, now, transaction: (_, fn) => w.transaction(fn) });
    return createSellerSessionCommandClient({ endpoint, seller: seller.claim, connector, requestRecords, now,
      admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
  };
  const run = createBuyerReplies({ db, ops: { get: read }, clock: () => w.time, clientFor });
  const loop = run({ operation, signal: control.signal, presentation: w, signedRecord() {
    w.signed++;
    return { jobId: scope.jobId, signature: { signer: scope.buyer, value: 'TEST-record' } };
  }, savedRecord: () => null });
  try {
    await flush();
    for (let n = 1; n < 20; n++) { t.mock.timers.tick(3000); await flush(); }
    assert.equal(db.prepare("SELECT count(*) AS n FROM identity_refusals WHERE source LIKE 'connection %'").get().n, 20);
    assert.equal(db.prepare('SELECT state FROM identity_challenges').get().state, 'issued');
    assert.equal(w.signed, 0);
    t.mock.timers.tick(3000);
    await flush();
    assert.equal(db.prepare('SELECT state FROM identity_challenges').get().state, 'accepted');
    assert.equal(w.signed, 1);
    assert.equal(sent.length, 23);
    for (const body of sent.slice(2, 22)) assert.deepEqual(body, sent[1]);
  } finally { control.abort(); await loop; }
});
