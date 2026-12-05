// The buyer's check of a seller session route's signed answer. Every valid answer is the seller's real signSessionAnswer output; a
// field case changes or removes one signed member and signs again with the pinned seller's key, so only that member's check can
// refuse it. A buyer retains a body only from a verified answer: `retainAfterVerify` stands for that retention step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';

// Everything that loads seller source comes after the kit guard fixture.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { ENDPOINT, NOW, PATHS, buyer, pendingIdentity, requestBytesOf, seller, sessionAnswerWorld, signSessionAnswer, signingWorld } =
  await import('../../dacs-seller/test/helpers/session-answer-world.mjs');
const { JOB, testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { verifySessionAnswer } = await import('../src/dacs/session-answer-proof.mjs');

const INVALID = 'seller_session_answer_invalid', DOMAIN = 'dacs-session-answer:v1:';
const { maxClockSkewMs: SKEW, maxSignedLifetimeMs: LIFETIME } = DACS_SELLER_HTTP_LIMITS;
const OTHER_SELLER = testWallet(18), REQUEST_ID = 'TEST-identity-1', BODY = Buffer.from('{"capability":"TEST-capability"}', 'utf8');

/** The seller's signed answer to REQUEST_ID on the identity path, as the verifier's input with the pinned seller and endpoint. */
async function validAnswer(t) {
  const { wire } = await signingWorld(t);
  const requestBytes = requestBytesOf(REQUEST_ID, JOB);
  const header = await signSessionAnswer({ wire, publicEndpoint: ENDPOINT, path: PATHS.identity, requestId: REQUEST_ID, requestBytes, status: 200, bodyBytes: BODY,
    jobId: JOB, buyer: buyer.claim, now: () => NOW });
  return { header, status: 200, bodyBytes: BODY, requestBytes, requestId: REQUEST_ID, path: PATHS.identity, endpoint: ENDPOINT, seller: seller.claim, now: () => NOW };
}
const signedOf = (header) => { const { signature, ...signed } = JSON.parse(header); return signed; };
const signatureOf = (signed, wallet = seller) => wallet.signBytes(Buffer.from(DOMAIN + canonicalize(signed), 'utf8')).toString('base64url');
const resigned = (signed, wallet = seller) => canonicalize({ ...signed, signature: signatureOf(signed, wallet) });
const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

/** Verifies `input` and, only when that passes, retains the returned body. Returns the refusal code (or null) and what was retained. */
function retainAfterVerify(input) {
  const retained = [];
  try {
    retained.push(verifySessionAnswer(input).bodyBytes);
    return { code: null, retained };
  } catch (error) {
    assert.ok(!String(error.message).includes(BODY.toString()), 'a refusal names no body');
    return { code: error.code, retained };
  }
}
function assertRefused(input, message) {
  const { code, retained } = retainAfterVerify(input);
  assert.equal(code, INVALID, message);
  assert.deepEqual(retained, [], message);
}
const assertAccepted = (input, message) => assert.equal(retainAfterVerify(input).retained.length, 1, message);
/** Asserts the valid answer passes, then that `field` changed to `changed`, and `field` removed, are each refused after re-signing. */
async function refusesChangedAndRemoved(t, field, changed) {
  const answer = await validAnswer(t), signed = signedOf(answer.header);
  assertAccepted(answer, 'the unchanged answer');
  assertRefused({ ...answer, header: resigned({ ...signed, [field]: changed }) }, `changed ${field}`);
  assertRefused({ ...answer, header: resigned(without(signed, field)) }, `removed ${field}`);
  return { answer, signed };
}

test('session answer version changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'version', '2');
});

test('session answer seller changes or disappears before buyer retention', async (t) => {
  const { answer, signed } = await refusesChangedAndRemoved(t, 'seller', OTHER_SELLER.claim);
  assertRefused({ ...answer, header: resigned({ ...signed, seller: OTHER_SELLER.claim }, OTHER_SELLER) }, 'another seller signed by its own key');
});

test('session answer endpoint changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'endpoint', `${ENDPOINT}/`);
});

test('session answer path changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'path', PATHS.bootstrap);
});

test('session answer request ID changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'requestId', 'TEST-identity-2');
});

test('session answer request hash changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'requestHash', sha256Hex(requestBytesOf('TEST-identity-2', JOB)));
});

test('session answer status changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'status', 422);
});

test('session answer body hash changes or disappears before buyer retention', async (t) => {
  await refusesChangedAndRemoved(t, 'bodyHash', sha256Hex('{"capability":"TEST-other"}'));
});

test('session answer issue time changes or disappears before buyer retention', async (t) => {
  const { answer, signed } = await refusesChangedAndRemoved(t, 'issuedAt', String(NOW));
  assertRefused({ ...answer, header: resigned({ ...signed, issuedAt: NOW + 0.5 }) }, 'a time that is not an integer');
  assertRefused({ ...answer, header: resigned({ ...signed, issuedAt: signed.expiresAt }) }, 'issued at its expiry');
  assertAccepted({ ...answer, now: () => signed.issuedAt - SKEW }, 'the earliest buyer time');
  assertRefused({ ...answer, now: () => signed.issuedAt - SKEW - 1 }, 'one millisecond before the earliest buyer time');
});

test('session answer expiry changes or disappears before buyer retention', async (t) => {
  const { answer, signed } = await refusesChangedAndRemoved(t, 'expiresAt', String(NOW + LIFETIME));
  assertAccepted({ ...answer, now: () => signed.expiresAt + SKEW - 1 }, 'the last buyer time');
  assertRefused({ ...answer, now: () => signed.expiresAt + SKEW }, 'the first buyer time past the window');
  assert.equal(signed.expiresAt - signed.issuedAt, LIFETIME, 'the seller signs the longest lifetime');
  assertRefused({ ...answer, header: resigned({ ...signed, expiresAt: signed.expiresAt + 1 }) }, 'a lifetime one millisecond too long');
});

test('session answer signature changes or disappears before buyer retention', async (t) => {
  const answer = await validAnswer(t), signed = signedOf(answer.header);
  assertAccepted(answer, 'the unchanged answer');
  assertRefused({ ...answer, header: canonicalize({ ...signed, signature: signatureOf({ ...signed, status: 201 }) }) }, 'a signature over other members');
  assertRefused({ ...answer, header: canonicalize(signed) }, 'no signature');
  assertRefused({ ...answer, header: resigned(signed, OTHER_SELLER) }, 'the pinned seller field signed by another key');
  const bytes = Buffer.from(signatureOf(signed), 'base64url'), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const canonical = bytes.toString('base64url'), last = alphabet.indexOf(canonical.at(-1));
  const forms = { hex: bytes.toString('hex'), 'prefixed hex': `0x${bytes.toString('hex')}`, 'non-canonical base64url': canonical.slice(0, -1) + alphabet[last | 1],
    'padded base64': bytes.toString('base64'), 'surrounding space': ` ${canonical}` };
  for (const [name, form] of Object.entries(forms)) assertRefused({ ...answer, header: canonicalize({ ...signed, signature: form }) }, name);
});

test('session answer verification refuses oversized and duplicate proof headers', async (t) => {
  const answer = await validAnswer(t), signed = signedOf(answer.header);
  const room = DACS_SELLER_HTTP_LIMITS.maxHeaderLength + 1 - Buffer.byteLength(answer.header);
  const longEndpoint = `${ENDPOINT}/${'a'.repeat(room - 1)}`, longHeader = resigned({ ...signed, endpoint: longEndpoint });
  assert.equal(Buffer.byteLength(longHeader), DACS_SELLER_HTTP_LIMITS.maxHeaderLength + 1);
  assertRefused({ ...answer, endpoint: longEndpoint, header: longHeader }, 'a header one byte over the bound');
  assertRefused({ ...answer, header: [answer.header, answer.header] }, 'a repeated header');
  assertRefused({ ...answer, header: `${answer.header}, ${answer.header}` }, 'a repeated header joined into one value');
  assertRefused({ ...answer, header: undefined }, 'a missing header');
});

test('a session answer with a different response byte fails before buyer retention', async (t) => {
  const answer = await validAnswer(t), bodyBytes = Buffer.from(BODY);
  bodyBytes[bodyBytes.length - 2] ^= 1;
  assertRefused({ ...answer, bodyBytes });
});

test('a session answer with a different request byte fails before buyer retention', async (t) => {
  const answer = await validAnswer(t), requestBytes = Buffer.from(answer.requestBytes);
  requestBytes[requestBytes.length - 2] ^= 1;
  assertRefused({ ...answer, requestBytes });
});

test('session answer noncanonical JSON and extra members fail before buyer retention', async (t) => {
  const answer = await validAnswer(t), proof = JSON.parse(answer.header), signed = signedOf(answer.header);
  assertRefused({ ...answer, header: JSON.stringify(proof, null, 1) }, 'whitespace');
  assertRefused({ ...answer, header: JSON.stringify({ signature: proof.signature, ...signed }) }, 'members out of order');
  assertRefused({ ...answer, header: answer.header.replace('{', '{"version":"1",') }, 'a duplicate member');
  assertRefused({ ...answer, header: resigned({ ...signed, extra: 'TEST' }) }, 'an extra signed member');
  assertRefused({ ...answer, header: canonicalize({ ...proof, extra: 'TEST' }) }, 'an extra unsigned member');
  assertRefused({ ...answer, header: '[]' }, 'not an object');
});

test('an expired replayed session answer is refused and its committed capability is never used', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const stored = await w.complete(PATHS.identity, id.requestId, id.requestBytes);
  const { expiresAt } = signedOf(stored.proofHeader);
  const input = { header: stored.proofHeader, status: stored.status, bodyBytes: stored.bodyBytes, requestBytes: id.requestBytes, requestId: id.requestId,
    path: PATHS.identity, endpoint: ENDPOINT, seller: seller.claim, now: () => w.clock.time };
  const verified = verifySessionAnswer(input);
  assert.deepEqual(Buffer.from(verified.bodyBytes), Buffer.from(stored.bodyBytes));
  assert.notEqual(verified.bodyBytes.buffer, stored.bodyBytes.buffer, 'the verifier returns its own copy');
  assertRefused({ ...input, now: () => expiresAt + SKEW }, 'the replay past its window');
});
