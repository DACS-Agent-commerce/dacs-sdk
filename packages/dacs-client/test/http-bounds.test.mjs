import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBoundedJson, OutboundError } from '../src/util/http.mjs';

const URL = 'https://rpc.invalid/bounds';
const json = (body, headers = {}) => new Response(body, {
  headers: { 'content-type': 'application/json', ...headers },
});

test('fetchBoundedJson refuses timeouts outside 1..120000 before fetch or AbortSignal.timeout', async () => {
  const seen = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (delay) => { seen.push(delay); return original.call(AbortSignal, delay); };
  try {
    for (const timeoutMs of [undefined, 0, -1, 1.5, 120_001, 2_147_483_648, Number.NaN]) {
      let fetched = false;
      await assert.rejects(
        fetchBoundedJson(URL, {
          timeoutMs,
          maxBytes: 1024,
          fetchImpl: async () => { fetched = true; return json('{}'); },
        }),
        (error) => error instanceof OutboundError && error.kind === 'invalid' &&
          error.message === 'request timeout must be a positive bounded integer',
      );
      assert.equal(fetched, false, `fetched for ${timeoutMs}`);
    }
    assert.deepEqual(seen, []);
    assert.deepEqual(await fetchBoundedJson(URL, {
      timeoutMs: 120_000,
      maxBytes: 1024,
      fetchImpl: async () => json('{"ok":true}'),
    }), { ok: true });
    assert.deepEqual(seen, [120_000]);
  } finally {
    AbortSignal.timeout = original;
  }
});

test('fetchBoundedJson maps a timer-construction failure to OutboundError', async () => {
  const original = AbortSignal.timeout;
  const cause = new RangeError('timer rejected');
  cause.name = 'TimeoutError';
  AbortSignal.timeout = () => { throw cause; };
  try {
    let fetched = false;
    await assert.rejects(
      fetchBoundedJson(URL, {
        timeoutMs: 1000,
        maxBytes: 1024,
        fetchImpl: async () => { fetched = true; return json('{}'); },
      }),
      (error) => error instanceof OutboundError && error.kind === 'invalid' && error.cause === cause,
    );
    assert.equal(fetched, false);
  } finally {
    AbortSignal.timeout = original;
  }
});

// A stand-in whose body stays closed until this reader asks for it. A real
// Response can pull a stream while status is observed, which would hide whether
// the early gate itself opened the body.
function gatedResponse(contentLength, bytes) {
  const state = { read: false, cancelled: false };
  const payload = new TextEncoder().encode(bytes ?? '{}');
  return {
    state,
    response: {
      status: 200,
      ok: true,
      headers: { get(name) {
        if (String(name).toLowerCase() === 'content-length') return contentLength;
        if (String(name).toLowerCase() === 'content-type') return 'application/json';
        return null;
      } },
      body: {
        cancel() { state.cancelled = true; return Promise.resolve(); },
        getReader() {
          state.read = true;
          let pending = true;
          return {
            read() {
              if (!pending) return Promise.resolve({ done: true, value: undefined });
              pending = false;
              return Promise.resolve({ done: false, value: payload });
            },
            cancel() { state.cancelled = true; return Promise.resolve(); },
          };
        },
      },
    },
  };
}

test('content-length early gate rejects non-canonical forms before the body is read', async () => {
  for (const contentLength of ['1e6', '0x10', '010', '10.5']) {
    const preserved = new Response('{}', {
      headers: { 'content-type': 'application/json', 'content-length': contentLength },
    });
    assert.equal(preserved.headers.get('content-length'), contentLength);
    await assert.rejects(
      fetchBoundedJson(URL, {
        timeoutMs: 1000,
        maxBytes: 10_000_000,
        fetchImpl: async () => preserved,
      }),
      (error) => error instanceof OutboundError && error.kind === 'invalid' &&
        error.message === 'response exceeds byte limit',
    );
    const gated = gatedResponse(contentLength);
    await assert.rejects(
      fetchBoundedJson(URL, {
        timeoutMs: 1000,
        maxBytes: 10_000_000,
        fetchImpl: async () => gated.response,
      }),
      (error) => error instanceof OutboundError && error.kind === 'invalid',
    );
    assert.equal(gated.state.read, false, contentLength);
    assert.equal(gated.state.cancelled, true, contentLength);
  }
});

test('content-length early gate still rejects a canonical length above the byte cap', async () => {
  const gated = gatedResponse('2048');
  await assert.rejects(
    fetchBoundedJson(URL, {
      timeoutMs: 1000,
      maxBytes: 1024,
      fetchImpl: async () => gated.response,
    }),
    (error) => error instanceof OutboundError && error.kind === 'invalid',
  );
  assert.equal(gated.state.read, false);
  assert.equal(gated.state.cancelled, true);
});

test('a canonical content-length inside the byte cap is read', async () => {
  const body = '{"n":1}';
  const tracked = gatedResponse(String(Buffer.byteLength(body)), body);
  assert.deepEqual(await fetchBoundedJson(URL, {
    timeoutMs: 1000,
    maxBytes: 1024,
    fetchImpl: async () => tracked.response,
  }), { n: 1 });
  assert.equal(tracked.state.read, true);
  const zero = gatedResponse('0', body);
  assert.deepEqual(await fetchBoundedJson(URL, {
    timeoutMs: 1000,
    maxBytes: 1024,
    fetchImpl: async () => zero.response,
  }), { n: 1 });
  assert.equal(zero.state.read, true);
});
