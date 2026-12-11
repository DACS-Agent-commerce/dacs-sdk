// The seller key's session-answer purpose: the read-only role signs one session route answer only when the signing bytes are the
// canonical proof of the caller's own admitted request, stored answer, endpoint and window, for this seller under the current
// binding and authority. The role is reached through a real wire context's readSigner, as the session routes reach it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TEST_CONNECTION } from './helpers/wire-authority-fixture.mjs';
import { JOB, T0, challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { countedKeyRoles } from './helpers/counted-key-roles.mjs';
import { SELLER, refusalOf, verifiesUnder, walletFor } from './helpers/seller-key-fixture.mjs';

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
    'a path outside the three': { evidence: otherPath },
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
