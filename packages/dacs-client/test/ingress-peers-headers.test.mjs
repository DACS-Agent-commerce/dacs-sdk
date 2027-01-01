import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

globalThis.__captureSpy = [];
globalThis.__admitSpy = [];
// The package's own main file, whatever the name of the folder it is checked out into.
const sdkMain = import.meta.resolve('@kynesyslabs/dacs');
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/dist/ingress/v1/index.js')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from ${JSON.stringify(url + '?real')};
          export * from ${JSON.stringify(url + '?real')};
          export function capture(bytes, options) {
            globalThis.__captureSpy.push({ length: bytes?.byteLength, maxBytes: options?.maxBytes, text: Buffer.from(bytes ?? []).toString('utf8') });
            return real.capture(bytes, options);
          }
        `,
      };
    }
    if (url === sdkMain) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from ${JSON.stringify(url + '?real')};
          export * from ${JSON.stringify(url + '?real')};
          export function admitRawJson(bytes, options) {
            globalThis.__admitSpy.push({ length: bytes?.byteLength, maxBytes: options?.maxBytes, text: Buffer.from(bytes ?? []).toString('utf8') });
            return real.admitRawJson(bytes, options);
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { JOB, party, PUBLIC_ENDPOINT, T0, world } = await import('./helpers/wire-client-fixture.mjs');
const { verifySessionAnswer } = await import('../src/dacs/session-answer-proof.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');

const seller = party(18);

function signedSessionAnswer(bodyBytes, twoSided = true) {
  const requestBytes = Buffer.from('{"requestId":"TEST"}');
  const scope = { seller: seller.claim, endpoint: PUBLIC_ENDPOINT, path: DACS_SELLER_SESSION_PATHS.identity, requestId: 'TEST', status: 200 };
  const signed = { ...scope, version: '1', issuedAt: T0, expiresAt: T0 + 1000, requestHash: sha256Hex(requestBytes), bodyHash: sha256Hex(bodyBytes) };
  const signature = seller.signBytes(Buffer.from('dacs-session-answer:v1:' + canonicalize(signed))).toString('base64url');
  return { ...scope, header: canonicalize({ ...signed, signature }), requestBytes, bodyBytes, now: () => T0, twoSided };
}

test('an ordinary session answer copies the signed bytes without capture or raw JSON admission', () => {
  const input = signedSessionAnswer(Buffer.from('{"ok":true}'), false);
  globalThis.__captureSpy.length = 0;
  globalThis.__admitSpy.length = 0;
  const result = verifySessionAnswer(input);
  assert.notEqual(result.bodyBytes, input.bodyBytes);
  assert.deepEqual(Buffer.from(result.bodyBytes), input.bodyBytes);
  assert.equal(globalThis.__captureSpy.length, 0);
  assert.equal(globalThis.__admitSpy.length, 0);
});

test('verifySessionAnswer reads body via capture and session-answer header via admitRawJson without normalizing over-limit marks', (t) => {
  globalThis.__captureSpy.length = 0;
  globalThis.__admitSpy.length = 0;
  const input = signedSessionAnswer(Buffer.from('{"ok":true}'));
  const result = verifySessionAnswer(input);
  assert.equal(Buffer.from(result.bodyBytes).toString('utf8'), '{"ok":true}');
  assert.equal(globalThis.__captureSpy.length, 1);
  assert.equal(globalThis.__captureSpy[0].text, '{"ok":true}');
  assert.ok(globalThis.__admitSpy.some(c => c.text === input.header), 'expected admitRawJson for x-dacs-session-answer header');

  const emptyBody = Buffer.from('{}');
  const emptyInput = signedSessionAnswer(emptyBody);
  const origNormalize = String.prototype.normalize;
  const normalize = t.mock.method(String.prototype, 'normalize', function (...args) {
    if (this.includes('\u0315')) assert.fail('normalized over-limit combining marks before assertNewText');
    return origNormalize.apply(this, args);
  });
  const over = '\u0315'.repeat(31);
  const bad = [
    ' ' + emptyInput.header,
    emptyInput.header.replace('"version":"1"', '"version":"1","version":"1"'),
    emptyInput.header.replace('"status":200', '"status":1e-400'),
    emptyInput.header.replace('"requestId":"TEST"', `"requestId":"${over}"`),
    '{"a":"\\ud800"}',
  ];
  for (const header of bad) {
    assert.throws(() => verifySessionAnswer({ ...emptyInput, header }), { code: 'seller_session_answer_invalid' });
  }
  normalize.mock.restore();
});

test('decodeDerived reads x-dacs-derived-request via admitRawJson and checks combining marks before normalize', async (t) => {
  const w = await world(t, { publicEndpoint: PUBLIC_ENDPOINT });
  const route = DACS_SELLER_HTTP_PATHS.state;
  const body = {
    requestId: 'req-derived-1',
    scope: { jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim, listingPin: w.pin, agreementHash: null, contextScopeHash: null },
    body: { route, payload: {} },
  };
  body.bodyHash = sha256Hex(canonicalize(body));
  const request = {
    requestId: body.requestId, method: 'POST', path: route, route,
    bodyHash: body.bodyHash, wireBodyHash: 'a'.repeat(64), jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim,
    listingPin: w.pin, contextScopeHash: null, agreementHash: null, nonce: 'n1', expiresAt: w.state.time + 60_000, generation: 1,
  };
  const derivedText = canonicalize({ envelope: { payload: {}, signature: 'A'.repeat(86), delegation: {} }, request });
  const derivedB64 = Buffer.from(derivedText, 'utf8').toString('base64url');
  const recordText = canonicalize(body);
  const answerBody = Buffer.from(canonicalize({ request, result: { answer: { ok: true } } }));
  const runWithHeader = async (header, mark = { partyCheck: 'two-sided' }) => {
    const client = createSellerSessionCommandClient({
      endpoint: PUBLIC_ENDPOINT,
      seller: w.seller.claim,
      connector: {
        async send() {
          return {
            status: 200,
            headers: { [DACS_SELLER_HTTP_HEADER]: 'stub-peer-header', 'x-dacs-derived-request': header },
            body: answerBody,
          };
        },
      },
      admission: { binding: w.binding, currentLocal: () => w.local },
      requestRecords: {
        start() { return { ...mark, text: recordText, finish() {}, undecided() {}, replay: null }; },
      },
      assertNotStopped() {},
      now: () => w.state.time,
    });
    return client.command({ body, expected: { request: { ...request, wireBodyHash: null, nonce: null, expiresAt: null }, delegation: {} } });
  };

  const over = '\u0315'.repeat(31);
  const badHeaders = [
    ' ' + derivedText,
    derivedText.replace('"generation":1', '"generation":1,"generation":1'),
    derivedText.replace('"generation":1', '"generation":1e-400'),
    derivedText.replace('"nonce":"n1"', `"nonce":"${over}"`),
  ].map(text => Buffer.from(text, 'utf8').toString('base64url'));
  const origNormalize = String.prototype.normalize;
  const normalize = t.mock.method(String.prototype, 'normalize', function (...args) {
    if (this.includes('\u0315')) assert.fail('normalized over-limit combining marks before assertNewText');
    return origNormalize.apply(this, args);
  });
  for (const badHeader of badHeaders) {
    await assert.rejects(() => runWithHeader(badHeader), { code: 'seller_command_answer_invalid' });
  }
  normalize.mock.restore();

  globalThis.__admitSpy.length = 0;
  await assert.rejects(() => runWithHeader(derivedB64));
  assert.ok(globalThis.__admitSpy.some(c => c.text === derivedText), 'decodeDerived must read x-dacs-derived-request through admitRawJson');

  // The same stub envelope fails verification on an ordinary attempt, after ordinary JSON parsing.
  globalThis.__admitSpy.length = 0;
  const parsed = t.mock.method(JSON, 'parse');
  await assert.rejects(() => runWithHeader(derivedB64, {}));
  assert.equal(parsed.mock.calls.filter(call => call.arguments[0] === derivedText).length, 1);
  assert.equal(globalThis.__admitSpy.some(c => c.text === derivedText), false);
});
