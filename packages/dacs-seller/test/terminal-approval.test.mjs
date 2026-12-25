// The seller's terminal approval prompt. The public rows run `dacs-seller start` as the shipped bin on a real pseudo-terminal
// (cli-start-child.mjs with `terminal: true`) and type the operator's lines; the direct rows run a manual approver with no callback
// on its own pseudo-terminal (direct-terminal-approval-child.mjs). The in-process rows drive askTerminalApproval's queue, deadline
// and input endings over PassThrough streams with a clock and a poll timer the test steps; they cover branches, not the prompt the
// operator sees. The world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported, as cli-start-factory.test.mjs does.
installFactoryStandIns();

const { runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { promptedHashes, shownRequests, spawnOnTerminal } = await import('./helpers/terminal-approval-child.mjs');
const { watched } = await import('./helpers/approval-channel-world.mjs');
const { requestFor, T0 } = await import('./helpers/d5-policy-fixtures.mjs');
const { evidenceInput, sellerWalletWorld } = await import('./helpers/seller-node-wallet-world.mjs');
const { HEIGHT_NOTICE, requestsWithoutNotice } = await import('./helpers/manual-seller-approvers.mjs');
const { main } = await import('../src/cli/main.mjs');
const { APPROVAL_ASK_MAX_LIFETIME_MS, APPROVAL_POLL_INTERVAL_MS, approvalPaths } = await import('../src/cli/approval-files.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { runAheadOperation, runCreateOperation } = await import('../src/devnet-demo/create-operation.mjs');
const { createExactOperatorApproval } = await import('../src/devnet-demo/operator-approval.mjs');
const { askTerminalApproval } = await import('../src/devnet-demo/terminal-approval-prompt.mjs');

const CHILD_TIMEOUT_MS = 180_000;
const MAX_TOTAL_OS = '10000000000';
const HELD_JOB = '01J8N4YV7YVYQ4DB7M8T000001', OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T000002';
const DECISION_FORMAT = 'dacs-node2-operator-approval-evidence/v1', SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const MANUAL_KEYS = ['address', 'approvalHash', 'decision', 'format', 'method', 'recordedAt', 'requestBytes', 'totalOs'];
const DIRECT_CHILD = fileURLToPath(new URL('./helpers/direct-terminal-approval-child.mjs', import.meta.url));
const PACKAGE_DIRECTORY = fileURLToPath(new URL('..', import.meta.url));
const manualApproval = (config) => ({ ...config, sellerApproval: { mode: 'manual' } });
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const ENTER = '\r';

const linesOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const ledgerOf = (world) => linesOf(join(world.dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
const manualLines = (lines) => lines.filter((line) => line.format === DECISION_FORMAT && line.approvalMode === undefined);
const signLines = (lines) => lines.filter((line) => line.format === SIGN_FORMAT);
// The transactions the child broadcast to the fixture node: a write is sent only once signed.
const sentWrites = (world) => world.node.broadcasts;

// Waits for a child's effect: checks every few milliseconds, and fails the test after WAIT_BOUND_MS.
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

// A new private directory, removed after the test.
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-terminal-approval-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// `dacs-seller start` on a pseudo-terminal over a new start world whose seller.json `config` changes, listening. Resolves
// `{ world, child, buyer, prompts(count) }`; `prompts(count)` resolves the first `count` hashes the terminal prompted for.
async function terminalStart(t, { config = manualApproval, failures = [] } = {}) {
  const world = await startChildWorld(t, { config });
  const child = runStartChild(world, { terminal: true, failures }), buyer = await child.buyer();
  const terminal = await child.recorded('terminal');
  assert.deepEqual([terminal.stdin, terminal.stderr], [true, true], 'the start runs with stdin and stderr on a real terminal');
  const prompts = (count) => eventually(() => promptedHashes(child.stdout.text).length >= count && promptedHashes(child.stdout.text).slice(0, count), `${count} prompts`);
  return { world, child, buyer, prompts };
}

// Sends `jobId`'s challenge and context request, whose seller Vet write then waits for its approval. Resolves `{ context }`.
async function requestContext(buyer, jobId) {
  const issued = await buyer.challenge(jobId);
  assert.equal(issued.status, 200, issued.text);
  const context = buyer.context(jobId, issued.body.sessionNonce);
  context.catch(() => {});
  return { context };
}

// The manual answers the child recorded, by approval hash.
const answersOf = (child) => Object.fromEntries(child.recordsOf('manualAnswer').map(({ approvalHash, answer, code, detail }) => [approvalHash, answer ?? { code, detail }]));

async function stopped(child) {
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
}

// An in-process terminal over PassThrough streams: `{ input, output, shown(), prompts(), type(line) }`.
function pipeTerminal() {
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  output.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
  return { input, output, shown: () => text, prompts: () => promptedHashes(text), type: (line) => input.write(`${line}\n`) };
}
// A clock the test sets and a poll timer the test steps; `cancelled` counts the cancelled polls.
const testClock = () => { const clock = { wallMs: T0, monoMs: 1_000, wall: () => clock.wallMs, monotonic: () => clock.monoMs }; return clock; };
const testTimer = () => { const timer = { polls: [], cancelled: 0, every(ms, run) { timer.polls.push(run); return () => { timer.cancelled += 1; }; }, step() { for (const run of [...timer.polls]) run(); } }; return timer; };
// Waits a bounded number of event-loop turns, with no timer, until `check()` answers truthy.
async function turns(check, what) {
  for (let turn = 0; turn < 10_000; turn += 1) {
    if (check()) return;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`TEST ${what} was not reached`);
}
const OPEN_OPERATION = Object.freeze({ isOpen: () => true, askWindowMs: () => Infinity, endAsk() {} });
// An operation view whose `isOpen()` answers `state.open`.
const switchedOperation = (state) => Object.freeze({ isOpen: () => state.open, askWindowMs: () => Infinity, endAsk() {} });

test('manual public start displays the exact request and one APPROVE hash authorizes only that write', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t);
  await requestContext(buyer, HELD_JOB);
  const [hash] = await prompts(1);
  const [shown] = shownRequests(child.stdout.text);
  assert.equal(shown.approvalHash, hash, 'the displayed request is the one prompted for');
  assert.equal(sha256(JSON.stringify(shown.request)), hash, 'its hash is the SHA-256 of the exact displayed bytes');
  child.type(`APPROVE ${hash}${ENTER}`);
  const [line] = await eventually(() => manualLines(ledgerOf(world)).length > 0 && manualLines(ledgerOf(world)), 'the manual decision');
  assert.deepEqual(Object.keys(line).sort(), MANUAL_KEYS, 'the closed manual line, with no attempt or waiver');
  assert.deepEqual([line.decision, line.approvalHash, line.requestBytes], ['approved', hash, JSON.stringify(shown.request)], 'it approves exactly the displayed bytes');
  assert.ok(Number.isSafeInteger(line.recordedAt));
  // The job's next write is asked for its own bytes; the one answer sent only the write it approved.
  const [, next] = await prompts(2);
  assert.notEqual(next, hash, 'a later write is asked for its own hash');
  assert.equal(sentWrites(world).length, 1, 'one write signed and sent');
  assert.equal(manualLines(ledgerOf(world)).filter((entry) => entry.approvalHash === hash).length, 1, 'one line for that write');
  await stopped(child);
});

test('closing the public seller during a terminal ask leaves it undecided and ignores a late exact answer', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t);
  await requestContext(buyer, HELD_JOB);
  const [hash] = await prompts(1);
  await requestContext(buyer, OTHER_JOB);
  const queued = await child.recorded('manualAsk', 2);
  // Ctrl-C on the terminal: the prompt passes SIGINT to the start, which drains.
  child.type('\x03');
  await eventually(() => child.recordsOf('manualAnswer').length === 2, 'both asks ended');
  child.type(`APPROVE ${hash}${ENTER}`);
  assert.deepEqual(await child.exited, { code: 0, signal: null }, 'the start drained and exited');
  assert.deepEqual(answersOf(child), { [hash]: { code: 'operator_closing', detail: 'stopped' }, [queued.approvalHash]: { code: 'operator_closing', detail: 'stopped' } },
    'the shown ask and the later one end undecided');
  assert.deepEqual(promptedHashes(child.stdout.text), [hash], 'the later request was never prompted');
  const lines = ledgerOf(world);
  assert.deepEqual([manualLines(lines).length, signLines(lines).length, sentWrites(world).length], [0, 0, 0], 'no decision, no sign line and nothing signed');
});

test('two concurrent terminal asks consume separate answers in request order', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t);
  // A whole line typed before any ask is displayed decides nothing.
  child.type(`APPROVE ${'f'.repeat(64)}${ENTER}`);
  await requestContext(buyer, HELD_JOB);
  const [first] = await prompts(1);
  await requestContext(buyer, OTHER_JOB);
  const { approvalHash: second } = await child.recorded('manualAsk', 2);
  assert.equal(answersOf(child)[first], undefined, 'the line typed ahead did not answer the first ask');
  // The second ask's exact line, typed while the first is shown, declines only the first.
  child.type(`APPROVE ${second}${ENTER}`);
  assert.deepEqual(await prompts(2), [first, second], 'the second is shown only after the first ended');
  assert.equal(answersOf(child)[second], undefined, 'and is still open');
  child.type(`APPROVE ${second}${ENTER}`);
  await eventually(() => manualLines(ledgerOf(world)).length === 2, 'both decisions');
  assert.deepEqual(Object.fromEntries(manualLines(ledgerOf(world)).map((line) => [line.approvalHash, line.decision])), { [first]: 'rejected', [second]: 'approved' });
  await stopped(child);

  // Two whole lines delivered together, while the first ask is displayed: the first line answers the first ask and the second
  // arrives before the next ask is displayed, so it decides nothing, also when both asks have one hash.
  for (const sameHash of [false, true]) {
    const terminal = pipeTerminal(), clock = testClock(), timer = testTimer(), a = 'a'.repeat(64), b = sameHash ? a : 'b'.repeat(64);
    const ask = (approvalHash) => watched(askTerminalApproval({ approvalHash, request: { TEST: approvalHash }, operation: OPEN_OPERATION, input: terminal.input, output: terminal.output, clock, timer }));
    const bundledFirst = ask(a), bundledSecond = ask(b);
    const shownCount = () => terminal.shown().split('Type APPROVE').length - 1;
    await turns(() => shownCount() === 1, 'the first ask shown');
    terminal.input.write(`APPROVE ${a}\nAPPROVE ${b}\n`);
    await turns(() => bundledFirst.settled, 'the first answered');
    assert.equal(bundledFirst.value, true, `same hash: ${sameHash}`);
    await turns(() => shownCount() === 2, 'the second ask shown');
    assert.equal(bundledSecond.settled, false, `the bundled second line decided nothing, same hash: ${sameHash}`);
    terminal.type(`APPROVE ${b}`);
    await turns(() => bundledSecond.settled, 'the second answered');
    assert.equal(bundledSecond.value, true, 'a line read after the second ask was shown decides it');
  }
});

test('a stop before a queued terminal ask leaves no prompt, decision, or signature', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t);
  await requestContext(buyer, HELD_JOB);
  const [shown] = await prompts(1);
  await requestContext(buyer, OTHER_JOB);
  const { approvalHash: queued } = await child.recorded('manualAsk', 2);
  await stopped(child);
  assert.deepEqual(answersOf(child)[queued], { code: 'operator_closing', detail: 'stopped' }, 'the queued ask ended undecided');
  assert.deepEqual(promptedHashes(child.stdout.text), [shown], 'it was never displayed');
  const lines = ledgerOf(world);
  assert.deepEqual([manualLines(lines).length, signLines(lines).length, sentWrites(world).length], [0, 0, 0]);
});

test('an exact answer without a durable ledger line grants no seller signature', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t, { failures: ['ledgerAppendAfterAnswer'] });
  const { context } = await requestContext(buyer, HELD_JOB);
  const [hash] = await prompts(1);
  child.type(`APPROVE ${hash}${ENTER}`);
  assert.notEqual((await context).status, 200, 'the write is refused');
  assert.equal(answersOf(child)[hash], true, 'the operator approved it');
  assert.deepEqual([manualLines(ledgerOf(world)).length, sentWrites(world).length], [0, 0], 'with no durable line nothing is signed');
  await stopped(child);
});

test('nonmatching terminal text declines one manual write and records its exact rejection', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const { world, child, buyer, prompts } = await terminalStart(t);
  const { context } = await requestContext(buyer, HELD_JOB);
  const [hash] = await prompts(1);
  const [shown] = shownRequests(child.stdout.text);
  child.type(`APPROVE ${hash.toUpperCase()}${ENTER}`);
  assert.notEqual((await context).status, 200, 'the declined write is refused');
  const lines = manualLines(ledgerOf(world));
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), MANUAL_KEYS);
  assert.deepEqual([lines[0].decision, lines[0].approvalHash, lines[0].requestBytes], ['rejected', hash, JSON.stringify(shown.request)], 'its exact rejection');
  assert.equal(sentWrites(world).length, 0, 'nothing signed');
  await stopped(child);
});

test('cancelling a held public terminal operation leaves its answer undecided and signs nothing', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // The default seller policy holds the pre-payment Vet write for the operator.
  const { world, child, buyer, prompts } = await terminalStart(t, { config: (config) => ({ ...config, sellerApproval: null }) });
  assert.equal(existsSync(approvalPaths(world.dataDirectory).aborts), true, 'an interactive start opened the abort directory');
  await requestContext(buyer, HELD_JOB);
  const [hash] = await prompts(1);
  const stdout = { write() {} }, stderr = { write() {} };
  assert.equal(await main(['approvals', 'abort', HELD_JOB, '--data-dir', world.dataDirectory], { stdout, stderr }), 0);
  await eventually(() => answersOf(child)[hash] !== undefined, 'the ask ended');
  assert.deepEqual(answersOf(child)[hash], { code: 'operator_closing', detail: 'operation_closed' }, 'the compensated operation closed its ask undecided');
  child.type(`APPROVE ${hash}${ENTER}`);
  await delay(APPROVAL_POLL_INTERVAL_MS);
  const lines = ledgerOf(world);
  assert.deepEqual([manualLines(lines).length, signLines(lines).length, sentWrites(world).length], [0, 0, 0], 'the late exact answer has no authority');
  await stopped(child);

  // In process, the two checks a closed operation meets: an already closed one is never displayed, and one that closes between
  // display and the next poll takes no answer.
  const terminal = pipeTerminal(), state = { open: false };
  const asked = () => askTerminalApproval({ approvalHash: hash, request: { TEST: 'held bytes' }, operation: switchedOperation(state), input: terminal.input, output: terminal.output,
    clock: testClock(), timer: testTimer() });
  await assert.rejects(asked(), (error) => error.code === 'operator_closing' && error.detail === 'operation_closed', 'a closed operation is refused');
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(terminal.prompts(), [], 'before it is displayed');
  state.open = true;
  const shown = watched(asked());
  await turns(() => terminal.prompts().length === 1, 'the open ask shown');
  state.open = false;
  terminal.type(`APPROVE ${hash}`);
  await turns(() => shown.settled, 'the answer taken');
  assert.deepEqual([shown.error?.code, shown.error?.detail], ['operator_closing', 'operation_closed'], 'the exact line meets the closed operation and decides nothing');
});

// Runs direct-terminal-approval-child.mjs on a pseudo-terminal for `scene`, over a new ledger. Returns `{ evidencePath, output(),
// type(text), exited, results() }`; `results()` lists the child's RESULT lines.
function directChild(t, scene, requests = []) {
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  const child = spawnOnTerminal(process.execPath, [DIRECT_CHILD], { cwd: PACKAGE_DIRECTORY, env: { ...process.env, DACS_SELLER_TEST_DIRECT_TERMINAL: JSON.stringify({ evidencePath, scene, requests }) } });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { text += chunk.replaceAll('\r', ''); });
  const exited = new Promise((resolve) => { child.once('exit', (code) => resolve(code)); });
  t.after(() => { child.kill('SIGKILL'); return exited; });
  // A result can follow an unanswered prompt on its line.
  const results = () => [...text.matchAll(/RESULT (\{.*\})$/gm)].map(([, json]) => JSON.parse(json));
  return { evidencePath, output: () => text, type: (typed) => child.stdin.write(typed), exited, results, pid: () => Number(text.match(/^PID (\d+)$/m)?.[1]) };
}

test('a direct manual approver without a callback uses the real terminal for exact approval and a different hash refuses', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const direct = directChild(t, 'two-requests');
  const [first] = await eventually(() => promptedHashes(direct.output()).length === 1 && promptedHashes(direct.output()), 'request A prompted');
  assert.equal(first, sha256(JSON.stringify(requestFor())), 'request A is prompted for its exact bytes');
  direct.type(`APPROVE ${first}${ENTER}`);
  const [, second] = await eventually(() => promptedHashes(direct.output()).length === 2 && promptedHashes(direct.output()), 'request B prompted');
  direct.type(`APPROVE ${first}${ENTER}`);
  assert.equal(await direct.exited, 0);
  assert.deepEqual(direct.results(), [{ answer: true }, { answer: false }], 'A is approved and A\'s line does not approve B');
  assert.deepEqual(linesOf(direct.evidencePath).map(({ approvalHash, decision, requestBytes }) => [approvalHash, decision, sha256(requestBytes)]),
    [[first, 'approved', first], [second, 'rejected', second]]);
});

test('the person sees the exact request, its hash and the line about the block height', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // The request the wallet's own adapter makes, then two writes whose approval says nothing about a height.
  const world = await sellerWalletWorld(t), { approval } = await world.wallet.paymentEvidenceAdapter.approveAhead(evidenceInput(world));
  const requests = [JSON.parse(approval.requestText), ...requestsWithoutNotice(requestFor)], hashes = requests.map((request) => sha256(JSON.stringify(request)));
  assert.deepEqual([requests[0].content.kind, hashes[0]], ['payment-evidence-storage-create', approval.approvalHash]);
  const direct = directChild(t, 'seller-approvers', requests);
  for (const [index, hash] of hashes.entries()) {
    const prompted = await eventually(() => promptedHashes(direct.output()).length === index + 1 && promptedHashes(direct.output()), `request ${index} prompted`);
    assert.equal(prompted[index], hash, 'prompted for the hash of its exact bytes');
    direct.type(`APPROVE ${hash}${ENTER}`);
  }
  assert.equal(await direct.exited, 0);
  assert.deepEqual(direct.results(), requests.map(() => ({ answer: true })));
  assert.deepEqual(shownRequests(direct.output()), requests.map((request, index) => ({ approvalHash: hashes[index], request })), 'the exact requests, each with its hash');
  const [beforeEvidence, ...others] = direct.output().split('{"approvalHash":');
  assert.ok(beforeEvidence.endsWith(`${HEIGHT_NOTICE}\n`), 'the line stands right above the evidence');
  assert.equal(others.join('').includes(HEIGHT_NOTICE), false, 'and with no other write');
  const lines = linesOf(direct.evidencePath);
  assert.deepEqual(lines.map(({ approvalHash, decision, requestBytes }) => [approvalHash, decision, sha256(requestBytes)]), hashes.map((hash) => [hash, 'approved', hash]), 'the approved bytes do not hold the line');
});

test('stopping a direct Listing prompt returns false without a ledger line', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const direct = directChild(t, 'listing-stop');
  const [hash] = await eventually(() => promptedHashes(direct.output()).length === 1 && promptedHashes(direct.output()), 'the Listing prompted');
  process.kill(direct.pid(), 'SIGTERM');
  await eventually(() => direct.results().length === 1, 'the Listing answer');
  direct.type(`APPROVE ${hash}${ENTER}`);
  assert.equal(await direct.exited, 0);
  assert.deepEqual(direct.results(), [{ answer: false }], 'the stopped Listing ask answers false');
  assert.deepEqual(linesOf(direct.evidencePath), [], 'with no ledger line');
});

test('typing to a terminal child that has already exited is dropped and fails nothing', { timeout: CHILD_TIMEOUT_MS }, async () => {
  const child = spawnOnTerminal(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: PACKAGE_DIRECTORY, env: process.env });
  child.stdout.resume();
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.kill('SIGKILL');
  // Between the child's death and the parent noticing it, a write meets a closed pipe. An unhandled stdin error surfaces as an
  // uncaught exception, which fails this test.
  for (let turn = 0; turn < 10_000 && !exited; turn += 1) {
    child.stdin.write('APPROVE late\n');
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  await delay(200);
});

test('two terminal asks with one approval hash each need their own displayed answer', async () => {
  const terminal = pipeTerminal(), approvalHash = 'a'.repeat(64), clock = testClock(), timer = testTimer();
  const ask = () => watched(askTerminalApproval({ approvalHash, request: { TEST: 'the same bytes' }, operation: OPEN_OPERATION, input: terminal.input, output: terminal.output, clock, timer }));
  const first = ask(), second = ask();
  await turns(() => terminal.prompts().length === 1, 'the first ask shown');
  assert.equal(terminal.shown().split('Type APPROVE').length - 1, 1, 'one ask is displayed at a time');
  terminal.type(`APPROVE ${approvalHash}`);
  await turns(() => first.settled, 'the first answered');
  assert.equal(first.value, true);
  await turns(() => terminal.shown().split('Type APPROVE').length - 1 === 2, 'the second shown');
  assert.equal(second.settled, false, 'one line answered one ask, never both');
  terminal.type('TEST no');
  await turns(() => second.settled, 'the second answered');
  assert.equal(second.value, false, 'the second takes only its own line');
});

// A manual approver on the PassThrough `terminal`, its asks through askTerminalApproval with `clock` and `timer`, over a new ledger.
function terminalApprover(t, terminal, clock, timer) {
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  const manual = createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0,
    authorize: (record) => askTerminalApproval({ ...record, input: terminal.input, output: terminal.output, clock, timer }) });
  t.after(() => manual.stop());
  return { manual, evidencePath };
}
const inPass = (windowMs, work) => runCreateOperation({ operationId: 'TEST-operation', operationClass: 'job-create', currentAuthorization: () => true, approvalRef: null,
  askWindowMs: () => windowMs }, work);
const aheadOfPass = (work) => runAheadOperation({ operationId: 'TEST-operation', operationClass: 'job-create', currentAuthorization: () => true }, work);

test('a terminal ask that outlives its pass window ends undecided and a late exact answer signs nothing', async (t) => {
  const PASS_WINDOW_MS = 5_000;
  for (const tickFirst of [true, false]) {
    const terminal = pipeTerminal(), clock = testClock(), timer = testTimer(), { manual, evidencePath } = terminalApprover(t, terminal, clock, timer);
    const request = requestFor(), hash = sha256(JSON.stringify(request));
    const decided = watched(inPass(PASS_WINDOW_MS, () => manual(request)));
    await turns(() => terminal.prompts().length === 1, 'the ask shown');
    // The deadline: one poll before the end of the pass window.
    clock.monoMs += PASS_WINDOW_MS - APPROVAL_POLL_INTERVAL_MS;
    if (tickFirst) timer.step();
    terminal.type(`APPROVE ${hash}`);
    await turns(() => decided.settled, 'the ask ended');
    assert.deepEqual([decided.error?.code, decided.error?.detail], ['operator_closing', 'approval_ask_expired'], `tick first: ${tickFirst}`);
    assert.deepEqual(linesOf(evidencePath), [], 'no decision line, so no sign authority');
    // The next ask is shown and still waits for its own line: the late one answered nothing else.
    const next = requestFor({ nonce: 2 }), nextDecided = watched(inPass(PASS_WINDOW_MS, () => manual(next)));
    await turns(() => terminal.prompts().length === 2, 'the next ask shown');
    assert.equal(nextDecided.settled, false);
    terminal.type(`APPROVE ${sha256(JSON.stringify(next))}`);
    await turns(() => nextDecided.settled, 'the next answered');
    assert.equal(nextDecided.value, true);
    assert.deepEqual(linesOf(evidencePath).map(({ decision }) => decision), ['approved']);
  }
});

test('a terminal ask made ahead of its pass ends undecided after ten minutes', async (t) => {
  const terminal = pipeTerminal(), clock = testClock(), timer = testTimer(), { manual, evidencePath } = terminalApprover(t, terminal, clock, timer);
  const decided = watched(aheadOfPass(() => manual(requestFor())));
  await turns(() => terminal.prompts().length === 1, 'the ask shown');
  clock.monoMs += APPROVAL_ASK_MAX_LIFETIME_MS - 1;
  timer.step();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(decided.settled, false, 'open until its ten minutes are up');
  clock.monoMs += 1;
  timer.step();
  await turns(() => decided.settled, 'the ask ended');
  assert.deepEqual([decided.error?.code, decided.error?.detail], ['operator_closing', 'approval_ask_expired']);
  assert.equal(timer.cancelled, 1, 'its poll was cancelled');
  assert.deepEqual(linesOf(evidencePath), []);
});

for (const [ending, endInput] of [['EOF', (input) => input.end()], ['input error', (input) => input.destroy(new Error('TEST the terminal failed'))], ['input close', (input) => input.destroy()]]) {
  const title = { EOF: 'terminal EOF leaves the ask undecided and closes its source', 'input error': 'terminal input error leaves the ask undecided and closes its source',
    'input close': 'terminal input close leaves the ask undecided and closes its source' }[ending];
  test(title, async (t) => {
    const terminal = pipeTerminal(), { manual, evidencePath } = terminalApprover(t, terminal, testClock(), testTimer());
    const decided = watched(manual(requestFor()));
    await turns(() => terminal.prompts().length === 1, 'the ask shown');
    endInput(terminal.input);
    await turns(() => decided.settled, 'the ask ended');
    assert.deepEqual([decided.error?.code, decided.error?.detail], ['operator_closing', 'stopped'], 'undecided, not declined');
    assert.equal(terminal.shown().split('"approval_terminal_closed"').length - 1, 1, 'one diagnostic');
    await assert.rejects(manual(requestFor({ nonce: 2 })), (error) => error.code === 'operator_closing', 'a later ask is refused');
    assert.equal(terminal.prompts().length, 1, 'before it is displayed');
    assert.deepEqual(linesOf(evidencePath), [], 'no decision line, so no sign authority');
  });
}
