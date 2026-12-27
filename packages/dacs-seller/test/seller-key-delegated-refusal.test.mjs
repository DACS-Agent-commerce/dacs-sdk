// The seller key's `delegated-refusal` purpose: it signs exactly the final refusal of one delegated command, rebuilt from the signed
// request the answer names, and nothing else. Each refused variant differs from the signed form in one way, and makes no
// cryptographic signature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { BUYER, LOCAL, SELLER, cryptoCalls, importSellerKey, keyFixture, openOptions, requestPayload, responsePayload, testBinding, verifiesUnder, walletFor, wire } from './helpers/seller-key-fixture.mjs';

const { openSellerKey } = await importSellerKey();
const { createAnswerSigners } = await import('../src/dacs/answer-signers.mjs');
const { testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { isFinalRefusal } = await import('../src/dacs/final-command-refusal.mjs');
const { NO_EFFECT_ERRORS } = await import('../src/dacs/seller-agent.mjs');
const binding = await testBinding();
const { DACS_SELLER_HTTP_PATHS: PATHS } = wire;
const CAPABILITY_DIGEST = sha256Hex('TEST capability'), CONTEXT_SCOPE_HASH = '2'.repeat(64), OTHER_HASH = 'e'.repeat(64);
// What the seller holds for the command of `commandRequest`, as the key takes it.
const EVIDENCE = Object.freeze({ capabilityDigest: CAPABILITY_DIGEST, contextScopeHash: CONTEXT_SCOPE_HASH });
const REFUSAL = Object.freeze({ error: 'peer_proposal_mismatch', message: 'peer_proposal_mismatch' });
const FINAL = [[409, 'peer_job_mismatch'], [409, 'peer_proposal_mismatch'], [422, 'peer_proposal_invalid'], [422, 'buyer_bundle_invalid'], [422, 'buyer_bundle_unauthenticated']];
// The nonce of a command's internal request, written out as the oracle.
const nonceOf = (command) => Buffer.from(sha256Hex(`dacs-delegated-command-nonce:v1:${canonicalize(command)}`), 'hex').toString('base64url');

// The signed request `payload` of a proposal command, and `request`, its fifteen members as the command answer carries them.
function commandRequest({ path = PATHS.proposals, requestId = 'TEST-proposal-1', generation = 1, bodyHash = '1'.repeat(64) } = {}) {
  const payload = { ...requestPayload(binding, path), nonce: nonceOf({ capabilityDigest: CAPABILITY_DIGEST, requestId, bodyHash, generation }) };
  const { method, jobId, buyer, seller, listingPin, nonce, expiresAt } = payload;
  return { payload, request: { requestId, method, path, route: path, bodyHash, wireBodyHash: payload.bodyHash, jobId, buyer, seller, listingPin,
    contextScopeHash: CONTEXT_SCOPE_HASH, agreementHash: null, nonce, expiresAt, generation } };
}
const textOf = (request, answer = REFUSAL) => canonicalize({ request, result: { answer } });

async function openKey(t) {
  const key = await openSellerKey(openOptions(keyFixture(t)));
  t.after(() => key.close());
  // Signs `body` with `purpose` for the answer to `payload` with `status` while `live()` is true; `change` replaces members of the
  // answer's signed payload.
  const sign = async (body, { payload, status = 409, live = () => true, purpose = 'delegated-refusal', evidence = purpose === 'delegated-refusal' ? EVIDENCE : undefined, change = {} }) => {
    const signer = await key.readOnlyAnswerSigner({ purpose, binding, local: LOCAL, body, live, ...(evidence === undefined ? {} : { evidence }) });
    const bytes = wire.wireEnvelopeSigningBytes({ ...responsePayload(payload, status, body), ...change });
    return { bytes, signature: await signer.sign(bytes) };
  };
  // Asserts that each `[leg, body, options]` is refused by the role, with no cryptographic signature.
  const refuses = async (legs) => {
    for (const [leg, body, options] of legs) {
      const before = cryptoCalls.signs;
      await assert.rejects(sign(body, options), { code: 'seller_key_role_refused' }, leg);
      assert.equal(cryptoCalls.signs, before, `${leg}: no signature`);
    }
  };
  return { key, sign, refuses };
}

test('the key signs the final refusal of a delegated proposal in its one form, for each final code, with and without a message', async (t) => {
  const { sign } = await openKey(t), { payload, request } = commandRequest();
  for (const [status, error] of FINAL) {
    for (const answer of [{ error, message: 'TEST why' }, { error }]) {
      const { bytes, signature } = await sign(textOf(request, answer), { payload, status });
      assert.ok(verifiesUnder(SELLER, bytes, signature), `${status} ${error}`);
    }
  }
});

test('the key signs 409 context_job_closed only for its own context request', async (t) => {
  const { sign, refuses } = await openKey(t), { payload, request } = commandRequest({ path: PATHS.context });
  const answer = { error: 'context_job_closed', message: 'The context job is closed.' }, body = textOf(request, answer);
  const { bytes, signature } = await sign(body, { payload });
  assert.ok(verifiesUnder(SELLER, bytes, signature));
  const changed = { jobId: '01M5YKPJG0248H248H248H248J', requestId: 'TEST-context-2', generation: 2, contextScopeHash: OTHER_HASH, extra: true };
  await refuses([
    ...Object.entries(changed).map(([field, value]) => [field, textOf({ ...request, [field]: value }, answer), { payload }]),
    ['extra answer member', textOf(request, { ...answer, cause: 'closed' }), { payload }],
    ['another refusal', textOf(request, { ...answer, error: 'context_admission_closed' }), { payload }],
    ['another status', body, { payload, status: 422 }],
    ...Object.values(PATHS).filter((path) => path !== PATHS.context).map((path) => {
      const other = commandRequest({ path });
      return [path, textOf(other.request, answer), { payload: other.payload }];
    }),
  ]);
});

test('the key refuses the same refusal with a member more or fewer, in another order or in another encoding', async (t) => {
  const { refuses } = await openKey(t), { payload, request } = commandRequest(), signed = textOf(request);
  const without = (name) => Object.fromEntries(Object.entries(request).filter(([key]) => key !== name));
  await refuses([
    ['a member beside request and result', canonicalize({ request, result: { answer: REFUSAL }, receipt: null }), { payload }],
    ['a member beside the answer', canonicalize({ request, result: { answer: REFUSAL, contribution: null } }), { payload }],
    ['a member more in the answer', textOf(request, { ...REFUSAL, cause: 'explicit_resume_required' }), { payload }],
    ['a member more in the request', textOf({ ...request, extra: 1 }), { payload }],
    ...Object.keys(request).map((name) => [`the request without ${name}`, textOf(without(name)), { payload }]),
    ['no request', canonicalize({ result: { answer: REFUSAL } }), { payload }],
    ['an answer without error', textOf(request, { message: REFUSAL.message }), { payload }],
    ['another order', JSON.stringify({ result: { answer: REFUSAL }, request }), { payload }],
    ['another order in the answer', signed.replace(canonicalize(REFUSAL), '{"message":"peer_proposal_mismatch","error":"peer_proposal_mismatch"}'), { payload }],
    ['a space after it', `${signed} `, { payload }],
    ['an escaped letter', signed.replace('"error"', '"\\u0065rror"'), { payload }],
    ['a member twice', signed.replace('"error":', '"error":"peer_job_mismatch","error":'), { payload }],
    ['a message that is no text', textOf(request, { ...REFUSAL, message: 7 }), { payload }],
    ['a body that is no JSON', 'refused', { payload }],
  ]);
});

test('the key refuses a refusal whose request is not the signed one: request ID, job, route, buyer, seller, Listing, body, generation, expiry, nonce, capability or profile', async (t) => {
  const { sign, refuses } = await openKey(t), { payload, request } = commandRequest(), other = walletFor(9).claim;
  await sign(textOf(request), { payload });
  const changed = { requestId: 'TEST-proposal-2', jobId: '01M5YKPJG0248H248H248H248J', route: PATHS.commitments, path: PATHS.commitments, method: 'GET', buyer: other, seller: other,
    listingPin: { ...request.listingPin, version: 2 }, bodyHash: OTHER_HASH, wireBodyHash: OTHER_HASH, generation: 2, expiresAt: request.expiresAt + 1,
    nonce: nonceOf({ capabilityDigest: CAPABILITY_DIGEST, requestId: 'TEST-proposal-2', bodyHash: request.bodyHash, generation: 1 }), agreementHash: payload.agreementHash, contextScopeHash: 'none' };
  assert.deepEqual(Object.keys(changed).sort(), Object.keys(request).sort(), 'every request member has its leg');
  await refuses(Object.entries(changed).map(([name, value]) => [name, textOf({ ...request, [name]: value }), { payload }]));
  const otherRequest = commandRequest({ requestId: 'TEST-proposal-2' });
  const profile = { ...payload.profile, chainIdentity: OTHER_HASH };
  await refuses([
    ['the refusal of another request', textOf(otherRequest.request), { payload }],
    ['this refusal for another request', textOf(request), { payload: otherRequest.payload }],
    ['another request hash', textOf(request), { payload, change: { requestHash: OTHER_HASH } }],
    ['another buyer in the answer', textOf(request), { payload, change: { buyer: other } }],
    ['another profile in the answer', textOf(request), { payload, change: { profile } }],
    ['a request signed for another profile', textOf(request), { payload: { ...payload, profile } }],
    ['another capability', textOf(request), { payload, evidence: { ...EVIDENCE, capabilityDigest: OTHER_HASH } }],
    ['no capability', textOf(request), { payload, evidence: { contextScopeHash: CONTEXT_SCOPE_HASH } }],
    ['no evidence member', textOf(request), { payload, evidence: {} }],
    ['a member more in the evidence', textOf(request), { payload, evidence: { ...EVIDENCE, final: true } }],
  ]);
  assert.equal(request.buyer, BUYER.claim);
});

test('the key signs a delegated refusal only with the context scope hash the seller holds for the command', async (t) => {
  const { sign, refuses } = await openKey(t), { payload, request } = commandRequest(), bodyWith = (contextScopeHash) => textOf({ ...request, contextScopeHash });
  const holding = (contextScopeHash) => ({ payload, evidence: { ...EVIDENCE, contextScopeHash } });
  const { bytes, signature } = await sign(bodyWith(OTHER_HASH), holding(OTHER_HASH));
  assert.ok(verifiesUnder(SELLER, bytes, signature), 'the same hash in the text and in the evidence');
  await refuses([
    ['another hash in the text', bodyWith(OTHER_HASH), { payload }],
    ['another hash in the evidence', textOf(request), holding(OTHER_HASH)],
    ['no hash in the evidence', textOf(request), { payload, evidence: { capabilityDigest: CAPABILITY_DIGEST } }],
    ['an undefined hash in the evidence', textOf(request), holding(undefined)],
    ...[null, '', 'none', '2'.repeat(63), 'E'.repeat(64), `${OTHER_HASH}\n`, [OTHER_HASH]].flatMap((hash) => [
      [`${JSON.stringify(hash)} in the evidence`, textOf(request), holding(hash)],
      [`${JSON.stringify(hash)} in the text and in the evidence`, bodyWith(hash), holding(hash)],
    ]),
  ]);
});

test('the key signs a delegated refusal only while its caller still wants it, asked once right before the signature', async (t) => {
  const { sign, refuses } = await openKey(t), { payload, request } = commandRequest(), asked = [];
  await refuses([
    ['a live check that answers false', textOf(request), { payload, live: () => false }],
    ['a live check that throws', textOf(request), { payload, live: () => { throw new Error('TEST no longer wanted'); } }],
    ['a live check that answers something else', textOf(request), { payload, live: () => 1 }],
  ]);
  await assert.rejects(sign(textOf(request), { payload, live: () => false }), { code: 'seller_key_role_refused', details: 'not-live' });
  const before = cryptoCalls.signs;
  await sign(textOf(request), { payload, live: () => { asked.push(cryptoCalls.signs - before); return true; } });
  assert.deepEqual([asked, cryptoCalls.signs - before], [[0], 1]);
});

test('the key refuses a delegated refusal for another route, a success, a refusal that may still change and a top-level error', async (t) => {
  const { refuses } = await openKey(t), { payload, request } = commandRequest();
  const others = [PATHS.commitments, PATHS.commitmentSignature, PATHS.payments, PATHS.state, PATHS.bundleRequest, PATHS.bundleCountersignature, PATHS.bundleBuyerCopy, PATHS.context];
  await refuses([
    ...others.map((path) => { const command = commandRequest({ path }); return [`the refusal on ${path}`, textOf(command.request), { payload: command.payload }]; }),
    ['a success status', textOf(request), { payload, status: 200 }],
    ['a success answer', textOf(request, { disposition: 'complete' }), { payload, status: 200 }],
    ['the held payment answer', textOf(request, { status: 'held', reason: 'payment_in_progress' }), { payload, status: 200 }],
    ['the code under another status', textOf(request), { payload, status: 422 }],
    ...[[400, 'bad_request'], [408, 'peer_expired'], [409, 'peer_request_replayed'], [409, 'agreement_deadline_passed'], [409, 'job_taken'], [429, 'peer_job_capacity'], [500, 'operation_uncertain'],
      [503, 'operation_uncertain'], [503, 'seller_stopped'], [503, 'seller_source_unavailable']].map(([status, error]) => [`${status} ${error}`, textOf(request, { error, message: error }), { payload, status }]),
    ['a top-level error in place of the wrapped form', canonicalize(REFUSAL), { payload }],
  ]);
});

async function paymentProgress(t, answer) {
  const { key } = await openKey(t), local = () => LOCAL;
  const { effectBoundary } = testEffectBoundary({ binding, currentLocal: local });
  const { signAnswer } = createAnswerSigners({ roles: key, effectBoundary, binding, local });
  const { payload, request } = commandRequest({ path: PATHS.payments, requestId: 'TEST-payment' });
  const text = textOf({ ...request, agreementHash: payload.agreementHash }, answer);
  const bytes = wire.wireEnvelopeSigningBytes(responsePayload(payload, 200, text));
  return { bytes, sign: () => signAnswer({ request: payload, status: 200, text, live: () => true }, (signer) => signer.sign(bytes)) };
}

test('the seller key signs one held answer for the delegated payment command', async (t) => {
  const { bytes, sign } = await paymentProgress(t, { status: 'held', reason: 'payment_in_progress' });
  const before = cryptoCalls.signs;
  assert.ok(verifiesUnder(SELLER, bytes, await sign()));
  assert.equal(cryptoCalls.signs - before, 1);
});

test('the seller key refuses a changed payment status even when the response hash covers it', async (t) => {
  const { sign } = await paymentProgress(t, { status: 'accepted', reason: 'payment_in_progress' });
  const before = cryptoCalls.signs;
  await assert.rejects(sign(), { code: 'seller_key_role_refused', details: 'not-payment-progress' });
  assert.equal(cryptoCalls.signs, before);
});

test('the refusal purpose signs a top-level error as before, and never the wrapped form', async (t) => {
  const { sign, refuses } = await openKey(t), { payload, request } = commandRequest();
  const { bytes, signature } = await sign(canonicalize(REFUSAL), { payload, purpose: 'refusal' });
  assert.ok(verifiesUnder(SELLER, bytes, signature));
  await refuses([['the wrapped form', textOf(request), { payload, purpose: 'refusal' }], ['evidence with it', canonicalize(REFUSAL), { payload, purpose: 'refusal', evidence: EVIDENCE }]]);
});

test('of every status and code on every route, only the five proposal refusals and the closed context are final', () => {
  const statuses = [200, 400, 401, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504];
  const codes = new Set(['context_job_closed', ...NO_EFFECT_ERRORS, ...FINAL.map(([, error]) => error), 'bad_request', 'operation_uncertain', 'seller_stopped', 'seller_not_ready', 'peer_expired', 'peer_request_replayed',
    'peer_agreement_mismatch', 'peer_payment_mismatch', 'peer_context_mismatch', 'peer_unknown_job', 'session_scope_refused', 'seller_source_unavailable', undefined]);
  const final = [];
  for (const path of Object.values(PATHS)) for (const status of statuses) for (const error of codes) if (isFinalRefusal(path, status, { error })) final.push([path, status, error]);
  assert.deepEqual(final.sort(), [...FINAL.map(([status, error]) => [PATHS.proposals, status, error]), [PATHS.context, 409, 'context_job_closed']].sort());
  for (const answer of [null, undefined, 'peer_job_mismatch']) assert.equal(isFinalRefusal(PATHS.proposals, 409, answer), false);
});

// The lines that name the signer of a seller's own key object (withOwnKeyObject in agent-signing.mjs) or a world opened with it, by file:
// its definition, an import and at most one world helper per file, and the worlds of the cases themselves.
test('only the cases about the buyer\'s explicit resume after a signed suspension run with a seller\'s own key object', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url)), self = fileURLToPath(import.meta.url), uses = {};
  for (const folder of ['packages/dacs-seller/test', 'packages/dacs-client/test', 'test']) {
    for (const name of readdirSync(join(root, folder), { recursive: true })) {
      const file = join(folder, name);
      if (!/\.m?js$/.test(name) || join(root, file) === self) continue;
      const lines = readFileSync(join(root, file), 'utf8').split('\n').filter((line) => /withOwnKeyObject|ownKeyPaymentWorld\(|ownKeyWorld\(/.test(line));
      if (lines.length > 0) uses[file] = lines.length;
    }
  }
  assert.deepEqual(uses, {
    'packages/dacs-seller/test/helpers/agent-signing.mjs': 1,
    'packages/dacs-seller/test/helpers/seller-resume-host-world.mjs': 1 + 1,
    'packages/dacs-seller/test/helpers/kit-guard-admitted-worlds-start-resume.mjs': 1,
    'packages/dacs-seller/test/helpers/kit-guard-admitted-worlds-withheld-recorded.mjs': 2,
    'packages/dacs-seller/test/helpers/seller-resume-crash-child.mjs': 1,
    'packages/dacs-seller/test/cli-approvals.test.mjs': 1,
    'packages/dacs-seller/test/paid-claim-approval-wait.test.mjs': 1 + 1,
    'packages/dacs-seller/test/seller-commitment-resume.test.mjs': 19,
    'packages/dacs-seller/test/seller-delivery-resume.test.mjs': 21,
    'packages/dacs-seller/test/seller-explicit-resume.test.mjs': 2,
    'packages/dacs-seller/test/seller-resume-hint.test.mjs': 2,
    'packages/dacs-seller/test/seller-resume-proof-durability.test.mjs': 1,
    'packages/dacs-seller/test/seller-suspension-resume.test.mjs': 4,
    'packages/dacs-seller/test/seller-vet-resume.test.mjs': 11,
    'packages/dacs-seller/test/wire-effect-routes.test.mjs': 1 + 1,
    'packages/dacs-seller/test/seller-delegated-payment-resume.test.mjs': 2 + 9,
    'packages/dacs-client/test/paid-access.test.mjs': 1 + 2,
    'packages/dacs-client/test/seller-session-command-handoff.test.mjs': 1 + 1,
    'packages/dacs-client/test/seller-session-resume.test.mjs': 2 + 37,
    'packages/dacs-client/test/seller-signer-removal.test.mjs': 2 + 2,
    'packages/dacs-client/test/seller-suspension.test.mjs': 1 + 1,
  });
});
