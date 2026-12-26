// `listing publish` posting the Directory hint after each successful publication outcome: a confirmed earlier stage 5, an
// adoption, a new publication and a resumed one, through the real command, readback and publication worlds. The production TLS
// pair is routed to a loopback HTTPS harness by the unshipped routing hook, registered first, before any kit module loads; the
// admitted-connection helper and the request are the real ones. The command-behaviour rows run a fresh child that calls
// `runListingPublish` directly with its seven inputs over the Directory hint fixture node (directory-hint-direct-child.mjs).
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import { routeDirectoryHint, wrapTlsHelper } from './helpers/directory-hint-routing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deferred, flush, harnessTlsPair } from './helpers/doctor-running-world.mjs';
import { DIRECTORY_ANSWERS, DIRECTORY_ORIGIN, answerJson, countPostWrites, reHoldingPair, startHttpsHarness } from './helpers/public-tls-harness.mjs';
import { chainFile, commandWorld } from './helpers/listing-publish-command-world.mjs';

const { LISTING_ID, adoptedStageFields, installNodeFetch, publishedCreate, scriptedNode, sellerDataDirectory, signedListing, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { readListingPublication, publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { postDirectoryHint } = await import('../src/cli/directory-hint.mjs');
const { KitOperationGuardError, setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');

const PUBLISHED_STAGE = 5;
const DEADLINE_MS = 10_000;
const CHILD_TIMEOUT_MS = 120_000;
const RULES = DIRECTORY_ANSWERS.registration;
const killChild = fileURLToPath(new URL('./helpers/directory-hint-publish-child.mjs', import.meta.url));
const directChild = fileURLToPath(new URL('./helpers/directory-hint-direct-child.mjs', import.meta.url));
const DIRECT_HINT = Object.freeze({ primaryClaim: `did:demos:agent:${'a1'.repeat(32)}`, displayName: 'TEST seller', listingAnchors: [`stor-${'b2'.repeat(20)}`] });

const report = (stage5) => `listing: ${stage5.logicalAddress}\nversion: ${stage5.listingVersion}\nThis Listing asks buyers for no credential.\n${DEFAULT_AGE_REPORT}`;
const failureLine = (cause, status) => `${JSON.stringify({ code: 'directory_hint_failed', cause, ...(status === undefined ? {} : { status }) })}\n`;
const REGISTERED = '{"directoryHint":"registered"}\n';
const stage5Of = async (dataDirectory) => (await readListingPublication(dataDirectory, LISTING_ID)).find((record) => record.stage === PUBLISHED_STAGE);
const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
const effectsOf = (w) => ({ presentation: w.keySignatures.presentation, listing: w.keySignatures.listing, transactions: w.signatures.length, broadcasts: w.node.broadcasts.length });

/** Names the test Directory in `dataDirectory`'s seller.json. */
const nameDirectory = (dataDirectory, config) => writeConfig(dataDirectory, { ...config, directoryOrigin: DIRECTORY_ORIGIN });

/**
 * A seller data directory naming the Directory, over a scripted node holding its signed Listing; with `stored`, its adopted stage 5
 * is stored first, so the command confirms it, and without it the command adopts the Listing. `run(stdout)` runs the command here.
 */
async function heldListingWorld(t, { stored }) {
  const w = await sellerDataDirectory(t);
  nameDirectory(w.dataDirectory, w.config);
  const built = signedListing(w.config);
  const node = scriptedNode(publishedCreate(built.listing));
  installNodeFetch(t, node);
  if (stored) await publishListingStage(w.dataDirectory, LISTING_ID, PUBLISHED_STAGE, await adoptedStageFields(node, built.listing));
  return { ...w, node, run: (stdout) => runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity: w.identity }) };
}

/** The new-publication world of listing-publish-command-world.mjs naming the Directory. */
async function newListingWorld(t, { dataDirectory = null } = {}) {
  const w = await commandWorld(t, { dataDirectory });
  nameDirectory(w.dataDirectory, w.config);
  const run = w.run;
  return Object.assign(w, { run: (stdout) => run({ stdout }) });
}

/**
 * The harness the hint reaches and its pair, routed as the production pair until the test ends. Each POST is answered by the next of
 * `answers` (200 `{"ok":true}` once they run out) and records `stdoutAtArrival`, the text `stdout()` holds when it arrives.
 */
async function routedDirectory(t, stdout, answers = []) {
  const queue = [...answers];
  const harness = await startHttpsHarness(t, { respond: (request, response, record) => {
    record.stdoutAtArrival = stdout().text;
    (queue.shift() ?? ((reply) => answerJson(reply, 200, { ok: true })))(response, record);
  } });
  const pair = harnessTlsPair(harness);
  routeDirectoryHint(t, pair);
  return { harness, pair };
}

/** A seller data directory naming the Directory, as heldListingWorld's, for a child to run over (the child's node holds the Listing). */
async function heldDirectory(t) {
  const w = await sellerDataDirectory(t);
  nameDirectory(w.dataDirectory, w.config);
  return w;
}

/** A new-publication data directory naming the Directory, for a child to run over (the child's node keeps the chain beside it). */
async function newDirectory(t) {
  const w = await commandWorld(t);
  nameDirectory(w.dataDirectory, w.config);
  return w;
}

const spawnDirectCall = (mode, dataDirectory, options) => spawnSync(process.execPath, [directChild, mode, dataDirectory, JSON.stringify(options)],
  { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });

/**
 * Runs a fresh direct-call child (directory-hint-direct-child.mjs) over `dataDirectory` and resolves its result: `{ runs: [{ stdout,
 * refusal }], requests, connections, deadlines, chainWrites }`.
 */
function runDirectCall(mode, dataDirectory, options = {}) {
  const child = spawnDirectCall(mode, dataDirectory, options);
  const line = child.stdout.split('\n').find((text) => text.startsWith('RESULT '));
  assert.ok(line, `the child gave no result (status ${child.status}, signal ${child.signal}): ${child.stderr}`);
  assert.doesNotMatch(child.stderr, /private detail/);
  return JSON.parse(line.slice('RESULT '.length));
}

/** Runs a first invocation over `dataDirectory` that is killed the moment the node has applied its CREATE, and asserts it gave no result. */
function runKilledAfterCreate(dataDirectory) {
  const child = spawnDirectCall('new', dataDirectory, { stopAfter: 'create' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.doesNotMatch(child.stdout, /RESULT /);
  assert.equal(sentCreates(dataDirectory), 1, 'the CREATE reached the node before the stop');
}

/** The number of CREATEs the world's node has been sent, from the chain file the children share. */
const sentCreates = (dataDirectory) => JSON.parse(readFileSync(chainFile(dataDirectory), 'utf8')).broadcasts.length;

/** Asserts `bodyText` is exactly the unsigned three-member hint for `stage5`, as the Directory's pinned registration rules admit it. */
function assertHintFor(bodyText, stage5, displayName) {
  const expected = { primaryClaim: stage5.listing.seller.identity.presentedBy, displayName, listingAnchors: [stage5.reference.nativeAddress] };
  assert.equal(bodyText, JSON.stringify(expected));
  assert.match(expected.primaryClaim, new RegExp(RULES.primaryClaim));
  assert.match(expected.listingAnchors[0], new RegExp(RULES.listingAnchor));
  assert.ok(displayName.trim() !== '' && displayName.length <= RULES.displayNameMaxUnits);
}

test('the Directory hint is posted only after authenticated publication, unsigned, carrying only primaryClaim, displayName and the anchor', async (t) => {
  // Each outcome is one fresh child calling runListingPublish with its seven inputs over the Directory hint fixture node.
  // The resumed publication's first invocation is killed once the CREATE has reached the node, so the rerun resumes from the retained dispatch.
  const outcomes = [
    { label: 'a new publication', origin: 'local-stages', mode: 'new', creates: 1, make: newDirectory },
    { label: 'a resumed publication', origin: 'local-stages', mode: 'new', creates: 0, make: async (st) => { const w = await newDirectory(st); runKilledAfterCreate(w.dataDirectory); return w; } },
    { label: 'confirmed-earlier stage 5', origin: 'local-stages', mode: 'held', creates: 0, make: heldDirectory, options: { seedStage5: { origin: 'local-stages' } } },
    { label: 'adoption', origin: 'adopted', mode: 'held', creates: 0, make: heldDirectory },
  ];
  for (const { label, origin, mode, creates, make, options } of outcomes) {
    await t.test(`${label} posts one hint after its report`, async (st) => {
      const w = await make(st);
      const result = runDirectCall(mode, w.dataDirectory, options);
      const stage5 = await stage5Of(w.dataDirectory);
      assert.equal(stage5.origin, origin);
      assert.deepEqual(result.runs, [{ refusal: null, stdout: `${report(stage5)}${REGISTERED}` }]);
      assert.equal(result.requests.length, 1);
      assert.equal(result.requests[0].stdoutAtArrival, report(stage5), 'the POST arrives after the publication report');
      assertHintFor(result.requests[0].body, stage5, w.config.listing.displayName);
      assert.equal(result.chainWrites, creates, 'a new publication sends its CREATE before the hint; a resumed, adopted or confirmed one sends none');
      if (mode === 'new') assert.equal(sentCreates(w.dataDirectory), 1, 'one CREATE in all');
    });
  }
});

test('a failed, slow, oversized, compressed or redirected Directory answer is reported and publication stays successful', async (t) => {
  const w = await heldDirectory(t);
  const variants = [['status', 507], ['response-too-large'], ['encoding'], ['redirect'], ['public-tls-timeout']];
  // The last answer stalls: the child shortens the helper's deadline from the 10 s it is given, so the run ends at once.
  const result = runDirectCall('held', w.dataDirectory, { seedStage5: true, answers: ['status', 'oversized', 'gzip', 'redirect', 'stall'], runs: variants.length, deadlineMs: 500 });
  const stage5 = await stage5Of(w.dataDirectory);
  assert.deepEqual(result.runs, variants.map(([cause, status]) => ({ refusal: null, stdout: `${report(stage5)}${failureLine(cause, status)}` })));
  assert.deepEqual(result.deadlines, variants.map(() => DEADLINE_MS), 'each hint asks the helper for the 10 s deadline');
  assert.deepEqual({ requests: result.requests.length, chainWrites: result.chainWrites }, { requests: variants.length, chainWrites: 0 });
});

test('a rerun after a failed hint posts the hint again and creates nothing on chain', async (t) => {
  const w = await newDirectory(t);
  const first = runDirectCall('new', w.dataDirectory, { answers: ['status'] });
  const stage5 = await stage5Of(w.dataDirectory);
  assert.deepEqual(first.runs, [{ refusal: null, stdout: `${report(stage5)}${failureLine('status', 507)}` }]);
  assert.equal(first.chainWrites, 1);
  const rerun = runDirectCall('new', w.dataDirectory);
  assert.deepEqual(rerun.runs, [{ refusal: null, stdout: `${report(stage5)}${REGISTERED}` }]);
  assert.equal(rerun.chainWrites, 0, 'the rerun sent nothing');
  assert.equal(sentCreates(w.dataDirectory), 1, 'one CREATE in all');
  assert.equal(rerun.requests.length, 1);
  assert.equal(rerun.requests[0].body, first.requests[0].body, 'the same unsigned hint');
});

test('a Directory that saved the registration but dropped the answer is reported as a connection failure, and the rerun reports the exact already-registered answer as done and creates nothing on chain', async (t) => {
  const w = await newDirectory(t);
  const first = runDirectCall('new', w.dataDirectory, { answers: ['dropped'] });
  const stage5 = await stage5Of(w.dataDirectory);
  assert.deepEqual(first.runs, [{ refusal: null, stdout: `${report(stage5)}${failureLine('connection')}` }]);
  const rerun = runDirectCall('new', w.dataDirectory, { answers: ['already-registered'] });
  assert.deepEqual(rerun.runs, [{ refusal: null, stdout: `${report(stage5)}{"directoryHint":"already-registered"}\n` }]);
  assert.deepEqual({ firstWrites: first.chainWrites, rerunWrites: rerun.chainWrites, creates: sentCreates(w.dataDirectory) }, { firstWrites: 1, rerunWrites: 0, creates: 1 });
  assert.equal(rerun.requests[0].body, first.requests[0].body, 'the same unsigned hint');
});

test('a callback failure does not leak into the report of the seven-input direct call, bare or wrapped by the TLS helper', async (t) => {
  const w = await heldDirectory(t);
  for (const callbackFault of ['plain', 'wrapped']) {
    // The first child stores the confirmed Listing's stage 5; the second finds it stored.
    const result = runDirectCall('held', w.dataDirectory, { callbackFault, seedStage5: callbackFault === 'plain' });
    const stage5 = await stage5Of(w.dataDirectory);
    assert.deepEqual(result.runs, [{ refusal: null, stdout: `${report(stage5)}${failureLine('callback')}` }], callbackFault);
    assert.deepEqual({ requests: result.requests.length, connections: result.connections }, { requests: 0, connections: 1 }, callbackFault);
  }
});

test('a callback failure, a handshake timeout, a body that stalls past the deadline and a DNS answer arriving after cancellation each give directory_hint_failed with its own cause, no second connection and a destroyed socket, and publication stays successful', async (t) => {
  await t.test('a callback failure through listing publish', async (st) => {
    const w = await heldListingWorld(st, { stored: true });
    const stdout = sink();
    const { harness, pair } = await routedDirectory(st, () => stdout);
    wrapTlsHelper(st, (real, options, dependencies, useSocket) => real(options, dependencies,
      (socket) => useSocket(socket, { addEventListener() { throw new Error('TEST callback fault: private detail'); }, removeEventListener() {} })));
    await w.run(stdout);
    assert.equal(stdout.text, `${report(await stage5Of(w.dataDirectory))}${failureLine('callback')}`);
    assert.deepEqual({ connections: harness.connections, requests: harness.requests().length, destroyed: pair.sockets[0].destroyed }, { connections: 1, requests: 0, destroyed: true });
  });
  await t.test('a handshake that completes after the deadline, through listing publish', async (st) => {
    const w = await heldListingWorld(st, { stored: true });
    const stdout = sink();
    const harness = await startHttpsHarness(st);
    const late = deferred();
    const pair = harnessTlsPair(harness, { gate: late.promise });
    routeDirectoryHint(st, pair);
    // The deadline runs on mocked timers from the moment the hint starts, after the publication report.
    wrapTlsHelper(st, (real, options, dependencies, useSocket) => {
      st.mock.timers.enable({ apis: ['setTimeout'] });
      return real(options, dependencies, useSocket);
    });
    const run = w.run(stdout);
    await pair.secured;
    st.mock.timers.tick(DEADLINE_MS);
    await run;
    late.resolve();
    await flush();
    assert.equal(stdout.text, `${report(await stage5Of(w.dataDirectory))}${failureLine('public-tls-handshake-timeout')}`);
    assert.deepEqual({ connects: pair.connects.length, destroyed: pair.sockets[0].destroyed, requests: harness.requests().length }, { connects: 1, destroyed: true, requests: 0 });
  });
  await t.test('a DNS answer arriving after the deadline, through listing publish', async (st) => {
    const w = await heldListingWorld(st, { stored: true });
    const stdout = sink();
    const late = deferred(), asked = deferred();
    const pair = harnessTlsPair({ port: 1, ca: '' }, { lookup: () => { asked.resolve(); return late.promise; } });
    routeDirectoryHint(st, pair);
    wrapTlsHelper(st, (real, options, dependencies, useSocket) => {
      st.mock.timers.enable({ apis: ['setTimeout'] });
      return real(options, dependencies, useSocket);
    });
    const run = w.run(stdout);
    await asked.promise;
    st.mock.timers.tick(DEADLINE_MS);
    await run;
    late.resolve(['1.2.3.4']);
    await flush();
    assert.equal(stdout.text, `${report(await stage5Of(w.dataDirectory))}${failureLine('public-tls-dns-timeout')}`);
    assert.equal(pair.connects.length, 0, 'the late answer is never connected to');
  });
  await t.test('a handshake that completes after the deadline', async (st) => {
    const harness = await startHttpsHarness(st);
    const late = deferred();
    const pair = harnessTlsPair(harness, { gate: late.promise });
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const run = refusal(postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: DIRECT_HINT }, pair.dependencies));
    await pair.secured;
    st.mock.timers.tick(DEADLINE_MS);
    assert.equal((await run).cause, 'public-tls-handshake-timeout');
    late.resolve();
    await flush();
    assert.deepEqual({ connects: pair.connects.length, destroyed: pair.sockets[0].destroyed, requests: harness.requests().length }, { connects: 1, destroyed: true, requests: 0 });
  });
  await t.test('a body that stalls past the deadline', async (st) => {
    const stalled = deferred();
    const harness = await startHttpsHarness(st, { respond: (request, response) => { response.writeHead(200, { 'content-length': '11' }); response.write('{"ok":'); stalled.resolve(); } });
    const pair = harnessTlsPair(harness);
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const run = refusal(postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: DIRECT_HINT }, pair.dependencies));
    await stalled.promise;
    await flush();
    st.mock.timers.tick(DEADLINE_MS);
    assert.equal((await run).cause, 'public-tls-timeout');
    assert.deepEqual({ connects: pair.connects.length, connections: harness.connections, destroyed: pair.sockets[0].destroyed }, { connects: 1, connections: 1, destroyed: true });
  });
  await t.test('a DNS answer arriving after the deadline', async (st) => {
    const late = deferred();
    const pair = harnessTlsPair({ port: 1, ca: '' }, { lookup: () => late.promise });
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const run = refusal(postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: DIRECT_HINT }, pair.dependencies));
    await flush();
    st.mock.timers.tick(DEADLINE_MS);
    assert.equal((await run).cause, 'public-tls-dns-timeout');
    late.resolve(['1.2.3.4']);
    await flush();
    assert.equal(pair.connects.length, 0, 'the late answer is never connected to');
  });
});

test('with the fixture guard on, the real POST reaches the harness; a re-hold during the TLS await makes zero POST calls and destroys the socket; through listing publish that refusal prints kit_operation_guard_off on its own line and publication still exits 0', async (t) => {
  const w = await heldListingWorld(t, { stored: true });
  const stdout = sink();
  const { harness, pair } = await routedDirectory(t, () => stdout);
  assert.deepEqual(await postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: DIRECT_HINT }, pair.dependencies), { outcome: 'registered', status: 200 });
  assert.equal(harness.requests().length, 1, 'the guard admits the real POST');

  const direct = reHoldingPair(t, harness);
  const directPosts = countPostWrites(direct);
  const refused = await refusal(postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: DIRECT_HINT }, direct.dependencies));
  assert.ok(refused instanceof KitOperationGuardError);
  assert.deepEqual({ code: refused.code, entry: refused.entry, posts: directPosts.count, destroyed: direct.sockets[0].destroyed }, { code: 'kit_operation_guard_off', entry: 'postDirectoryHint', posts: 0, destroyed: true });
  setKitOperationGuardForTest('testnet-tp1');

  const command = reHoldingPair(t, harness);
  const commandPosts = countPostWrites(command);
  routeDirectoryHint(t, command);
  await w.run(stdout);
  assert.equal(stdout.text, `${report(await stage5Of(w.dataDirectory))}{"code":"kit_operation_guard_off","entry":"postDirectoryHint"}\n`);
  assert.deepEqual({ posts: commandPosts.count, requests: harness.requests().length, destroyed: command.sockets[0].destroyed }, { posts: 0, requests: 1, destroyed: true });
});

test('a process killed after publication and before the hint never republishes: the rerun signs and sends nothing and posts the hint once', async (t) => {
  const first = await newListingWorld(t);
  const child = spawnSync(process.execPath, [killChild, first.dataDirectory], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const stage5 = await stage5Of(first.dataDirectory);
  const reported = child.stdout.split('\n').find((line) => line.startsWith('REPORTED '));
  assert.equal(JSON.parse(reported.slice('REPORTED '.length)), report(stage5), 'killed at the hint, after the publication report');
  const rerun = await newListingWorld(t, { dataDirectory: first.dataDirectory });
  const stdout = sink();
  const { harness } = await routedDirectory(t, () => stdout);
  await rerun.run(stdout);
  assert.equal(stdout.text, `${report(stage5)}${REGISTERED}`);
  assert.deepEqual({ ...effectsOf(rerun), posts: harness.requests().length }, { presentation: 0, listing: 0, transactions: 0, broadcasts: 1, posts: 1 });
});

test('a refused publication never posts a hint: an unconfirmed readback, a held publication and a command guard refusal make no lookup, connection or POST', async (t) => {
  const stdout = sink();
  const { harness, pair } = await routedDirectory(t, () => stdout);
  // The publication world runs first: the seller wallet must load the chain SDK before anything else in this process does.
  const held = await newListingWorld(t);
  held.answer = false;
  await assert.rejects(held.run(stdout));
  assert.equal(held.node.broadcasts.length, 0);
  const unconfirmed = await heldListingWorld(t, { stored: true });
  unconfirmed.node.published = null;
  await assert.rejects(unconfirmed.run(stdout), { code: 'listing_publication_unconfirmed' });
  t.after(() => setKitOperationGuardForTest('testnet-tp1'));
  setKitOperationGuardForTest('off');
  await assert.rejects(held.run(stdout), { code: 'kit_operation_guard_off', entry: 'runListingPublish' });
  setKitOperationGuardForTest('testnet-tp1');
  assert.deepEqual({ lookups: pair.lookups, connects: pair.connects.length, requests: harness.requests().length, stdout: stdout.text }, { lookups: [], connects: 0, requests: 0, stdout: '' });
});
