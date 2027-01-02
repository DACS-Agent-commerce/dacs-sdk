import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import ts from 'typescript';
import { createRequestPlaces } from '../../packages/dacs-seller/src/dacs/seller-request-places.mjs';

// Execute the actual private/generated loop without adding a production export.
function loadFunction(path, name, bindings = {}, prelude = '') {
  const source = ts.createSourceFile(path, readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  let declaration;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node.getText(source).replace(/^export /u, '');
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer && ts.isArrowFunction(node.initializer)) declaration = `const ${node.getText(source)};`;
    ts.forEachChild(node, visit);
  }
  visit(source);
  // Generated lifecycle functions are inside a template string.
  if (!declaration && path.endsWith('liveTemplates.ts')) {
    const text = source.text, start = text.indexOf(`async function ${name}(`);
    const generated = ts.createSourceFile('lifecycle.ts', text.slice(start), ts.ScriptTarget.Latest, true);
    declaration = generated.statements.find(ts.isFunctionDeclaration)?.getText(generated);
  }
  assert.ok(declaration, `${path}: ${name}`);
  const js = ts.transpileModule(`${prelude}\n${declaration}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(bindings), `${js}\nreturn ${name};`)(...Object.values(bindings));
}

for (const jump of [-60_000, 60_000]) {
  for (const [name, path, budget, poll, args, dependencies, expected] of [
    ['endpointAvailable', 'packages/create-dacs-agent/src/liveTemplates.ts', 1_000, 250, ['buyer', 1_000],
      { serviceEndpoint: () => 'http://localhost/', fetch: async () => { throw new Error('not ready'); } }, false],
    ['stopRecord', 'packages/create-dacs-agent/src/liveTemplates.ts', 15_000, 100, [{ pid: 1, role: 'buyer' }],
      { alive: () => true, ownedCommand: () => true, process: { kill() {} } }, 'local-runtime-process-stop-timeout'],
    ['readRecordSettled', 'packages/dacs-seller/src/devnet-demo/agreement-context.mjs', 100, 25, [{}, {}],
      { COUNTERPARTY_TIMEOUT_MS: 100, READ_POLL_MS: 25, callCounterparty: async () => ({ status: 'indeterminate' }), guard: () => {} }, { status: 'indeterminate' }],
  ]) {
    test(`${name} keeps its budget after a ${jump} ms wall jump`, async () => {
      let elapsed = 0;
      const operation = loadFunction(path, name, { ...dependencies,
        AbortSignal: { timeout: () => new AbortController().signal },
        Date: { now: () => 1_000_000 + elapsed + (elapsed > 0 && elapsed < budget * 3 ? jump : 0) },
        performance: { now: () => elapsed }, monotonicNow: () => elapsed,
        setTimeout: callback => { elapsed += poll; queueMicrotask(callback); },
        sleep: async ms => { elapsed += ms; },
      });
      let outcome;
      try { outcome = await operation(...args); } catch (error) { outcome = error.message; }
      assert.deepEqual(outcome, expected);
      assert.equal(elapsed, budget);
    });
  }

  for (const port of ['dacs-client', 'dacs-seller']) {
    test(`${port} readback TTL ignores a ${jump} ms wall jump`, () => {
      let elapsed = 0, wall = 1_000;
      const create = loadFunction(`packages/${port}/src/util/immutable-readbacks.mjs`, 'createImmutableReadbacks', {
        IMMUTABLE_READBACK_TTL_MS: 10, MAX_IMMUTABLE_READBACK_ENTRIES: 10_000,
        canonicalize: JSON.stringify, sha256Hex: value => value, Date: { now: () => wall },
      });
      const cache = create({ ttlMs: 10, monotonicNow: () => elapsed });
      const input = { purchaseId: 'clock', locator: 'test', contentHash: 'test', scope: {} };
      cache.put(input, { value: 1 });
      elapsed = 1; wall += jump;
      assert.deepEqual(cache.get(input), { value: 1 });
      elapsed = 10;
      assert.equal(cache.get(input), null);
    });
  }

  test(`dacs-seller request rate window ignores a ${jump} ms wall jump`, async () => {
    let elapsed = 0;
    let options;
    const createPaymentAskTurns = loadFunction('packages/dacs-seller/src/dacs/payment-ask-turns.mjs', 'createPaymentAskTurns', {
      SYSTEM_CLOCK: { monotonic: () => elapsed },
    });
    const create = loadFunction('packages/dacs-seller/src/dacs/seller-http.mjs', 'createSellerHttpHandler', {
      Date: { now: () => 1_000_000 + elapsed + (elapsed > 0 ? jump : 0) }, performance: { now: () => elapsed },
      assertKitOperationAdmitted() {}, ROUTES: {}, SIGNATURE_ROUTES: {}, PAYMENT_PATH: '/dacs/v1/payments', createSellerEffectRoutes: () => ({}), loopbackSocket: () => true,
      DACS_SELLER_HTTP_LIMITS: { maxResponseBodyBytes: 10_000 }, SELLER_HTTP_MAX_CONCURRENT: 8, wireAuthenticator: () => ({}),
      createRequestPlaces(input, ErrorType) { options = input; return createRequestPlaces(input, ErrorType); },
      createPaymentAskTurns, ASK_PLACE_KEPT_MS: 300_000, TP1_PROFILE_REVISION: 'TP-1',
      createRefusalDiagnostics: () => () => null, DACS_SELLER_HTTP_PATHS: {}, DACS_SELLER_DISCOVERY_PATH: '/.well-known/dacs-seller.json', DELEGATED_COMMANDS_PATH: '/commands',
      SINGLE_VALUE_HEADERS: [], SellerTransportError: class extends Error {}, WireError: class extends Error {}, DispatchedAnswer: class {},
    });
    const claim = 'seller';
    const agent = { claim, retainsPaymentWork() {}, assertSettlementCredit() {} };
    const wire = { signer: { claim }, requireDelegation: false, publicEndpoint: null, stopped: () => false };
    const publicRoutes = { serves: path => path === '/test', answer: () => ({ status: 404, bytes: '{}' }) };
    const handler = create(agent, { wire, publicRoutes, maxRequestsPerWindow: 1, rateWindowMs: 10 });
    const status = async () => {
      const res = { writeHead(code) { this.statusCode = code; }, end() {} };
      await handler({ socket: {}, method: 'GET', url: '/test', headers: {} }, res);
      return res.statusCode;
    };
    assert.deepEqual([options.maxRequestsPerWindow, options.windowMs], [1, 10]);
    assert.equal(options.now(), 0);
    assert.equal(await status(), 404);
    elapsed = 1; assert.equal(options.now(), 1);
    assert.equal(await status(), 429);
    elapsed = 10; assert.equal(options.now(), 10);
    assert.equal(await status(), 404);
  });

  test(`mount-table cache TTL ignores a ${jump} ms wall jump`, async () => {
    let elapsed = 0, loads = 0;
    const read = loadFunction('src/filesystem/privateStore.ts', 'filesystemType', {
      Date: { now: () => 1_000_000 + elapsed + (elapsed > 0 ? jump : 0) }, performance: { now: () => elapsed },
      loadMountEntries: async () => { loads += 1; return [{ mountPoint: '/', type: 'ext4' }]; },
      withinPath: () => true,
    }, 'let mountEntriesCache;');
    assert.equal(await read('/store', 'test'), 'ext4');
    elapsed = 1; await read('/store', 'test'); assert.equal(loads, 1);
    elapsed = 1_000; await read('/store', 'test'); assert.equal(loads, 2);
  });
}
