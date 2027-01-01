// The frozen node record: the operator command reads the serving node once, checks that one fresh observation against its
// reviewed build, and saves it as `node-record.json` in the release's evidence directory. The node is a scripted TP-1 node,
// the file system is the in-memory crash model, and the deployment record is the packaged signed one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { NetworkBindingError } from '@kynesyslabs/dacs-client';
import { createEvidenceFsModel } from '../../../test/scripts/fixtures/evidence-fs-model.mjs';
import { openDoctorNode } from '../src/devnet-demo/doctor-node.mjs';
import { OperationError } from '../src/operations.mjs';
import { qualificationInputs } from './helpers/qualification-inputs.mjs';
import { ENDPOINT, sellerWalletWorld, T0 } from './helpers/seller-node-wallet-world.mjs';
import { jsonResponse, scriptedNode } from './helpers/kit-wallet-session.mjs';
import { RECORDED_NETWORK_INFO_TEXT } from './helpers/recorded-testnet-node.mjs';
import { RECORDED_REVIEWED_BUILD, shippedBuildEvidence } from './helpers/shipped-build-evidence.mjs';

const SCRIPT_URL = new URL('../../../scripts/node-qualification-record.mjs', import.meta.url);
const { main, parseNodeQualificationRecord, readNodeQualificationRecord, recordLiveNodeObservation } = await import(SCRIPT_URL);
const { readQualificationObservation } = await import('../src/devnet-demo/deployment-qualification.mjs');

const RECORD_DIRECTORY = new URL('../vectors/testnet-records/', import.meta.url);
const PACKAGED = JSON.parse(readFileSync(new URL('deployment-record.json', RECORD_DIRECTORY), 'utf8')).payload;
// The packaged record's own endpoint, whatever its scheme, and the plain-http root of the same host.
const RECORD_ROOT = PACKAGED.endpoint, HTTP_ROOT = `http://${new URL(PACKAGED.endpoint).host}/`;
const COMMAND_NOW = PACKAGED.observedAt + 60_000;
const EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const ROOT = '/evidence', EVIDENCE_DIRECTORY = '/evidence/candidate', RECORD_PATH = '/evidence/candidate/node-record.json';
const SELLER_CLAIM = `did:demos:agent:${'1'.repeat(64)}`;
const nodeAnswer = (response) => jsonResponse(JSON.stringify({ result: 200, response, require_reply: false, extra: null }));
const refusalOf = (promise) => promise.then((value) => assert.fail(`expected a refusal, got ${JSON.stringify(value)}`), (error) => error);

function movableClock(now = T0) {
  return { now: () => now, set(at) { now = at; } };
}

// A crash-model file system whose evidence root exists and is durable.
function recordingFs() {
  const model = createEvidenceFsModel();
  model.seedDirectory(ROOT);
  return model;
}

const record = (readObservation, clock, model, invocationId = 'TEST-invocation') =>
  recordLiveNodeObservation({ readObservation, clock, evidenceDirectory: EVIDENCE_DIRECTORY, fs: model.fs, invocationId });

// A refusal of the recorder: its code, and its cause's `details` when the cause is a qualification refusal.
const refusalShape = (error) => ({ name: error.name, code: error.code, causeDetails: error.cause instanceof OperationError ? error.cause.details : undefined });

test('a live module-made qualification observation is saved once and reads back as byte-identical canonical node evidence', async (t) => {
  const clock = movableClock(), { inputs } = await qualificationInputs(t, { clock });
  const model = recordingFs();
  let reads = 0;
  const readObservation = () => { reads += 1; return readQualificationObservation(inputs); };
  // The reviewed entry is dirty, so the comparison passes only when the pin carries the entry's own `dirty`.
  assert.equal(RECORDED_REVIEWED_BUILD.dirty, true);
  const saved = await record(readObservation, clock, model);
  assert.equal(reads, 1, 'one observation read');
  assert.deepEqual({ path: saved.path, outcome: saved.outcome }, { path: RECORD_PATH, outcome: 'created' });
  const evidenceDigest = sha256Hex(canonicalize(shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 })));
  const expected = { schema: 'dacs-node-qualification-record/v1', version: RECORDED_REVIEWED_BUILD.reportedVersion, reviewedRebuildSha256: RECORDED_REVIEWED_BUILD.artifactSha256,
    chainIdentity: RECORDED_REVIEWED_BUILD.chainIdentity, liveProof: { kind: 'live-node-qualification-observation/v1', authorityClass: 'live',
      commit: RECORDED_REVIEWED_BUILD.commit, qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'], evidenceDigest, evidenceObservedAt: T0, observedAt: T0 } };
  const bytes = model.read(RECORD_PATH);
  assert.deepEqual(bytes, Buffer.from(canonicalize(expected), 'utf8'), 'canonical UTF-8 with no BOM and no trailing newline');
  assert.deepEqual(model.readDurable(RECORD_PATH), bytes, 'the record is durable');
  assert.deepEqual([saved.bytes, saved.sha256], [bytes, sha256Hex(bytes)], 'the digest is of the raw bytes');
  const readBack = await readNodeQualificationRecord(RECORD_PATH, { fs: model.fs });
  assert.deepEqual([readBack.record, readBack.bytes, readBack.sha256], [expected, bytes, sha256Hex(bytes)]);

  const repeat = await record(readObservation, clock, model, 'TEST-invocation-2');
  assert.deepEqual([repeat.outcome, repeat.sha256, reads], ['identical', saved.sha256, 2], 'a fixed-clock repeat makes the same bytes');
  assert.deepEqual(model.listVisible(EVIDENCE_DIRECTORY), ['index', 'manifests', 'node-record.json']);
});

test('a fixture qualification observation cannot be saved as a live node record', async (t) => {
  const clock = movableClock(), world = await sellerWalletWorld(t), model = recordingFs();
  const readObservation = () => readQualificationObservation({ binding: world.admission.binding, currentLocal: world.admission.currentLocal, observer: world.wallet.observer,
    source: world.wallet.sourceCapability, clock, readDeploymentEvidence: () => shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: clock.now() }) });
  const refusal = await refusalOf(record(readObservation, clock, model));
  assert.deepEqual(refusalShape(refusal), { name: 'QualificationEvidenceError', code: 'node_record_invalid', causeDetails: 'node_build_fixture' });
  assert.deepEqual(model.listVisible(ROOT), [], 'nothing was written');
});

test('a copied, reused, stale or unreviewed observation cannot create a node record', async (t) => {
  const clock = movableClock(), { inputs } = await qualificationInputs(t, { clock });
  const refused = async (label, readObservation) => {
    const model = recordingFs(), refusal = await refusalOf(record(readObservation, clock, model));
    assert.deepEqual(model.listVisible(ROOT), [], `${label}: nothing was written`);
    return refusal;
  };
  const fresh = await readQualificationObservation(inputs);
  const copied = await refused('copied', () => structuredClone(fresh));
  assert.deepEqual(refusalShape(copied), { name: 'QualificationEvidenceError', code: 'node_record_invalid', causeDetails: 'node_build_unverified' });
  assert.match(copied.cause.message, /fresh observation/, 'a copy carries no module mark');

  await record(() => fresh, clock, recordingFs());
  const reused = await refused('reused', () => fresh);
  assert.deepEqual(refusalShape(reused), refusalShape(copied));
  assert.match(reused.cause.message, /fresh observation/, 'the first record consumed the observation');

  const old = await readQualificationObservation(inputs);
  clock.set(T0 + 10_001);
  const stale = await refused('stale', () => old);
  assert.deepEqual(refusalShape(stale), refusalShape(copied));
  assert.match(stale.cause.message, /too old/);
  clock.set(T0);

  let unreviewedCause;
  const unreviewed = await refused('unreviewed', () => readQualificationObservation({ ...inputs,
    readDeploymentEvidence: () => ({ ...shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }), artifactSha256: 'b'.repeat(64) }) })
    .catch((error) => { unreviewedCause = error; throw error; }));
  assert.deepEqual(refusalShape(unreviewed), refusalShape(copied));
  assert.equal(unreviewed.cause, unreviewedCause, 'the observation read\'s own refusal is the cause');

  for (const [label, change] of [['another commit', { commit: 'c'.repeat(40) }], ['another evidence bound', { evidence: { ...fresh.evidence, maxAgeMs: EVIDENCE_MAX_AGE_MS - 1 } }]]) {
    const observation = await readQualificationObservation(inputs);
    const refusal = await refused(label, () => ({ ...observation, ...change }));
    assert.deepEqual([refusal.code, refusal.cause], ['node_record_invalid', undefined], `${label} is refused by the reviewed-entry check`);
  }
});

test('a fresh retry conflicts without replacing a durable node record; only byte-identical retry syncs its directory', async (t) => {
  const clock = movableClock(), { inputs } = await qualificationInputs(t, { clock }), model = recordingFs();
  const readObservation = () => readQualificationObservation(inputs);
  const created = await record(readObservation, clock, model);
  // The operations after the record's link: a directory sync there is what makes the name durable.
  const afterLastLink = () => {
    const operations = model.operations.splice(0);
    return operations.slice(operations.findLastIndex((entry) => entry.operation === 'link') + 1);
  };
  const syncsDirectory = (operations) => operations.some((entry) => entry.operation === 'fsync' && entry.path === EVIDENCE_DIRECTORY);
  model.operations.splice(0);

  clock.set(T0 + 1);
  const conflict = await refusalOf(record(readObservation, clock, model, 'TEST-invocation-2'));
  assert.deepEqual([conflict.name, conflict.code], ['QualificationEvidenceError', 'node_record_conflict']);
  assert.equal(syncsDirectory(afterLastLink()), false, 'a conflict claims nothing about the existing record');
  assert.deepEqual([model.read(RECORD_PATH), model.readDurable(RECORD_PATH)], [created.bytes, created.bytes], 'the record is left as it was');

  clock.set(T0);
  const identical = await record(readObservation, clock, model, 'TEST-invocation-3');
  assert.deepEqual([identical.outcome, identical.sha256], ['identical', created.sha256]);
  assert.equal(syncsDirectory(afterLastLink()), true, 'the identical retry synchronizes the directory');
  assert.deepEqual(model.listVisible(EVIDENCE_DIRECTORY), ['index', 'manifests', 'node-record.json'], 'no staging file is left');
});

test('a crash before the node record is linked leaves no record, and a fresh retry after a crash or power loss past the link never replaces it', async (t) => {
  const clock = movableClock(), { inputs } = await qualificationInputs(t, { clock }), model = recordingFs();
  const readObservation = () => readQualificationObservation(inputs);
  model.intercept = (operation, path) => { if (operation === 'link' && path === RECORD_PATH) throw model.kill(); };
  await refusalOf(record(readObservation, clock, model));
  model.intercept = undefined;
  model.restart();
  assert.equal(model.listVisible(EVIDENCE_DIRECTORY).includes('node-record.json'), false, 'no final record before the link');
  const created = await record(readObservation, clock, model, 'TEST-invocation-2');
  assert.equal(created.outcome, 'created', 'the rerun creates the record');

  const unsynced = recordingFs();
  unsynced.intercept = (operation, path) => { if (operation === 'open' && path === EVIDENCE_DIRECTORY && unsynced.listVisible(EVIDENCE_DIRECTORY).includes('node-record.json')) throw unsynced.kill(); };
  await refusalOf(record(readObservation, clock, unsynced));
  unsynced.intercept = undefined;
  unsynced.restart();
  const linked = unsynced.read(RECORD_PATH);
  clock.set(T0 + 1);
  const retry = await refusalOf(record(readObservation, clock, unsynced, 'TEST-invocation-2'));
  assert.equal(retry.code, 'node_record_conflict', 'an ordinary retry after a crash past the link conflicts');
  assert.deepEqual(unsynced.read(RECORD_PATH), linked, 'the linked record is left for the operator');

  clock.set(T0);
  const lost = recordingFs();
  lost.intercept = (operation, path) => { if (operation === 'open' && path === EVIDENCE_DIRECTORY && lost.listVisible(EVIDENCE_DIRECTORY).includes('node-record.json')) throw lost.kill(); };
  await refusalOf(record(readObservation, clock, lost));
  lost.intercept = undefined;
  lost.powerLoss();
  assert.equal(lost.listVisible(EVIDENCE_DIRECTORY).includes('node-record.json'), false, 'power loss before the directory sync loses the name');
  assert.equal((await record(readObservation, clock, lost, 'TEST-invocation-2')).outcome, 'created', 'the rerun after power loss creates the record');
});

// A scripted read-only TP-1 node at the command's root; `networkInfo` answers getNetworkInfo as recorded from the testnet node.
function commandNode() {
  const node = scriptedNode();
  node.networkInfo = () => jsonResponse(RECORDED_NETWORK_INFO_TEXT);
  node.blocks = () => undefined;
  node.intercept = ({ call }) => (call.message === 'getNetworkInfo' ? node.networkInfo() : node.blocks(call));
  return node;
}

const sink = () => ({ text: '', write(text) { this.text += text; return true; } });
const argvFor = (rpcUrl, evidenceDirectory = EVIDENCE_DIRECTORY) => ['--evidence-directory', evidenceDirectory, '--rpc-url', rpcUrl, '--seller-claim', SELLER_CLAIM];

// P22a1's real openDoctorNode, with only the returned close() wrapped to count its calls.
function closeCountingOpen() {
  const counter = { closes: 0 };
  counter.open = (options) => {
    const opened = openDoctorNode(options);
    return Object.freeze({ ...opened, close: () => { counter.closes += 1; return opened.close(); } });
  };
  return counter;
}

// Runs `run` (the command's main by default) with its own ports only, and returns its result, output and the node's reads.
async function runCommand(argv, { node = commandNode(), now = COMMAND_NOW, open = openDoctorNode, model = recordingFs(), run = main } = {}) {
  const stdout = sink(), stderr = sink(), fetched = [];
  const fetchImpl = (url, init) => { fetched.push(url); return node.fetch(url, init); };
  const result = await run(argv, { fetchImpl, clock: { now: () => now }, fs: model.fs, stdout, stderr, openDoctorNode: open });
  return { ...result, stdout: stdout.text, stderr: stderr.text, model, fetched, calls: node.calls };
}

// Asserts a refused run: exit 1, the one stderr line `code`, no stdout and no evidence directory.
function assertRefused(run, code, label) {
  assert.deepEqual({ exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, errorCode: run.error?.code }, { exitCode: 1, stdout: '', stderr: `${code}\n`, errorCode: code }, label);
  assert.deepEqual(run.model.listVisible(ROOT), [], `${label}: no file`);
}

test('the operator command reads the reviewed live node once and records it through the same-process qualified source', async () => {
  // (a) the packaged record's own root: one record, one observation, read-only calls.
  const counted = closeCountingOpen();
  const recorded = await runCommand(argvFor(RECORD_ROOT), { open: counted.open });
  assert.equal(recorded.error, null);
  const bytes = recorded.model.read(RECORD_PATH);
  assert.deepEqual({ exitCode: recorded.exitCode, stdout: recorded.stdout, stderr: recorded.stderr }, { exitCode: 0, stdout: `${RECORD_PATH}\t${sha256Hex(bytes)}\n`, stderr: '' });
  assert.equal(recorded.model.operations.filter((entry) => entry.operation === 'link' && entry.path === RECORD_PATH).length, 1, 'exactly one node record link');
  assert.equal(parseNodeQualificationRecord(bytes).record.liveProof.evidenceDigest, sha256Hex(canonicalize(PACKAGED)), 'the packaged signed record is the evidence');
  assert.deepEqual([...new Set(recorded.calls)].sort(), ['getBlockByNumber', 'getNetworkInfo'], 'only node reads, no wallet or signature call');
  assert.equal(recorded.calls.filter((call) => call === 'getNetworkInfo').length, 1, 'one observation');
  assert.ok(recorded.fetched.every((url) => String(url).startsWith(RECORD_ROOT)));
  assert.equal(counted.closes, 1, 'closed once on success');

  // (b) the approved-chain plain-http root of the same host: bound, then refused for another endpoint than the record's.
  const httpCount = closeCountingOpen();
  const http = await runCommand(argvFor(HTTP_ROOT), { open: httpCount.open });
  assertRefused(http, 'node_record_invalid', 'another endpoint');
  assert.ok(http.error.cause instanceof OperationError && http.error.cause.details === 'node_build_unverified');
  assert.ok(http.calls.includes('getBlockByNumber'), 'the binder admitted the http root and read the node');
  assert.equal(httpCount.closes, 1, 'closed once after a qualification refusal');

  // (c) a root with a path: refused before any connection.
  const pathCount = closeCountingOpen();
  const withPath = await runCommand(argvFor(`${HTTP_ROOT}rpc`), { open: pathCount.open });
  assertRefused(withPath, 'node_record_invalid', 'a root with a path');
  assert.ok(withPath.error.cause instanceof TypeError);
  assert.deepEqual([withPath.fetched.length, pathCount.closes], [0, 0], 'no node contact and nothing to close');

  // (d) the node's build read fails.
  const failing = commandNode();
  failing.networkInfo = () => { throw new Error('TEST-build-read-failed'); };
  const buildRead = await runCommand(argvFor(RECORD_ROOT), { node: failing });
  assertRefused(buildRead, 'node_record_unavailable', 'the build read failed');
  assert.equal(buildRead.error.cause.details, 'node_build_unavailable');

  // (e) an authority reply naming another chain: the awaited binder refuses before any build read.
  const otherChain = commandNode();
  otherChain.blocks = (call) => (call.data.blockNumber === 0 ? nodeAnswer({ number: 0, status: 'confirmed', hash: 'e'.repeat(64), content: {} }) : undefined);
  const chainCount = closeCountingOpen();
  const chain = await runCommand(argvFor(RECORD_ROOT), { node: otherChain, open: chainCount.open });
  assertRefused(chain, 'node_record_invalid', 'another chain');
  assert.deepEqual([chain.calls.includes('getNetworkInfo'), chainCount.closes], [false, 1], 'no build read, and closed once after the binder refused');

  // (h) one millisecond past the packaged record's 30-day bound: the record is refused, not the node.
  const expired = await runCommand(argvFor(RECORD_ROOT), { now: PACKAGED.observedAt + EVIDENCE_MAX_AGE_MS + 1 });
  assertRefused(expired, 'node_record_invalid', 'an expired packaged record');
  assert.deepEqual([expired.error.cause.details, expired.error.cause.cause?.details], ['node_build_unavailable', 'node_build_unverified']);

  // (i) the binding's authority read fails.
  const unreachable = commandNode();
  unreachable.blocks = () => { throw new Error('TEST-authority-read-failed'); };
  const authority = await runCommand(argvFor(RECORD_ROOT), { node: unreachable });
  assertRefused(authority, 'node_record_unavailable', 'the authority read failed');
  assert.ok(authority.error.cause instanceof NetworkBindingError && authority.error.cause.code === 'unavailable');
  assert.equal(authority.calls.includes('getNetworkInfo'), false, 'no build read');
});

// The approved testnet node's recorded answers to the identity reads, by requested height: its four-field block-zero error,
// its string "0" genesis, and blocks one and two.
const RECORDED_IDENTITY_FILES = [[0, 'tp1-node-observations/block0-2026-10-20.json'], ['0', 'tp1-node-observations/genesis-string-zero-2026-10-20.json'],
  [1, 'tp1-node-observations/block1-2026-10-20.json'], [2, 'tp1-node-observations-2026-11-08/block2-2026-11-08.json']];
const RECORDED_IDENTITY_BODIES = new Map(RECORDED_IDENTITY_FILES.map(([height, file]) =>
  [height, JSON.parse(readFileSync(new URL(`../../../conformance/${file}`, import.meta.url), 'utf8')).body]));

// The command's node, answering every identity read with the approved testnet node's recorded answer.
function recordedIdentityNode() {
  const node = commandNode();
  node.blocks = (call) => {
    const body = RECORDED_IDENTITY_BODIES.get(call.data.blockNumber);
    if (body === undefined) throw new Error(`TEST-unrecorded-height:${call.data.blockNumber}`);
    return jsonResponse(body);
  };
  return node;
}

test('the operator command records the approved testnet node from its recorded identity answers, the four-field block-zero error included', async () => {
  assert.equal(JSON.parse(RECORDED_IDENTITY_BODIES.get(0)).response, 'error', 'the recorded block-zero answer is the error, not a block');
  const recorded = await runCommand(argvFor(RECORD_ROOT), { node: recordedIdentityNode() });
  assert.deepEqual({ exitCode: recorded.exitCode, error: recorded.error, stderr: recorded.stderr }, { exitCode: 0, error: null, stderr: '' });
  const { record } = parseNodeQualificationRecord(recorded.model.read(RECORD_PATH));
  assert.deepEqual([record.chainIdentity, record.liveProof.commit], [RECORDED_REVIEWED_BUILD.chainIdentity, RECORDED_REVIEWED_BUILD.commit]);
  assert.equal(recorded.calls.filter((call) => call === 'getNetworkInfo').length, 1, 'one build read');
});

test('the node record names the digest as the reviewed rebuild of the commit, never as the serving build identity', async () => {
  const recorded = await runCommand(argvFor(RECORD_ROOT), { node: recordedIdentityNode() });
  const { record } = parseNodeQualificationRecord(recorded.model.read(RECORD_PATH));
  assert.deepEqual(Object.keys(record).sort(), ['chainIdentity', 'liveProof', 'reviewedRebuildSha256', 'schema', 'version']);
  assert.equal(record.reviewedRebuildSha256, RECORDED_REVIEWED_BUILD.artifactSha256);
  const { reviewedRebuildSha256, ...rest } = record;
  const claimed = Buffer.from(canonicalize({ ...rest, buildIdentity: reviewedRebuildSha256 }), 'utf8');
  assert.throws(() => parseNodeQualificationRecord(claimed), { name: 'QualificationEvidenceError', code: 'node_record_invalid' },
    'a record that names the digest as the build identity is refused');
});

test('bad operator options refuse with usage exit 2 before any node contact or file write', async () => {
  const cases = {
    'an unknown option': ['--evidence-directory', EVIDENCE_DIRECTORY, '--rpc-urls', RECORD_ROOT, '--seller-claim', SELLER_CLAIM],
    'a duplicated --rpc-url': ['--rpc-url', RECORD_ROOT, '--rpc-url', RECORD_ROOT, '--seller-claim', SELLER_CLAIM],
    'a missing --seller-claim': ['--evidence-directory', EVIDENCE_DIRECTORY, '--rpc-url', RECORD_ROOT],
    'an empty --seller-claim': ['--evidence-directory', EVIDENCE_DIRECTORY, '--rpc-url', RECORD_ROOT, '--seller-claim', ''],
    'a relative --evidence-directory': argvFor(RECORD_ROOT, 'evidence/candidate'),
  };
  for (const [label, argv] of Object.entries(cases)) {
    const run = await runCommand(argv);
    assert.deepEqual({ exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, errorCode: run.error.code, fetched: run.fetched.length, operations: run.model.operations },
      { exitCode: 2, stdout: '', stderr: 'node_record_usage\n', errorCode: 'node_record_usage', fetched: 0, operations: [] }, label);
  }
});

// A second instance of the command whose packaged deployment record is read from a changed copy of the record directory. A load
// hook serves the qualification module with its record directory replaced, and the command with that module's URL as its import.
const LOAD_HOOK = 'data:text/javascript,' + encodeURIComponent(`let served = new Map();
export async function initialize(data) { served = new Map(data.sources); }
export async function load(url, context, nextLoad) {
  const source = served.get(url);
  return source === undefined ? nextLoad(url, context) : { format: 'module', source, shortCircuit: true };
}`);
let instances = 0;
async function commandWithRecordDirectory(t, change) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-testnet-records-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['deployment-record.json', 'deployment.sha256', 'deployer-public-key.json']) copyFileSync(new URL(name, RECORD_DIRECTORY), join(directory, name));
  change(directory);
  instances += 1;
  const qualificationModule = new URL('../src/devnet-demo/deployment-qualification.mjs', import.meta.url);
  const qualificationUrl = `${qualificationModule.href}?record-directory=${instances}`;
  const commandUrl = `${SCRIPT_URL.href}?record-directory=${instances}`;
  const qualification = readFileSync(qualificationModule, 'utf8')
    .replace(/^const RECORD_DIRECTORY = .*;$/m, () => `const RECORD_DIRECTORY = new URL(${JSON.stringify(pathToFileURL(`${directory}/`).href)});`);
  assert.ok(qualification.includes(pathToFileURL(`${directory}/`).href), 'the qualification copy reads this record directory');
  const command = readFileSync(SCRIPT_URL, 'utf8').replace('"../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs"', () => JSON.stringify(qualificationUrl));
  assert.ok(command.includes(JSON.stringify(qualificationUrl)), 'the command imports the copy of the qualification module that reads this record directory');
  register(LOAD_HOOK, { data: { sources: [[qualificationUrl, qualification], [commandUrl, command]] } });
  return (await import(commandUrl)).main;
}

test('the command waits for the packaged deployment record: a record read that answers later is verified, and a refused read stops the command with its own cause', async (t) => {
  const { readPackagedDeploymentRecord } = await import('../src/devnet-demo/deployment-qualification.mjs');
  const pending = readPackagedDeploymentRecord();
  assert.ok(pending instanceof Promise, 'the record read answers only after its file reads');
  await pending;
  const unchanged = await runCommand(argvFor(RECORD_ROOT), { run: await commandWithRecordDirectory(t, () => {}) });
  assert.deepEqual([unchanged.exitCode, unchanged.error], [0, null], 'the record read from the copy qualifies');

  const missing = await runCommand(argvFor(RECORD_ROOT), { run: await commandWithRecordDirectory(t, (directory) => rmSync(join(directory, 'deployment-record.json'))) });
  assertRefused(missing, 'node_record_unavailable', 'a missing packaged record');
  assert.deepEqual([missing.error.cause.details, missing.error.cause.cause?.code], ['node_build_unavailable', 'ENOENT']);
  assert.equal(missing.calls.includes('getNetworkInfo'), false, 'no build read without a record');

  const changed = await runCommand(argvFor(RECORD_ROOT), { run: await commandWithRecordDirectory(t, (directory) => {
    const path = join(directory, 'deployment.sha256'), bytes = readFileSync(path);
    bytes[0] ^= 1;
    writeFileSync(path, bytes);
  }) });
  assertRefused(changed, 'node_record_invalid', 'a packaged digest that is not the pinned one');
  assert.equal(changed.error.cause.details, 'node_build_unverified');
});
