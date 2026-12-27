// `dacs-seller approvals` against a running host: `start`'s real capability factory over the fixture node in this process
// (cli-start-purchase-world.mjs), or `start` as the shipped bin in a child (cli-start-child.mjs), with the command run through
// `main` in this process. Signatures are counted at the wallet, or at the fixture node for a child. The world's scripted node and
// wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported, as cli-start-factory.test.mjs does.
installFactoryStandIns();

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { approveAsk, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { channelWorld, jobOperation, privateDirectory, until, watched } = await import('./helpers/approval-channel-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { JOBS, requestFor } = await import('./helpers/d5-policy-fixtures.mjs');
const { main } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { abortRecord, approvalPaths, askSummary, parseAbort } = await import('../src/cli/approval-files.mjs');
const { REPORT_LEDGER_MAX_BYTES } = await import('../src/cli/report-limits.mjs');
const { publishFileExclusive } = await import('../src/devnet-demo/durable-file.mjs');
const { isPrivateDirectory } = await import('../src/private-directory.mjs');

// The prototype every fs/promises file handle shares, taken from a handle on this file.
const FileHandlePrototype = await open(new URL(import.meta.url)).then(async (handle) => { await handle.close(); return Object.getPrototypeOf(handle); });

const sink = () => ({ text: '', write(chunk) { this.text += chunk; } });
/** Runs `dacs-seller approvals <operands> --data-dir <dataDirectory>` through main: resolves `{ status, stdout, stderr }`. */
async function approvals(dataDirectory, ...operands) {
  const stdout = sink(), stderr = sink();
  const status = await main(['approvals', ...operands, '--data-dir', dataDirectory], { stdout, stderr });
  return { status, stdout: stdout.text, stderr: stderr.text };
}
const refused = (ran) => [ran.status, JSON.parse(ran.stderr || 'null')];
async function listed(dataDirectory) {
  const ran = await approvals(dataDirectory, 'list');
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
}
async function requested(dataDirectory, jobId) {
  const ran = await approvals(dataDirectory, 'abort', jobId);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { jobId, requested: true });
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

const addressOf = (tx) => tx?.content?.data?.[1]?.metadata?.logicalAddress;
const broadcastsAt = (world, logicalAddress) => world.node.broadcasts.filter((tx) => addressOf(tx) === logicalAddress);
const pendingIds = (dataDirectory) => {
  const { pending } = approvalPaths(dataDirectory);
  return existsSync(pending) ? readdirSync(pending).filter((name) => name.endsWith('.json')) : [];
};

test('approvals approve <hash> publishes one decision for the one open ask, the running host consumes it, and the write is signed once', async (t) => {
  const world = await purchaseWorld(t);
  // The world's operator answers every ask but the commitment's, which is left to the command.
  let shown;
  const commitmentShown = new Promise((resolve) => { shown = resolve; });
  world.manual.answer = (ask) => (ask.artifactKind === 'FinalityCommitmentRecord' ? (shown(ask), new Promise(() => {})) : true);
  const started = await world.start(), job = await started.buyer.agree(started.buyer.newJobId());
  const signatures = world.signatures.length, committing = started.buyer.commit(job.jobId);
  const ask = await commitmentShown;
  assert.equal(world.signatures.length, signatures, 'nothing is signed while the ask is open');
  const ran = await approvals(world.dataDirectory, 'approve', ask.approvalHash);
  assert.equal(ran.status, 0, ran.stderr);
  const record = JSON.parse(ran.stdout);
  assert.deepEqual([record.approvalId, record.approvalHash, record.decision], [ask.approvalId, ask.approvalHash, 'approve'], 'one decision for that ask');
  assert.equal((await committing).body.status, 'committed', 'the running host consumed it');
  assert.equal(world.signatures.length - signatures, 1, 'the write is signed once');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 1);
  await eventually(() => !pendingIds(world.dataDirectory).includes(`${ask.approvalId}.json`), 'the pending summary removed');
});

// The ledger of `purchase`'s data directory copied `count` times, each copy with fresh attempt and reservation ids.
function copiedLedger(text, count) {
  const ids = new Set(text.split('\n').filter(Boolean).flatMap((line) => {
    const row = JSON.parse(line);
    return [row.attemptId, row.reservationId].filter((id) => typeof id === 'string');
  }));
  return Array.from({ length: count }, () => [...ids].reduce((copy, id) => copy.replaceAll(id, randomUUID()), text)).join('');
}

test('a ledger with its decisive hold at the tail is read whole within REPORT_LEDGER_MAX_BYTES, one above the bound is reported incomplete and never healthy, and 390 fixture purchases fit the bound', async (t) => {
  // A declined attempt, then the hold that is still open at the tail; the ledger's first read returns only the lines before it.
  const dataDirectory = privateDirectory(t);
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  const world = await channelWorld(t, { dataDirectory });
  const ask = async () => {
    const known = world.pendingIds(), answer = watched(jobOperation(world.channel.endSignal).run(() => world.composed('policy')(requestFor({ artifactKind: 'FinalityCommitmentRecord' }))));
    const approvalId = await world.nextAsk(known);
    return { answer, approvalId, summary: world.summary(approvalId) };
  };
  const declined = await ask();
  await world.decide(declined.approvalId, declined.summary.approvalHash, 'decline');
  await world.tick();
  await until(() => declined.answer.settled, 'the decline');
  const tail = await ask(), ledgerPath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), ledger = readFileSync(ledgerPath);
  const prefix = ledger.subarray(0, ledger.length - 1).lastIndexOf('\n') + 1;
  const read = FileHandlePrototype.read;
  let shortened = false;
  const mocked = t.mock.method(FileHandlePrototype, 'read', async function shortFirstRead(buffer, offset, length, position) {
    const result = await read.call(this, buffer, offset, length, position);
    if (shortened || position !== 0 || result.bytesRead !== ledger.length || !buffer.subarray(offset, offset + ledger.length).equals(ledger)) return result;
    shortened = true;
    return { ...result, bytesRead: prefix };
  });
  const whole = await listed(dataDirectory);
  mocked.mock.restore();
  assert.ok(shortened, 'the first read of the ledger was short');
  assert.equal(whole.held.state, 'ok');
  assert.deepEqual(whole.held.entries.map((entry) => [entry.attemptId, entry.approvalHash, entry.jobId, entry.artifactKind]),
    [[tail.summary.attemptId, tail.summary.approvalHash, JOBS[0], 'FinalityCommitmentRecord']], 'the tail hold is listed');

  // A ledger a byte over the bound is not read.
  const oversized = privateDirectory(t);
  await runInit({ dataDirectory: oversized, identity: identityDouble(), stdout: sink() });
  writeFileSync(join(oversized, SELLER_APPROVAL_LEDGER_FILE), '');
  truncateSync(join(oversized, SELLER_APPROVAL_LEDGER_FILE), REPORT_LEDGER_MAX_BYTES + 1);
  const over = await listed(oversized);
  assert.deepEqual([over.complete, over.held], [false, { state: 'incomplete', cause: 'report_limit_exceeded' }]);

  // One fixture purchase (agreed, committed and paid) through the host, its ledger then copied to 390 purchases.
  const purchase = await purchaseWorld(t), started = await purchase.start(), job = await started.buyer.agree(started.buyer.newJobId());
  assert.equal((await started.buyer.commit(job.jobId)).body.status, 'committed');
  assert.equal((await started.buyer.pay(job.jobId)).status, 200);
  await started.close();
  const purchasePath = join(purchase.dataDirectory, SELLER_APPROVAL_LEDGER_FILE), copies = copiedLedger(readFileSync(purchasePath, 'utf8'), 390);
  writeFileSync(purchasePath, copies);
  assert.ok(Buffer.byteLength(copies) <= REPORT_LEDGER_MAX_BYTES, `390 purchases are ${Buffer.byteLength(copies)} bytes`);
  const fits = await listed(purchase.dataDirectory);
  assert.deepEqual([fits.complete, fits.held], [true, { state: 'ok', entries: [] }], 'all 390 are read and none is held');
});

// A job left mid-admission, and a job the host never admitted, whose name sorts first.
const HELD_JOB = '01J8N4YV7YVYQ4DB7M8T000001', UNKNOWN_JOB = '01J8N4YV7YVYQ4DB7M8T000000';
// A child row's bound: its starts, requests and stops take seconds each.
const CHILD_TIMEOUT_MS = 180_000;
const abortFile = (dataDirectory, name) => join(approvalPaths(dataDirectory).aborts, name);
// The fixture node's signing and broadcast requests.
const signingRequests = (world) => world.https.requests.filter(({ message }) => ['confirmTx', 'broadcastTx'].includes(message));
// A started child whose HELD_JOB context request waits on the operator's answer to its seller Vet write. Resolves the child, its
// buyer, the challenge and the pending context answer. `options` are runStartChild's.
async function heldContext(world, options) {
  const child = runStartChild(world, options), buyer = await child.buyer(), issued = await buyer.challenge(HELD_JOB);
  assert.equal(issued.status, 200, issued.text);
  const context = buyer.context(HELD_JOB, issued.body.sessionNonce);
  await child.recorded('manualAsk');
  return { child, buyer, issued, context };
}

test('approvals abort <jobId> makes the host compensate that admission through the idempotent entry, and its challenge and continuation then refuse', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t), { child, buyer, context } = await heldContext(world);
  await requested(world.dataDirectory, UNKNOWN_JOB);
  await requested(world.dataDirectory, HELD_JOB);
  // The held write was never approved, so the job's own records prove that nothing was signed and its row ends with the abort.
  const held = { event: 'operatorAbort', jobId: HELD_JOB, code: 'aborted' };
  assert.deepEqual(await child.recorded('operatorAbort', 2), held, 'the admission is ended');
  assert.deepEqual(child.recordsOf('operatorAbort'), [{ event: 'operatorAbort', jobId: UNKNOWN_JOB, code: 'unknown_job' }, held],
    'the running host delivered both through its entry');
  assert.notEqual((await context).status, 200, 'the waiting context request is refused');
  const challenge = await buyer.challenge(HELD_JOB);
  const continuation = challenge.status === 200 ? (await buyer.context(HELD_JOB, challenge.body.sessionNonce)).status : challenge.status;
  assert.notEqual(continuation, 200, 'the compensated job serves no challenge or continuation');
  for (const jobId of [UNKNOWN_JOB, HELD_JOB]) await eventually(() => !existsSync(abortFile(world.dataDirectory, `${jobId}.json`)), `the final request for ${jobId} removed`);
  assert.deepEqual(signingRequests(world), [], 'nothing is signed or sent');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('a running host delivers the abort request of a job that stays compensating again on a later pass and keeps its file, beside a final request whose file it removes', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // The operator approved the held write and its host was killed after it asked the key and before the key answered. With that line in
  // the ledger the next host cannot prove that nothing was signed, so the row stays open.
  const world = await startChildWorld(t), { child: killed, context } = await heldContext(world, { haltAt: 'key-asked' });
  context.catch(() => {});
  await approveAsk(world, await killed.recorded('manualAsk'));
  await killed.recorded('halted');
  killed.signal('SIGKILL');
  assert.deepEqual(await killed.exited, { code: null, signal: 'SIGKILL' });
  assert.equal(world.ledger().lines.at(-1).format, 'dacs-node2-seller-policy-wallet-asked/v1', 'the key was asked');
  const child = runStartChild(world);
  await child.buyer();
  await requested(world.dataDirectory, UNKNOWN_JOB);
  await requested(world.dataDirectory, HELD_JOB);
  const held = { event: 'operatorAbort', jobId: HELD_JOB, code: 'compensating' };
  assert.deepEqual(await child.recorded('operatorAbort', 3), held, 'a later pass delivered the kept request again');
  const [first, ...later] = child.recordsOf('operatorAbort');
  assert.deepEqual([first, ...later], [{ event: 'operatorAbort', jobId: UNKNOWN_JOB, code: 'unknown_job' }, ...later.map(() => held)],
    'every later pass answers the same, and the final request is delivered once');
  await eventually(() => !existsSync(abortFile(world.dataDirectory, `${UNKNOWN_JOB}.json`)), 'the final request removed');
  assert.ok(existsSync(abortFile(world.dataDirectory, `${HELD_JOB}.json`)), 'the compensating request is kept until its row is final');
  assert.deepEqual([killed.recordsOf('transactionSigned'), child.recordsOf('transactionSigned'), signingRequests(world)], [[], [], []], 'nothing is signed or sent');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test('approvals abort refuses a non-canonical job id, and the host ignores an abort file whose name or record is not canonical', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t), { dataDirectory } = world;
  for (const jobId of ['not-a-job', HELD_JOB.toLowerCase(), `${HELD_JOB}x`, '../aborts']) {
    const ran = await approvals(dataDirectory, 'abort', jobId);
    assert.deepEqual([ran.status, ran.stderr.split('\n')[0]], [2, 'approvals takes list, approve <approvalHash|approvalId>, decline <approvalHash|approvalId> or abort <jobId>'], jobId);
  }
  assert.equal(existsSync(approvalPaths(dataDirectory).root), false, 'no abort file or directory was made');
  // Beside a running host: a request under a name that is no job id, and one whose record names another job than its name.
  const { child } = await heldContext(world), held = JSON.stringify(abortRecord(HELD_JOB, Date.now()));
  await publishFileExclusive(abortFile(dataDirectory, 'not-a-job.json'), held);
  await publishFileExclusive(abortFile(dataDirectory, `${UNKNOWN_JOB}.json`), held);
  // A valid request beside them shows that a pass has read them.
  const control = '01J8N4YV7YVYQ4DB7M8T000002';
  await requested(dataDirectory, control);
  await eventually(() => !existsSync(abortFile(dataDirectory, `${control}.json`)), 'the valid request served');
  assert.deepEqual(child.recordsOf('operatorAbort'), [{ event: 'operatorAbort', jobId: control, code: 'unknown_job' }], 'neither ignored file reached the entry');
  assert.deepEqual(readdirSync(approvalPaths(dataDirectory).aborts).sort(), [`${UNKNOWN_JOB}.json`, 'not-a-job.json'], 'both stay in place');
  assert.equal(pendingIds(dataDirectory).length, 1, 'the held job\'s admission is still live, its ask still open');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

// The stored admission row of `jobId` in the child's transport store, read after the child has exited.
function admissionRow(dataDirectory, jobId) {
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId).record); } finally { db.close(); }
}

test('with no host running approve and decline refuse approval_host_not_running without publishing a decision; approvals abort still publishes the request, and on restart the initial abort pass compensates that admission before a raced continuation can be served, removes the file, and no write proceeds', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // The host dies once HELD_JOB's context request is admitted and before its context work runs.
  const world = await startChildWorld(t), { dataDirectory } = world, dying = runStartChild(world, { failures: ['killAfterAdmission'] });
  const buyer = await dying.buyer(), issued = await buyer.challenge(HELD_JOB);
  assert.equal(issued.status, 200, issued.text);
  buyer.context(HELD_JOB, issued.body.sessionNonce).catch(() => {});
  assert.deepEqual(await dying.exited, { code: null, signal: 'SIGKILL' });
  assert.deepEqual(dying.recordsOf('admitted'), [{ event: 'admitted', jobId: HELD_JOB, state: 'admitted' }]);
  // A valid pending summary, as a host leaves one.
  const approvalId = randomUUID(), approvalHash = 'd'.repeat(64), { pending, decisions } = approvalPaths(dataDirectory);
  await publishFileExclusive(join(pending, `${approvalId}.json`), JSON.stringify(askSummary({ approvalId, approvalHash, attemptId: null,
    artifactKind: 'CompositeVerificationRecord', jobId: HELD_JOB, totalOs: '1', notice: null, expiresAt: Date.now() + 600_000 })));
  for (const [decision, ref] of [['approve', approvalHash], ['decline', approvalId]]) {
    assert.deepEqual(refused(await approvals(dataDirectory, decision, ref)), [1, { code: 'approval_host_not_running' }], decision);
  }
  assert.deepEqual(readdirSync(decisions), [], 'no decision was published');
  // The admitted job's request, and one for a job the host never admitted, whose admission is final at once.
  for (const jobId of [HELD_JOB, UNKNOWN_JOB]) {
    await requested(dataDirectory, jobId);
    assert.notEqual(parseAbort(readFileSync(abortFile(dataDirectory, `${jobId}.json`)), jobId), null, `the request for ${jobId} waits as its abort record`);
  }

  // The next start delivers both before it listens; the buyer's continuation of the admitted request races that start.
  const restarted = runStartChild(world), racing = await restarted.buyer({ ready: false });
  assert.notEqual((await racing.context(HELD_JOB, issued.body.sessionNonce)).status, 200, 'the continuation is refused');
  const firstPass = restarted.records().filter(({ event }) => event === 'operatorAbort' || event === 'abortsInitial').slice(0, 3);
  // No journal of the seller names either Vet write, so the compensated row ends in that pass and its request is final.
  assert.deepEqual(firstPass.map(({ event, jobId, code }) => [event, jobId ?? null, code]),
    [['operatorAbort', UNKNOWN_JOB, 'unknown_job'], ['operatorAbort', HELD_JOB, 'aborted'], ['abortsInitial', null, null]], 'the pass before listen delivered both');
  assert.deepEqual(readdirSync(approvalPaths(dataDirectory).aborts), [], 'both final requests were removed');
  assert.deepEqual(signingRequests(world), [], 'no write proceeds');
  restarted.signal('SIGTERM');
  assert.deepEqual(await restarted.exited, { code: 0, signal: null });
  const row = admissionRow(dataDirectory, HELD_JOB);
  assert.deepEqual([row.state, row.compensation?.cause?.code], ['aborted', 'context_operator_abort'], 'ended by the operator abort, not as a failed start');
});

test('approvals abort after init and before the first start creates the private approvals and aborts directories and publishes the request; the first start delivers it before it listens and removes the file', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t), { dataDirectory } = world, { root, aborts } = approvalPaths(dataDirectory);
  assert.equal(existsSync(root), false, 'no host has started');
  await requested(dataDirectory, UNKNOWN_JOB);
  for (const directory of [root, aborts]) assert.deepEqual([statSync(directory).mode & 0o777, isPrivateDirectory(directory)], [0o700, true], directory);
  assert.deepEqual(readdirSync(root), ['aborts'], 'no other directory was made');
  const record = JSON.parse(readFileSync(abortFile(dataDirectory, `${UNKNOWN_JOB}.json`), 'utf8'));
  assert.deepEqual(record, abortRecord(UNKNOWN_JOB, record.requestedAt), 'the file holds the job\'s abort record');
  const child = runStartChild(world);
  await child.stdout.written(/^listening: /m);
  assert.equal(existsSync(abortFile(dataDirectory, `${UNKNOWN_JOB}.json`)), false, 'the request was removed before the host listened');
  assert.deepEqual(child.records().filter(({ event }) => event === 'operatorAbort' || event === 'abortsInitial').map(({ event, jobId, code }) => [event, jobId ?? null, code]),
    [['operatorAbort', UNKNOWN_JOB, 'unknown_job'], ['abortsInitial', null, null]], 'the first start delivered it in its pass before listen');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});
