// `dacs-seller start` and the approval setting in seller.json, through the shipped bin in a child (cli-start-child.mjs) whose stdio
// are pipes, so the start has no terminal: a null setting is resolved to seller policy before anything opens, and each write the
// policy holds, or every write in manual mode, is asked through the approval channel and answered with `dacs-seller approvals`.
// The world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported, as cli-start-factory.test.mjs does.
installFactoryStandIns();

const { runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { commandWorld } = await import('./helpers/listing-publish-command-world.mjs');
const { writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { main } = await import('../src/cli/main.mjs');
const { approvalPaths } = await import('../src/cli/approval-files.mjs');
const { parseSellerConfig, sellerApprovalFromConfig, SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE } = await import('../src/cli/config.mjs');
const { SELLER_POLICY_DEFAULTS } = await import('../src/devnet-demo/operator-approval.mjs');

// A child row's bound: its starts, requests and stops take seconds each.
const CHILD_TIMEOUT_MS = 180_000;
const HELD_JOB = '01J8N4YV7YVYQ4DB7M8T000001', OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T000002';
const DECISION_FORMAT = 'dacs-node2-operator-approval-evidence/v1', SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
// The exact keys of a manual decision line, before its conditional attemptId or waiverId.
const MANUAL_KEYS = ['address', 'approvalHash', 'decision', 'format', 'method', 'recordedAt', 'requestBytes', 'totalOs'];
const nullApproval = (config) => ({ ...config, sellerApproval: null });

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const ledgerPath = (world) => join(world.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
const ledgerLines = (world) => (existsSync(ledgerPath(world)) ? readFileSync(ledgerPath(world), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const policyLines = (world) => ledgerLines(world).filter((line) => line.format === DECISION_FORMAT && line.approvalMode === 'policy');
const manualLines = (world) => ledgerLines(world).filter((line) => line.format === DECISION_FORMAT && line.approvalMode === undefined);
const signLines = (world) => ledgerLines(world).filter((line) => line.format === SIGN_FORMAT);
// The fixture node's signing and broadcast requests.
const signingRequests = (world) => world.https.requests.filter(({ message }) => ['confirmTx', 'broadcastTx'].includes(message));

const sink = () => ({ text: '', write(chunk) { this.text += chunk; } });
// Publishes the operator's `decision` (approve or decline) for `approvalHash` once the host has published that ask.
const answer = (world, decision, approvalHash) => eventually(async () => (await approvals(world.dataDirectory, decision, approvalHash)).status === 0, `the ${decision} published`);
/** Runs `dacs-seller approvals <operands> --data-dir <dataDirectory>` through main: resolves `{ status, stdout, stderr }`. */
async function approvals(dataDirectory, ...operands) {
  const stdout = sink(), stderr = sink();
  const status = await main(['approvals', ...operands, '--data-dir', dataDirectory], { stdout, stderr });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

// Waits for the running host's effect: checks every few milliseconds, and fails the test after WAIT_BOUND_MS.
const WAIT_STEP_MS = 25;
const WAIT_BOUND_MS = 30_000;
async function eventually(check, what) {
  for (let waited = 0; waited <= WAIT_BOUND_MS; waited += WAIT_STEP_MS) {
    const answer = await check();
    if (answer) return answer;
    await delay(WAIT_STEP_MS);
  }
  throw new Error(`TEST ${what} was not reached in ${WAIT_BOUND_MS} ms`);
}

// Sends `jobId`'s challenge and context request to the listening child, whose seller Vet write then waits for approval. Resolves
// `{ context }`, the pending context answer.
async function requestContext(buyer, jobId) {
  const issued = await buyer.challenge(jobId);
  assert.equal(issued.status, 200, issued.text);
  const context = buyer.context(jobId, issued.body.sessionNonce);
  context.catch(() => {});
  return { context };
}

// Asserts that `line` is one exact manual decision: its closed keys, its request bytes and their SHA-256 hash.
function assertManualLine(line, { attemptId = undefined } = {}) {
  assert.deepEqual(Object.keys(line).sort(), [...MANUAL_KEYS, ...(attemptId === undefined ? [] : ['attemptId'])].sort(), 'the closed manual line');
  assert.equal(line.approvalHash, sha256(line.requestBytes), 'its hash is the SHA-256 of its exact bytes');
  const request = JSON.parse(line.requestBytes);
  assert.deepEqual([line.method, line.address, line.totalOs], [request.method, request.address, request.content.debit.totalOs], 'its fields are the request\'s');
  assert.ok(Number.isSafeInteger(line.recordedAt), 'recorded when decided');
  if (attemptId !== undefined) assert.equal(line.attemptId, attemptId);
}

test('seller.json null approval resolves seller policy defaults before any effect and the factory uses one policy mode', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t, { config: nullApproval });
  const config = parseSellerConfig(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE)));
  assert.equal(config.sellerApproval, null, 'seller.json keeps the null choice');
  assert.deepEqual(sellerApprovalFromConfig(config), { mode: 'policy', ...SELLER_POLICY_DEFAULTS }, 'null resolves to the frozen policy defaults');
  const child = runStartChild(world), buyer = await child.buyer();
  assert.match(child.stdout.text, /^listening: \S+$/m, 'the start listens and prints its URL');

  // The policy decides the held Vet write first: one rejected hold line, then the manual ask for those exact bytes.
  await requestContext(buyer, HELD_JOB);
  const ask = await child.recorded('manualAsk');
  const held = policyLines(world).filter((line) => line.policyReason === 'seller-record-missing');
  assert.equal(held.length, 1, 'one policy line for the held write');
  const [line] = held;
  assert.deepEqual([line.decision, JSON.parse(line.requestBytes).content.artifactKind], ['rejected', 'CompositeVerificationRecord']);
  assert.match(line.attemptId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'the hold opens one attempt');
  assert.equal(line.approvalHash, sha256(line.requestBytes), 'its hash is the SHA-256 of its exact bytes');
  assert.equal(ask.approvalHash, line.approvalHash, 'the manual ask is for the same bytes, after the policy line');
  assert.deepEqual(manualLines(world), [], 'no manual decision before the operator answers');

  // Unanswered, a stop leaves it undecided: no manual decision, no sign line and nothing signed.
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  assert.deepEqual([manualLines(world).length, signLines(world).length, signingRequests(world).length], [0, 0, 0]);
});

test('missing approval key is incomplete while null is a complete policy choice', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t);
  const { sellerApproval, ...withoutKey } = JSON.parse(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), 'utf8'));
  assert.notEqual(sellerApproval, undefined);
  writeConfig(world.dataDirectory, withoutKey);
  const child = runStartChild(world);
  assert.deepEqual(await child.exited, { code: 1, signal: null });
  assert.deepEqual(JSON.parse(child.stderr.text.trim().split('\n').at(-1)), { code: 'seller_config_invalid', field: 'sellerApproval' });
  assert.deepEqual(child.recordsOf('startSellerHost'), [], 'refused before the host took its lock or opened the key');
  assert.equal(existsSync(approvalPaths(world.dataDirectory).root), false, 'and before any approval file');

  // `listing publish` reads the same null choice as complete; its Listing CREATE is still asked manually.
  const publishing = await commandWorld(t);
  writeConfig(publishing.dataDirectory, nullApproval(publishing.config));
  assert.match(await publishing.run(), /^listing: /m, 'the Listing is published');
  assert.equal(publishing.asked.length, 1, 'after one manual ask');
});

test('noninteractive manual approval uses the seller approval channel and returns the submitted answer unchanged', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t, { config: (config) => ({ ...config, sellerApproval: { mode: 'manual' } }) });
  const child = runStartChild(world), buyer = await child.buyer();
  for (const jobId of [HELD_JOB, OTHER_JOB]) await requestContext(buyer, jobId);
  const asks = [await child.recorded('manualAsk', 1), await child.recorded('manualAsk', 2)];
  const [approved, declined] = asks.map(({ approvalHash }) => approvalHash);
  assert.notEqual(approved, declined, 'two concurrent asks, each for its own bytes');
  await answer(world, 'approve', approved);
  await answer(world, 'decline', declined);
  const decided = await eventually(() => {
    const lines = manualLines(world).filter((line) => [approved, declined].includes(line.approvalHash));
    return lines.length === 2 && lines;
  }, 'both manual decisions');
  assert.deepEqual(Object.fromEntries(decided.map((line) => [line.approvalHash, line.decision])), { [approved]: 'approved', [declined]: 'rejected' },
    'each submitted answer is recorded unchanged');
  for (const line of decided) assertManualLine(line);
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('a held policy write reaches one exact public manual ask and one attempt decision', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t, { config: nullApproval });
  const child = runStartChild(world), buyer = await child.buyer();
  await requestContext(buyer, HELD_JOB);
  const ask = await child.recorded('manualAsk');
  await answer(world, 'approve', ask.approvalHash);
  const [decision] = await eventually(() => manualLines(world).length > 0 && manualLines(world), 'the manual decision');
  const holds = policyLines(world).filter((line) => line.policyReason === 'seller-record-missing');
  assert.equal(holds.length, 1, 'one hold line');
  const [hold] = holds;
  assertManualLine(decision, { attemptId: hold.attemptId });
  assert.deepEqual([decision.approvalHash, decision.requestBytes, decision.decision], [hold.approvalHash, hold.requestBytes, 'approved'], 'the decision is for the held bytes');
  assert.equal(manualLines(world).length, 1, 'one manual decision');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('a switched-off public write has no line and a non-waivable policy refusal has no ask', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // Each seller write here debits 3 DEM; seller.json sets the policy's per-write ceiling one OS below that.
  const world = await startChildWorld(t, { config: (config) => ({ ...config, sellerApproval: { mode: 'policy', maxWriteTotalOs: '2999999999' } }) });
  const ledgerBefore = existsSync(ledgerPath(world)) ? readFileSync(ledgerPath(world), 'utf8') : null;
  // The bin with no guard loader: refused before the ledger, the approval files or the key.
  const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !option.includes('kit-guard-fixture.mjs')).join(' ');
  const off = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(world.kit, 'bin', 'dacs-seller.mjs'), 'start', '--data-dir', world.dataDirectory],
    { cwd: world.kit, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: nodeOptions } });
  assert.deepEqual({ status: off.status, stderr: off.stderr }, { status: 1, stderr: '{"code":"kit_operation_guard_off"}\n' });
  assert.equal(existsSync(ledgerPath(world)) ? readFileSync(ledgerPath(world), 'utf8') : null, ledgerBefore, 'no ledger line');
  assert.equal(existsSync(approvalPaths(world.dataDirectory).root), false, 'no approval file');

  // With the guard on, the Vet write over the ceiling is refused by the policy with no ask.
  const child = runStartChild(world), buyer = await child.buyer();
  assert.notEqual((await (await requestContext(buyer, HELD_JOB)).context).status, 200, 'the context request is refused');
  const refusals = policyLines(world);
  assert.equal(refusals.length, 1, 'one rejected policy line');
  assert.deepEqual([refusals[0].decision, refusals[0].attemptId, JSON.parse(refusals[0].requestBytes).content.artifactKind], ['rejected', undefined, 'CompositeVerificationRecord'],
    'refused outright, with no held attempt');
  assert.deepEqual([child.recordsOf('manualAsk').length, manualLines(world).length, signLines(world).length, signingRequests(world).length], [0, 0, 0, 0],
    'no ask, no manual decision and nothing signed');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});
