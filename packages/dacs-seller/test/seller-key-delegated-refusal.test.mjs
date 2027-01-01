// The seller key's `delegated-refusal` purpose: it signs exactly the final refusal of one delegated command, rebuilt from the signed
// request the answer names, and nothing else. Each refused variant differs from the signed form in one way, and makes no
// cryptographic signature.
import Database from 'better-sqlite3';
import { answeredHandoffEntry, commandExpectation, delegatedCommandBody, paidText, reaskHeldBack, REASK_GAP_MS, refusedWithoutResult, savedAnswer } from '../../dacs-client/src/dacs/delegated-commands.mjs';
import { createSellerSessionCommandClient } from '../../dacs-client/src/dacs/seller-session-command-client.mjs';
import { sessionRequestKey } from '../../dacs-client/src/dacs/seller-session-records.mjs';
import { withheldEntry } from '../../dacs-client/src/dacs/delegated-payment-resume.mjs';
import { resumeRequired } from '../src/dacs/explicit-resume.mjs';
import { createWireContext, wireAuthenticator } from '../src/dacs/seller-wire-requests.mjs';
import { checkStoredSuspension, storedPaymentSuspension } from '../src/dacs/stored-payment-suspension.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { BUYER, LOCAL, SELLER, T0, controlledBinding, cryptoCalls, importSellerKey, keyFixture, openOptions, requestPayload, responsePayload, testBinding, verifiesUnder, walletFor, wire } from './helpers/seller-key-fixture.mjs';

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
    'packages/dacs-seller/test/helpers/seller-resume-crash-child.mjs': 1 + 1, // Windowed wrapper and its call.
    'packages/dacs-seller/test/cli-approvals.test.mjs': 1,
    'packages/dacs-seller/test/kit-operation-switch.test.mjs': 2, // Guarded commitment and Vet resumes.
    'packages/dacs-seller/test/ordinary-create-recovery.test.mjs': 1,
    'packages/dacs-seller/test/paid-claim-approval-wait.test.mjs': 1 + 1,
    'packages/dacs-seller/test/seller-commitment-resume.test.mjs': 19 + 1 + 1, // Windowed wrapper and the no-window control.
    'packages/dacs-seller/test/seller-delivery-resume.test.mjs': 21,
    'packages/dacs-seller/test/seller-explicit-resume.test.mjs': 2,
    'packages/dacs-seller/test/seller-paid-continuation.test.mjs': 1 + 1,
    'packages/dacs-seller/test/seller-resume-hint.test.mjs': 2,
    'packages/dacs-seller/test/seller-resume-proof-durability.test.mjs': 1,
    'packages/dacs-seller/test/seller-suspension-resume.test.mjs': 4,
    'packages/dacs-seller/test/seller-vet-resume.test.mjs': 11,
    'packages/dacs-seller/test/wire-effect-routes.test.mjs': 1 + 1,
    'packages/dacs-seller/test/seller-delegated-payment-resume.test.mjs': 2 + 9 + 2, // Repeated suspension and sweep during resume approval.
    'packages/dacs-client/test/paid-access.test.mjs': 1 + 2,
    'packages/dacs-client/test/paid-access-two-sided.test.mjs': 1 + 1, // The two-sided form of the file above.
    'packages/dacs-client/test/seller-session-command-handoff.test.mjs': 1 + 1,
    'packages/dacs-client/test/seller-session-resume.test.mjs': 2 + 38,
    'packages/dacs-client/test/seller-session-resume-two-sided.test.mjs': 1 + 1, // The two-sided form of the file above.
    'packages/dacs-client/test/seller-signer-removal.test.mjs': 2 + 2,
    'packages/dacs-client/test/seller-suspension.test.mjs': 1 + 1,
  });
});

const { payments, commitments } = wire.DACS_SELLER_HTTP_PATHS;
const payment = requestPayload(binding, payments);
const { code, message, cause } = resumeRequired();
const suspension = { error: code, message, cause };

function projection({ method, path, jobId, buyer, seller, listingPin, agreementHash, nonce, expiresAt, bodyHash }) {
  return { method, path, jobId, buyer, seller, listingPin, agreementHash, nonce, expiresAt, route: path,
    requestId: 'TEST-pay', generation: 1, bodyHash: '1'.repeat(64), wireBodyHash: bodyHash, contextScopeHash: '2'.repeat(64) };
}
const request = projection(payment);
const bodyOf = (answer, projected = request) => canonicalize({ request: projected, result: { answer } });

async function refusal(t) {
  const key = await openSellerKey(openOptions(keyFixture(t)));
  t.after(() => key.close());
  return async (body, source = payment, status = 503, change = {}) => {
    const signer = await key.readOnlyAnswerSigner({ purpose: 'refusal', binding, local: LOCAL, body, live: () => true });
    const bytes = wire.wireEnvelopeSigningBytes({ ...responsePayload(source, status, body), ...change });
    const signature = await signer.sign(bytes);
    assert.ok(verifiesUnder(SELLER, bytes, signature));
  };
}

test('the seller key signs the exact suspension of a delegated payment', async (t) => {
  const sign = await refusal(t);
  await sign(bodyOf(suspension));
});

test('the suspension signature binds the payment request, status and complete answer', async (t) => {
  const sign = await refusal(t);
  await sign(bodyOf(suspension));
  const before = cryptoCalls.signs;
  const declined = { code: 'seller_key_role_refused' };
  const other = requestPayload(binding, commitments), body = bodyOf(suspension);
  await assert.rejects(sign(bodyOf(suspension, projection(other)), other), declined);
  await assert.rejects(sign(body, { ...payment, jobId: '01M5YKPJG0248H248H248H248J' }), declined);
  await assert.rejects(sign(body, payment, 409), declined);
  await assert.rejects(sign(body, payment, 503, { requestHash: '0'.repeat(64) }), declined);
  await assert.rejects(sign(body, payment, 503, { bodyHash: '0'.repeat(64) }), declined);
  for (const change of [{ route: commitments }, { extra: true }, { expiresAt: request.expiresAt + 1 },
    { wireBodyHash: '3'.repeat(64) }, { bodyHash: '' }, { contextScopeHash: null }, { requestId: '' }, { generation: -1 }]) {
    await assert.rejects(sign(bodyOf(suspension, { ...request, ...change })), declined);
  }
  for (const text of [body + ' ', canonicalize(suspension), canonicalize({ ...JSON.parse(body), extra: true }),
    canonicalize({ request, result: { answer: suspension, extra: true } }), bodyOf({ ...suspension, extra: true }),
    bodyOf({ ...suspension, message: 'held' }), bodyOf({ ...suspension, cause: 'explicit_resume_refused' }),
    bodyOf({ error: code, message }), bodyOf({ status: 'delivered' })]) {
    await assert.rejects(sign(text), declined);
  }
  assert.equal(cryptoCalls.signs, before);
});

async function paymentWire(t, agent) {
  const { binding, control } = await controlledBinding();
  const signer = await openSellerKey(openOptions(keyFixture(t)));
  t.after(() => signer.close());
  const { effectBoundary, dataDirectory } = testEffectBoundary({ binding });
  const store = { bind() {}, purchaseProfile: () => binding.profile, sessionTerminal: () => false, reservationAccounting: { reserveAccounted: assert.fail } };
  const host = { transportAgreementOf: () => null, continuationEvidenceOf: () => null, ...agent };
  const context = createWireContext({ binding, agent: host, signer, effectBoundary, store, journal: {}, tp1Network: { connection: () => LOCAL },
    now: () => T0, ready: () => true, requireDelegation: true, readCommitmentReceipt: assert.fail });
  return { auth: wireAuthenticator(context, host), control, context, host, dataDirectory };
}

test('a fresh suspension waits for positive journal evidence at signing time', async (t) => {
  let withheld = true;
  const { auth, control } = await paymentWire(t, { paymentWithheldNeverInvoked: () => withheld, retainsPaymentClaim: () => true });
  auth.reopen({ request: payment }, {});
  assert.equal(typeof await auth.sign(payment, 503, bodyOf(suspension)), 'string');
  const before = cryptoCalls.signs;
  control.answer = () => { withheld = false; };
  await assert.rejects(auth.sign(payment, 503, bodyOf(suspension)), { code: 'seller_key_role_refused', details: 'not-live' });
  assert.equal(cryptoCalls.signs, before);
});

test('a fresh suspension waits while another request holds the payment claim', async (t) => {
  const { auth } = await paymentWire(t, { paymentWithheldNeverInvoked: () => true, retainsPaymentClaim: () => false });
  auth.reopen({ request: payment }, {});
  const before = cryptoCalls.signs;
  await assert.rejects(auth.sign(payment, 503, bodyOf(suspension)), { code: 'seller_key_role_refused', details: 'not-live' });
  assert.equal(cryptoCalls.signs, before);
});

test('a suspension for an archived request needs current journal proof after the authority check', async (t) => {
  let marker = true;
  const { auth, control } = await paymentWire(t, { paymentWithheldNeverInvoked: () => {
    if (marker instanceof Error) throw marker;
    return marker;
  } });
  const archived = { ...payment, expiresAt: T0 - 1 };
  const text = bodyOf(suspension, projection(archived));
  const header = await auth.sign(archived, 503, text);
  assert.equal(typeof header, 'string');
  const before = cryptoCalls.signs;
  for (const next of [false, undefined, new Error('TEST journal unavailable')]) {
    marker = true;
    let reads = 0;
    control.answer = ({ sessionId }) => { if (sessionId === archived.jobId && ++reads === 2) marker = next; };
    await assert.rejects(auth.sign(archived, 503, text), { code: 'seller_key_role_refused', details: 'not-live' });
  }
  assert.equal(cryptoCalls.signs, before);
});

test('a payment lookup keeps the same suspended revision through the authority check', async (t) => {
  const { auth, control, host } = await paymentWire(t, { paymentWithheldNeverInvoked: () => true });
  const archived = { ...payment, expiresAt: T0 - 1 };
  const text = bodyOf(suspension, projection(archived));
  const row = { jobId: archived.jobId, status: 503, text, state: 'suspended', resumedBy: null, revision: 1, scope: 'TEST-scope' };
  let current = row;
  const stored = storedPaymentSuspension(row, () => current, host);
  checkStoredSuspension(stored, archived);
  const before = cryptoCalls.signs;
  for (const next of [null, { ...row, state: 'resuming' }, { ...row, state: 'resumed' }, { ...row, revision: 2 }]) {
    current = row;
    let reads = 0;
    control.answer = ({ sessionId }) => { if (sessionId === archived.jobId && ++reads === 2) current = next; };
    await assert.rejects(auth.sign(archived, 503, text), { code: 'seller_key_role_refused', details: 'not-live' });
    assert.throws(() => checkStoredSuspension(stored), { code: 'operation_uncertain' });
  }
  assert.equal(cryptoCalls.signs, before);
});

test('a final command refusal verifies against the Base request and reaches the buyer with its exact status and answer', async (t) => {
  const { auth } = await paymentWire(t, {});
  for (const [path, status, error, bound] of [
    [payments, 409, 'seller_native_evidence_conflict', true],
    [commitments, 422, 'agreement_substituted', true],
    [wire.DACS_SELLER_HTTP_PATHS.proposals, 409, 'peer_job_mismatch', false],
    [wire.DACS_SELLER_HTTP_PATHS.context, 409, 'context_challenge_consumed', false],
    [wire.DACS_SELLER_HTTP_PATHS.contextChallenge, 409, 'session_context_nonce_changed', false],
    [wire.DACS_SELLER_HTTP_PATHS.state, 409, 'peer_job_mismatch', false],
  ]) {
    const proposal = path === PATHS.proposals ? commandRequest() : null;
    const source = proposal?.payload ?? requestPayload(binding, path), projected = proposal?.request ?? projection(source);
    if (!bound) projected.agreementHash = null;
    if (path === wire.DACS_SELLER_HTTP_PATHS.contextChallenge) projected.contextScopeHash = source.agreementHash;
    const answer = { error, message: 'The request differs from the retained record.' };
    const text = bodyOf(answer, projected), body = Buffer.from(text);
    if (proposal) {
      // Occupancy can change. A binding mismatch is final, but requires the command evidence.
      const before = cryptoCalls.signs;
      const taken = bodyOf({ ...answer, error: 'job_taken' }, projected);
      await assert.rejects(auth.sign(source, status, taken), { code: 'seller_key_role_refused' });
      await assert.rejects(auth.sign(source, status, taken, EVIDENCE), { code: 'seller_key_role_refused' });
      await assert.rejects(auth.sign(source, status, text), { code: 'seller_key_role_refused' });
      assert.equal(cryptoCalls.signs, before);
    }
    const header = await auth.sign(source, status, text, proposal ? EVIDENCE : undefined);
    const receipt = await wire.verifyWireResponse(source, { header, body, status, now: T0, binding, local: LOCAL });
    assert.equal(receipt.principal, source.seller);
    const entry = answeredHandoffEntry({ buyer: source.buyer, seller: source.seller, jobId: source.jobId, route: path }, projected, body, status);
    assert.deepEqual(entry.refusal, { status, ...answer });
    assert.equal(refusedWithoutResult(path, entry.refusal), false);
  }
});

test('the seller key requires a closed canonical command refusal and its matching request', async (t) => {
  const sign = await refusal(t), answer = { error: 'peer_payment_mismatch', message: 'The payment differs.' };
  await sign(bodyOf(answer), payment, 409);
  const before = cryptoCalls.signs;
  for (const text of [bodyOf(answer) + ' ', bodyOf({ ...answer, cause: 'other' }), bodyOf({ ...answer, message: '' }),
    bodyOf({ error: answer.error }), bodyOf({ ...answer, error: '' }), bodyOf(answer, { ...request, agreementHash: null }),
    bodyOf(answer, { ...request, route: commitments }), bodyOf(answer, { ...request, wireBodyHash: '0'.repeat(64) }),
    bodyOf(answer, { ...request, extra: true }), canonicalize({ request, result: { answer, extra: true } })]) {
    await assert.rejects(sign(text, payment, 409), { code: 'seller_key_role_refused' });
  }
  for (const [status, error] of [[408, 'peer_expired'], [429, 'seller_rate_limited'], [409, 'peer_request_replayed'],
    [409, 'buyer_access_closed'], [409, 'context_session_terminal'], [409, 'context_job_closed'], [409, 'peer_agreement_uncommitted'], [409, 'operation_uncertain'],
    [500, 'seller_effect_unresolved'], [503, answer.error]]) {
    await assert.rejects(sign(bodyOf({ error, message: error }), payment, status), { code: 'seller_key_role_refused' });
  }
  for (const [route, status, error] of [
    ['context', 409, 'context_generated_at'], ['proposals', 409, 'context_admission_closed'],
    ['proposals', 409, 'session_not_admitted'], ['proposals', 409, 'proposal_expired'],
    ['commitmentSignature', 422, 'signature_buyer_not_admitted'], ['commitments', 422, 'agreement_anchor_invalid'],
  ]) {
    const source = requestPayload(binding, wire.DACS_SELLER_HTTP_PATHS[route]);
    await assert.rejects(sign(bodyOf({ error, message: error }, projection(source)), source, status), { code: 'seller_key_role_refused' });
  }
  const commitment = requestPayload(binding, commitments);
  await assert.rejects(sign(bodyOf({ error: 'agreement_not_anchored', message: 'Waiting' }, projection(commitment)), commitment, 422),
    { code: 'seller_key_role_refused' });
  assert.equal(cryptoCalls.signs, before);
});

test('a payment conflict waits for a retained different claim through the authority check', async (t) => {
  let retained = true;
  const claim = { txHash: '5'.repeat(64), payerPayingKey: payment.buyer };
  const { auth, control } = await paymentWire(t, { retainsPaymentWork: () => retained, retainsPaymentClaim: (_, body) => body.txHash !== claim.txHash });
  const source = requestPayload(binding, payments, canonicalize(claim));
  auth.reopen({ request: source }, claim);
  const text = bodyOf({ error: 'payment_already_recorded', message: 'Another payment is recorded.' }, projection(source));
  const header = await auth.sign(source, 409, text);
  const receipt = await wire.verifyWireResponse(source, { header, body: Buffer.from(text), status: 409, now: T0, binding, local: LOCAL });
  assert.equal(receipt.principal, source.seller);
  const before = cryptoCalls.signs;
  control.answer = () => { retained = false; };
  await assert.rejects(auth.sign(source, 409, text), { code: 'seller_key_role_refused' });
  assert.equal(cryptoCalls.signs, before);
});

test('unsettled payment observations stay outside the signed refusal forms', async (t) => {
  const sign = await refusal(t);
  await sign(bodyOf({ error: 'seller_native_evidence_conflict', message: 'The retained payment differs.' }), payment, 409);
  const before = cryptoCalls.signs;
  for (const [status, error] of [[503, 'operation_uncertain'], [503, 'seller_effect_pending'], [503, 'seller_source_unavailable'],
    [422, 'agreement_not_anchored'], [422, 'not_committed'], [409, 'payment_already_recorded']]) {
    await assert.rejects(sign(bodyOf({ error, message: error }), payment, status), { code: 'seller_key_role_refused' });
  }
  await assert.rejects(sign(bodyOf({ status: 'held', reason: 'payment_in_progress' })), { code: 'seller_key_role_refused' });
  assert.equal(cryptoCalls.signs, before);
});

test('the response body hash covers the command ID, generation and both command hashes', async (t) => {
  const { auth } = await paymentWire(t, { paymentWithheldNeverInvoked: () => true, retainsPaymentClaim: () => true });
  auth.reopen({ request: payment }, {});
  const header = await auth.sign(payment, 503, bodyOf(suspension));
  const verify = (fields) => wire.verifyWireResponse(payment, { header, body: Buffer.from(bodyOf(suspension, { ...request, ...fields })),
    status: 503, now: T0, binding, local: LOCAL });
  assert.equal((await verify({})).principal, payment.seller);
  for (const fields of [{ requestId: 'TEST-another' }, { generation: 2 }, { contextScopeHash: '3'.repeat(64) }, { bodyHash: '4'.repeat(64) }]) {
    await assert.rejects(verify(fields), { code: 'peer_response_mismatch' });
  }
});

test('the buyer keeps a paid purchase for explicit resume after verifying the suspension', async (t) => {
  const { auth } = await paymentWire(t, { paymentWithheldNeverInvoked: (jobId) => jobId === payment.jobId, retainsPaymentClaim: () => true });
  const source = requestPayload(binding, payments, '{"claim":"TEST-reported"}'), projected = projection(source);
  auth.reopen({ request: source }, {});
  const text = bodyOf(suspension, projected), body = Buffer.from(text);
  const header = await auth.sign(source, 503, text);
  const receipt = await wire.verifyWireResponse(source, { header, body, status: 503, now: T0, binding, local: LOCAL });
  assert.equal(receipt.principal, source.seller);
  const { buyer, seller, jobId, requestId } = projected;
  const entry = answeredHandoffEntry({ buyer, seller, jobId, route: payments }, projected, body, 503);
  assert.deepEqual([entry.stage, entry.answerClass, entry.refusal], ['answered', 'suspended', { status: 503, ...suspension }]);
  assert.equal(refusedWithoutResult(payments, entry.refusal), false);
  assert.throws(() => savedAnswer(entry), { code: 'seller_stopped', details: { status: 503 } });
  const protocol = { sessionBegin: { scope: { jobId, buyer, seller } }, sessionDelegation: { payload: { expiresAt: source.expiresAt } },
    transfer: { txHash: '4'.repeat(64), includedAt: T0 }, delegatedCommandHandoffs: { [requestId]: entry } };
  assert.deepEqual(withheldEntry(protocol), [requestId, entry]);
  assert.match(paidText(protocol), /^paid, delivery not confirmed yet; do not pay again/);
});

test('a command keeps its pending request and replays its signed suspension after reopening the store', async (t) => {
  const { createDelegatedCommand } = await import('../src/dacs/seller-delegated-command.mjs');
  const { createEffectCommandRows } = await import('../src/dacs/seller-effect-rows.mjs');
  const { jobId, buyer, seller, listingPin, expiresAt, profile } = payment, agreement = { jobId };
  const endpoint = 'https://seller.example.invalid', agreementHash = contentHash(agreement);
  const scope = { jobId, buyer, seller, listingPin, expiresAt, agreementHash, contextScopeHash: request.contextScopeHash };
  const sessionDelegation = { payload: { version: '1', kind: 'seller-session-delegation', jobId, buyer, seller, listingPin, expiresAt,
    profile, sessionPublicKey: 'TEST-session', notBefore: T0 }, signature: 'TEST-delegation' };
  const protocol = { sessionBegin: { scope }, sessionCommandCapability: { token: 'TEST-command' }, sessionDelegation };
  const body = delegatedCommandBody(protocol, 'TEST-payment-replay', payments, { txHash: '7'.repeat(64), payerPayingKey: buyer }, agreementHash);
  const held = { operationId: 'TEST-journal', lane: `dacs4:deliverable:${jobId}`, hash: '8'.repeat(64) };
  let withheld = false, prepared = 0, dispatched = 0;
  const { auth, context, host, dataDirectory } = await paymentWire(t, { transportAgreementOf: () => agreement, withPaymentResume: (_, run) => run(),
    paymentWithheldNeverInvoked: () => withheld, retainsPaymentClaim: () => true, retainedPaymentCreate: async () => held });
  const session = { generation: 1, status: 'live', expiresAt };
  const file = join(dataDirectory, 'commands.sqlite');
  const open = () => {
    const db = new Database(file);
    const handle = { registerSchema: (_, sql) => db.exec(sql), transaction: (run) => run({ db, assertLease() {}, readSession: () => session }) };
    const { command } = createDelegatedCommand({ handle, hostLease: { assertCurrent() {} }, sessions: { state: () => session },
      sessionStore: { delegatedDigest: sha256Hex }, listing: { seller: { publicEndpoint: endpoint } }, now: () => T0,
      capabilities: { requireDelegatedCapability: () => ({ jobId, generation: 1, scope: { ...scope, endpoint } }) },
      endpointProof: { current() {}, signEnvelope: ({ request }) => { prepared++; return { envelope: { payload: request } }; } },
      rows: createEffectCommandRows({ agent: host, publicSignedCreates: null }) });
    const send = () => command({ wire: context, agent: host, body, rawBody: Buffer.from(canonicalize(body)),
      dispatchSellerCommand: ({ request, body }) => {
        dispatched++;
        auth.reopen({ request: request.payload }, body);
        return { openedRequest: request.payload, status: 503, text: '{"error":"operation_uncertain","message":"pending"}' };
      },
      signCommandAnswer: ({ openedRequest, status, text }) => auth.sign(openedRequest, status, text) });
    return { send, close: () => db.close(), row: () => db.prepare('SELECT * FROM delegated_command_requests').get() };
  };

  let store = open();
  t.after(() => store.close());
  const before = cryptoCalls.signs;
  await assert.rejects(store.send(), { code: 'seller_key_role_refused' });
  assert.deepEqual([store.row().state, store.row().peerHeader, cryptoCalls.signs], ['pending', null, before]);
  // This dispatch fixture returns the same Base outcome twice. A wire replay is a separate refusal and needs a new command ID.
  withheld = true;
  const answer = await store.send(), row = store.row();
  assert.deepEqual([row.state, row.scope, answer.status, JSON.parse(answer.text).result.answer], ['suspended', canonicalize(held), 503, suspension]);
  const receipt = await wire.verifyWireResponse(JSON.parse(row.envelope).payload, { header: answer.peerHeader, status: 503,
    body: Buffer.from(answer.text), now: T0, binding, local: LOCAL });
  assert.equal(receipt.principal, seller);
  store.close();
  store = open();
  assert.deepEqual(await store.send(), answer);
  assert.deepEqual(store.row(), row);
  withheld = false;
  await assert.rejects(store.send(), { code: 'operation_uncertain', status: 503 });
  assert.deepEqual(store.row(), row);
  assert.deepEqual([prepared, dispatched, cryptoCalls.signs - before], [1, 2, 1]);
});

test('the buyer verifies the saved commitment replay and waits before asking under another ID', async (t) => {
  const { accountingFixture, BUYER, JOB } = await import('./helpers/reservation-accounting-fixture.mjs');
  const { testWallet } = await import('./helpers/protocol-fixture.mjs');
  const { createAccountingReconciler } = await import('../src/dacs/accounting-reconciliation.mjs');
  const { createDelegatedCommand } = await import('../src/dacs/seller-delegated-command.mjs');
  const { createEffectCommandRows } = await import('../src/dacs/seller-effect-rows.mjs');
  const { requestNonceKey } = await import('../src/dacs/seller-reservation-accounting.mjs');
  const path = commitments, endpoint = 'https://seller.example.invalid';
  const f = await accountingFixture(t), { db, journal, now } = f;
  const binding = await testBinding();
  const { agreementHash, listingPin, evidence } = await f.continuation(JOB);
  const buyer = BUYER.claim, seller = SELLER.claim, jobId = JOB, expiresAt = T0 + 60000;
  const identity = { jobId, buyer, seller, agreementHash };
  const proposal = { stage: 'proposed', jobId, agreementHash, transportIdentity: identity, settlementBound: false,
    sellerContribution: { signature: { value: 'TEST' } } };
  const agent = { listingPin, transportAgreementOf: () => JSON.parse(evidence.agreement), continuationEvidenceOf: () => null,
    durableSessionOf: () => proposal, retainsCommitmentWork: () => false, holdsRecordedPayment: () => false };
  const signer = await openSellerKey(openOptions(keyFixture(t)));
  t.after(() => signer.close());
  const { effectBoundary } = testEffectBoundary({ binding });
  const store = f.store();
  const context = createWireContext({ binding, agent, signer, effectBoundary, store, journal, tp1Network: { connection: () => LOCAL },
    now, ready: () => true, stopped: () => false, requireDelegation: true, readCommitmentReceipt: assert.fail, reservations: { reserveCoordinated: f.reserve } });
  const auth = wireAuthenticator(context, agent);
  await f.reserve(await f.admit(f.payload({ agreementHash, listingPin })));

  const sessionKey = testWallet(3), session = { generation: 1, status: 'live', expiresAt };
  const payload = { version: '1', kind: 'seller-session-delegation', buyer, seller, jobId, listingPin, profile: binding.profile,
    sessionPublicKey: sessionKey.claim.split(':').at(-1), notBefore: T0 - 1000, expiresAt };
  const signature = BUYER.signBytes(Buffer.from(wire.DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url');
  const scope = { ...identity, listingPin, expiresAt, contextScopeHash: sha256Hex('TEST context') };
  const protocol = { sessionBegin: { scope }, sessionCommandCapability: { token: 'TEST-command', generation: 1 }, sessionDelegation: { payload, signature } };
  const body = delegatedCommandBody(protocol, 'TEST-first', path, { jobId }, agreementHash);
  const handle = { registerSchema: (_, sql) => db.exec(sql),
    transaction: (run) => db.transaction(() => run({ db, assertLease() {}, readSession: () => session })).immediate() };
  let envelopes = 0, dispatches = 0, signing, bindAtSigning = true;
  const { command } = createDelegatedCommand({ handle, hostLease: { assertCurrent() {} }, sessions: { state: () => session },
    sessionStore: { delegatedDigest: sha256Hex }, listing: { seller: { publicEndpoint: endpoint } }, now,
    capabilities: { requireDelegatedCapability: () => ({ jobId, generation: 1, scope: { ...scope, endpoint } }) },
    rows: createEffectCommandRows({ agent, publicSignedCreates: null }),
    endpointProof: { current() {}, signEnvelope({ request, delegation }) {
      envelopes++;
      const signed = sessionKey.signBytes(wire.wireEnvelopeSigningBytes(request)).toString('base64url');
      return { envelope: { payload: request, signature: signed, delegation } };
    } } });
  const send = () => command({ wire: context, agent, body, rawBody: Buffer.from(canonicalize(body)),
    async dispatchSellerCommand({ request, body: inner }) {
      dispatches++;
      let openedRequest;
      await auth.open({ header: Buffer.from(canonicalize(request)).toString('base64url'), method: 'POST', path, rawBody: Buffer.from(canonicalize(inner)), body: inner,
        onOpened: (opened) => { openedRequest = opened; } });
      try { await auth.store.reserve(openedRequest); } catch (error) {
        if (error.code !== 'peer_request_replayed') throw error;
        return { openedRequest, status: error.status, text: JSON.stringify({ error: error.code, message: error.message }) };
      }
      assert.fail('the reservation waits for reconciliation');
    },
    signCommandAnswer({ openedRequest, status, text }) {
      signing = () => auth.sign(openedRequest, status, text);
      if (bindAtSigning) proposal.settlementBound = true;
      return signing();
    } });

  db.exec("CREATE TRIGGER wait_result BEFORE UPDATE ON kit_reservations BEGIN SELECT RAISE(ABORT, 'TEST wait for reconciliation'); END");
  await assert.rejects(send(), /TEST wait for reconciliation/);
  db.exec('DROP TRIGGER wait_result');
  const row = () => db.prepare('SELECT * FROM delegated_command_requests').get();
  const first = row(), request = JSON.parse(first.envelope).payload;
  const view = () => wire.inspectWireOperation(journal, request);
  const attempt = view();
  assert.equal(first.state, 'pending');
  assert.deepEqual([attempt.state, attempt.attempt, attempt.requestHash, attempt.binding],
    ['pending', 0, wire.wireRequestHash(request), wire.wireOperationBinding(request)]);
  const reconciler = createAccountingReconciler({ store, capacity: store.boundCapacity, journal,
    inspectOperation: (target) => wire.inspectWireOperation(journal, target) });
  assert.equal((await reconciler.reconcileStartup()).ready, true);
  const held = f.rows(), reservation = held.find((item) => item.key === requestNonceKey(request));
  assert.deepEqual([reservation.rev, reservation.operationId], [2, wire.wireOperationId(request)]);
  const before = cryptoCalls.signs;
  await assert.rejects(send(), { code: 'seller_key_role_refused', details: 'not-live' });
  assert.equal(cryptoCalls.signs, before);
  assert.deepEqual(row(), first);
  bindAtSigning = false;
  proposal.settlementBound = false;
  const answer = await send();
  assert.equal(answer.status, 409);
  assert.deepEqual(await send(), answer);
  await assert.rejects(signing(), { code: 'seller_key_role_refused', details: 'refusal-body-invalid' });
  assert.deepEqual([envelopes, dispatches, cryptoCalls.signs - before], [1, 3, 1]);
  assert.deepEqual([row().state, row().text, row().peerHeader, row().derivedHeader], ['completed', answer.text, answer.peerHeader, answer.derivedHeader]);
  assert.deepEqual(view(), attempt);
  assert.deepEqual(f.rows(), held);

  const client = createSellerSessionCommandClient({ endpoint, seller, admission: { binding, currentLocal: () => LOCAL }, now,
    assertNotStopped() {}, requestRecords: { start: () => ({ text: canonicalize(body), check() {}, finish() {} }) },
    connector: { send({ beforeTransmit }) {
      beforeTransmit();
      return { status: answer.status, headers: { [wire.DACS_SELLER_HTTP_HEADER]: answer.peerHeader, 'x-dacs-derived-request': answer.derivedHeader },
        body: Buffer.from(answer.text) };
    } } });
  const receipt = await client.command({ body, expected: commandExpectation(protocol, body) });
  const entry = answeredHandoffEntry({ route: path, revision: 1 }, receipt.request, receipt.bodyBytes, receipt.status);
  receipt.finish();
  assert.equal(entry.stage, 'answered');
  assert.deepEqual(entry.refusal, { status: 409, error: 'peer_request_replayed', message: 'peer_request_replayed' });
  const saved = { delegatedCommandHandoffs: { [body.requestId]: entry }, sellerRequests: { [sessionRequestKey(body.requestId)]: { sentAt: T0 } } };
  assert.equal(reaskHeldBack(saved, body.requestId, T0 + REASK_GAP_MS - 1), entry);
  assert.equal(reaskHeldBack(saved, body.requestId, T0 + REASK_GAP_MS), null);
});
