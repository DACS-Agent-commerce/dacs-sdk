import assert from 'node:assert/strict';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: paths } = await import('@kynesyslabs/dacs/wire');
const { normalizeDemAmount } = await import('../src/dacs/listing.mjs');
const { delegatedCommandRoutes } = await import('../src/dacs/seller-delegated-capabilities.mjs');
const { createDelegatedSessionRoutes } = await import('../src/dacs/seller-delegated-sessions.mjs');
const { refuseUnprovenWindow } = await import('../src/dacs/order-window.mjs');
const { sellerContextScopeHash, sellerStoreInternals, validateBody } = await import('../src/dacs/seller-transport-auth.mjs');
const { TEST_BINDING, testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { privateModule } = await import('./helpers/private-module.mjs');
const { seller } = await import('./helpers/range-listing.mjs');
const { PUBLIC_PROFILE: profile } = await import('./helpers/wire-authority-fixture.mjs');
const { listing, pin, range, start, expiresAt, buyer, jobId, identity, challengeScope, scope, endpoint, claim, hash, agreement, finalHash,
  begin, sessionInput, world, saveSession, prepare, reserve, commands, entryCommand } = await import('./helpers/seller-range-session.mjs');

test('Begin and stored answers require the pinned unpriced challenge before reservation', async t => {
  const fixed = world(t, true);
  assert.throws(() => fixed.answers.reservePreCapability(sessionInput(fixed, 'begin')), { code: 'seller_session_request_invalid' });
  const w = world(t);
  const wire = { store: w.store, range, stopped: () => false };
  const routes = createDelegatedSessionRoutes({ listing, wire, ...w, store: w.answers, publicEndpoint: endpoint, capabilityStore: w.caps });
  for (const change of [{ listingPin: { ...pin, version: 2 } }, { expiresAt: start + 7_230_001 }, { seller: buyer }]) {
    const body = { requestId: 'trial', scope: { ...scope, ...change }, buyerProof: {}, challengeScope };
    await assert.rejects(routes.handlers[begin]({ body, rawBody: Buffer.from(canonicalize(body)) }), { code: 'seller_session_request_invalid' });
  }
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 0);
  const input = sessionInput(w, 'begin');
  for (const extra of [{ price: null }, { generatedAt: start }, { buyerBundleHash: hash('other') }]) {
    assert.throws(() => w.answers.reservePreCapability({ ...input, challengeScope: { ...challengeScope, ...extra } }), { code: 'seller_session_request_invalid' });
  }
  w.answers.reservePreCapability(input);
  const foreign = { ...challengeScope, listingPin: { ...pin, version: 2 } };
  const changed = { ...scope, listingPin: foreign.listingPin, contextScopeHash: sellerContextScopeHash(foreign) };
  w.db.prepare('UPDATE seller_delegated_answers SET scope = ?, scopeHash = ?, challengeScope = ?').run(canonicalize(changed), hash(changed), canonicalize(foreign));
  w.open();
  assert.throws(() => w.answers.readAnswerRow({ seller, requestId: 'begin', lease: w.lease }), { code: 'seller_session_row_invalid' });
});

// Stand in for the two proof verifiers and the signing roles. Use the real reservation and answer rows.
async function sessionHandlers(w, newOrdersUntil = Infinity) {
  const routes = await privateModule(new URL('../src/dacs/seller-delegated-sessions.mjs', import.meta.url), [], source => source
    .replace(', verifyComponent }', ' }')
    .replace(', verifySellerSessionDelegation }', ' }')
    + '\nconst verifyComponent = ({ signature }) => signature.value === "valid";'
    + '\nconst verifySellerSessionDelegation = bytes => JSON.parse(bytes).payload;');
  const sessions = { begin: input => saveSession(w, input.expiresAt) };
  const wire = { store: w.store, range, binding: { profile }, stopped: () => false, signer: { claim: seller }, readSigner: () => ({ sign: () => Buffer.from('proof') }),
    now: w.now, local: () => ({}), bootstrap: { enter: () => ({ end() {} }) } };
  const { handlers } = routes.createDelegatedSessionRoutes({ listing, wire, ...w, sessions, store: w.answers, publicEndpoint: endpoint, capabilityStore: w.caps, newOrdersUntil });
  return (path, body) => handlers[path]({ body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal });
}

function beginBody(requestId, end = expiresAt) {
  const requested = { ...scope, expiresAt: end };
  const payload = { ...identity, requestId, scopeHash: hash(requested), expiresAt: end };
  return { requestId, scope: requested, challengeScope, buyerProof: { payload, signature: 'valid' } };
}

test('A range begin at the last order time replays after it while new orders stop', async t => {
  const w = world(t), send = await sessionHandlers(w, start);
  const body = beginBody('first', start + 7_230_000);
  const first = await send(begin, body);
  assert.equal(first.status, 200);
  assert.deepEqual((await send(begin, body)).bodyBytes, first.bodyBytes);
  w.time++;
  await assert.rejects(send(begin, beginBody('later')), { code: 'seller_not_ready', status: 503 });
  assert.deepEqual((await send(begin, body)).bodyBytes, first.bodyBytes);
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 1);
});

test('A seller without a proven window refuses a new talk before it stores anything and answers a stored one', async t => {
  const w = world(t);
  const send = await sessionHandlers(w), body = beginBody('first');
  const first = await send(begin, body);
  w.context.orderRefusal = refuseUnprovenWindow;
  await assert.rejects(send(begin, beginBody('later')), { code: 'seller_not_ready', status: 503,
    message: 'The verified deployment has no proven execution window for new orders.' });
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 1);
  assert.deepEqual((await send(begin, body)).bodyBytes, first.bodyBytes);
});

test('The wire uses its pinned range for body validation and the reservation limit', async t => {
  const w = world(t);
  const requests = await privateModule(new URL('../src/dacs/seller-wire-requests.mjs', import.meta.url), ['bodyKind'], source => source
    .replace(', openWireEnvelope,', ',').replace(', checkWireRequest,', ',')
    .replace(', validateBody }', ', validateBody as checkBody }')
    + '\nconst openWireEnvelope = payload => ({ payload, delegation: null });'
    + '\nconst checkWireRequest = (_, input) => ({ body: JSON.parse(input.rawBody) });'
    + '\nlet bodyKind; function validateBody(p, body, options) { bodyKind = options.kind; checkBody(p, body, options); }');
  const agent = { listingPin: pin, transportAgreementOf: () => agreement, continuationEvidenceOf() {} };
  const wire = requests.createWireContext({ agent, store: w.store, binding: TEST_BINDING, ...testEffectBoundary(), signedListing: listing,
    signer: { claim: seller, sign: assert.fail, readOnlyAnswerSigner: assert.fail }, tp1Network: { connection: () => ({}) }, journal: {},
    ready: () => true, stopped: () => false, now: w.now, requireDelegation: false, readCommitmentReceipt: assert.fail });
  assert.deepEqual(wire.range, range);
  w.internals.transaction(() => sellerStoreInternals(w.store).keepPurchaseProfileWithin(jobId, profile));
  const header = { ...identity, agreementHash: finalHash, path: paths.state, expiresAt };
  const body = { transportIdentity: { ...identity, agreementHash: finalHash } };
  await requests.wireAuthenticator(wire, agent).open({ header, method: 'POST', path: paths.state, body, rawBody: Buffer.from(canonicalize(body)), onOpened() {} });
  assert.equal(requests.bodyKind, 'rfq');
  const challenge = { ...identity, path: paths.contextChallenge, agreementHash: scope.contextScopeHash };
  validateBody(challenge, { scope: challengeScope }, { kind: requests.bodyKind });
  assert.throws(() => validateBody(challenge, { scope: challengeScope }), { code: 'peer_context_mismatch' });
  w.time = range.notAfter - 60_000;
  const late = { ...scope, expiresAt: range.notAfter + 1 };
  assert.throws(() => w.answers.reservePreCapability({ ...sessionInput(w, 'begin'), scope: late, scopeHash: hash(late) }),
    { code: 'seller_session_request_invalid' });
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 0);
});

test('The begin handler checks the Listing end and the clock limit before reserving', async t => {
  const w = world(t), send = await sessionHandlers(w);
  await assert.rejects(send(begin, beginBody('long', start + 7_230_001)), { code: 'seller_session_request_invalid', status: 400 });
  w.time = range.notAfter - 60_000;
  await assert.rejects(send(begin, beginBody('late', range.notAfter + 1)), { code: 'seller_session_request_invalid', status: 400 });
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 0);
  assert.equal((await send(begin, beginBody('last', range.notAfter))).status, 200);
});

test('Bootstrap requires the verified delegation to end with the range begin', async t => {
  const w = world(t), send = await sessionHandlers(w);
  await send(begin, beginBody('first'));
  for (const delta of [-1, 1]) {
    const delegation = { payload: { ...identity, sessionPublicKey: claim.split(':').at(-1), expiresAt: expiresAt + delta }, signature: 'test' };
    await assert.rejects(send('/dacs/v1/sessions/bootstrap', { requestId: 'bootstrap', scope, claim, delegation }),
      { code: 'peer_delegation_mismatch', status: 409 });
  }
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_answers').n, 1);
});

test('The nonce is live and single use, and all three range ends agree', t => {
  for (const delta of [-1, 1]) {
    const unequal = world(t);
    prepare(unequal, expiresAt + delta);
    assert.throws(() => unequal.mint(), { code: 'seller_session_request_conflict' });
    assert.equal(unequal.row('SELECT state FROM seller_delegated_challenge_use').state, 'issued');
  }
  const w = world(t);
  prepare(w);
  assert.throws(() => w.mint(delegatedCommandRoutes(false)), { code: 'seller_session_request_invalid' });
  const consumed = world(t);
  prepare(consumed);
  consumed.store.challenges.attempt({ jobId, buyer, path: 'context', nonce: consumed.nonce, presentationHash: consumed.presentationHash,
    challengeScopeHash: scope.contextScopeHash });
  assert.throws(() => consumed.mint(), { code: 'seller_session_request_conflict' });
  w.time = start + 600_000;
  assert.throws(() => w.mint(), { code: 'seller_session_request_conflict' });
  assert.equal(w.lookup(), null);
});

test('A malformed job in a stored range scope is a row error', t => {
  const w = world(t);
  w.answers.reservePreCapability(sessionInput(w, 'begin'));
  const challenge = { ...challengeScope, jobId: 'invalid' };
  const saved = { ...scope, jobId: challenge.jobId, contextScopeHash: hash(challenge) };
  w.db.prepare('UPDATE seller_delegated_answers SET jobId = ?, scope = ?, scopeHash = ?, challengeScope = ?')
    .run(challenge.jobId, canonicalize(saved), hash(saved), canonicalize(challenge));
  assert.throws(() => w.answers.readAnswerRow({ seller, requestId: 'begin', lease: w.lease }), { code: 'seller_session_row_invalid', status: 503 });
});

test('Mint requires the session end to match the begin even when the delegation matches the session', t => {
  for (const delta of [-1, 1]) {
    const w = world(t);
    prepare(w, expiresAt + delta);
    w.db.prepare('UPDATE seller_delegated_keys SET expiresAt = ?').run(expiresAt + delta);
    assert.throws(() => w.mint(), { code: 'seller_session_request_conflict' });
    assert.equal(w.row('SELECT state FROM seller_delegated_challenge_use').state, 'issued');
    assert.equal(w.lookup(), null);
  }
});

test('Entry requires a stored acceptance within the challenge for this seller and Listing', t => {
  const w = world(t);
  prepare(w);
  w.mint();
  w.accept();
  const read = () => {
    const ledger = w.store.challenges;
    const valid = ledger.acceptedForEntry({ jobId, buyer, nonce: w.nonce, presentationHash: w.presentationHash,
      challengeScopeHash: scope.contextScopeHash });
    assert.equal(typeof valid, 'boolean');
    return valid ? ledger.retained(w.nonce).accepted : null;
  };
  const accepted = read(), { firstAdmission, admission } = accepted;
  const write = w.db.prepare('UPDATE kit_challenges SET accepted = ? WHERE nonce = ?');
  const participants = admission.participants.map(p => p.role === 'seller' ? { ...p, claim } : p);
  for (const change of [
    { firstAdmission: { ...firstAdmission, generatedAt: start } },
    { firstAdmission: { ...firstAdmission, challengeExpiresAt: firstAdmission.challengeExpiresAt + 1 } },
    { firstAdmission: { ...firstAdmission, checkedAt: start - 1 } },
    { firstAdmission: { ...firstAdmission, checkedAt: firstAdmission.challengeExpiresAt } },
    { admission: { ...admission, participants } },
    { admission: { ...admission, listingPin: { ...pin, version: pin.version + 1 } } },
  ]) {
    write.run(canonicalize({ ...accepted, ...change }), w.nonce);
    assert.equal(read(), null);
  }
  write.run(canonicalize(accepted), w.nonce);
  assert.deepEqual(read(), accepted);
});

test('Mint and binding recover at each durable boundary with the live generation', t => {
  const w = world(t);
  prepare(w);
  w.open();
  assert.equal(w.lookup(), null);
  w.db.exec("CREATE TEMP TRIGGER pause BEFORE UPDATE OF generation ON seller_delegated_keys BEGIN SELECT RAISE(ABORT, 'pause'); END");
  assert.throws(() => w.mint(), /pause/);
  w.open();
  assert.equal(w.row('SELECT state FROM seller_delegated_challenge_use').state, 'issued');
  assert.equal(w.row('SELECT count(*) AS n FROM seller_delegated_capabilities').n, 0);
  const minted = w.mint();
  w.open();
  assert.deepEqual(w.mint().bodyBytes, minted.bodyBytes);
  assert.equal(w.row('SELECT state FROM seller_delegated_challenge_use').state, 'consumed');
  assert.equal(minted.expiresAt, expiresAt);
  w.time = start + 660_000;
  const { generation, capabilityDigest } = w.lookup();
  const bind = (agreementHash, expectedGeneration = generation) => w.caps.bindDelegatedAgreement({ jobId, capabilityDigest, expectedGeneration, agreementHash, lease: w.lease });
  assert.throws(() => bind(finalHash, 0), { code: 'seller_session_request_conflict' });
  bind(finalHash);
  w.open();
  assert.equal(w.lookup().agreementHash, finalHash);
  assert.deepEqual(bind(finalHash), { agreementHash: finalHash, generation });
  assert.throws(() => bind(hash('other')), { code: 'seller_session_request_conflict' });
  w.time = expiresAt;
  assert.equal(w.lookup(), null);
});

test('Payment readback follows the signed session after another buyer reserves the job', t => {
  const w = world(t);
  prepare(w);
  const { capability, generation } = w.mint(), { capabilityDigest } = w.lookup();
  w.caps.bindDelegatedAgreement({ jobId, capabilityDigest, expectedGeneration: generation, lease: w.lease, agreementHash: finalHash });
  w.time = expiresAt;
  const other = '67'.repeat(32), next = { ...challengeScope, buyer: 'did:demos:agent:' + other, wallet: '0x' + other };
  const later = { ...scope, buyer: next.buyer, contextScopeHash: sellerContextScopeHash(next), expiresAt: expiresAt + 60_000 };
  w.answers.reservePreCapability({ ...sessionInput(w, 'begin'), requestId: 'later', buyer: next.buyer,
    scope: later, scopeHash: hash(later), challengeScope: next, bodyHash: hash('later') });
  assert.equal(w.row("SELECT job_hold FROM seller_delegated_answers WHERE requestId = 'begin'").job_hold, 0);
  w.open();
  const payment = { capability, delegation: w.delegation, requestId: 'report', route: paths.payments, bodyHash: hash('report'), now: w.time, lease: w.lease };
  assert.equal(w.caps.requirePaymentReadback(payment).jobId, jobId);
  assert.deepEqual(w.caps.readCapabilityJob(capabilityDigest, { includeEnded: true }), { jobId, stage: 'ended' });
  assert.throws(() => w.caps.requireDelegatedCapability(payment), { code: 'seller_session_capability_expired' });
  assert.equal(w.caps.readCapabilityJob(capabilityDigest), null);
  assert.equal(w.lookup(), null);
});

test('Entry refuses an unreadable stop check before signing', async t => {
  const w = world(t), send = entryCommand(w);
  w.unreadable = true;
  await assert.rejects(send(), { code: 'seller_stopped', status: 503 });
  assert.equal(w.signs, 0);
  assert.equal(w.calls, 0);
});

test('Entry checks for a stop after dispatch before signing the answer', async t => {
  const w = world(t), send = entryCommand(w);
  w.onDispatch = () => { w.stopped = true; };
  w.onAnswer = assert.fail;
  await assert.rejects(send(), { code: 'seller_stopped', status: 503 });
  assert.equal(w.calls, 1);
  assert.equal(w.row('SELECT state FROM delegated_command_requests').state, 'pending');
});

test('Entry checks permission after signing the answer', async t => {
  const w = world(t), send = entryCommand(w);
  let answers = 0;
  w.onAnswer = () => { answers++; w.allowed = false; };
  await assert.rejects(send(), { code: 'seller_stopped', status: 503 });
  assert.equal(answers, 1);
  assert.equal(w.row('SELECT state FROM delegated_command_requests').state, 'pending');
});

test('An overlapping entry retry checks permission after reading the completed answer', async t => {
  const w = world(t), send = entryCommand(w);
  w.pause = 'prepared';
  await assert.rejects(send(), { message: 'prepared' });
  w.pause = null;
  // The other retry completes while this one waits for the endpoint proof.
  w.onCurrent = async () => {
    w.onCurrent = null;
    assert.equal((await send()).status, 200);
    w.onCredit = () => { w.allowed = false; };
  };
  await assert.rejects(send(), { code: 'seller_stopped', status: 503 });
  assert.equal(w.signs, 1);
  assert.equal(w.calls, 1);
});

test('Entry keeps its context through restart, binding and the first commitment', async t => {
  const w = world(t);
  prepare(w);
  const routes = delegatedCommandRoutes(true, 'rfq');
  assert.ok(routes.includes(paths.entry) && !routes.includes(paths.proposals) && !routes.includes(paths.commitmentSignature));
  const { capability } = w.mint();
  w.accept();
  w.time = start + 660_000;
  let send = commands(w, capability);
  const valid = w.record;
  for (const changed of [{ state: 'running' }, { contextScopeHash: finalHash }, { nonce: hash('other') }, { seller: buyer },
    { listingPin: { ...pin, version: 2 } }, { presentationHash: hash('other') }]) {
    w.record = { ...valid, ...changed };
    await assert.rejects(send(), { code: 'session_context_required' });
  }
  w.record = valid;
  await assert.rejects(send({ payload: { jobId, other: 1 } }), { code: 'bad_request' });
  await assert.rejects(send({ change: { expiresAt: expiresAt - 1 } }), { code: 'session_scope_refused' });
  assert.equal(w.signs, 0);
  for (const pause of ['prepared', 'pending']) {
    w.pause = pause;
    await assert.rejects(send(), { message: pause });
    w.open();
    send = commands(w, capability);
    assert.equal(w.row('SELECT state FROM delegated_command_requests').state, pause);
    w.stopped = true;
    await assert.rejects(send(), { code: 'seller_stopped' });
    w.stopped = false;
  }
  w.pause = null;
  const first = await send();
  const outer = JSON.parse(first.text);
  assert.equal(outer.request.agreementHash, null);
  assert.equal(outer.request.route, paths.entry);
  assert.deepEqual(outer.result.answer, { jobId, entry: 'test' });
  assert.equal(w.row('SELECT count(*) AS n FROM kit_reservations').n, 1);
  assert.equal(w.row('SELECT count(*) AS n FROM peer_jobs').n, 0);
  assert.equal(w.row('SELECT agreement_hash FROM kit_job_owners').agreement_hash, null);
  const { capabilityDigest, generation } = w.lookup();
  w.caps.bindDelegatedAgreement({ jobId, capabilityDigest, expectedGeneration: generation, lease: w.lease, agreementHash: finalHash });
  w.open();
  w.bound = w.lookup().agreementHash;
  send = commands(w, capability);
  assert.deepEqual(await send(), first);
  w.allowed = false;
  await assert.rejects(send(), { code: 'seller_stopped' });
  w.allowed = true;
  w.stopped = true;
  await assert.rejects(send(), { code: 'seller_stopped' });
  w.stopped = false;
  const ledger = w.store.challenges;
  w.store.challenges = null;
  await assert.rejects(send(), { code: 'session_context_required' });
  w.store.challenges = ledger;
  await assert.rejects(send({ change: { agreementHash: finalHash } }), { code: 'session_scope_refused' });
  w.db.exec('UPDATE seller_delegated_keys SET generation = 2');
  await assert.rejects(send(), { code: 'seller_session_request_conflict' });
  w.db.exec('UPDATE seller_delegated_keys SET generation = 1');
  const request = JSON.parse(Buffer.from(first.derivedHeader, 'base64url')).envelope.payload;
  const commitment = { ...request, path: paths.commitments, nonce: Buffer.alloc(24, 2).toString('base64url'), agreementHash: finalHash };
  await assert.rejects(reserve(w, { ...commitment, agreementHash: hash('other') }), { code: 'peer_unknown_job' });
  assert.equal(w.row('SELECT agreement_hash FROM kit_job_owners').agreement_hash, null);
  await reserve(w, commitment);
  assert.equal(w.row('SELECT agreement_hash FROM kit_job_owners').agreement_hash, finalHash);
  assert.equal(w.row('SELECT count(*) AS n FROM peer_jobs').n, 1);
  w.time = request.expiresAt;
  await assert.rejects(send(), { code: 'peer_expired' });
  assert.deepEqual([w.signs, w.calls], [1, 1]);
});

test('A challenge use with a different end from its ledger nonce cannot mint', t => {
  const w = world(t);
  prepare(w);
  w.db.exec('UPDATE seller_delegated_challenge_use SET nonceExpiresAt = nonceExpiresAt + 1');
  assert.throws(() => w.mint(), { code: 'seller_session_request_conflict' });
  assert.equal(w.row('SELECT state FROM seller_delegated_challenge_use').state, 'issued');
  assert.equal(w.lookup(), null);
});

for (const [reason, sql, code = 'seller_session_request_conflict'] of [
  ['missing key', 'DELETE FROM seller_delegated_keys'],
  ['foreign key claim', "UPDATE seller_delegated_keys SET claim = buyer"],
  ['foreign key owner', "UPDATE seller_delegated_keys SET buyer = seller"],
  ['ended key', "UPDATE seller_delegated_keys SET status = 'ended'"],
  ['different session end', 'UPDATE seller_delegated_keys SET expiresAt = expiresAt - 1'],
  ['missing begin', 'DELETE FROM seller_delegated_answers'],
  ['unreadable challenge', "UPDATE seller_delegated_answers SET challengeScope = '{'", 'seller_session_row_invalid'],
  ['missing capability', 'DELETE FROM seller_delegated_capabilities'],
  ['capability for another job', "UPDATE seller_delegated_capabilities SET jobId = '01M5YKPJG0248H248H248H248J'"],
  ['foreign capability generation', 'UPDATE seller_delegated_capabilities SET generation = 2'],
  ['different delegation end', 'UPDATE seller_delegated_capabilities SET delegation_expires_at = delegation_expires_at + 1'],
  ['different capability end', 'UPDATE seller_delegated_capabilities SET expiresAt = expiresAt - 1'],
  ['unreadable capability', "UPDATE seller_delegated_capabilities SET scope = '{'", 'seller_session_row_invalid'],
  ['unreadable presentation', "UPDATE seller_delegated_capabilities SET presentationBytes = x'00'", 'seller_session_row_invalid'],
  ['missing acceptance', 'DELETE FROM kit_job_bindings', 'session_context_required'],
]) test('Entry refuses before signing with ' + reason, async t => {
  const w = world(t), send = entryCommand(w);
  w.db.exec(sql);
  await assert.rejects(send(), { code });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
});

for (const [reason, change] of [
  ['buyer', { buyer: claim }],
  ['seller', { seller: buyer }],
  ['Listing', { listingPin: { ...pin, version: 2 } }],
  ['talk', { contextScopeHash: hash('other') }],
  ['route set', { allowedRoutes: delegatedCommandRoutes(false) }],
]) test('Entry refuses a capability with a foreign ' + reason, async t => {
  const w = world(t), send = entryCommand(w);
  const old = JSON.parse(w.row('SELECT scope FROM seller_delegated_capabilities').scope);
  w.db.prepare('UPDATE seller_delegated_capabilities SET scope = ?').run(canonicalize({ ...old, ...change }));
  assert.equal(w.lookup(), null);
  await assert.rejects(send(), { code: 'seller_session_request_conflict' });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
});

for (const [when, time, code] of [
  ['before the delegation starts', start - 1, 'seller_session_request_conflict'],
  ['at the session end', expiresAt, 'seller_session_capability_expired'],
  ['after the session end', expiresAt + 1, 'seller_session_capability_expired'],
]) test('Entry refuses before signing ' + when, async t => {
  const w = world(t), send = entryCommand(w);
  w.time = time;
  await assert.rejects(send(), { code });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
});

for (const [reason, change, code] of [
  ['capability lost', w => w.db.exec('DELETE FROM seller_delegated_capabilities'), 'seller_session_request_conflict'],
  ['permission withdrawn', w => { w.allowed = false; }, 'seller_stopped'],
  ['request end reached', (w, request) => { w.time = request.expiresAt; }, 'peer_expired'],
  ['session end reached', w => { w.time = expiresAt; }, 'seller_session_capability_expired'],
]) test('Entry checks again at key access after endpoint verification, ' + reason, async t => {
  const w = world(t), send = entryCommand(w);
  // The key fixture is deliberately unreadable. Reaching it would raise a different error.
  w.atKey = request => {
    change(w, request);
    w.internals.signDelegatedRequest({ jobId, request, generation: 1, lease: w.lease });
  };
  await assert.rejects(send(), { code });
  assert.deepEqual([w.signs, w.calls], [0, 0]);
  assert.equal(w.row('SELECT state FROM delegated_command_requests').state, 'prepared');
});

test('Entry cannot sign the answer when the session ends during dispatch', async t => {
  const w = world(t), send = entryCommand(w);
  w.onDispatch = () => { w.time = expiresAt; };
  w.onAnswer = assert.fail;
  await assert.rejects(send(), { code: 'seller_session_capability_expired' });
  assert.equal(w.row('SELECT state FROM delegated_command_requests').state, 'pending');
  assert.deepEqual([w.signs, w.calls], [1, 1]);
});

test('The existing balance check covers the range before the challenge signature', async t => {
  const w = world(t);
  const ceiling = BigInt(normalizeDemAmount('2.75').amountOs);
  let balance = ceiling - 1n, signs = 0;
  w.readBalance = async address => ({ address, balanceOs: String(balance) });
  w.internals = { ...w.internals, signDelegatedRequest() { signs++; throw new Error('challenge signer reached'); } };
  const send = await sessionHandlers(w);
  await send(begin, beginBody('first'));
  const delegation = { payload: { ...identity, version: '1', kind: 'seller-session-delegation',
    sessionPublicKey: claim.split(':').at(-1), notBefore: start, expiresAt, profile }, signature: Buffer.alloc(64, 1).toString('base64url') };
  const bootstrap = () => send('/dacs/v1/sessions/bootstrap', { requestId: 'bootstrap', scope, claim, delegation });
  await assert.rejects(bootstrap(), { code: 'context_challenge_limit' });
  assert.equal(signs, 0);
  balance = ceiling;
  await assert.rejects(bootstrap(), { message: 'challenge signer reached' });
  assert.equal(signs, 1);
});

test('A range balance read uses the upper price pinned when the routes were built', async t => {
  const w = world(t);
  w.listing = structuredClone(listing);
  const ceiling = BigInt(normalizeDemAmount('2.8').amountOs);
  let balance = ceiling - 1n, signs = 0;
  w.readBalance = async address => {
    w.listing.pricing.bandCenter.amount = '2.4';
    return { address, balanceOs: String(balance) };
  };
  w.internals = { ...w.internals, signDelegatedRequest() { signs++; throw new Error('challenge signer reached'); } };
  const send = await sessionHandlers(w);
  await send(begin, beginBody('first'));
  const delegation = { payload: { ...identity, version: '1', kind: 'seller-session-delegation',
    sessionPublicKey: claim.split(':').at(-1), notBefore: start, expiresAt, profile }, signature: Buffer.alloc(64, 1).toString('base64url') };
  const bootstrap = () => send('/dacs/v1/sessions/bootstrap', { requestId: 'bootstrap', scope, claim, delegation });
  await assert.rejects(bootstrap(), { code: 'context_challenge_limit' });
  assert.equal(signs, 0);
  balance = ceiling;
  await assert.rejects(bootstrap(), { message: 'challenge signer reached' });
  assert.equal(signs, 1);
});
