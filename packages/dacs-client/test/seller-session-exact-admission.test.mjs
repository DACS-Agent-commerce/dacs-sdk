// The buyer's pinned connector admits the five seller session routes by exact method and path, and the buyer's
// request policy lists the four ordinary ones as durable session requests. A refused call makes no DNS lookup and
// no request. The session paths below are written out on purpose: they are the oracle, not the product's list.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_ROUTES, DACS_SELLER_SESSION_PATHS, findDacsSellerHttpRoute } from '@kynesyslabs/dacs/wire';
import { SELLER_REQUEST_POLICY, sellerRequestPolicy } from '../src/dacs/seller-http.mjs';
import { createSellerHttpsConnector, SellerHttpsConnectorError } from '../src/dacs/seller-https-connector.mjs';

const SESSION_PATHS = ['/dacs/v1/sessions/begin', '/dacs/v1/sessions/bootstrap', '/dacs/v1/sessions/identity', '/dacs/v1/sessions/commands', '/dacs/v1/sessions/replies'];
// The replies path belongs to two-sided purchases: the released tables and the public lookup don't know it.
const ORDINARY_PATHS = SESSION_PATHS.slice(0, 4);
const ORIGIN = 'https://seller.example.test';
// Every option passes its own connector check, so only the varied path or method can refuse a call.
const SEND = Object.freeze({
  origin: ORIGIN, method: 'POST',
  headers: { accept: 'application/json', 'content-type': 'application/json' },
  deadlineMs: 10_000, maxResponseBytes: 512 * 1024, maxResponseHeaderBytes: 16 * 1024,
});
const SMALL_BODY = new TextEncoder().encode('{"requestId":"TEST-1"}');
const FULL_BODY = new Uint8Array(65_536);
const ROUTE_REFUSAL = 'method and path are not a seller route';

// A connector over doubles that count each lookup and request; the request double throws, so no socket opens.
function countingConnector() {
  const resolved = [], requests = [], sentinel = new Error('request double reached');
  const connector = createSellerHttpsConnector({
    resolveHost: async (host) => { resolved.push(host); return ['8.8.8.8']; },
    request: (options) => { requests.push({ path: options.path, method: options.method }); throw sentinel; },
  });
  return { connector, resolved, requests, sentinel };
}
const send = (connector, path, extra = {}) => connector.send({ ...SEND, path, body: SMALL_BODY, ...extra });

async function assertRefused(call, counting) {
  await assert.rejects(call, (error) => error instanceof SellerHttpsConnectorError && error.phase === 'admit' && error.causeCode === 'other'
    && error.dispatched === false && error.message === ROUTE_REFUSAL);
  assert.deepEqual([counting.resolved.length, counting.requests.length], [0, 0]);
}

const lastSegmentCapitalised = (path) => path.replace(/[^/]+$/, (name) => name[0].toUpperCase() + name.slice(1));
const lastLetterEncoded = (path) => `${path.slice(0, -1)}%${path.charCodeAt(path.length - 1).toString(16).toUpperCase()}`;
const PATH_VARIANTS = [
  ['a trailing slash', (path) => `${path}/`],
  ['an extra segment', (path) => `${path}/x`],
  ['a longer name', (path) => `${path}x`],
  ['a shorter name', (path) => path.slice(0, -1)],
  ['a query', (path) => `${path}?x=1`],
  ['an empty query', (path) => `${path}?`],
  ['a fragment', (path) => `${path}#x`],
  ['a parameter', (path) => `${path};x=1`],
  ['upper case', (path) => path.toUpperCase()],
  ['a capitalised last segment', lastSegmentCapitalised],
  ['a percent-encoded last letter', lastLetterEncoded],
  ['a percent-encoded slash', (path) => path.replace('/dacs/v1/', '/dacs/v1%2F')],
  ['a double slash after sessions', (path) => path.replace('/sessions/', '/sessions//')],
  ['a dot segment', (path) => path.replace('/sessions/', '/sessions/./')],
  ['a parent segment', (path) => path.replace('/dacs/v1/sessions/', '/dacs/v1/other/../sessions/')],
  ['a leading space', (path) => ` ${path}`],
  ['a trailing space', (path) => `${path} `],
  ['a trailing newline', (path) => `${path}\n`],
  ['a trailing tab', (path) => `${path}\t`],
  ['a trailing NUL', (path) => `${path}\0`],
  ['no leading slash', (path) => path.slice(1)],
  ['an absolute URL', (path) => `${ORIGIN}${path}`],
  ['a one-element array', (path) => [path]],
  ['a String object', (path) => new String(path)],
];
const NEIGHBOURS = [
  ...['/dacs/v1/sessions', '/dacs/v1/sessions/', '/dacs/v1/sessions/other', '/dacs/v1/sessions/begin/x', '/dacs/v1/sessions/*', '/dacs/v1/sessions/:name',
    '/dacs/v1/sessions/begin|bootstrap', '/dacs/v1/session/begin', '/dacs/v2/sessions/begin', '/dacs/v1/delegated-commands'].map((path) => [`the path ${path}`, path]),
  ['the discovery path sent as POST', DACS_SELLER_DISCOVERY_PATH],
  ['a missing path', undefined],
  ['a null path', null],
  ['an empty path', ''],
  ['a numeric path', 42],
];
const METHODS = [...['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'post', 'Post', 'POST ', ' POST', ''].map((method) => [JSON.stringify(method), method]), ['a missing method', undefined]];

for (const path of SESSION_PATHS) {
  test(`the pinned connector admits POST ${path}`, async () => {
    const counting = countingConnector();
    await assert.rejects(send(counting.connector, path, { body: FULL_BODY }), (error) => error instanceof SellerHttpsConnectorError
      && error.phase === 'connect' && error.dispatched === false && error.cause === counting.sentinel);
    assert.deepEqual(counting.resolved, ['seller.example.test']);
    assert.deepEqual(counting.requests, [{ path, method: 'POST' }]);
  });
}

for (const [label, variant] of PATH_VARIANTS) {
  test(`the pinned connector refuses ${label} of every session path before any lookup or request`, async () => {
    for (const path of SESSION_PATHS) {
      const counting = countingConnector();
      await assertRefused(send(counting.connector, variant(path)), counting);
    }
  });
}

for (const [label, path] of NEIGHBOURS) {
  test(`the pinned connector refuses ${label} before any lookup or request`, async () => {
    const counting = countingConnector();
    await assertRefused(send(counting.connector, path), counting);
  });
}

for (const [label, method] of METHODS) {
  test(`the pinned connector refuses method ${label} on every session path before any lookup or request`, async () => {
    for (const path of SESSION_PATHS) {
      const counting = countingConnector();
      await assertRefused(send(counting.connector, path, { method }), counting);
    }
  });
}

for (const path of ORDINARY_PATHS) {
  test(`the request policy lists ${path} as a durable session request with its POST method and 65536 byte limit`, () => {
    const row = SELLER_REQUEST_POLICY[path];
    assert.deepEqual(row, { durable: true, bootstrap: false, retained: false, timeoutMs: 15000, session: true, method: 'POST', maxRequestBodyBytes: 65536 });
    assert.ok(Object.isFrozen(row));
    const route = findDacsSellerHttpRoute('POST', path);
    assert.equal(route?.auth, 'session');
    assert.equal(route.method, row.method);
    assert.equal(route.maxRequestBodyBytes, row.maxRequestBodyBytes);
    assert.equal(findDacsSellerHttpRoute('GET', path), null);
  });
}

test('the request policy and the route table list the same four session paths and no others', () => {
  const sessionRows = Object.keys(SELLER_REQUEST_POLICY).filter((path) => SELLER_REQUEST_POLICY[path].session);
  assert.deepEqual(sessionRows.sort(), [...ORDINARY_PATHS].sort());
  const sessionRoutes = DACS_SELLER_HTTP_ROUTES.filter((route) => route.auth === 'session');
  assert.deepEqual(sessionRoutes.map((route) => route.path).sort(), [...ORDINARY_PATHS].sort());
  assert.equal(findDacsSellerHttpRoute('POST', '/dacs/v1/sessions/replies'), null);
  assert.deepEqual(sellerRequestPolicy('/dacs/v1/sessions/replies'), SELLER_REQUEST_POLICY['/dacs/v1/sessions/commands']);
  assert.ok(sessionRoutes.every((route) => route.method === 'POST'));
  assert.deepEqual(Object.values(DACS_SELLER_SESSION_PATHS), SESSION_PATHS);
  assert.equal(Object.keys(SELLER_REQUEST_POLICY).length, 14);
  const P = DACS_SELLER_HTTP_PATHS;
  const signedRows = [
    [P.context, true, true, false, 240000], [P.contextChallenge, true, true, false, 15000], [P.proposals, true, false, false, 15000],
    [P.commitments, true, false, true, 15000], [P.commitmentSignature, true, false, true, 15000], [P.payments, true, false, true, 15000],
    [P.bundleRequest, true, false, true, 15000], [P.bundleCountersignature, true, false, true, 15000],
    [P.state, false, false, false, 15000], [P.bundleBuyerCopy, false, false, false, 15000],
  ];
  for (const [path, durable, bootstrap, retained, timeoutMs] of signedRows) {
    assert.deepEqual(SELLER_REQUEST_POLICY[path], { durable, bootstrap, retained, timeoutMs }, path);
  }
  assert.equal(DACS_SELLER_HTTP_ROUTES.length, 15);
  assert.deepEqual(['signed', 'discovery', 'session'].map((auth) => DACS_SELLER_HTTP_ROUTES.filter((route) => route.auth === auth).length), [10, 1, 4]);
});
