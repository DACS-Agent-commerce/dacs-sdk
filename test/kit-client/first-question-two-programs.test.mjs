// One two-sided order whose first answer reaches the seller late, with the seller and the buyer as two programs of their own. The
// seller's real host and the buyer's public purchase command run on their own folders, in real time; the simulated node and the
// seller's operator stay in a third program. This file is all of them: without a role it holds the tests.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { register, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url), KIT_FLAGS = ['--experimental-vm-modules', '--experimental-test-module-mocks'], REPLIES = '/dacs/v1/sessions/replies';
const role = process.argv[1] === SELF ? process.argv[2] : undefined;
const realNow = Date.now.bind(Date);
const plain = error => error && { name: error.name, code: error.code, message: error.message, stack: String(error.stack).slice(0, 2_000), cause: plain(error.cause) };
const kindOf = tx => (tx.content.type === 'native' ? 'native' : tx.content.data?.[1]?.metadata?.artifactKind);

// The switches of owner-switch.mjs and whole-purchase.mjs, in the same order, for a program of this file.
async function twoSidedKit(sameRecipes) {
  await import('../wire/privateProfile.mjs');
  register('./whole-purchase-inputs.mjs', import.meta.url);
  register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete', early: true, declareProfile: true, ...(sameRecipes && { sameRecipes }) } });
  await import('./test-loader.mjs');
  register('./whole-purchase-mode.mjs', import.meta.url);
}

// The fixtures are dated T0. Every program reads T0 plus the real time since `base`.
function installClock({ T0, base }) {
  const RealDate = Date, now = () => T0 + realNow() - base;
  globalThis.Date = class Date extends RealDate {
    constructor(...values) { super(...(values.length ? values : [now()])); }
    static now() { return now(); }
  };
  return now;
}

// What a seller or buyer program asks of the third one: the node's answers.
async function program() {
  const waiting = new Map(), begun = Promise.withResolvers(), closing = Promise.withResolvers();
  let last = 0;
  process.on('message', message => {
    if (message.begin) begun.resolve(message.begin);
    if (message.close) closing.resolve();
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    if (message.error) call.reject(Object.assign(new Error(message.error.message), message.error)); else call.resolve(message.answer);
  });
  process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
  const ask = (kind, value) => new Promise((resolve, reject) => { const id = ++last; waiting.set(id, { resolve, reject }); process.send({ id, kind, value }); });
  async function fetchNode(url, { signal, headers, method, body, redirect } = {}) {
    signal?.throwIfAborted();
    const answer = ask('fetch', { url: String(url), method, redirect, headers: headers instanceof Headers ? Object.fromEntries(headers) : headers,
      body: ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8') : body });
    const ended = signal && new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    const { status, headers: given, bytes } = await (ended ? Promise.race([answer, ended]) : answer);
    return new Response([101, 204, 205, 304].includes(status) ? null : bytes, { status, headers: given });
  }
  process.send({ ready: true });
  const begin = await begun.promise;
  return { begin, now: installClock(begin.clock), ask, fetchNode, closed: closing.promise, tell: event => process.send({ event }, () => {}) };
}

async function signatures(tell, who) {
  const { setPurchaseAdmission, spyTransactionSignatures } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
  setPurchaseAdmission('testnet-tp1');
  await spyTransactionSignatures(mock, tx => tell({ signed: kindOf(tx), who }));
}

async function sellerProgram() {
  const { begin: { recipes, dataDirectory, railAuthority }, now, fetchNode, closed, tell } = await program();
  await twoSidedKit(recipes);
  // The reviewed node build of whole-purchase-network.mjs, before the seller's modules.
  const { windowDeployment } = await import('../../packages/dacs-seller/test/helpers/asked-line-deployment.mjs');
  const deployment = windowDeployment({ after: () => {} }), { endpoint } = deployment;
  await signatures(tell, 'seller');
  mock.method(globalThis, 'fetch', fetchNode);
  const { T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
  const { listeningOnFreePort } = await import('../../packages/dacs-seller/test/helpers/cli-start-hooks.mjs');
  const { fixtureIdentity } = await import('../../packages/dacs-seller/test/helpers/listing-publish-command-world.mjs');
  const { parseSellerConfig, sellerApprovalFromConfig, SELLER_CONFIG_FILE } = await import('../../packages/dacs-seller/src/cli/config.mjs');
  const { readListingPublication } = await import('../../packages/dacs-seller/src/cli/listing-publication-record.mjs');
  const { createSellerCapabilityFactory } = await import('../../packages/dacs-seller/src/cli/seller-composition.mjs');
  const { createSellerEnrollmentSource } = await import('../../packages/dacs-seller/src/cli/seller-enrollment-source.mjs');
  const { readSellerSessionKey } = await import('../../packages/dacs-seller/src/cli/session-key.mjs');
  const { createTestnetAdmission } = await import('../../packages/dacs-seller/src/cli/testnet-admission.mjs');
  const { createPassiveListingReader } = await import('../../packages/dacs-seller/src/devnet-demo/passive-listing-reader.mjs');
  // The seller takes new orders only on a deployment with a proven window, as in cli-start-purchase-world.mjs.
  const { onWindowDeployment } = await import('../../packages/dacs-seller/test/helpers/order-deployment.mjs');
  const { KIT_TP1_VET_MODE, startSellerHost } = await import('../../packages/dacs-seller/src/host.mjs');
  const { TP1_APPROVED_IDENTITY_RECORD: { chainIdentity } } = await import('@kynesyslabs/dacs/wire');
  assert.equal(KIT_TP1_VET_MODE, 'counterparty');

  // The questions this seller hands out, read from its own answers.
  channel('http.server.request.start').subscribe(({ request, response }) => {
    const parts = [], { write, end } = response, keep = chunk => { if (typeof chunk === 'string' || ArrayBuffer.isView(chunk)) parts.push(Buffer.from(chunk)); };
    response.write = function (chunk, ...rest) { keep(chunk); return write.call(this, chunk, ...rest); };
    response.end = function (chunk, ...rest) {
      keep(chunk);
      if (request.url === REPLIES && response.statusCode === 200) {
        const { kind, idempotencyKey } = JSON.parse(Buffer.concat(parts));
        if (kind === 'challenge') tell({ question: idempotencyKey });
      }
      return end.call(this, chunk, ...rest);
    };
  });

  const config = JSON.parse(readFileSync(join(dataDirectory, SELLER_CONFIG_FILE), 'utf8')), parsed = parseSellerConfig(Buffer.from(JSON.stringify(config)));
  const published = (await readListingPublication(dataDirectory, 'TEST-listing')).find(record => record.stage === 5);
  const build = createSellerCapabilityFactory({ ...parsed, sellerApproval: sellerApprovalFromConfig(parsed) }, { identity: fixtureIdentity, now, railAuthority,
    readDeploymentEvidence: deployment.readDeploymentEvidence, enrollmentSourceFactory: createSellerEnrollmentSource, fetchImpl: fetchNode });
  // As `capabilities` of whole-purchase-network.mjs.
  const capabilities = result => ({ ...result, newOrdersUntil: T0 + 7 * 86_400_000, publishSignedCreates: true, async afterFinalize(hook) {
    const members = await result.afterFinalize(hook), reader = createPassiveListingReader({ endpoint, fetchImpl: fetchNode });
    hook.lease.register(() => reader.close());
    const { logicalAddress, listing, reference, signedProjection } = published;
    return { ...members, sessionAdmission: createTestnetAdmission({ sessionAdmission: members.sessionAdmission, chainIdentity, observeIdentity: hook.observeIdentity, reader,
      logicalAddress, listing, reference, signedProjection, endpoint, stdout: { write: (_line, done) => done() }, now: Date.now }) };
  } });
  const encryptionKey = await readSellerSessionKey({ dataDirectory, filePath: config.delegatedSessions.encryptionKeyPath });
  const host = await onWindowDeployment(startSellerHost, { dataDirectory, delegatedSessions: { encryptionKey }, buildCapabilities: async lease => listeningOnFreePort(capabilities(await build(lease))) });
  encryptionKey.fill(0);
  process.send({ url: host.url });
  await closed;
  await host.close();
}

async function buyerProgram() {
  const { begin: { recipes, input, configPath, stateDir, listSeller, sellerUrl, late }, ask, fetchNode, tell } = await program();
  // The product's own HTTPS connector runs. Only its DNS answer and its TLS socket are replaced, by a connection to the seller's program.
  const SLOT = Symbol.for('TEST-first-question-connector'), connector = new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href;
  let held = false;
  globalThis[SLOT] = Object.freeze({
    resolveHost: async () => ['93.184.216.34'], // Never dialled.
    request(options, onResponse) {
      const req = http.request({ host: '127.0.0.1', port: new URL(sellerUrl).port, path: options.path, method: options.method, agent: false, maxHeaderSize: options.maxHeaderSize,
        headers: { ...options.headers, host: new URL(input.sellerOrigin).host } }, onResponse), { end } = req;
      req.once('socket', socket => socket.once('connect', () => setImmediate(() => socket.emit('secureConnect'))));
      req.end = function (body, ...rest) {
        // The product has saved this answer. It leaves late, or never because the program ends here.
        if (!late || held || options.path !== REPLIES || !JSON.parse(Buffer.from(body)).answer) return end.call(this, body, ...rest);
        held = true;
        if (late.killed) { process.kill(process.pid, 'SIGKILL'); for (;;); }
        setTimeout(() => { if (!req.destroyed) end.call(req, body, ...rest); }, late.ms);
        return this;
      };
      return req;
    },
  });
  registerHooks({ load(at, context, next) {
    const loaded = next(at, context);
    if (at !== connector) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8'), own = 'const DEFAULT_DEPENDENCIES = Object.freeze({ resolveHost: resolveDacsPublicHostV1, request: https.request });';
    assert.equal(source.split(own).length, 2, 'the dependencies of the connector have moved');
    return { ...loaded, source: source.replace(own, "const DEFAULT_DEPENDENCIES = globalThis[Symbol.for('TEST-first-question-connector')];") };
  } });
  await twoSidedKit(recipes);
  mock.method(globalThis, 'fetch', fetchNode);
  await signatures(tell, 'buyer');
  const { composeBuyer } = await import('../../scripts/qualification-client-driver.mjs');
  const { driveCompletedPublicPurchase } = await import('../../packages/dacs-client/src/drive-completed-public-purchase.mjs');
  const { simulatedBuyerRelease } = await import('./whole-purchase-release.mjs');
  const opened = await composeBuyer({ configPath, input, stopped: () => false, twoSided: await simulatedBuyerRelease({ early: true }), approval: () => true });
  if (listSeller) {
    const { createOwnListStore } = await import('../../packages/dacs-client/src/host/own-list-store.mjs');
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'));
    try { createOwnListStore({ db, accountId: opened.purchase.accountId }).add(input.listing.seller, Date.now()); } finally { db.close(); }
  }
  const { transcript } = await driveCompletedPublicPurchase(opened.purchase);
  await ask('done', JSON.parse(JSON.stringify(transcript)));
  await opened.close();
}

// The third program: the simulated node, the seller's operator, and the order of events. Its result is what the test checks.
async function course(late) {
  const cleanup = [], t = { mock, after: work => cleanup.push(work) }, events = [], children = new Set();
  let operator;
  try {
    await twoSidedKit();
    const { windowDeployment } = await import('../../packages/dacs-seller/test/helpers/asked-line-deployment.mjs');
    const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
    installFactoryStandIns();
    const { createPaidWorld } = await import('./paid-world.mjs');
    const { paidNetwork } = await import('./whole-purchase-network.mjs');
    const { simulatedBuyerRelease, simulatedClockBounds } = await import('./whole-purchase-release.mjs');
    const { PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
    const { T0 } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
    const { TEST_ENROLLMENT_KEY } = await import('../../packages/dacs-seller/test/helpers/cli-start-world.mjs');
    const { approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } = await import('../../packages/dacs-seller/src/cli/approval-files.mjs');
    const { publishFileExclusive } = await import('../../packages/dacs-seller/src/devnet-demo/durable-file.mjs');
    const { createOwnListStore } = await import('../../packages/dacs-seller/src/dacs/own-list-store.mjs');
    const { claimForAddress } = await import('../../packages/dacs-client/src/signatures.mjs');
    const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');

    const network = await paidNetwork(t, { early: true, commitResults: true, deployment: windowDeployment(t) });
    Object.assign(network.config, simulatedClockBounds);
    const world = await createPaidWorld(t, { seams: {}, network });
    await world.started.close(); // That seller had no order. From here on the seller is a program of its own.
    const { recipes } = await simulatedBuyerRelease({ early: true }), clock = { T0, base: realNow() };
    Object.defineProperty(world.wall, 'offsetMs', { get: () => realNow() - clock.base });
    mock.method(Date, 'now', world.options.now);

    const listDb = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
    try { createOwnListStore({ db: listDb }).add(claimForAddress(world.options.buyerAddress), Date.now()); } finally { listDb.close(); }
    const { pending, decisions } = approvalPaths(world.dataDirectory), answered = new Set();
    operator = setInterval(async () => {
      let names;
      try { names = readdirSync(pending); } catch { return; }
      for (const approvalId of names.map(approvalIdOfName)) {
        if (approvalId === null || answered.has(approvalId)) continue;
        const file = names.find(name => approvalIdOfName(name) === approvalId);
        let ask = null;
        try { ask = parseAskSummary(readFileSync(join(pending, file))); } catch { /* it is read again in the next round */ }
        if (ask === null) continue;
        answered.add(approvalId);
        await publishFileExclusive(join(decisions, `${approvalId}.json`), JSON.stringify(decisionRecord({ approvalId, approvalHash: ask.approvalHash, decision: 'approve', decidedAt: Date.now() })));
      }
    }, 200);

    const { stateDir, rpcUrl, keystorePath, buyerAddress, directoryOrigin, paymentInclusionMarginMs } = world.options;
    const { listingId, version, seller, contentHash, anchor } = world.verification, sellerOrigin = world.config.publicOrigin, buyerPublicOrigin = 'https://buyer.test';
    const configPath = join(world.root, 'buyer.json'), passphrase = join(world.root, 'passphrase');
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(passphrase, PASSPHRASE, { mode: 0o600 });
    writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: keystorePath, buyerAddress, buyerPassphraseFd: '3', durableStoreDir: stateDir, chainRpcOrigin: new URL(rpcUrl).origin, directoryOrigin,
      publicOrigin: buyerPublicOrigin, listingId, trustedNode: TEST_ENROLLMENT_KEY.trustedNode, buyerMandateCapOs: '100000000000', paymentInclusionMarginMs }), { mode: 0o600 });
    const input = { sellerOrigin, buyerPublicOrigin, terms: { protocol: { partyCheck: 'two-sided' } }, pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      listing: { listingId, version, seller, contentHash, endpoint: sellerOrigin, provenance: { anchor } } };

    function start(name, begin, fetchImpl) {
      const fd = openSync(passphrase, 'r'), up = Promise.withResolvers();
      const child = fork(SELF, [name], { serialization: 'advanced', execArgv: KIT_FLAGS, stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'] }), mine = { child, up: up.promise };
      closeSync(fd);
      children.add(child);
      up.promise.catch(() => {});
      mine.exit = once(child, 'exit').then(([code, signal]) => { children.delete(child); up.reject(new Error(`the ${name} ended: ${code ?? signal}`)); return { code, signal }; });
      const send = message => { if (child.connected) child.send(message, () => {}); };
      child.on('message', async message => {
        if (message.ready) send({ begin: { clock, recipes, ...begin } });
        if (message.event) events.push(message.event);
        if (message.url) up.resolve(message.url);
        if (message.failed) mine.failed = message.failed;
        if (message.kind === 'done') { mine.transcript = message.value; send({ id: message.id }); }
        if (message.kind !== 'fetch') return;
        try {
          const { url, ...init } = message.value, response = await fetchImpl(url, Object.fromEntries(Object.entries(init).filter(([, value]) => value !== undefined)));
          send({ id: message.id, answer: { status: response.status, headers: Object.fromEntries(response.headers), bytes: new Uint8Array(await response.arrayBuffer()) } });
        } catch (error) { send({ id: message.id, error: { name: error.name, code: error.code, message: error.message } }); }
      });
      return { ...mine, send, result: () => ({ failed: mine.failed, transcript: mine.transcript }) };
    }
    const sellerRun = start('seller', { dataDirectory: world.dataDirectory, railAuthority: network.evidence.railAuthority }, (...args) => world.node.fetch(...args));
    const sellerUrl = await sellerRun.up;
    const buy = async begin => {
      const run = start('buyer', { input, configPath, stateDir, sellerUrl, ...begin }, (...args) => world.options.fetchImpl(...args));
      return { ...await run.exit, ...run.result() };
    };
    let bought = await buy({ late, listSeller: true });
    const first = { code: bought.code, signal: bought.signal };
    if (late.killed) { await sleep(late.ms); bought = await buy({}); }

    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
    let challenges, orders;
    try {
      challenges = db.prepare('SELECT state FROM identity_challenges').all().map(({ state }) => state);
      orders = db.prepare("SELECT status FROM operations WHERE kind = 'purchase'").all().map(({ status }) => status);
    } finally { db.close(); }
    const written = [...world.node.applied.values()].filter(tx => kindOf(tx) !== 'Listing').map(tx => `${tx.content.from === buyerAddress ? 'buyer' : 'seller'} ${kindOf(tx)}`);
    sellerRun.send({ close: true });
    await Promise.race([sellerRun.exit, sleep(30_000, undefined, { ref: false })]);
    return { first, failed: bought.failed, delivered: Boolean(bought.transcript), challenges, orders, written, signed: events.filter(({ signed }) => signed).map(({ who, signed }) => `${who} ${signed}`),
      questions: events.filter(({ question }) => question).map(({ question }) => question) };
  } finally {
    clearInterval(operator);
    for (const child of children) child.kill('SIGKILL');
    for (const work of cleanup.reverse()) { try { await work(); } catch { /* the world is thrown away */ } }
  }
}

async function purchase(t, late) {
  const home = mkdtempSync(join(tmpdir(), 'first-question-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // The programs install the kit's loaders themselves, after the two-sided switches, so the harness's own preload stays out.
  const env = { ...process.env, TMPDIR: home, NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '').split(' ').filter(option => !option.endsWith('/test-loader.mjs')).join(' ') };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(SELF, ['course', JSON.stringify(late)], { execArgv: KIT_FLAGS, env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  let result, failed;
  child.on('message', message => { result = message.result ?? result; failed = message.failed ?? failed; });
  await once(child, 'exit');
  assert.equal(failed, undefined, JSON.stringify(failed));
  assert.ok(result, 'the order gave no result');
  const count = (list, item) => list.filter(each => each === item).length;
  t.diagnostic(JSON.stringify({ ...result, questions: result.questions.length }));
  assert.equal(result.failed, undefined, JSON.stringify(result.failed));
  assert.equal(result.delivered, true);
  assert.deepEqual(result.orders, ['settled_verified']);
  assert.deepEqual(result.challenges, ['accepted']);
  // One check record of each side and one payment, each signed once and written once.
  for (const item of ['buyer CompositeVerificationRecord', 'seller CompositeVerificationRecord', 'buyer native']) {
    assert.deepEqual([count(result.signed, item), count(result.written, item)], [1, 1], item);
  }
  assert.equal(count(result.written, 'seller native'), 0);
  assert.ok(result.questions.length >= 2, 'the first question was put again');
  assert.equal(new Set(result.questions).size, 1, 'with the same key');
  return result;
}

if (role === undefined) {
  test('an order whose first answer arrives 13 seconds late reaches one payment and the delivery', { timeout: 900_000 }, async t => {
    const { first } = await purchase(t, { ms: 13_000 });
    assert.deepEqual(first, { code: 0, signal: null });
  });

  test('a buyer program that is away for 32 seconds goes on with its saved command and answer to one payment and the delivery', { timeout: 900_000 }, async t => {
    const { first } = await purchase(t, { killed: true, ms: 32_000 });
    assert.deepEqual(first, { code: null, signal: 'SIGKILL' });
  });
} else {
  let code = 0;
  try {
    const result = await { course, seller: sellerProgram, buyer: buyerProgram }[role](JSON.parse(process.argv[3] ?? 'null'));
    if (role === 'course') await new Promise(resolve => { process.send({ result }, resolve); });
  } catch (error) {
    code = 1;
    await new Promise(resolve => { process.send({ failed: plain(error) }, resolve); });
  }
  process.exit(code);
}
