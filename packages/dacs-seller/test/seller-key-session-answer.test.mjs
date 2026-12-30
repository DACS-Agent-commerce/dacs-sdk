// The seller key's session-answer purpose: the read-only role signs one session route answer only when the signing bytes are the
// canonical proof of the caller's own admitted request, stored answer, endpoint and window, for this seller under the current
// binding and authority. The role is reached through a real wire context's readSigner, as the session routes reach it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, DACS_SELLER_HTTP_DOMAINS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createSellerAuthorityReader } from '../src/dacs/authority-reader.mjs';
import { createBootstrapScopes } from '../src/dacs/bootstrap-scope.mjs';
import { signSessionAnswer } from '../src/dacs/seller-session-answer.mjs';
import { FIXTURE_PROFILE, TEST_CONNECTION, authorityReader } from './helpers/wire-authority-fixture.mjs';
import { JOB, T0, challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { countedKeyRoles } from './helpers/counted-key-roles.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { SELLER, importSellerKey, keyFixture, openOptions, refusalOf, verifiesUnder, walletFor } from './helpers/seller-key-fixture.mjs';

const { SESSION_ANSWER_DOMAIN } = await import('../src/seller-key.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

// The challenge route fixture's seller is the test wallet of seed byte 2; its buyer is seed byte 1.
const CHALLENGE_SELLER_SEED = 2, BUYER = walletFor(1);
const ENDPOINT = 'https://seller.example.invalid', IDENTITY = '/dacs/v1/sessions/identity', REQUEST_ID = 'TEST-identity-1';
const SUCCESS_BODY = '{"capability":"TEST-capability"}', REFUSAL_BODY = '{"error":"context_scope_invalid","message":"The context scope is not acceptable."}';
const requestBytesOf = (members) => Buffer.from(canonicalize(members), 'utf8');
const REQUEST_BYTES = requestBytesOf({ jobId: JOB, requestId: REQUEST_ID });

const evidenceOf = (change = {}) => ({ requestBytes: REQUEST_BYTES, endpoint: ENDPOINT, path: IDENTITY, requestId: REQUEST_ID, jobId: JOB, buyer: BUYER.claim,
  status: 200, issuedAt: T0, expiresAt: T0 + 30_000, ...change });
const payloadOf = (evidence, body, change = {}) => ({ version: '1', seller: SELLER.claim, endpoint: evidence.endpoint, path: evidence.path,
  requestId: evidence.requestId, requestHash: sha256Hex(evidence.requestBytes), status: evidence.status, bodyHash: sha256Hex(body),
  issuedAt: evidence.issuedAt, expiresAt: evidence.expiresAt, ...change });
const bytesOf = (payload) => Buffer.from(SESSION_ANSWER_DOMAIN + canonicalize(payload), 'utf8');
const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

async function beforeAdmission(t) {
  const { openSellerKey } = await importSellerKey();
  const options = openOptions(keyFixture(t, { seedByte: CHALLENGE_SELLER_SEED }));
  let key = await openSellerKey(options);
  t.after(() => key.close());
  const pin = { listingId: 'TEST-listing', version: '1', contentHash: sha256Hex('TEST-listing') };
  const state = { connected: true, scope: null };
  const confirmed = authorityReader();
  const scopes = createBootstrapScopes({ sellerClaim: key.claim, listingPin: pin, retainedJob: () => null, maxConcurrent: 4 });
  const readAuthority = createSellerAuthorityReader({
    connectionAuthority: (scope) => state.connected ? confirmed(scope) : undefined,
    identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim: key.claim, listingPin: pin,
    bootstrap: { current: (jobId) => state.scope ?? scopes.current(jobId) }, retainedJob: () => null,
    participantImplementations: { entriesFor: async (claim) => [{ claim, revoked: false, evidence: 'TEST-enrollment',
      profile: FIXTURE_PROFILE, modules: TESTNET_PROFILE_TP1.tuple }] },
  });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority });
  const wire = { get signer() { return key; }, readSigner: (purpose, body, live, evidence) => key.readOnlyAnswerSigner({
    purpose, body, live, evidence, binding, local: TEST_CONNECTION,
  }) };
  const answer = (path, status) => signSessionAnswer({ wire, publicEndpoint: ENDPOINT, path, requestId: REQUEST_ID,
    requestBytes: REQUEST_BYTES, status, bodyBytes: Buffer.from(status === 200 ? SUCCESS_BODY : REFUSAL_BODY),
    jobId: JOB, buyer: BUYER.claim, now: () => T0 });
  const reopen = async () => { key.close(); key = await openSellerKey(options); };
  return { state, wire, answer, reopen, scopes, scope: { jobId: JOB, buyer: BUYER.claim, seller: key.claim, listingPin: pin } };
}

// The commands path: the seller's answer to a payment that the buyer reports after its access has ended.
const COMMANDS = '/dacs/v1/sessions/commands', PAYMENTS = '/dacs/v1/payments', COMMAND_HASH = sha256Hex('TEST-command');
const reportOf = ({ body, ...change } = {}) => requestBytesOf({ requestId: REQUEST_ID, bodyHash: COMMAND_HASH, delegation: { payload: { profile: FIXTURE_PROFILE } },
  body: { route: PAYMENTS, jobId: JOB, payload: {}, ...body }, ...change });
const PROGRESS = { answer: { status: 'held', reason: 'payment_in_progress' } };
const reportAnswer = (change = {}, result = PROGRESS) => canonicalize({ request: { requestId: REQUEST_ID, route: PAYMENTS, jobId: JOB, bodyHash: COMMAND_HASH, ...change }, result });
// Signs `body` as the answer to `requestBytes` through the seller's own answer signer.
const signReport = (wire, { requestBytes = reportOf(), requestId = REQUEST_ID, status = 200, body = reportAnswer(), jobId = JOB, path = COMMANDS } = {}) => signSessionAnswer({ wire,
  publicEndpoint: ENDPOINT, path, requestId, requestBytes, status, bodyBytes: Buffer.from(body), jobId, buyer: BUYER.claim, now: () => T0 });

for (const path of ['/dacs/v1/sessions/begin', IDENTITY]) {
  test(`session answer ${path} signs after reopening the seller key before job admission`, async (t) => {
    const { reopen, answer } = await beforeAdmission(t);
    await reopen();
    assert.equal(JSON.parse(await answer(path, 200)).status, 200);
  });
  for (const status of [200, 422]) {
    test(`session answer ${path} status ${status} signs before job admission with fresh connection authority`, async (t) => {
      const { state, answer } = await beforeAdmission(t);
      const proof = JSON.parse(await answer(path, status)), { signature, ...payload } = proof;
      assert.ok(verifiesUnder(walletFor(CHALLENGE_SELLER_SEED), bytesOf(payload), Buffer.from(signature, 'base64url')));
      state.connected = false;
      await assert.rejects(answer(path, status), { code: 'seller_key_role_refused' });
    });
  }
}

test('bootstrap session answers still require the request participant scope before job admission', async (t) => {
  const { state, scope, answer } = await beforeAdmission(t);
  for (const status of [200, 422]) {
    await assert.rejects(answer('/dacs/v1/sessions/bootstrap', status), { code: 'seller_key_role_refused' });
    state.scope = scope;
    assert.equal(JSON.parse(await answer('/dacs/v1/sessions/bootstrap', status)).status, status);
    state.scope = null;
  }
});

test('a payment answer on the commands path signs with the two parties that the buyer\'s delegation names, and only while they are entered', async (t) => {
  const { wire, scopes, scope } = await beforeAdmission(t), buyer = testWallet(1);
  assert.equal(buyer.claim, BUYER.claim);
  await assert.rejects(signReport(wire), { code: 'seller_key_role_refused' }, 'no party is entered');
  const payload = { ...scope, version: '1', kind: 'seller-session-delegation' };
  const delegation = { payload, signature: buyer.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url') };
  const entered = scopes.enter(Buffer.from(canonicalize({ delegation }), 'utf8').toString('base64url'));
  const { signature, ...signed } = JSON.parse(await signReport(wire));
  assert.ok(verifiesUnder(walletFor(CHALLENGE_SELLER_SEED), bytesOf(signed), Buffer.from(signature, 'base64url')));
  assert.deepEqual([signed.path, signed.requestId, signed.requestHash, signed.bodyHash], [COMMANDS, REQUEST_ID, sha256Hex(reportOf()), sha256Hex(reportAnswer())]);
  await assert.rejects(signReport(wire, { path: '/dacs/v1/sessions/other' }), { code: 'seller_key_role_refused' }, 'a path outside the four');
  entered.end();
  await assert.rejects(signReport(wire), { code: 'seller_key_role_refused' }, 'the parties have left');
});

test('on the commands path the seller key signs only the payment answer to the payments command it was asked with', async (t) => {
  const { state, scope, wire } = await beforeAdmission(t);
  state.scope = scope;
  assert.equal(JSON.parse(await signReport(wire)).status, 200, 'the payment answer to its own command');
  const refused = {
    'a delegation without a profile': { requestBytes: reportOf({ delegation: { payload: {} } }) },
    'a command for another route': { requestBytes: reportOf({ body: { route: '/dacs/v1/commitments' } }), body: reportAnswer({ route: '/dacs/v1/commitments' }) },
    'a request without a command': { requestBytes: REQUEST_BYTES },
    'a command of another job': { requestBytes: reportOf({ body: { jobId: 'TEST-other-job' } }), body: reportAnswer({ jobId: 'TEST-other-job' }) },
    'an answer that names another request ID': { body: reportAnswer({ requestId: 'TEST-other' }) },
    'an answer that names another route': { body: reportAnswer({ route: '/dacs/v1/state' }) },
    'an answer that names another job': { body: reportAnswer({ jobId: 'TEST-other-job' }) },
    'an answer that names another command body': { body: reportAnswer({ bodyHash: sha256Hex('TEST-other-command') }) },
    'an answer with a member more': { body: reportAnswer({ nonce: 'TEST-nonce' }) },
    'an answer without a result': { body: canonicalize({ request: JSON.parse(reportAnswer()).request }) },
    'a result that is no answer': { body: reportAnswer({}, { capability: 'TEST-capability' }) },
    'an answer that is not canonical': { body: ` ${reportAnswer()}` },
    'the answer of a session route': { body: SUCCESS_BODY },
    'a refusal': { status: 408, body: '{"error":"seller_session_capability_expired"}' },
  };
  for (const [name, input] of Object.entries(refused)) await assert.rejects(signReport(wire, input), { code: 'seller_key_role_refused' }, name);
});

test('an early session answer rechecks connection authority after its signing role was acquired', async (t) => {
  const { state, wire } = await beforeAdmission(t);
  const evidence = evidenceOf();
  const signer = await wire.readSigner('session-answer', SUCCESS_BODY, undefined, evidence);
  state.connected = false;
  await assert.rejects(signer.sign(bytesOf(payloadOf(evidence, SUCCESS_BODY))), { code: 'seller_key_role_refused' });
});

async function roleWorld(t) {
  const roles = await countedKeyRoles(t, { seedByte: CHALLENGE_SELLER_SEED });
  const w = await challengeWorld(t, { sellerRoles: { claim: roles.key.claim, sign: roles.effectSigner.sign, integritySigner: roles.integritySigner,
    readOnlyAnswerSigner: roles.readOnlyAnswerSigner } });
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const signerFor = (body, evidence, wire = w.wire) => wire.readSigner('session-answer', body, undefined, evidence);
  // Signs `payload` (built from `evidence` and `body` unless given) and returns the signature, or the refusal's code.
  const attempt = async ({ body = SUCCESS_BODY, evidence = evidenceOf(), payload = payloadOf(evidence, body), bytes = bytesOf(payload) } = {}) => {
    const signs = roles.counts.readOnly;
    const refusal = await refusalOf(async () => { const signer = await signerFor(body, evidence); return signer.sign(bytes); });
    if (refusal !== null) assert.equal(roles.counts.readOnly, signs, 'a refused attempt makes no signature');
    return refusal?.code ?? 'signed';
  };
  return { roles, w, signerFor, attempt };
}

test('session answer signing role refuses foreign bytes and a held seller key', async (t) => {
  const { roles, w, signerFor, attempt } = await roleWorld(t);
  const valid = evidenceOf(), payload = payloadOf(valid, SUCCESS_BODY);
  const signature = await (await signerFor(SUCCESS_BODY, valid)).sign(bytesOf(payload));
  assert.ok(verifiesUnder(walletFor(CHALLENGE_SELLER_SEED), bytesOf(payload), signature), 'a valid success signs under the seller key');

  const ordered = Buffer.from(SESSION_ANSWER_DOMAIN + JSON.stringify(payload), 'utf8');
  const noRequestId = evidenceOf({ requestBytes: requestBytesOf({ jobId: JOB }) });
  const otherPath = evidenceOf({ path: '/dacs/v1/sessions/other' });
  const longWindow = evidenceOf({ expiresAt: T0 + 30_001 });
  const refused = {
    'non-canonical signed bytes': { bytes: ordered },
    'an extra field': { payload: { ...payload, extra: 1 } },
    'a missing field': { payload: without(payload, 'bodyHash') },
    'a path outside the four': { evidence: otherPath },
    'a request ID absent from the admitted body': { evidence: noRequestId },
    'admitted request bytes with a byte order mark': { evidence: evidenceOf({ requestBytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), REQUEST_BYTES]) }) },
    'a changed request byte': { payload: { ...payload, requestHash: sha256Hex(requestBytesOf({ jobId: JOB, requestId: `${REQUEST_ID}x` })) } },
    'a changed response byte': { payload: { ...payload, bodyHash: sha256Hex(`${SUCCESS_BODY} `) } },
    'a changed status': { body: REFUSAL_BODY, payload: { ...payloadOf(valid, REFUSAL_BODY), status: 422 } },
    'an out-of-window proof time': { evidence: longWindow },
    'a proof time other than the evidence': { payload: { ...payload, issuedAt: T0 + 1 } },
    'a wrong seller claim': { payload: { ...payload, seller: walletFor(3).claim } },
    'a wrong expected endpoint': { payload: { ...payload, endpoint: `${ENDPOINT}/other` } },
    'a null-job success': { evidence: evidenceOf({ jobId: null, buyer: null }) },
    'a job without its buyer': { body: REFUSAL_BODY, evidence: evidenceOf({ status: 422, buyer: null }) },
    'a status outside 200 and 400 to 599': { evidence: evidenceOf({ status: 201 }) },
    'a redirect status': { body: REFUSAL_BODY, evidence: evidenceOf({ status: 302 }) },
    'a refusal whose body is not a closed refusal': { evidence: evidenceOf({ status: 422 }) },
  };
  for (const [name, attemptInput] of Object.entries(refused)) assert.equal(await attempt(attemptInput), 'seller_key_role_refused', name);

  const stale = w.makeWire({ tp1Network: { connection: () => ({ ...TEST_CONNECTION, connectionId: 'TEST-other-connection' }) } });
  assert.equal((await refusalOf(() => signerFor(SUCCESS_BODY, valid, stale)))?.code, 'seller_key_role_refused', 'a stale TP-1 binding');
  const held = await signerFor(SUCCESS_BODY, valid);
  w.state.authority = false;
  assert.equal((await refusalOf(() => held.sign(bytesOf(payload))))?.code, 'seller_key_role_refused', 'failed seller authority');
  const nullJob = evidenceOf({ jobId: null, buyer: null, status: 422 });
  assert.equal(await attempt({ body: REFUSAL_BODY, evidence: nullJob }), 'seller_key_role_refused', 'the binding-only check reads the authority too');
  w.state.authority = true;
  assert.equal(await attempt({ body: REFUSAL_BODY, evidence: nullJob }), 'signed', 'a null-job refusal passes the binding-only check');

  guard.setKitOperationGuardForTest('off');
  assert.equal(await attempt(), 'kit_operation_guard_off', 'a success is refused under a kit-guard hold');
  const refusal = evidenceOf({ status: 503 });
  assert.equal(await attempt({ body: REFUSAL_BODY, evidence: refusal }), 'signed', 'a refusal is signed under a hold');
  guard.setKitOperationGuardForTest('testnet-tp1');

  const signs = roles.counts.readOnly;
  roles.key.close();
  assert.equal((await refusalOf(() => signerFor(SUCCESS_BODY, valid)))?.code, 'seller_key_closed', 'a closed key');
  assert.equal(roles.counts.readOnly, signs);
});
