// `dacs-seller approvals`, run through `main` in this process over a data directory `init` wrote. The asks it lists and answers are
// the real channel's (approval-channel-world.mjs), asked by the real policy and manual approvers; a test that needs a running
// holder of the seller state lock gets one from a live child (status-lock-holder.mjs). The read spy is imported first, so it sees
// every file this process opens and changes.
import { installStatusReadSpy, snapshotTree, writesWith } from './helpers/status-read-spy.mjs';
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { main } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
const { approvalPaths, askSummary, parseAbort, parseDecision } = await import('../src/cli/approval-files.mjs');
const { APPROVAL_SUMMARY_MAX_BYTES, REPORT_DIRECTORY_MAX_ENTRIES } = await import('../src/cli/report-limits.mjs');
const { SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { channelWorld, jobOperation, privateDirectory, until, watched } = await import('./helpers/approval-channel-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { holdSellerStateLock } = await import('./helpers/status-lock-holder.mjs');
const { JOBS, requestFor } = await import('./helpers/d5-policy-fixtures.mjs');

const sink = () => ({ text: '', write(chunk) { this.text += chunk; } });
// The name a publication's synced temporary has beside the file it publishes.
const TEMPORARY = /\.json\.\d+\.[0-9a-f]{12}\.tmp$/;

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

/** A new private data directory with the key and seller.json `init` writes. */
async function initialized(t) {
  const dataDirectory = privateDirectory(t);
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  return dataDirectory;
}
// The channel world over an initialized directory, its wall clock now: the command dates each decision by this process's clock.
async function commandWorld(t) {
  const world = await channelWorld(t, { dataDirectory: await initialized(t) });
  world.clock.wallMs = Date.now();
  return world;
}
const decisionNames = (world) => (existsSync(world.paths.decisions) ? readdirSync(world.paths.decisions) : []);
const commitment = () => requestFor({ artifactKind: 'FinalityCommitmentRecord' });

// An ask of a commitment through the composed approver (`mode`) in its own job operation. Resolves the watched answer, the new
// ask's approvalId and its pending summary.
async function asked(world, { mode = 'policy', operationId } = {}) {
  const known = world.pendingIds(), job = jobOperation(world.channel.endSignal, { operationId });
  const answer = watched(job.run(() => world.composed(mode)(commitment())));
  const approvalId = await world.nextAsk(known);
  return { answer, approvalId, summary: world.summary(approvalId) };
}
// Runs one poll of the channel and waits for `ask`'s answer.
async function polled(world, ask) {
  await world.tick();
  await until(() => ask.answer.settled, 'the answer');
}

test('approvals lists live asks with approvalId, approval hash and expiry, and held attempts from the ledger', async (t) => {
  const world = await commandWorld(t), ask = await asked(world), { summary } = ask;
  // A publication's temporary is skipped, and a named file that is no summary is listed as unreadable.
  const unreadableId = randomUUID();
  writeFileSync(join(world.paths.pending, `${randomUUID()}.json.4242.0123456789ab.tmp`), 'TEST');
  writeFileSync(join(world.paths.pending, `${unreadableId}.json`), '{"format":"TEST"}');
  const [open] = world.ledger().rows.filter((row) => row.openAttempt === true);
  assert.equal(open.attemptId, summary.attemptId, 'the ask names the held attempt');
  const asks = [{ approvalId: ask.approvalId, approvalHash: summary.approvalHash, attemptId: summary.attemptId, artifactKind: 'FinalityCommitmentRecord', jobId: JOBS[0],
    totalOs: summary.totalOs, expiresAt: summary.expiresAt }, { approvalId: unreadableId, unreadable: true }].sort((left, right) => (left.approvalId < right.approvalId ? -1 : 1));
  assert.deepEqual(await listed(world.dataDirectory), { format: 'dacs-seller-approvals/v1', host: 'absent', complete: true, asks: { state: 'ok', entries: asks },
    hourly: { before: { writes: 1, totalOs: open.totalOs }, after: { writes: 0, totalOs: '0' } },
    held: { state: 'ok', entries: [{ attemptId: open.attemptId, approvalHash: open.approvalHash, jobId: JOBS[0], artifactKind: 'FinalityCommitmentRecord', totalOs: open.totalOs,
      recordedAt: open.recordedAt }] } });
  assert.ok(Number.isSafeInteger(summary.expiresAt), 'the ask shows its expiry');
});

test('approvals list includes an unfinished sign-authorized held reservation without openAttempt exactly once', async (t) => {
  const world = await commandWorld(t), ask = await asked(world);
  await world.decide(ask.approvalId, ask.summary.approvalHash);
  await polled(world, ask);
  const held = world.ledger().rows.filter((row) => row.held && row.attemptId === ask.summary.attemptId);
  assert.deepEqual(held.map((row) => [row.signAuthorized, row.openAttempt === true, row.outcome]), [[true, false, null]], 'one unfinished sign-authorized reservation');
  const report = await listed(world.dataDirectory);
  assert.deepEqual(report.held.entries.map((entry) => [entry.attemptId, entry.approvalHash]), [[ask.summary.attemptId, ask.summary.approvalHash]]);
});

test('approve and decline raced for one ask: the first wins, the second reports already decided, and at most one signature follows', async (t) => {
  const world = await commandWorld(t), { dataDirectory } = world;
  await holdSellerStateLock(t, dataDirectory);
  const ask = await asked(world), { approvalId } = ask, { approvalHash } = ask.summary;
  const raced = await Promise.all([approvals(dataDirectory, 'approve', approvalId), approvals(dataDirectory, 'decline', approvalId)]);
  const [winner, loser] = [raced.find((ran) => ran.status === 0), raced.find((ran) => ran.status !== 0)];
  assert.ok(winner && loser, JSON.stringify(raced));
  assert.deepEqual(refused(loser), [1, { code: 'approval_already_decided' }]);
  const record = JSON.parse(winner.stdout);
  assert.deepEqual(decisionNames(world), [`${approvalId}.json`], 'one decision file');
  assert.deepEqual(parseDecision(readFileSync(join(world.paths.decisions, `${approvalId}.json`))), record, 'holding the winner\'s record');
  await polled(world, ask);
  await until(() => world.pendingIds().length === 0, 'the pending summary removed');
  const late = record.decision === 'approve' ? 'decline' : 'approve';
  for (const ref of [approvalId, approvalHash]) assert.deepEqual(refused(await approvals(dataDirectory, late, ref)), [1, { code: 'approval_not_open' }], ref);
  assert.deepEqual(decisionNames(world), [`${approvalId}.json`], 'nothing more was published');
  const signLines = world.ledger().rows.filter((row) => row.signAuthorized);
  assert.equal(signLines.length, record.decision === 'approve' ? 1 : 0, 'at most one write was authorized to sign');
});

test('approvals never appends to the ledger or removes a file; only the running host records decisions and closes asks', async (t) => {
  const world = await commandWorld(t), { dataDirectory } = world;
  await holdSellerStateLock(t, dataDirectory);
  const ask = await asked(world), ledgerPath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), ledger = readFileSync(ledgerPath);
  await until(() => !readdirSync(world.paths.pending).some((name) => TEMPORARY.test(name)), 'the host\'s own publication settled');
  const names = (tree) => tree.map(([name]) => name), before = snapshotTree(dataDirectory);
  const spy = installStatusReadSpy();
  let ran;
  try {
    ran = [await approvals(dataDirectory, 'list'), await approvals(dataDirectory, 'approve', ask.approvalId),
      await approvals(dataDirectory, 'decline', ask.summary.approvalHash), await approvals(dataDirectory, 'abort', JOBS[1])];
  } finally { spy.restore(); }
  assert.deepEqual(ran.map((each) => each.status), [0, 0, 1, 0], JSON.stringify(ran.map((each) => each.stderr)));
  assert.ok(readFileSync(ledgerPath).equals(ledger), 'the ledger bytes are unchanged');
  assert.deepEqual(spy.changes.filter(({ call, path }) => !(['link', 'unlink'].includes(call) && TEMPORARY.test(path))), [],
    'the only changes are publication temporaries, linked into place and removed');
  assert.deepEqual(spy.opens.filter(({ path, flags }) => writesWith(flags) && !TEMPORARY.test(path)), [], 'nothing else was opened for writing');
  const after = names(snapshotTree(dataDirectory));
  assert.deepEqual(names(before).filter((name) => !after.includes(name)), [], 'no entry was removed');
  assert.deepEqual(after.filter((name) => !names(before).includes(name)).sort(),
    [join('approvals', 'aborts', `${JOBS[1]}.json`), join('approvals', 'decisions', `${ask.approvalId}.json`)], 'only a decision and an abort request are new');
  await polled(world, ask);
  await until(() => world.pendingIds().length === 0, 'the host removed the pending summary');
  // The operator's answer to a held attempt is its one decision line without a policy mode.
  const answers = world.ledgerLines().filter((line) => line.attemptId === ask.summary.attemptId && Object.hasOwn(line, 'decision') && !Object.hasOwn(line, 'approvalMode'));
  assert.deepEqual(answers.map((line) => line.decision), ['approved'], 'the host recorded the answer');
});

test('two live asks with the same hash: approve by hash refuses approval_ambiguous listing both ids, and approve by approvalId decides exactly one', async (t) => {
  const world = await commandWorld(t), { dataDirectory } = world;
  await holdSellerStateLock(t, dataDirectory);
  const first = await asked(world, { mode: 'manual', operationId: 'TEST-operation-1' });
  const second = await asked(world, { mode: 'manual', operationId: 'TEST-operation-2' });
  assert.equal(second.summary.approvalHash, first.summary.approvalHash, 'both ask the same bytes');
  const ambiguous = await approvals(dataDirectory, 'approve', first.summary.approvalHash);
  assert.deepEqual(refused(ambiguous), [1, { code: 'approval_ambiguous', approvalIds: [first.approvalId, second.approvalId].sort() }]);
  assert.deepEqual(decisionNames(world), [], 'nothing was published');
  const decided = await approvals(dataDirectory, 'approve', second.approvalId);
  assert.equal(decided.status, 0, decided.stderr);
  assert.deepEqual(JSON.parse(decided.stdout), parseDecision(readFileSync(join(world.paths.decisions, `${second.approvalId}.json`))));
  assert.deepEqual(decisionNames(world), [`${second.approvalId}.json`], 'one decision, for that approvalId');
  await polled(world, second);
  assert.equal(second.answer.error, undefined, 'that ask is approved');
  assert.equal(first.answer.settled, false, 'the other stays open');
});

test('approvals refuses a seller.json bound to another directory with seller_config_directory_mismatch, and a data directory without seller.json with its ENOENT cause, before it reads the lock or publishes anything', async (t) => {
  const dataDirectory = await initialized(t), configPath = join(dataDirectory, SELLER_CONFIG_FILE), other = privateDirectory(t);
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, 'utf8')), dataDirectory: other, keyPath: join(other, SELLER_KEY_FILE) }));
  const cases = [['bound to another directory', { code: 'seller_config_directory_mismatch', field: 'dataDirectory' }],
    ['without seller.json', { code: 'seller_data_directory_unavailable', reason: 'ENOENT' }, () => rmSync(configPath)]];
  for (const [label, refusal, change] of cases) {
    change?.();
    for (const operands of [['list'], ['approve', randomUUID()], ['decline', 'a'.repeat(64)], ['abort', JOBS[0]]]) {
      const spy = installStatusReadSpy();
      let ran;
      try { ran = await approvals(dataDirectory, ...operands); } finally { spy.restore(); }
      assert.deepEqual(refused(ran), [1, refusal], `${label}: ${operands[0]}`);
      assert.deepEqual(spy.opens.filter(({ path }) => path.endsWith(SELLER_STATE_LOCK_FILE)), [], `${label}: the lock was not read`);
      assert.equal(existsSync(join(dataDirectory, 'approvals')), false, `${label}: nothing was created or published`);
    }
  }
});

test('approve and decline by a missing approvalId or hash refuse approval_not_open without publishing; with more than REPORT_DIRECTORY_MAX_ENTRIES pending names or one pending summary above APPROVAL_SUMMARY_MAX_BYTES, list.asks is incomplete and complete is false; a hash lookup over an over-bound directory refuses report_limit_exceeded without publishing', async (t) => {
  const world = await commandWorld(t), { dataDirectory, paths } = world, hash = 'c'.repeat(64);
  await holdSellerStateLock(t, dataDirectory);
  for (const decision of ['approve', 'decline']) {
    for (const ref of [randomUUID(), hash]) assert.deepEqual(refused(await approvals(dataDirectory, decision, ref)), [1, { code: 'approval_not_open' }], `${decision} ${ref}`);
  }
  const overBound = { state: 'incomplete', cause: 'report_limit_exceeded' };
  // One validly named summary of the hash, a byte above the summary bound.
  const oversizedId = randomUUID(), oversized = JSON.stringify(askSummary({ approvalId: oversizedId, approvalHash: hash, attemptId: null, artifactKind: 'FinalityCommitmentRecord',
    jobId: JOBS[0], totalOs: '1', notice: null, expiresAt: 1 }));
  writeFileSync(join(paths.pending, `${oversizedId}.json`), oversized.padEnd(APPROVAL_SUMMARY_MAX_BYTES + 1, ' '));
  let report = await listed(dataDirectory);
  assert.deepEqual([report.complete, report.asks], [false, overBound], 'an oversized summary leaves the asks incomplete');
  rmSync(join(paths.pending, `${oversizedId}.json`));
  for (let count = 0; count <= REPORT_DIRECTORY_MAX_ENTRIES; count += 1) writeFileSync(join(paths.pending, `${randomUUID()}.json`), '{}');
  report = await listed(dataDirectory);
  assert.deepEqual([report.complete, report.asks], [false, overBound], 'so does a directory over its bound');
  assert.deepEqual(refused(await approvals(dataDirectory, 'approve', hash)), [1, { code: 'report_limit_exceeded' }]);
  assert.deepEqual(decisionNames(world), [], 'nothing was published');
});

test('approve refuses data_directory_unsafe when the decisions directory is not private, and publishes nothing', async (t) => {
  const world = await commandWorld(t), { dataDirectory } = world;
  await holdSellerStateLock(t, dataDirectory);
  const ask = await asked(world);
  chmodSync(world.paths.decisions, 0o750);
  assert.deepEqual(refused(await approvals(dataDirectory, 'approve', ask.approvalId)), [1, { code: 'data_directory_unsafe', detail: 'not-private' }]);
  assert.deepEqual(decisionNames(world), [], 'nothing was published');
});

test('a second approvals abort for the same job refuses approval_abort_already_requested and leaves the first request unchanged', async (t) => {
  const dataDirectory = await initialized(t), { aborts, decisions } = approvalPaths(dataDirectory), path = join(aborts, `${JOBS[0]}.json`);
  const first = await approvals(dataDirectory, 'abort', JOBS[0]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { jobId: JOBS[0], requested: true });
  const bytes = readFileSync(path), { ino, mtimeMs } = statSync(path);
  assert.notEqual(parseAbort(bytes, JOBS[0]), null, 'the request is the job\'s abort record');
  assert.deepEqual(refused(await approvals(dataDirectory, 'abort', JOBS[0])), [1, { code: 'approval_abort_already_requested' }]);
  assert.ok(readFileSync(path).equals(bytes), 'the first request is unchanged');
  assert.deepEqual([statSync(path).ino, statSync(path).mtimeMs, readdirSync(aborts)], [ino, mtimeMs, [`${JOBS[0]}.json`]]);
  assert.equal(existsSync(decisions), false, 'no decision was published');
});

test('approvals list reaches its command with the operand list, listing publish still dispatches as one two-word command, and init or listing publish given a further word exits 2 before any file opens', async (t) => {
  const dataDirectory = privateDirectory(t), calls = [];
  const entry = (name, operands) => ({ run: async (input) => { calls.push([name, input.operands, input.dataDirectory]); }, effect: false, ...(operands ? { operands: true } : {}) });
  const commands = { init: entry('init'), 'listing publish': entry('listing publish'), approvals: entry('approvals', true) };
  const run = async (...words) => {
    const stdout = sink(), stderr = sink();
    return { status: await main([...words, '--data-dir', dataDirectory], { stdout, stderr, commands }), stderr: stderr.text };
  };
  assert.equal((await run('approvals', 'list')).status, 0);
  assert.equal((await run('listing', 'publish')).status, 0);
  assert.deepEqual(calls, [['approvals', ['list'], dataDirectory], ['listing publish', [], dataDirectory]]);
  const spy = installStatusReadSpy();
  try {
    for (const words of [['init', 'extra'], ['listing', 'publish', 'extra']]) {
      const ran = await run(...words);
      assert.deepEqual([ran.status, ran.stderr.split('\n')[0]], [2, 'unexpected argument'], words.join(' '));
    }
  } finally { spy.restore(); }
  assert.deepEqual([spy.opens, calls.length], [[], 2], 'no file opened and no command ran');
});
