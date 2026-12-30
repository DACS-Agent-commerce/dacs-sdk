import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { parseSellerConfig } from '../src/cli/config.mjs';
import { buildListingDraft, listingSigningMessage, rebuildListingDraft, storedListingMessage } from '../src/dacs/listing.mjs';
import { createDevnetPurchasedReportProducer, isDevnetPurchasedReport, purchasedReportSize } from '../src/devnet-demo/deliverable.mjs';
import { completeConfig } from './helpers/listing-publish-world.mjs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';

const marks = n => '\u0315'.repeat(n);
const refused = { code: 'canonical.combining_mark_limit' };
const producer = 'did:demos:agent:' + 'a'.repeat(64);
const listing = { listingId: 'item', listingVersion: 1, offering: { title: 'Title' } };
const agreement = { jobId: '0'.repeat(26), listingRef: { listingId: 'item', version: 1, contentHash: contentHash(listing) } };
const deliver = text => createDevnetPurchasedReportProducer({ producer, produce: () => text })({ listing, agreement, settlementId: 'settled' });

test('operator settings and restored Listing helpers accept more than thirty marks while new Listing drafts refuse them', () => {
  const config = completeConfig('/TEST-seller');
  const read = () => parseSellerConfig(Buffer.from(JSON.stringify(config).replaceAll('\u0315', '\\u0315')));
  config.service.text = marks(30);
  assert.equal(read().service.text, marks(30));
  config.service.text += marks(1);
  assert.equal(read().service.text, marks(31));
  config.listing.title = marks(31);
  config.service.text = 'Text';
  assert.equal(read().listing.title, marks(31));
  assert.equal(purchasedReportSize({ listingId: 'item', title: marks(31) }, 1, marks(31)) > 0, true);
  assert.throws(() => buildListingDraft({ description: marks(31) }), refused);
  assert.equal(rebuildListingDraft({ description: marks(31), tags: [], identityBundle: fixtureIdentityBundle({ claim: producer, signBytes: () => Buffer.alloc(64) }, 0), listingId: 'item', listingVersion: 1, displayName: 'd', publicEndpoint: 'https://s.invalid', title: marks(31), category: 'cat', priceDem: '1', deadlineSecAfterCommit: 60, notBefore: 0, notAfter: 1000 }).offering.description, marks(31));
  storedListingMessage({ offering: { description: marks(31) } });
  const draft = buildListingDraft({ description: marks(30), title: 'Title', tags: [], listingId: 'item', listingVersion: 1,
    identityBundle: fixtureIdentityBundle({ claim: producer, signBytes: () => Buffer.alloc(64) }, 0, { sessionBound: false }),
    displayName: 'd', publicEndpoint: 'https://s.invalid', category: 'cat', priceDem: '1',
    notBefore: 0, notAfter: 1000, deadlineSecAfterCommit: 60 });
  listingSigningMessage(draft);
  assert.throws(() => listingSigningMessage({ offering: { description: marks(30) } }), /cannot be signed \(SIGNING-RECORD-INVALID\)/);
  assert.throws(() => listingSigningMessage({ offering: { description: marks(31) } }), refused);
});

test('new Listing titles are checked as built for each options object', () => {
  const options = { description: 'description', tags: [], listingId: 'item', listingVersion: 1, displayName: 'd',
    identityBundle: fixtureIdentityBundle({ claim: producer, signBytes: () => Buffer.alloc(64) }, 0),
    publicEndpoint: 'https://s.invalid', category: 'cat', priceDem: '1', notBefore: 0, notAfter: 1000, deadlineSecAfterCommit: 60 };
  for (const withTitle of [
    title => new Proxy({ ...options, title }, {}),
    title => ({ ...options, get title() { return title; } }),
    title => Object.defineProperty({ ...options }, 'title', { value: title }),
    title => Object.assign(Object.create({ title }), options),
  ]) {
    assert.equal(buildListingDraft(withTitle(marks(30))).offering.title, marks(30));
    assert.throws(() => buildListingDraft(withTitle(marks(31))), refused);
    assert.equal(rebuildListingDraft(withTitle(marks(31))).offering.title, marks(31));
  }
});

for (const [kind, wrap] of [
  ['Proxy', text => new Proxy([text], {})],
  ['getter', text => Object.defineProperty([], 0, { enumerable: true, get: () => text })],
]) {
  test(`new Listing tags from a ${kind} are checked and stored as plain values`, () => {
    const options = { description: 'description', title: 'Title', listingId: 'item', listingVersion: 1, displayName: 'd',
      identityBundle: fixtureIdentityBundle({ claim: producer, signBytes: () => Buffer.alloc(64) }, 0),
      publicEndpoint: 'https://s.invalid', category: 'cat', priceDem: '1', notBefore: 0, notAfter: 1000, deadlineSecAfterCommit: 60 };
    assert.throws(() => buildListingDraft({ ...options, tags: wrap(marks(31)) }), refused);
    const tags = wrap(marks(30));
    const draft = buildListingDraft({ ...options, tags });
    assert.notEqual(draft.offering.tags, tags);
    assert.equal(Object.getOwnPropertyDescriptor(draft.offering.tags, 0).value, marks(30));
    assert.deepEqual(rebuildListingDraft({ ...options, tags: wrap(marks(31)) }).offering.tags, [marks(31)]);
  });
}

test('a producer delivers reports with more than thirty marks and retained reports keep their bytes', () => {
  const report = deliver(marks(30));
  assert.equal(report.content.text, marks(30));
  const longReport = deliver(marks(31));
  assert.equal(longReport.content.text, marks(31));
  const saved = { ...report, content: { ...report.content, text: marks(31) } };
  assert.equal(isDevnetPurchasedReport(saved), true);
  assert.equal(saved.content.text, marks(31));
});

test('session commands apply the inner route text policy to the payload only', async () => {
  const { DACS_SELLER_HTTP_PATHS: paths, DACS_SELLER_SESSION_PATHS: sessions } = await import('@kynesyslabs/dacs/wire');
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  function check(route, count, outer = {}, inner = {}) {
    const body = { requestId: 'cmd', capability: 'cap', ...outer,
      body: { jobId: agreement.jobId, route, payload: { text: marks(count) }, ...inner } };
    checkRequestText({ path: sessions.commands, body, rawBody: Buffer.from(JSON.stringify(body)) });
  }
  for (const route of [paths.payments, paths.bundleRequest, paths.bundleCountersignature, paths.bundleBuyerCopy]) {
    check(route, 31);
    assert.throws(() => check(route, 31, { requestId: marks(31) }), refused);
    assert.throws(() => check(route, 31, {}, { jobId: marks(31) }), refused);
  }
  for (const route of [paths.proposals, paths.commitments, '/unknown', undefined]) {
    check(route, 30);
    assert.throws(() => check(route, 31), refused);
  }
});

test('the HTTP handler checks escaped member names and values before opening a request', async t => {
  const { world, PATHS } = await import('./helpers/wire-routes-world.mjs');
  const w = await world(t);
  const post = text => w.send(PATHS.proposals, { text, header: 'invalid' });
  const raw = n => '{"items":[{"' + '\\u0315'.repeat(n) + '":"' + '\\u0315'.repeat(n) + '"}]}';
  assert.equal((await post(raw(30))).status, 401);
  assert.equal((await w.send(PATHS.payments, { text: raw(31), header: 'invalid' })).status, 401);
  const before = w.journalFiles();
  for (const text of [raw(31), JSON.stringify({ value: marks(31) }), JSON.stringify({ [marks(31)]: null })]) {
    const answer = await post(text);
    assert.equal(answer.status, 400);
    assert.equal(answer.signed, false);
    assert.equal(answer.body.error, refused.code);
  }
  assert.deepEqual(w.journalFiles(), before);
});

test('a retained job admits its own proposal text after restart and checks every other member', async () => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const jobId = agreement.jobId, proposal = { plan: { draft: { jobId, description: marks(31) } } };
  const saved = JSON.stringify({ jobId, proposal, agreement, payment: { status: 'payment-evidenced' } });
  const agent = { durableSessionOf: id => id === jobId ? JSON.parse(saved) : null };
  const ask = body => checkRequestText({ agent, path: '/dacs/v1/agreements/proposals', body, rawBody: Buffer.from(JSON.stringify(body)) });
  const body = { transportIdentity: { jobId }, proposal };
  ask(body);
  assert.throws(() => ask({ ...body, other: marks(31) }), refused);
  assert.throws(() => ask({ ...body, transportIdentity: { jobId: '1'.repeat(26) } }), refused);
  assert.throws(() => ask({ ...body, proposal: { ...proposal, extra: marks(32) } }), refused);
  assert.throws(() => ask({ jobId, signedProjectionText: '{"s":"' + '\\u0315'.repeat(31) + '"}' }), refused);
});

for (const [route, field, savedField] of [
  ['proposals', 'proposal', 'proposal'],
  ['proposals', 'buyerIdentityBundle', 'buyerBundle'],
  ['context', 'buyerIdentityBundle', 'buyerBundle'],
]) {
  test(`compare the complete saved ${field} in canonical form on ${route}`, async () => {
    const { checkRequestText } = await import('../src/dacs/request-text.mjs');
    const jobId = agreement.jobId, value = { label: 'e\u0301', note: marks(31) };
    const saved = { ...value, label: 'é' };
    const ask = row => checkRequestText({
      agent: { durableSessionOf: () => row }, path: '/dacs/v1/agreements/' + route, body: { jobId, [field]: value },
    });
    assert.throws(() => ask({ jobId }), refused);
    assert.throws(() => ask({ jobId, get [savedField]() { throw new Error('unreadable'); } }), refused);
    assert.throws(() => ask({ jobId, [savedField]: { ...saved, label: 'e' } }), refused);
    ask({ jobId, [savedField]: saved });
  });
}

test('a paid session reopens with its original report and completes from those bytes', async t => {
  const { durableFixture } = await import('./helpers/durable-state-fixture.mjs');
  const { canonicalize } = await import('@kynesyslabs/dacs');
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const f = await durableFixture(t);
  const jobId = agreement.jobId, text = marks(31);
  const report = deliver('test');
  report.content.text = text;
  const canonical = canonicalize(report);
  const proposal = { plan: { draft: { jobId, description: text } } };
  const payment = { status: 'payment-evidenced', settlementId: report.settlementId };
  await f.store.withJob(jobId, () => f.store.saveSession({ jobId, payment, proposal,
    deliverySentReport: { settlementId: payment.settlementId, canonical } }));
  f.store.close();
  const next = await f.reopen();
  try {
    const body = { proposal, transportIdentity: { jobId } };
    checkRequestText({ path: '/dacs/v1/agreements/proposals', agent: { durableSessionOf: next.loadSession }, body, rawBody: Buffer.from(JSON.stringify(body)) });
    await next.withJob(jobId, () => {
      const row = next.loadSession(jobId);
      assert.deepEqual(row.payment, payment);
      assert.equal(row.deliverySentReport.canonical, canonical);
      const retained = JSON.parse(row.deliverySentReport.canonical);
      assert.equal(isDevnetPurchasedReport(retained, { jobId, producer }), true);
      assert.equal(retained.content.text, text);
      next.saveSession({ ...row, deliveryReady: { reportHash: contentHash(retained) } });
    });
    assert.equal(next.loadSession(jobId).deliveryReady.reportHash, contentHash(report));
  } finally { next.close(); }
});

test('session requests and commands match the bytes kept by their own route', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_SESSION_PATHS: paths } = await import('@kynesyslabs/dacs/wire');
  const { savedSessionBytes } = await import('../src/dacs/request-text.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE seller_delegated_answers (seller, requestId, route, bodyHash)');
    db.exec('CREATE TABLE delegated_command_requests (capabilityDigest, requestId, jobId, route, bodyHash)');
    const session = { requestId: 'session', note: marks(31) }, bytes = Buffer.from(canonicalize(session));
    const match = (path, body, raw) => savedSessionBytes(db, producer, path, body, raw);
    db.prepare('INSERT INTO seller_delegated_answers VALUES (?,?,?,?)').run(producer, session.requestId, paths.identity, sha256Hex(bytes));
    assert.equal(match(paths.identity, session, bytes), true);
    assert.equal(match(paths.bootstrap, session, bytes), false);
    assert.equal(match(paths.identity, session, Buffer.concat([bytes, Buffer.from(' ')])), false);
    const unsigned = { requestId: 'command', capability: 'fixture', body: { jobId: agreement.jobId, route: 'payment', payload: session } };
    const bodyHash = sha256Hex(canonicalize(unsigned));
    db.prepare('INSERT INTO delegated_command_requests VALUES (?,?,?,?,?)').run(sha256Hex(unsigned.capability), unsigned.requestId, agreement.jobId, 'payment', bodyHash);
    const send = value => {
      const raw = Buffer.from(canonicalize(value));
      return match(paths.commands, JSON.parse(raw), raw);
    };
    assert.equal(send({ ...unsigned, bodyHash }), true);
    assert.equal(send({ ...unsigned, bodyHash, extra: marks(31) }), false);
  } finally { db.close(); }
});

test('explicit resume scope header enforces the combining-mark limit before normalization', async (t) => {
  const { carryResumeScope, EXPLICIT_RESUME_SCOPE_HEADER } = await import('../src/dacs/explicit-resume.mjs');
  const over = marks(31);
  const normalize = t.mock.method(String.prototype, 'normalize');
  for (const scope of [{ hash: '0'.repeat(64), lane: over, operationId: 'op' }, { hash: '0'.repeat(64), lane: 'lane', operationId: over }]) {
    const header = Buffer.from(JSON.stringify(scope), 'utf8').toString('base64url');
    assert.throws(() => carryResumeScope({ [EXPLICIT_RESUME_SCOPE_HEADER]: header }), { code: 'bad_request', status: 400 });
  }
  assert.equal(normalize.mock.callCount(), 0);
});

test('saved job agreements inside projections, commitments, and commands match without allowing extra marks', async () => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const jobId = agreement.jobId;
  const savedAgreement = { jobId, title: marks(31) };
  const projection = { hash: '0'.repeat(64), content: { data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', data: savedAgreement }] } };
  const projectionText = JSON.stringify(projection);
  const agent = { durableSessionOf: id => id === jobId ? { jobId, agreement: savedAgreement } : null };
  const ask = (path, body) => checkRequestText({ agent, path, body, rawBody: Buffer.from(JSON.stringify(body)) });
  ask('/dacs/v1/commitments', { jobId, signedProjection: projection });
  ask('/dacs/v1/commitments', { jobId, signedProjectionText: projectionText });
  ask('/dacs/v1/commitments/signature', { jobId, agreement: savedAgreement, signedProjection: projection });
  ask('/dacs/v1/commitments/signature', { jobId, agreement: savedAgreement, signedProjectionText: projectionText });
  assert.throws(() => ask('/dacs/v1/commitments', { jobId, signedProjection: { ...projection, extra: marks(31) } }), refused);
  assert.throws(() => ask('/dacs/v1/commitments', { jobId, signedProjectionText: JSON.stringify({ ...projection, extra: marks(31) }) }), refused);
  assert.throws(() => ask('/dacs/v1/commitments', { jobId, signedProjection: { content: { data: ['storageProgram', { data: { jobId, title: marks(32) } }] } } }), refused);

  const { DatabaseSync } = await import('node:sqlite');
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_SESSION_PATHS: sessions } = await import('@kynesyslabs/dacs/wire');
  const { savedSessionBytes } = await import('../src/dacs/request-text.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE seller_delegated_answers (seller, requestId, route, bodyHash)');
    db.exec('CREATE TABLE delegated_command_requests (capabilityDigest, requestId, jobId, route, bodyHash)');
    // Keys "2" and "10" verify JCS lexicographic ordering ("10" before "2") without NFC normalization.
    const unsigned = { requestId: 'cmd-keys', capability: 'cap', body: { jobId, route: '/dacs/v1/commitments', payload: { '2': 'two', '10': 'ten', note: marks(31) } } };
    const bodyHash = sha256Hex(canonicalize(unsigned));
    db.prepare('INSERT INTO delegated_command_requests VALUES (?,?,?,?,?)').run(sha256Hex(unsigned.capability), unsigned.requestId, jobId, '/dacs/v1/commitments', bodyHash);
    const canonicalBytes = Buffer.from(canonicalize({ ...unsigned, bodyHash }));
    assert.equal(savedSessionBytes(db, producer, sessions.commands, JSON.parse(canonicalBytes), canonicalBytes), true);
    const v8OrderBytes = Buffer.from(JSON.stringify({ ...unsigned, bodyHash }));
    assert.notDeepEqual(v8OrderBytes, canonicalBytes);
    assert.equal(savedSessionBytes(db, producer, sessions.commands, JSON.parse(v8OrderBytes), v8OrderBytes), false);
    // An unknown requestId returns false without hashing rawBody.
    assert.equal(savedSessionBytes(db, producer, sessions.commands, { ...unsigned, requestId: 'missing', bodyHash }, canonicalBytes), false);
  } finally { db.close(); }
});

test('unauthenticated over-limit wire requests skip journal reads and body hashing when no saved row exists', async (t) => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const { createHash } = await import('node:crypto');
  const { default: fs } = await import('node:fs');
  const stat = t.mock.method(fs, 'lstatSync', () => { assert.fail('journal must not be read'); });
  const hashSpy = t.mock.method(createHash('sha256').constructor.prototype, 'update');
  const body = { jobId: agreement.jobId, note: marks(31) };
  const rawBody = Buffer.from(JSON.stringify(body));
  const header = Buffer.from(JSON.stringify({ payload: { seller: producer, path: '/dacs/v1/commitments', jobId: agreement.jobId, bodyHash: '0'.repeat(64) } })).toString('base64url');
  const wire = { signer: { claim: producer }, journal: {}, store: { purchaseProfile: () => null } };
  const agent = { durableSessionOf: () => null, transportAgreementOf: () => null };
  assert.throws(() => checkRequestText({ wire, agent, path: '/dacs/v1/commitments', header, body, rawBody }), refused);
  assert.equal(stat.mock.callCount(), 0);
  assert.equal(hashSpy.mock.callCount(), 0);
});

test('savedSessionBytes rejects non-canonical raw bytes and checkRequestText checks open attempts and session tables', async (t) => {
  const { checkRequestText, savedSessionBytes } = await import('../src/dacs/request-text.mjs');
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_SESSION_PATHS: sessions, DACS_SELLER_HTTP_PATHS: paths, openWireRequestJournal } = await import('@kynesyslabs/dacs/wire');
  const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
  const { mkdirSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'TEST-req-text-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSellerTransportStore({ path: join(dir, 'store.sqlite') });
  const { db } = sellerStoreInternals(store);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS seller_delegated_answers (seller TEXT, requestId TEXT, route TEXT, bodyHash TEXT)');
    db.exec('CREATE TABLE IF NOT EXISTS delegated_command_requests (capabilityDigest TEXT, requestId TEXT, jobId TEXT, route TEXT, bodyHash TEXT)');
    const unsigned = { requestId: 'cmd-raw', capability: 'cap', body: { jobId: agreement.jobId, route: paths.commitments, payload: { note: marks(31) } } };
    const bodyHash = sha256Hex(canonicalize(unsigned));
    db.prepare('INSERT INTO delegated_command_requests VALUES (?,?,?,?,?)').run(sha256Hex(unsigned.capability), unsigned.requestId, agreement.jobId, paths.commitments, bodyHash);
    const full = { ...unsigned, bodyHash };
    const rawCanonical = Buffer.from(canonicalize(full));
    const rawWithSpace = Buffer.concat([rawCanonical, Buffer.from(' ')]);
    assert.equal(savedSessionBytes(db, producer, sessions.commands, full, rawWithSpace), false);
    const journalDir = join(dir, 'journal');
    mkdirSync(journalDir, { mode: 0o700 });
    const wire = { signer: { claim: producer }, store, journal: openWireRequestJournal(journalDir, { leaseMs: 60000 }) };
    const agent = { durableSessionOf: () => null, transportAgreementOf: () => null };
    checkRequestText({ wire, agent, path: sessions.commands, header: undefined, body: full, rawBody: rawCanonical });
    assert.throws(() => checkRequestText({ wire, agent, path: sessions.commands, header: undefined, body: full, rawBody: rawWithSpace }), refused);

    const sessionReq = { requestId: 'sess-1', note: marks(31) };
    const sessionRaw = Buffer.from(canonicalize(sessionReq));
    db.prepare('INSERT INTO seller_delegated_answers VALUES (?,?,?,?)').run(producer, sessionReq.requestId, sessions.identity, sha256Hex(sessionRaw));
    checkRequestText({ wire, agent, path: sessions.identity, header: undefined, body: sessionReq, rawBody: sessionRaw });
    assert.throws(() => checkRequestText({ wire, agent, path: sessions.identity, header: undefined, body: { ...sessionReq, note: marks(32) }, rawBody: Buffer.from(canonicalize({ ...sessionReq, note: marks(32) })) }), refused);

    const attemptBody = { jobId: agreement.jobId, note: marks(31) };
    const attemptRaw = Buffer.from(canonicalize(attemptBody));
    const payload = { seller: producer, path: paths.commitments, jobId: agreement.jobId, bodyHash: sha256Hex(attemptRaw), '2': 'two', '10': 'ten' };
    const header = Buffer.from(canonicalize({ payload })).toString('base64url');
    const knownAgent = { durableSessionOf: id => id === agreement.jobId ? { jobId: agreement.jobId } : null, transportAgreementOf: () => null };
    assert.throws(() => checkRequestText({ wire, agent: knownAgent, path: paths.commitments, header, body: attemptBody, rawBody: attemptRaw }), refused);
    // A matching open attempt is allowed, while a differing body hash is refused.
    const { journalStore, reserveEffect } = await import('../../../dist/wire/journal.js');
    reserveEffect(journalStore(wire.journal), { key: 'a'.repeat(64), binding: 'b'.repeat(64), requestHash: sha256Hex(canonicalize(payload)),
      seller: producer, jobId: agreement.jobId, path: paths.commitments });
    checkRequestText({ wire, agent: knownAgent, path: paths.commitments, header, body: attemptBody, rawBody: attemptRaw });
    const badRaw = Buffer.from(canonicalize({ ...attemptBody, note: marks(32) }));
    assert.throws(() => checkRequestText({ wire, agent: knownAgent, path: paths.commitments, header, body: { ...attemptBody, note: marks(32) }, rawBody: badRaw }), refused);

    // Saved command job matches the saved agreement inside payload, checks rest/projections/jobId match, and context bundle matches retained challenge.
    const savedAgreement = { jobId: agreement.jobId, title: marks(31) };
    const proj = { content: { data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', data: savedAgreement }] } };
    const cmdAgent = { durableSessionOf: id => id === agreement.jobId ? { jobId: agreement.jobId, agreement: savedAgreement } : null, transportAgreementOf: () => null };
    const cmd = (innerPayload, innerJobId = agreement.jobId) => {
      const body = { requestId: 'cmd-job', capability: 'cap', body: { jobId: innerJobId, route: paths.commitments, payload: innerPayload } };
      return checkRequestText({ wire, agent: cmdAgent, path: sessions.commands, header: undefined, body, rawBody: Buffer.from(canonicalize(body)) });
    };
    cmd({ jobId: agreement.jobId, signedProjectionText: JSON.stringify(proj) });
    assert.throws(() => cmd({ jobId: agreement.jobId, signedProjectionText: JSON.stringify({ ...proj, extra: marks(31) }) }), refused);
    assert.throws(() => cmd({ jobId: agreement.jobId, extra: marks(31), signedProjectionText: JSON.stringify(proj) }), refused);
    assert.throws(() => cmd({ jobId: '1'.repeat(26), signedProjectionText: JSON.stringify(proj) }), refused);

    const nonce = 'c'.repeat(64);
    const buyerBundle = { sessionNonce: nonce, note: marks(31), label: 'e\u0301' };
    db.prepare('INSERT INTO kit_accepted_challenges VALUES (?, ?)').run(nonce, JSON.stringify({ jobId: agreement.jobId, accepted: { buyerBundleText: canonicalize(buyerBundle) } }));
    const ctxBody = { jobId: agreement.jobId, buyerIdentityBundle: buyerBundle };
    const proposal = (payload, path = paths.proposals) => {
      const body = path === sessions.commands
        ? { requestId: 'cmd-bundle', capability: 'cap', body: { jobId: agreement.jobId, route: paths.proposals, payload } }
        : payload;
      checkRequestText({ wire, agent: {}, path, body, rawBody: Buffer.from(JSON.stringify(body)) });
    };
    for (const path of [paths.proposals, sessions.commands]) {
      proposal(ctxBody, path);
      assert.throws(() => proposal({ ...ctxBody, buyerIdentityBundle: { ...buyerBundle, note: marks(32) } }, path), refused);
      assert.throws(() => proposal({ ...ctxBody, extra: marks(31) }, path), refused);
      assert.throws(() => proposal({ ...ctxBody, buyerIdentityBundle: { ...buyerBundle, sessionNonce: 'd'.repeat(64) } }, path), refused);
    }
    assert.throws(() => proposal({ ...ctxBody, jobId: '1'.repeat(26) }), refused);
    checkRequestText({ wire, agent: knownAgent, path: paths.context, header: undefined, body: ctxBody, rawBody: Buffer.from(canonicalize(ctxBody)) });
    assert.throws(() => checkRequestText({ wire, agent: knownAgent, path: paths.context, header: undefined, body: { ...ctxBody, extra: marks(31) }, rawBody: Buffer.from(canonicalize({ ...ctxBody, extra: marks(31) })) }), refused);
    db.prepare('UPDATE kit_accepted_challenges SET value = ? WHERE nonce = ?').run('{', nonce);
    assert.throws(() => proposal(ctxBody), refused);
  } finally { store.close(); }
});

test('exported kit client skips combining-mark checks on payment and bundle answers while checking pre-payment routes', async () => {
  const { createSellerAgentClient } = await import('../src/dacs/seller-http.mjs');
  const over = JSON.stringify({ note: marks(31) });
  const client = createSellerAgentClient({
    url: 'http://127.0.0.1:1',
    fetchImpl: async () => new Response(over, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  for (const call of [
    () => client.submitPayment({}),
    () => client.bundleRequest(agreement.jobId),
    () => client.countersign(agreement.jobId, 'sig'),
    () => client.confirmBuyerCopy(agreement.jobId),
  ]) {
    assert.deepEqual(await call(), { note: marks(31) });
  }
  for (const call of [
    () => client.propose({}),
    () => client.agreementState({}),
    () => client.commit(agreement.jobId),
    () => client.contextChallenge({}),
  ]) {
    await assert.rejects(call, { name: 'SellerUnavailableError' });
  }
});

test('kit reads return the stored proposal, context Listing and commitment CREATE and check adjacent fields', async () => {
  const { createSellerAgentClient } = await import('../src/dacs/seller-http.mjs');
  const { finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
  let reply;
  const client = createSellerAgentClient({ url: 'http://127.0.0.1:1', commitOnSignature: true,
    fetchImpl: async () => new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } }) });
  const title = marks(31), jobId = agreement.jobId;
  const state = { proposal: { plan: { draft: { jobId, title } } }, contribution: {} };
  const context = { disposition: 'present', value: { input: { verifiedListing: { listing: { title } } } } };
  const committed = { status: 'committed', publicSignedCreates: { [finalityCommitmentAddress(jobId)]: JSON.stringify({ title }) } };
  for (const [call, answer] of [
    [() => client.agreementState({ jobId }), state],
    [() => client.agreementContext({}), context],
    [() => client.commit(jobId), committed],
  ]) {
    reply = answer;
    assert.deepEqual(await call(), answer);
    reply = { ...answer, note: title };
    await assert.rejects(call(), { name: 'SellerUnavailableError' });
  }
  reply = state;
  await assert.rejects(client.propose({}), { name: 'SellerUnavailableError' });
  reply = committed;
  await assert.rejects(client.commitOnSignature(jobId, {}, {}), { name: 'SellerUnavailableError' });
});

test('a retained wire attempt admits only its complete request when a CREATE also matches the job', async t => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { openWireRequestJournal } = await import('@kynesyslabs/dacs/wire');
  const { journalStore, reserveEffect } = await import('../../../dist/wire/journal.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commit-text-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wire = { signer: { claim: producer }, journal: openWireRequestJournal(dir, { leaseMs: 60000 }) };
  const path = '/dacs/v1/commitments', jobId = agreement.jobId, saved = { jobId, title: marks(31) };
  const agent = { transportAgreementOf: id => id === jobId ? saved : null };
  const body = { jobId, signedProjection: { content: { data: ['storageProgram', { data: saved }] } }, note: marks(31) };
  const rawBody = Buffer.from(canonicalize(body));
  const payload = { seller: producer, path, jobId, bodyHash: sha256Hex(rawBody) };
  const header = Buffer.from(canonicalize({ payload })).toString('base64url');
  const ask = (value) => checkRequestText({ wire, agent, path, header, body: value, rawBody: Buffer.from(canonicalize(value)) });
  assert.throws(() => ask(body), refused);
  reserveEffect(journalStore(wire.journal), { key: 'a'.repeat(64), binding: 'b'.repeat(64), requestHash: sha256Hex(canonicalize(payload)),
    seller: producer, jobId, path });
  ask(body);
  assert.throws(() => ask({ ...body, note: marks(32) }), refused);
});

test('saved buyer bundles and transport Agreements match the job and reuse one canonical copy', async t => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const jobId = agreement.jobId, buyerBundle = { label: marks(31) };
  let saved = { jobId, label: 'stored label', title: 'e\u0301' + marks(30) };
  const agent = {
    durableSessionOf: id => id === jobId ? { jobId, buyerBundle } : null,
    transportAgreementOf: id => id === jobId ? structuredClone(saved) : null,
  };
  const ask = (path, body) => checkRequestText({ agent, path, body, rawBody: Buffer.from(JSON.stringify(body)) });
  ask('/dacs/v1/agreements/proposals', { jobId, buyerIdentityBundle: buyerBundle });
  assert.throws(() => ask('/dacs/v1/agreements/proposals', { jobId, buyerIdentityBundle: { label: marks(32) } }), refused);
  const commit = value => ask('/dacs/v1/commitments/signature', { jobId, agreement: value });
  const canonical = { ...saved, title: saved.title.normalize('NFC') };
  const normalize = t.mock.method(String.prototype, 'normalize');
  commit(canonical);
  const reads = () => normalize.mock.calls.filter(call => String(call.this) === 'stored label').length;
  const first = reads();
  assert.ok(first > 0);
  for (const n of [32, 33]) assert.throws(() => commit({ ...canonical, title: marks(n) }), refused);
  assert.equal(reads(), first);
  saved = { ...saved, label: 'another stored label' };
  assert.throws(() => commit(canonical), refused);
});

test('a delegated commitment checks every copy in a storage edit and its surrounding fields', async t => {
  const { checkRequestText } = await import('../src/dacs/request-text.mjs');
  const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { createSellerTransportStore } = await import('../src/dacs/seller-transport-auth.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commit-command-'));
  const store = createSellerTransportStore({ path: join(dir, 'store.sqlite') });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const jobId = agreement.jobId, saved = { jobId, title: marks(31) };
  const agent = { transportAgreementOf: id => id === jobId ? saved : null };
  const variables = { data: saved };
  const projection = { content: { data: ['storageProgram', variables], gcr_edits: [{ context: { data: { variables: { ...variables } } } }] } };
  const ask = payload => {
    const body = { requestId: 'command', capability: 'cap', body: { jobId, route: '/dacs/v1/commitments', payload } };
    checkRequestText({ wire: { store, signer: { claim: producer } }, agent, path: DACS_SELLER_SESSION_PATHS.commands, body, rawBody: Buffer.from(JSON.stringify(body)) });
  };
  ask({ jobId, signedProjection: projection });
  ask({ jobId, signedProjectionText: JSON.stringify(projection) });
  projection.content.gcr_edits[0].context.data.variables.data = { ...saved, title: marks(32) };
  assert.throws(() => ask({ jobId, signedProjection: projection }), refused);
  assert.throws(() => ask({ jobId, signedProjectionText: JSON.stringify(projection) }), refused);
});

test('kit context accepts the Listing seller identity and checks the rest of the seller', async () => {
  const { createSellerAgentClient } = await import('../src/dacs/seller-http.mjs');
  const identity = { claims: [{ metadata: { label: marks(31) } }] };
  const seller = { identityBundle: structuredClone(identity) };
  const input = { verifiedListing: { listing: { seller: { identity } } }, seller };
  const reply = { disposition: 'present', value: { input } };
  const client = createSellerAgentClient({ url: 'http://127.0.0.1:1',
    fetchImpl: async () => Response.json(reply) });
  assert.deepEqual(await client.agreementContext({}), reply);
  seller.note = marks(31);
  await assert.rejects(client.agreementContext({}), { name: 'SellerUnavailableError' });
  delete seller.note;
  seller.identityBundle.extra = true;
  await assert.rejects(client.agreementContext({}), { name: 'SellerUnavailableError' });
});

test('kit state checks contributions and other proposal fields beside the retained plan', async () => {
  const { createSellerAgentClient } = await import('../src/dacs/seller-http.mjs');
  const proposal = { plan: { draft: { title: marks(31) } }, buyerContribution: { note: marks(30) } };
  const client = createSellerAgentClient({ url: 'http://127.0.0.1:1',
    fetchImpl: async () => Response.json({ proposal }) });
  const read = () => client.agreementState({ jobId: agreement.jobId });
  assert.deepEqual(await read(), { proposal });
  proposal.buyerContribution.note = marks(31);
  await assert.rejects(read(), { name: 'SellerUnavailableError' });
  proposal.buyerContribution.note = marks(30);
  proposal.extra = marks(31);
  await assert.rejects(read(), { name: 'SellerUnavailableError' });
});
