import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_SESSION_PATHS, signWireResponse } from '@kynesyslabs/dacs/wire';
import { JOB, party, PUBLIC_ENDPOINT, T0, world } from './helpers/wire-client-fixture.mjs';
import { startHttpsSeller } from './helpers/seller-https-rig.mjs';
import { nodeTests } from '../../../test/ingress/consumers/node-tests.mjs';
import { prepareSdk } from '../../../test/ingress/consumers/sdk.mjs';

const runExamples = await prepareSdk('sdk-client');
let publish;
const test = nodeTests(() => publish);
test('answers the shared client examples', async () => {
  publish = await runExamples();
});

const { createSellerHttpsClient, SellerRefusedError, SellerUnavailableError } = await import('../src/dacs/seller-http.mjs');
const { verifySessionAnswer } = await import('../src/dacs/session-answer-proof.mjs');

const { answeredHandoffEntry, delegatedCommandBody, pendingHandoffEntry, savedAnswer } = await import('../src/dacs/delegated-commands.mjs');
const { heldContextMembers, refusalAnswer } = await import('../src/dacs/bootstrap-outcome.mjs');

const seller = party(18);
// The kind of the saved order decides which form an answer gets.
const paired = { terms: { protocol: { partyCheck: 'two-sided' } } }, ordinary = { terms: { protocol: {} } };
const exact = '{ "generation": 1,\n "capability": "TEST" }';
const invalid = { code: 'seller_session_answer_invalid', message: 'the seller session answer is not valid' };

function signedAnswer(bodyBytes) {
  const requestBytes = Buffer.from('{"requestId":"TEST"}');
  const scope = { seller: seller.claim, endpoint: PUBLIC_ENDPOINT, path: DACS_SELLER_SESSION_PATHS.identity, requestId: 'TEST', status: 200 };
  const signed = { ...scope, version: '1', issuedAt: T0, expiresAt: T0 + 1000, requestHash: sha256Hex(requestBytes), bodyHash: sha256Hex(bodyBytes) };
  const signature = seller.signBytes(Buffer.from('dacs-session-answer:v1:' + canonicalize(signed))).toString('base64url');
  return { ...scope, header: canonicalize({ ...signed, signature }), requestBytes, bodyBytes, now: () => T0, twoSided: true };
}

test('a signed session answer that is not exact JSON is refused although its signature is valid', () => {
  for (const body of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', Buffer.from([34, 255, 34]), '"\\ud800"', '1e-400', '['.repeat(129) + ']'.repeat(129)]) {
    const input = signedAnswer(Buffer.from(body));
    assert.throws(() => verifySessionAnswer(input), invalid);
  }
  assert.equal(Buffer.from(verifySessionAnswer(signedAnswer(Buffer.from('{}'))).bodyBytes).toString(), '{}');
  // An ordinary order keeps the check of Phase 0: the signature over the sent bytes.
  const repeated = Buffer.from('{"a":1,"a":2}');
  assert.deepEqual(Buffer.from(verifySessionAnswer({ ...signedAnswer(repeated), twoSided: false }).bodyBytes), repeated);
});

test('a signed session answer needs no canonical form and is returned as sent', () => {
  const input = signedAnswer(Buffer.from(exact));
  const { bodyBytes } = verifySessionAnswer(input);
  assert.equal(Buffer.from(bodyBytes).toString(), exact);
  assert.throws(() => verifySessionAnswer({ ...input, header: ' ' + input.header }), invalid);
});

test('the bytes of a session answer that were checked are the bytes that are handed on, also when the received ones change meanwhile', () => {
  const input = signedAnswer(Buffer.from(exact));
  const { bodyBytes } = verifySessionAnswer({ ...input, now() { input.bodyBytes.fill(32); return T0; } });
  assert.equal(Buffer.from(bodyBytes).toString(), exact);
  assert.throws(() => verifySessionAnswer(input), invalid);
});

const NONCE = 'ab'.repeat(32), OWN = '12'.repeat(32), OTHER = '34'.repeat(32);
const spellings = [NONCE, NONCE.toUpperCase(), Buffer.from(NONCE, 'hex').toString('base64'), Buffer.from(NONCE, 'hex').toString('base64url'),
  NONCE.match(/.{8}/g).join(' '), NONCE.match(/.{8}/g).join('_'), 'cd'.repeat(32), 'ef'.repeat(32)];
const fallback = 'seller_refusal_invalid';
const protocol = { sessionBegin: { scope: { jobId: 'TEST', buyer: 'buyer', seller: seller.claim } },
  sessionDelegation: { payload: {}, signature: 'TEST' }, sessionCommandCapability: { token: 'TEST' } };
const request = { requestId: 'TEST', listingPin: {}, wireBodyHash: 'TEST' };

function pending(route) {
  const payload = route === PATHS.payments ? { txHash: OWN } : {};
  return pendingHandoffEntry(protocol, delegatedCommandBody(protocol, request.requestId, route, payload));
}

function savedEntry(route, answer, status) {
  const body = Buffer.from(JSON.stringify({ request, result: { answer } }));
  const entry = answeredHandoffEntry(pending(route), request, body, status, paired);
  const saved = JSON.parse(JSON.stringify(entry));
  assert.deepEqual(saved.answer, { request, result: { answer } });
  return saved;
}

function checkRefusal(route, answer, code, details) {
  const entry = savedEntry(route, answer, 409);
  const message = 'the seller refused this request: ' + code;
  assert.deepEqual(entry.refusal, { status: 409, error: code, message });
  assert.throws(() => savedAnswer(entry, paired), (error) => {
    assert.equal(error.message, message);
    assert.deepEqual({ ...error }, { name: 'OperationError', code, details });
    assert.equal('cause' in error, false);
    return true;
  });
}

test('an ordinary command keeps status alone even when its payment names a hash', () => {
  const entry = savedEntry(PATHS.payments, { error: 'job_closed', message: OTHER }, 409);
  assert.throws(() => savedAnswer(entry, ordinary), error => {
    assert.equal(error.code, 'job_closed');
    assert.deepEqual(error.details, { status: 409 });
    return true;
  });
});

test('a saved refusal is shown as a plain code and a fixed sentence, and the answer is kept as sent', () => {
  for (const text of spellings) checkRefusal(PATHS.context, { error: 'job_closed', message: text.repeat(10) }, 'job_closed', { status: 409 });
});

test('a saved refusal of an ordinary order keeps the message of the seller, as in Phase 0', () => {
  const answer = { error: 'job_closed', message: 'TEST the job is closed' };
  const body = Buffer.from(JSON.stringify({ request, result: { answer } }));
  const { refusal } = answeredHandoffEntry(pending(PATHS.context), request, body, 409, ordinary);
  assert.equal(refusal.error, 'job_closed');
  assert.equal(refusal.message, answer.message);
});

test("a refused payment shows the buyer's own transaction hash from the saved command, and no hash or session code the seller wrote", () => {
  for (const text of spellings) {
    const message = text + ' ' + OTHER, details = { status: 409, txHash: OWN };
    checkRefusal(PATHS.payments, { error: 'job_closed', message }, 'job_closed', details);
    checkRefusal(PATHS.payments, { error: text, message }, fallback, details);
  }
});

test('a refusal in a purchase with no saved payment has no transaction hash, whatever the seller writes', () => {
  checkRefusal(PATHS.context, { error: OTHER, message: OTHER }, fallback, { status: 409 });
});

test("the buyer's own transaction hash stands only in its own field when the seller names it too", () => {
  checkRefusal(PATHS.payments, { error: OWN, message: OWN }, fallback, { status: 409, txHash: OWN });
});

test("a verified refusal of an ordinary order over HTTPS keeps the seller's bounded message and cause, as in Phase 0", async (t) => {
  let reply;
  const server = await startHttpsSeller(t, async (_req, res, record) => {
    const { payload } = JSON.parse(Buffer.from(record.headers[DACS_SELLER_HTTP_HEADER], 'base64url'));
    const { status, body } = reply;
    const header = await signWireResponse(payload, status, body, { signer: w.seller, binding: w.binding, local: w.local, purchaseProfile: w.binding.profile, now: w.state.time });
    res.writeHead(status, { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: header });
    res.end(body);
  });
  const w = await world(t, { publicEndpoint: server.origin });
  const connection = { publicEndpoint: server.origin, authentication: w.auth, connector: server.connector };
  const client = createSellerHttpsClient(connection);
  // A two-sided order names its kind on the attempt and gets the plain code and the fixed sentence.
  const checked = createSellerHttpsClient({ ...connection, requestRecords: { start(path, body) {
    assert.equal(path, PATHS.state);
    return { text: JSON.stringify(body), partyCheck: 'two-sided', check() {}, finish() {} };
  } } });
  for (const text of spellings) {
    for (const [error, code] of [['job_closed', 'job_closed'], [text, fallback]]) {
      reply = { status: 409, body: JSON.stringify({ error, cause: text, message: text }) };
      await assert.rejects(checked.agreementState({ jobId: JOB }), (err) => {
        assert.ok(err instanceof SellerRefusedError);
        assert.deepEqual([err.code, err.message, err.status, 'cause' in err], [code, 'the seller refused this request: ' + code, 409, false]);
        return true;
      });
    }
    reply = { status: 503, body: JSON.stringify({ error: text }) };
    await assert.rejects(checked.agreementState({ jobId: JOB }), (err) => err instanceof SellerUnavailableError && err.answerCode === fallback);

    const long = text.repeat(10);
    for (const [body, message] of [[{ cause: long, message: long }, long.slice(0, 200)], [{ cause: long }, 'job_closed']]) {
      reply = { status: 409, body: JSON.stringify({ error: 'job_closed', ...body }) };
      await assert.rejects(client.agreementState({ jobId: JOB }), (err) => {
        assert.ok(err instanceof SellerRefusedError);
        assert.deepEqual([err.code, err.message, err.status, err.cause], ['job_closed', message, 409, long.slice(0, 240)]);
        return true;
      });
    }
  }
  reply = { status: 503, body: JSON.stringify({ error: NONCE }) };
  await assert.rejects(client.agreementState({ jobId: JOB }), (err) => err instanceof SellerUnavailableError);
});

test('the code and the cause a signed context answer ends a purchase with are plain words', () => {
  for (const text of spellings) {
    assert.deepEqual(heldContextMembers({ status: 409, code: text, cause: text }, true), { status: 409, code: fallback, cause: fallback });
  }
  const known = { code: 'context_challenge_failed', cause: 'vet_source_unavailable', status: 409 };
  assert.deepEqual(heldContextMembers(known, true), known);
  assert.equal('cause' in refusalAnswer({ ...known, answerClass: 'failed-bootstrap', message: 'refused' }, true), false);
});

test('a signed CREATE inside an answer is refused when its own text is not exact JSON, and keeps its order of names otherwise', () => {
  for (const wrap of [(text) => ({ signedProjection: text }), (text) => ({ publicSignedCreates: { address: text } })]) {
    const keep = (text) => savedEntry(PATHS.payments, wrap(text), 200);
    for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"n":1e-400}']) {
      assert.throws(() => keep(text), { code: 'seller_command_answer_invalid' });
    }
    const text = '{"z":2,"a":1}';
    assert.equal(JSON.stringify(savedAnswer(keep(text), paired)), JSON.stringify(wrap(JSON.parse(text))));
  }
});

test('a saved payment command and its refusal survive process exits at both saves', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = join(dir, 'row'), answer = { error: 'job_closed', message: OTHER };
  const run = () => spawnSync(process.execPath, ['helpers/ingress-handoff-child.mjs', row], {
    cwd: new URL('.', import.meta.url), input: JSON.stringify({ protocol, request, answer, txHash: OWN, operation: paired }), encoding: 'utf8',
  });
  const expected = savedEntry(PATHS.payments, answer, 409);
  for (const entry of [pending(PATHS.payments), expected]) {
    const child = run();
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.deepEqual(JSON.parse(readFileSync(row)), entry);
  }
  for (let i = 0; i < 2; i++) {
    const child = run();
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { code: 'job_closed', message: 'the seller refused this request: job_closed', details: { status: 409, txHash: OWN } });
    assert.deepEqual(JSON.parse(readFileSync(row)), expected);
  }
});

test('two-sided HTTP errors expose only a plain seller code from a verified answer', async t => {
  const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
  const s = await storedWorld(t, { configureTerms(terms) { terms.protocol.partyCheck = 'two-sided'; } });
  for (const [status, error, expected] of [[409, 'job_closed', 'job_closed'], [409, NONCE, fallback], [503, NONCE, fallback]]) {
    const client = s.client({ respond: init => s.reply(init, status, status === 503 ? { error } : { error, message: NONCE, cause: NONCE }) });
    await assert.rejects(client.agreementState({ jobId: JOB }), err => {
      if (status === 503) {
        assert.ok(err instanceof SellerUnavailableError);
        assert.equal(err.answerCode, expected);
      } else {
        assert.ok(err instanceof SellerRefusedError);
        assert.deepEqual([err.code, err.message, err.status, 'cause' in err], [expected, 'the seller refused this request: ' + expected, status, false]);
      }
      return true;
    });
  }
  assert.equal(s.fetches.length, 3);
});
