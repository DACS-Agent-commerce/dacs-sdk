import test from 'node:test';
import assert from 'node:assert/strict';
import { createSellerHttpsClient } from '../src/dacs/seller-http.mjs';
import { createSellerSessionCommandClient } from '../src/dacs/seller-session-command-client.mjs';
import { checkSellerAnswer, hasOrderPayment } from '../src/dacs/seller-answer-text.mjs';

const endpoint = 'https://seller.example.invalid';
const bytes = n => Buffer.from('{"items":[{"' + '\\u0315'.repeat(n) + '":"' + '\\u0315'.repeat(n) + '"}]}');
const response = body => ({ body, headers: { 'content-type': 'application/json' }, status: 200 });
const code = 'canonical.combining_mark_limit';

test('seller wire answers admit thirty marks before authentication and classification', async () => {
  let calls = 0, body = bytes(30);
  const client = createSellerHttpsClient({ publicEndpoint: endpoint,
    connector: { send: async () => response(body) },
    authentication: {
      request: () => ({ header: 'fixture', payload: {}, transmitGuards: { prepareTransmit() {}, beforeTransmit() {} } }),
      verifyResponse: () => { calls++; return { body: JSON.parse(body) }; },
    },
  });
  assert.deepEqual(await client.contextChallenge({}), JSON.parse(body));
  body = bytes(31);
  await assert.rejects(client.contextChallenge({}), { answerClass: 'unknown' });
  assert.equal(calls, 1);
});

test('new session and discovery answers and embedded CREATEs use the same text check', async () => {
  const attempt = { text: '{}', check() {}, finish() { assert.fail('an unverified answer cannot finish'); } };
  let body = bytes(31);
  const client = createSellerSessionCommandClient({ endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => response(body) }, requestRecords: { start: () => attempt },
    admission: { binding: {}, currentLocal: () => ({}) } });
  await assert.rejects(client.begin({ body: {} }), { code });
  body = bytes(30);
  await assert.rejects(client.begin({ body: {} }), error => error.code === 'seller_session_answer_invalid');
  checkSellerAnswer(body, 4096);
  assert.throws(() => checkSellerAnswer(bytes(31), 4096), { code });
  for (const n of [30, 31]) {
    const check = () => checkSellerAnswer(Buffer.from(JSON.stringify({ result: { answer: { signedProjection: bytes(n).toString() } } })));
    if (n === 30) check();
    else assert.throws(check, { code });
  }
});

test('a paid purchase reopens with its sealed answer and projects its completed report', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PURCHASE_STATE_SCHEMA, createSqlitePurchaseStore, createPurchaseOperations } = await import('../src/index.mjs');
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const { sealedSessionAnswer, storedSessionReplay, sessionSnapshot } = await import('../src/dacs/seller-session-records.mjs');
  const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const dir = mkdtempSync(join(tmpdir(), 'purchase-text-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'purchase.sqlite');
  const operations = db => createPurchaseOperations({ db, store: createSqlitePurchaseStore(), handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86400000 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA synchronous=EXTRA');
  const body = bytes(31), path = DACS_SELLER_SESSION_PATHS.begin, key = 'session:retained', bodyHash = sha256Hex('{}');
  const answer = sealedSessionAnswer(key, path, bodyHash, sessionSnapshot(path, { status: 200, body, headers: { 'x-dacs-session-answer': 'fixture' } }));
  const report = { content: { text: '\u0315'.repeat(31) } };
  let operation;
  try {
    db.exec(PURCHASE_STATE_SCHEMA);
    db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('buyer', 'test', 'buyer', new Date().toISOString());
    ({ operation } = operations(db).createIdempotent({ accountId: 'buyer', kind: 'purchase', request: {}, idempotencyKey: 'key',
      status: 'settled_verified', terms: { protocol: { jobId: '0'.repeat(26) } }, termsHash: 'f'.repeat(64), expiresAt: new Date().toISOString(),
      state: { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true }, delivery: { status: 'delivered', report },
        sellerRequests: { [key]: { path, bodyHash, answer } } } } }));
  } finally { db.close(); }
  const restart = new DatabaseSync(dbPath);
  restart.exec('PRAGMA synchronous=EXTRA');
  try {
    const saved = operations(restart).get('buyer', operation.id), view = protocolView(saved);
    assert.equal(view.stage, 'completed');
    assert.deepEqual(view.delivery.report, report);
    const replay = storedSessionReplay(saved.state.protocol.sellerRequests[key], key, path);
    assert.deepEqual(Buffer.from(replay.body), body);
    assert.throws(() => checkSellerAnswer(replay.body), { code });
  } finally { restart.close(); }
});

test('a storage program returns retained Listing text unchanged', async () => {
  const { createDemosChainReader } = await import('../src/dacs/chain.mjs');
  const data = { offering: { title: '\u0315'.repeat(31) } };
  const chain = createDemosChainReader({ rpcUrl: 'https://rpc.invalid', network: 'testnet',
    fetchImpl: async () => Response.json({ success: true, data }) });
  const result = await chain.readStorageProgram('stor-' + '0'.repeat(40));
  assert.equal(result.status, 'found');
  assert.deepEqual(result.data, data);
});

test('selection checks both Listing sources before their first hash or comparison', async t => {
  const { createListingVerifier } = await import('../src/dacs/verification.mjs');
  const { verifyNewListing } = await import('../src/util/purchase-text.mjs');
  const allowed = '\u0315'.repeat(30), refused = allowed + '\u0315';
  const query = { listingId: 'item', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) };
  let title = refused, reads = 0;
  const verifier = createListingVerifier({
    directory: { findSummary: async () => ({ anchor: { locator: 'test' } }), getListingDetail: async () => ({ title }) },
    chain: { readStorageProgram: async () => { reads++; return { status: 'found', data: { title: refused } }; } },
  });
  const normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(verifyNewListing(verifier, query), { code });
  assert.equal(reads, 0);
  title = allowed;
  await assert.rejects(verifyNewListing(verifier, query), { code });
  assert.equal(reads, 1);
  assert.equal(normalize.mock.calls.some(call => String(call.this) === refused), false);
});

test('stored session bytes reach proof verification without a send or another finish', async () => {
  const client = createSellerSessionCommandClient({
    endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send() { assert.fail('the retained answer is local'); } },
    requestRecords: { start: () => ({ text: '{}', replay: response(bytes(31)), finish() { assert.fail('already finished'); } }) },
    admission: { binding: {}, currentLocal: () => ({}) },
  });
  await assert.rejects(client.begin({ body: {} }), { code: 'seller_session_answer_invalid' });
});

test('both clients read answers with more than thirty marks on payment, post-payment, late, lookup and resume routes', async () => {
  const over = bytes(31), parsed = JSON.parse(over);
  let verified = 0, paid = false, resume = null;
  const auth = {
    request: () => ({ header: 'fixture', payload: {}, transmitGuards: { prepareTransmit() {}, beforeTransmit() {} } }),
    resumeProof: () => 'resume-proof',
    verifyResponse: () => { verified++; return { body: parsed }; },
  };
  const records = {
    paymentStarted: () => paid,
    start: () => ({ text: '{}', check() {}, finish() {} }),
  };
  const http = createSellerHttpsClient({ publicEndpoint: endpoint, connector: { send: async () => response(over) },
    authentication: auth, commitOnSignature: true, requestRecords: records, explicitResume: () => resume });
  for (const call of [() => http.submitPayment({}), () => http.bundleRequest('job'), () => http.countersign('job', 'sig'), () => http.confirmBuyerCopy('job')]) {
    assert.deepEqual(await call(), parsed);
  }
  await assert.rejects(http.agreementState({}), { admissionCode: code });
  paid = true;
  assert.deepEqual(await http.agreementState({}), parsed);
  paid = false;
  for (const call of [() => http.contextChallenge({}), () => http.propose({}), () => http.commit('job'), () => http.commitOnSignature('job', {}, {})]) {
    await assert.rejects(call, { admissionCode: code });
  }
  resume = { operationId: 'op', lane: 'lane', hash: '0'.repeat(64) };
  assert.deepEqual(await http.commit('job'), parsed);
  assert.equal(verified, 6);

  const sessionRecords = (route) => ({
    paymentStarted: () => paid,
    start: () => ({ text: JSON.stringify({ body: { route } }), check() {}, finish() {} }),
  });
  const sessionClient = (route) => createSellerSessionCommandClient({ endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => ({ ...response(over), headers: { 'content-type': 'application/json', 'x-dacs-session-answer': 'fixture' } }) },
    requestRecords: sessionRecords(route), admission: { binding: {}, currentLocal: () => ({}) } });
  const payments = '/dacs/v1/payments';
  for (const route of [payments, '/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy']) {
    await assert.rejects(sessionClient(route).command({ body: { body: { route } }, expected: {} }), { code: 'seller_command_answer_invalid' });
  }
  paid = false;
  await assert.rejects(sessionClient('/dacs/v1/agreements/state').command({ body: { body: { route: '/dacs/v1/agreements/state' } }, expected: {} }), { code });
  paid = true;
  await assert.rejects(sessionClient('/dacs/v1/agreements/state').command({ body: { body: { route: '/dacs/v1/agreements/state' } }, expected: {} }), { code: 'seller_command_answer_invalid' });
  paid = false;
  await assert.rejects(sessionClient('/dacs/v1/agreements/proposals').command({ body: { body: { route: '/dacs/v1/agreements/proposals' } }, expected: {} }), { code });
  await assert.rejects(sessionClient(payments).command({ body: { body: { route: payments } }, expected: {}, replayOnly: true }), { code: 'seller_command_answer_invalid' });
  await assert.rejects(sessionClient(payments).command({ body: { body: { route: payments } }, expected: {}, late: true }), { code: 'seller_session_answer_invalid' });
  await assert.rejects(sessionClient(payments).command({ body: { body: { route: payments } }, expected: {},
    explicitResumeScope: { operationId: 'op', lane: 'lane', hash: '0'.repeat(64) } }), { code: 'seller_command_answer_invalid' });

  assert.equal(hasOrderPayment({ status: 'agreement_pending', state: { protocol: {} } }), false);
  for (const row of [
    { status: 'payment_handoff' }, { status: 'broadcast_reported' }, { status: 'payment_uncertain' }, { status: 'payment_mismatch' }, { status: 'settled_verified' },
    { status: 'agreement_pending', state: { protocol: { transfer: { txHash: '0x1' } } } },
    { status: 'agreement_pending', state: { protocol: { sellerRequests: { [payments]: {} } } } },
    { status: 'agreement_pending', state: { protocol: { sellerSuspension: { path: payments } } } },
    { status: 'agreement_pending', state: { protocol: { delegatedCommandHandoffs: { r1: { route: payments } } } } },
  ]) {
    assert.equal(hasOrderPayment(row), true);
  }
});

test('header parsers check the combining-mark limit before normalization', async (t) => {
  const { verifySessionAnswer } = await import('../src/dacs/session-answer-proof.mjs');
  const over = '\u0315'.repeat(31);
  const normalize = t.mock.method(String.prototype, 'normalize');
  const body = Buffer.from('{}'), requestBytes = Buffer.from('{}');
  const proofHeader = JSON.stringify({
    bodyHash: '0'.repeat(64), endpoint, expiresAt: 2, issuedAt: 1, path: '/dacs/v1/sessions/begin',
    requestHash: '0'.repeat(64), requestId: over, seller: 'seller', signature: 'a'.repeat(86), status: 200, version: '1',
  });
  assert.throws(() => verifySessionAnswer({ header: proofHeader, status: 200, bodyBytes: body, requestBytes,
    requestId: 'r', path: '/dacs/v1/sessions/begin', endpoint, seller: 'seller', now: () => 1 }), { code: 'seller_session_answer_invalid' });
  const derivedHeader = Buffer.from(JSON.stringify({ envelope: { payload: { note: over }, signature: 'sig', delegation: {} }, request: {} }), 'utf8').toString('base64url');
  const payments = '/dacs/v1/payments';
  const client = createSellerSessionCommandClient({
    endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => ({ status: 200, body, headers: { 'content-type': 'application/json', 'x-dacs-seller-peer': 'fixture', 'x-dacs-derived-request': derivedHeader } }) },
    requestRecords: { start: () => ({ text: JSON.stringify({ body: { route: payments } }), check() {}, finish() {} }) },
    admission: { binding: {}, currentLocal: () => ({}) },
  });
  await assert.rejects(client.command({ body: { body: { route: payments } }, expected: {} }), { code: 'seller_command_answer_invalid' });
  assert.equal(normalize.mock.callCount(), 0);
});

test('seller-answer-text checks JSON.parse fallback, publicSignedCreates alone, and identical pre-payment replay exemption', async () => {
  const over = '\u0315'.repeat(31), ok = '\u0315'.repeat(30);
  // 9007199254740993 fails admitRawJson numeric profile while JSON.parse accepts it.
  assert.throws(() => checkSellerAnswer(Buffer.from(`{"n":9007199254740993,"t":"${over}"}`)), { code });
  checkSellerAnswer(Buffer.from(`{"n":9007199254740993,"t":"${ok}"}`));
  // publicSignedCreates alone (without signedProjection).
  checkSellerAnswer(Buffer.from(JSON.stringify({ result: { answer: { publicSignedCreates: { a: JSON.stringify({ t: ok }) } } } })));
  assert.throws(() => checkSellerAnswer(Buffer.from(JSON.stringify({ result: { answer: { publicSignedCreates: { a: JSON.stringify({ t: over }) } } } }))), { code });
  // Identical-answer exemption on a pre-payment route when attempt.replay.body matches byte-for-byte.
  const replayBody = bytes(31);
  const command = { scope: { agreementHash: null }, body: { route: '/dacs/v1/agreements/proposals' } };
  const client = createSellerSessionCommandClient({
    endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => response(replayBody) },
    requestRecords: { start: () => ({ text: JSON.stringify(command), replay: response(replayBody), check() {}, finish() {} }) },
    admission: { binding: {}, currentLocal: () => ({}) },
  });
  await assert.rejects(client.command({ body: command, expected: {}, replayOnly: false }), { code: 'seller_command_answer_invalid' });
});

test('purchase driver reaches prepare for a thirty-one-mark accountId so saved orders proceed and new orders are refused', async () => {
  const { driveCompletedPublicPurchase } = await import('../src/drive-completed-public-purchase.mjs');
  const { checkPurchaseInput } = await import('../src/util/purchase-text.mjs');
  const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
  const accountId = '\u0315'.repeat(31);
  const seller = 'did:demos:agent:' + 'a'.repeat(64);
  const address = '0x' + '1'.repeat(64);
  const listing = { listingId: 'item', version: 1, seller, contentHash: 'b'.repeat(64), endpoint, provenance: { source: 'test' } };
  const chain = { network: 'testnet', pinnedIdentity: 'id' };
  const saved = { id: 'op-1', accountId, status: 'settled_verified', terms: {
    listing: { listingId: listing.listingId, version: listing.version, contentHash: listing.contentHash },
    seller: { claim: seller }, buyer: { wallet: address }, network: chain.network, domain: { chainIdentity: chain.pinnedIdentity },
    protocol: { mode: OFFLINE_AGREEMENT_MODE, jobId: '0'.repeat(26) },
  } };
  const calls = [];
  const noop = async () => { throw new Error('stop after lookup'); };
  const service = (existing) => ({
    prepare: async (args) => {
      calls.push(args);
      checkPurchaseInput({ listingId: args.listingId, version: args.version, seller: args.seller, wallet: args.walletAddress, protocol: args.protocol }, args.accountId, args.idempotencyKey, existing);
      return { operation: saved };
    },
    portalOperation: async () => saved,
    portalEvidence: noop, agreementBeginRequest: noop, agreementBeginAccept: noop,
    agreementIdentity: noop, agreementDelegation: noop, agreementIdentityAccept: noop, agreementContextAccept: noop,
    agreementPlan: noop, agreementSubmit: noop, issueApprovalChallenge: noop, approve: noop, prepareHandoff: noop,
    nativePaymentLane: noop, reportWalletResult: noop, protocolRecheck: noop, verifyDeal: noop,
  });
  const base = {
    sellerOrigin: endpoint,
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: noop },
    wallet: { getPublicAccount: async () => ({ address }), request: noop },
    chain, listing, accountId,
    handoffTokenFor: () => 'tok',
    authorizePaidSend: async () => false,
  };
  await assert.rejects(driveCompletedPublicPurchase({ ...base, purchaseService: service(null) }), { code });
  assert.equal(calls.length, 1);
  // A saved order with matching coordinates passes checkPurchaseInput and moves past prepare.
  await assert.rejects(driveCompletedPublicPurchase({ ...base, purchaseService: service(saved) }), error => error.code !== code);
  assert.equal(calls.length, 2);
});

test('SR-2 Agreement consumer rejects over-limit chain text before normalization unless it matches the saved Agreement', async (t) => {
  const { createSellerSr2AgreementAnchor } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
  const over = '\u0315'.repeat(31);
  const artifact = { jobId: '0'.repeat(26), title: over };
  const record = { status: 'present', artifact, artifactKind: 'Agreement', receipt: { contentHash: '0'.repeat(64) } };
  const anchor = createSellerSr2AgreementAnchor({
    reader: { read: async () => record, verifyReceipt: async () => 'valid' },
  });
  const normalize = t.mock.method(String.prototype, 'normalize');
  const rejected = await anchor.readAgreement({ logicalAddress: 'dacs4:agreement:' + artifact.jobId, writer: 'did:demos:agent:' + 'a'.repeat(64) });
  assert.equal(rejected.disposition, 'rejected');
  assert.equal(rejected.authenticated, true);
  assert.equal(normalize.mock.calls.some(call => String(call.this) === over), false);
  // Passing the deeply equal saved Agreement bypasses the combining-mark refusal and reaches hash comparison.
  const same = await anchor.readAgreement({ logicalAddress: 'dacs4:agreement:' + artifact.jobId, writer: 'did:demos:agent:' + 'a'.repeat(64), savedAgreement: structuredClone(artifact) });
  assert.equal(same.disposition, 'rejected');
  assert.match(same.reason, /content hash differs/);
});

test('paymentStarted reflects saved payment state, prepareTerms checks listing text, and discovery size bound applies', async () => {
  const { createProtocolPurchases, createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
  const { createSqlitePurchaseStore } = await import('../src/index.mjs');
  const { DACS_SELLER_HTTP_LIMITS } = await import('@kynesyslabs/dacs/wire');
  let row = { id: 'op-1', accountId: 'buyer', status: 'agreement_pending', state: { protocol: {} } };
  const records = createSellerRequestRecords({
    db: null, ops: { get: () => row }, transaction: fn => fn(), holder: { get: () => row }, now: Date.now,
  });
  assert.equal(records.paymentStarted(), false);
  row = { ...row, status: 'payment_handoff' };
  assert.equal(records.paymentStarted(), true);

  const purchases = createProtocolPurchases({
    db: null, ops: {}, coordinates: {}, dacsProtocol: {}, store: createSqlitePurchaseStore(),
    admission: {}, stopped: () => false, chain: {}, feeCeilingOs: '1', receiptFeeCeilings: null, buyerMandateCapOs: '1',
  });
  assert.throws(() => purchases.prepareTerms({ verification: { listing: { title: '\u0315'.repeat(31) } }, domain: {} }), { code });
  assert.throws(() => checkSellerAnswer(bytes(31), DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes), { code });
  checkSellerAnswer(bytes(30), DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes);
});

test('stored commands use the retained reply and session lookups and resumes require a payment', async () => {
  const route = '/dacs/v1/commitments', body = { body: { route } };
  let starts = 0, sends = 0;
  const client = createSellerSessionCommandClient({
    endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => { sends++; return response(bytes(31)); } },
    requestRecords: { start: () => {
      starts++;
      return { text: JSON.stringify(body), replay: response(bytes(31)), check() {}, finish() { assert.fail('already finished'); } };
    } },
    admission: { binding: {}, currentLocal: () => ({}) },
  });
  await assert.rejects(client.command({ body, expected: {} }), { code: 'seller_command_answer_invalid' });
  for (const mode of [{ late: true }, { replayOnly: true },
    { explicitResumeScope: { operationId: 'op', lane: 'lane', hash: '0'.repeat(64) } }]) {
    await assert.rejects(client.command({ body, expected: {}, ...mode }), { code: 'seller_request_invalid' });
  }
  assert.deepEqual({ starts, sends }, { starts: 1, sends: 0 });
});

test('buyer and seller count the same escaped double marks in a new context challenge', async () => {
  const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { checkRequestText } = await import('../../dacs-seller/src/dacs/request-text.mjs');
  // Each U+0344 contributes two marks. Keep the escapes on the wire and check both decoded views.
  const path = DACS_SELLER_HTTP_PATHS.contextChallenge;
  const challenge = extra => Buffer.from('{"scope":{"listingId":"item' + '\\u0344'.repeat(15) + extra + '"}}');
  const acceptRequest = rawBody => checkRequestText({ path, rawBody, body: JSON.parse(rawBody) });
  const allowed = challenge(''), over = challenge('\\u0315');
  acceptRequest(allowed);
  checkSellerAnswer(allowed);
  assert.throws(() => acceptRequest(over), { code });
  assert.throws(() => checkSellerAnswer(over), { code });
});
