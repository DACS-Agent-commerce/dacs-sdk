// `dacs-seller start` and the approval setting in seller.json, through the shipped bin in a child (cli-start-child.mjs) whose stdio
// are pipes, so the start has no terminal: a null setting is resolved to seller policy before anything opens, and each write the
// policy holds, or every write in manual mode, is asked through the approval channel and answered with `dacs-seller approvals`.
// The paid path and the testnet Listing admission run in this process through the shipped capability factory and host
// (cli-start-purchase-world.mjs), whose buyer drives a job through payment.
// The world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import { ENDPOINT, T0 } from './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalize, encodeAddressSegment, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { approverCalls, installFactoryStandIns, sessionBuilds, walletSessionCalls } from './helpers/cli-start-factory-stand-ins.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

// Registered before the composition module is first imported, as cli-start-factory.test.mjs does.
installFactoryStandIns();

const { readRecords, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { commandWorld } = await import('./helpers/listing-publish-command-world.mjs');
const { writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { main } = await import('../src/cli/main.mjs');
const { approvalPaths } = await import('../src/cli/approval-files.mjs');
const { parseSellerConfig, sellerApprovalFromConfig, SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE } = await import('../src/cli/config.mjs');
const { appendApprovalLedgerLine } = await import('../src/devnet-demo/approval-ledger-append.mjs');
const { SELLER_POLICY_DEFAULTS, createSellerContextAdmission } = await import('../src/devnet-demo/operator-approval.mjs');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { buyer: fixtureBuyer } = await import('./helpers/protocol-fixture.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { START_SOURCE_STORE_INVENTORY } = await import('../src/cli/start-source-stores.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { SELLER_ISSUANCE_JOURNALS } = await import('../src/devnet-demo/operator-approval.mjs');
const { TESTNET_ADMISSION_LOG_FILE, TESTNET_ADMISSION_LOG_MAX_BYTES, createTestnetListingAdmissionLog, readTestnetListingAdmission } =
  await import('../src/devnet-demo/testnet-listing-admission.mjs');

// A child row's bound: its starts, requests and stops take seconds each.
const CHILD_TIMEOUT_MS = 180_000;
const HELD_JOB = '01J8N4YV7YVYQ4DB7M8T000001', OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T000002';
const DECISION_FORMAT = 'dacs-node2-operator-approval-evidence/v1', SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
// The exact keys of a manual decision line, before its conditional attemptId or waiverId.
const MANUAL_KEYS = ['address', 'approvalHash', 'decision', 'format', 'method', 'recordedAt', 'requestBytes', 'totalOs'];
const nullApproval = (config) => ({ ...config, sellerApproval: null });

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const ledgerPath = (world) => join(world.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
// The ledger's lines, each whole. A read that can meet a child's append in progress passes 'live', which leaves out the unfinished line.
const ledgerLines = (world, phase = 'final') => (existsSync(ledgerPath(world)) ? readRecords(ledgerPath(world), phase) : []);
const policyLines = (world, phase) => ledgerLines(world, phase).filter((line) => line.format === DECISION_FORMAT && line.approvalMode === 'policy');
const manualLines = (world, phase) => ledgerLines(world, phase).filter((line) => line.format === DECISION_FORMAT && line.approvalMode === undefined);
const signLines = (world) => ledgerLines(world).filter((line) => line.format === SIGN_FORMAT);
// The transactions the child broadcast to the fixture node: a write is sent only once signed.
const sentWrites = (world) => world.node.broadcasts;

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

test('a ledger read during an append leaves out the unfinished line, and a whole read refuses it', (t) => {
  const world = { dataDirectory: mkdtempSync(join(tmpdir(), 'TEST-unfinished-line-')) }, { writeSync } = fs;
  const append = (approvalHash) => appendApprovalLedgerLine(ledgerPath(world), { format: DECISION_FORMAT, approvalHash });
  const hashes = (phase) => manualLines(world, phase).map(({ approvalHash }) => approvalHash);
  const restore = () => { fs.writeSync = writeSync; syncBuiltinESMExports(); };
  t.after(() => { restore(); rmSync(world.dataDirectory, { recursive: true, force: true }); });
  append('TEST-first');
  // The second line's first write stops half-way, and the ledger is read before the rest follows.
  let reads = 0;
  fs.writeSync = (descriptor, bytes, offset, length) => {
    if (offset === 0) return writeSync(descriptor, bytes, offset, Math.floor(length / 2));
    assert.deepEqual(hashes('live'), ['TEST-first']);
    assert.throws(() => hashes('final'), /final line 2: unterminated record/);
    reads += 1;
    return writeSync(descriptor, bytes, offset, length);
  };
  syncBuiltinESMExports();
  append('TEST-second');
  restore();
  assert.equal(reads, 1, 'the ledger was read once inside the append');
  assert.deepEqual([hashes('live'), hashes('final')], [['TEST-first', 'TEST-second'], ['TEST-first', 'TEST-second']], 'the finished line is read');
});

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
  assert.deepEqual([manualLines(world).length, signLines(world).length, sentWrites(world).length], [0, 0, 0]);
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
  const decisions = (phase) => manualLines(world, phase).filter((line) => [approved, declined].includes(line.approvalHash));
  const decided = await eventually(() => {
    const lines = decisions('live');
    return lines.length === 2 && lines;
  }, 'both manual decisions');
  assert.deepEqual(Object.fromEntries(decided.map((line) => [line.approvalHash, line.decision])), { [approved]: 'approved', [declined]: 'rejected' },
    'each submitted answer is recorded unchanged');
  for (const line of decided) assertManualLine(line);
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  assert.deepEqual(decisions('final'), decided, 'the whole ledger holds the same two decisions');
});

test('a held policy write reaches one exact public manual ask and one attempt decision', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t, { config: nullApproval });
  const child = runStartChild(world), buyer = await child.buyer();
  await requestContext(buyer, HELD_JOB);
  const ask = await child.recorded('manualAsk');
  await answer(world, 'approve', ask.approvalHash);
  const [decision] = await eventually(() => manualLines(world, 'live').length > 0 && manualLines(world, 'live'), 'the manual decision');
  const holds = policyLines(world, 'live').filter((line) => line.policyReason === 'seller-record-missing');
  assert.equal(holds.length, 1, 'one hold line');
  const [hold] = holds;
  assertManualLine(decision, { attemptId: hold.attemptId });
  assert.deepEqual([decision.approvalHash, decision.requestBytes, decision.decision], [hold.approvalHash, hold.requestBytes, 'approved'], 'the decision is for the held bytes');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  assert.equal(manualLines(world).length, 1, 'one manual decision in the whole ledger');
});

test('a switched-off public write has no line and a non-waivable policy refusal has no ask', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // Each seller write here debits 3 DEM; seller.json sets the policy's per-write ceiling one OS below that.
  const world = await startChildWorld(t, { config: (config) => ({ ...config, sellerApproval: { mode: 'policy', maxWriteTotalOs: '2999999999' } }) });
  const ledgerBefore = existsSync(ledgerPath(world)) ? readFileSync(ledgerPath(world), 'utf8') : null;
  // The bin re-held by the held preload, which serves the copy's guard starting off: refused before the ledger, the approval files or the key.
  const nodeOptions = heldNodeOptions([pathToFileURL(join(world.kit, 'src', 'kit-operation-guard.mjs')).href]);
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
  assert.deepEqual([child.recordsOf('manualAsk').length, manualLines(world).length, signLines(world).length, sentWrites(world).length], [0, 0, 0, 0],
    'no ask, no manual decision and nothing signed');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

// The seller's two pre-payment kinds the testnet Listing admission may approve, its three policy phases, and a paid job's
// seller writes in order.
const PRE_PAYMENT_KINDS = ['CompositeVerificationRecord', 'FinalityCommitmentRecord'];
const ADMISSION_PHASES = ['sign-refusal', 'sign-reread', 'confirmation'];
const PAID_JOB_WRITES = ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'FinalityCommitmentRecord', 'SettlementEvidence', 'Deliverable'];
// The block the fixture node holds the Listing CREATE in, and a paid job's bound: each world start and job takes seconds.
const LISTING_BLOCK = 1;
const PAID_TIMEOUT_MS = 300_000;
const FENCE_LINE = 'seller-testnet-admission refused: {"reason":"testnet-admission-in-flight"}\n';
const requestKind = (line) => JSON.parse(line.requestBytes).content.artifactKind;
const sentKind = (tx) => tx.content?.data?.[1]?.metadata?.artifactKind;
const sentAt = (world, line) => world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === JSON.parse(line.requestBytes).content.logicalAddress);
const prePaymentSigns = (world) => signLines(world).filter((line) => PRE_PAYMENT_KINDS.includes(requestKind(line)));
const admissionPath = (world) => join(world.dataDirectory, TESTNET_ADMISSION_LOG_FILE);
const admissionRecords = (world) => (existsSync(admissionPath(world)) && statSync(admissionPath(world)).isFile()
  ? readFileSync(admissionPath(world), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const phasesOf = (world, line) => admissionRecords(world).filter((record) => record.approvalHash === line.approvalHash).map((record) => record.phase);
const askedKinds = (world) => world.manual.asked.map((shown) => shown.request.content.artifactKind);
// The finalized session, binding and identity observer the factory's afterFinalize hook was given for `started`.
const hookInputs = (started) => sessionBuilds.findLast((call) => call.args[0].walletSession === started.walletSession).args[0];

// The exact transport binding of a seller session over the fixture node: what the seller's own Listing CREATE records when
// `listing publish` ran over the same node connection. Every start over the fixture node has the same one.
let sessionBinding = null;
async function sessionListingBinding(t) {
  if (sessionBinding === null) {
    const started = await (await purchaseWorld(t)).start();
    sessionBinding = structuredClone(started.binding);
    await started.close();
  }
  return sessionBinding;
}
// A purchase world with seller.json's approval null and its Listing published over the start session's node connection.
const admittedWorld = async (t, options = {}) => purchaseWorld(t, { config: nullApproval, listingBinding: await sessionListingBinding(t), ...options });

// Holds the next node request `matches(row)` accepts, once armed, until `release()`. Resolves `{ reached, release }`.
function holdNext(world, matches) {
  const answer = world.node.intercept;
  let release, reached;
  const held = { reached: new Promise((resolve) => { reached = resolve; }), released: new Promise((resolve) => { release = resolve; }) };
  let armed = true;
  world.node.intercept = async (row) => {
    if (armed && matches(row)) {
      armed = false;
      reached();
      await held.released;
    }
    return answer(row);
  };
  return { reached: held.reached, release };
}
const listingRead = (world) => (row) => row.body === null && new URL(row.url).pathname === `/storage-program/${world.stage5.reference.nativeAddress}`;

// Runs one job through payment and waits until its Deliverable is sent. Resolves the job.
async function paidJob(world, started) {
  const deliverables = () => world.node.broadcasts.filter((tx) => sentKind(tx) === 'Deliverable').length, before = deliverables();
  const job = await started.buyer.agree();
  const committed = await started.buyer.commit(job.jobId);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const paid = await started.buyer.pay(job.jobId);
  assert.deepEqual([paid.status, paid.body.status], [200, 'payment-evidenced'], JSON.stringify(paid.body));
  await eventually(() => deliverables() === before + 1, 'the Deliverable sent');
  return job;
}

test('default seller policy reaches delivery-ready with seven accepted transactions and no delivery evidence CREATE', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t), started = await world.start();
  const job = await paidJob(world, started);
  // Seven accepted transactions: the buyer's Agreement CREATE and transfer, and the seller's five writes, of which one is the
  // payment evidence and none is delivery evidence.
  assert.deepEqual(world.node.broadcasts.map(sentKind), PAID_JOB_WRITES);
  assert.equal(new Set([job.signedProjection.hash, job.txHash, ...world.node.broadcasts.map((tx) => tx.hash)]).size, 7);
  assert.deepEqual([world.manual.asked, manualLines(world)], [[], []], 'no manual ask or decision');
  const signs = signLines(world);
  assert.deepEqual(signs.map(requestKind), PAID_JOB_WRITES, 'one policy sign line for each write');
  for (const line of signs) assert.equal(line.approvalHash, sha256(line.requestBytes), 'each keeps its exact bytes and their hash');
  // Each pre-payment write was admitted at each policy phase on a fresh authenticated read of the published Listing.
  const { binding } = hookInputs(started), listingCanonical = canonicalize(world.listing), records = admissionRecords(world);
  const prePayment = prePaymentSigns(world);
  assert.equal(records.length, prePayment.length * ADMISSION_PHASES.length, 'three records for each pre-payment write');
  for (const line of prePayment) {
    assert.deepEqual(phasesOf(world, line), ADMISSION_PHASES);
    for (const record of records.filter(({ approvalHash }) => approvalHash === line.approvalHash)) {
      const { jobId, listingPin: pin, endpoint, sourceConnection, observedBlockHeight, listingHash } = record;
      assert.deepEqual({ jobId, pin, endpoint, sourceConnection, observedBlockHeight, listing: record.listingCanonical, listingHash },
        { jobId: job.jobId, pin: listingPin(world.listing), endpoint: ENDPOINT, sourceConnection: binding.local.connectionId, observedBlockHeight: LISTING_BLOCK,
          listing: listingCanonical, listingHash: sha256(listingCanonical) });
    }
  }
  assert.equal(new Set(records.map(({ admissionId }) => admissionId)).size, records.length, 'each record is its own admission');
});

test('seller.json null approval starts in policy mode and records exact bytes and hash for every write', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t);
  assert.equal(parseSellerConfig(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE))).sellerApproval, null, 'seller.json keeps the null choice');
  const started = await world.start();
  assert.deepEqual(approverCalls().at(-1).args[0].config.sellerApproval, { mode: 'policy', ...SELLER_POLICY_DEFAULTS }, 'the approvers use the policy defaults');
  assert.equal(walletSessionCalls().find((call) => call.result === started.walletSession).args[0].approvalMode, 'policy', 'and the wallet the same mode');
  await paidJob(world, started);
  assert.deepEqual(manualLines(world), [], 'no manual decision line');
  const signs = signLines(world);
  assert.deepEqual(signs.map(requestKind), PAID_JOB_WRITES, 'one synced policy sign line for each write');
  for (const line of signs) {
    assert.equal(line.approvalHash, sha256(line.requestBytes), 'the SHA-256 of its exact bytes');
    assert.equal(sentAt(world, line).length, 1, 'and the write it names is sent once');
  }
});

test('after the signature fork activates, the policy admits a seller write by the seller\'s journals on its Listing CREATE signed over the hash alone', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t), projection = world.stage5.signedProjection, { hash } = projection;
  world.node.blockOf = () => 120;
  world.node.nonce = projection.content.nonce;
  const input = { logicalAddress: world.stage5.logicalAddress, artifact: world.listing, artifactKind: 'Listing', writer: world.listing.seller.identity.presentedBy };
  const rows = [['TEST/source', { stage: 'observed', hash, signedTransaction: projection }], ['demo/artifact/TEST-listing', { stage: 'verified', hash, input }]];
  for (const [index, row] of rows.entries()) {
    const journal = openDurableWalletJournal({ path: join(world.dataDirectory, SELLER_ISSUANCE_JOURNALS[index]), mode: 'create' });
    try { await journal.put(...row); } finally { await journal.close(); }
  }
  const started = await world.start(), prior = world.node.intercept;
  const own = await (await world.node.fetch(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }) })).json();
  const response = { ...own.response, forks: { ...own.response.forks, signatureDomain: { activated: true, activationHeight: 100 } }, chainId: 1337 };
  world.node.intercept = async (row) => (row.body?.params?.[0]?.message === 'getNetworkInfo' ? new Response(JSON.stringify({ ...own, response }), { headers: { 'content-type': 'application/json' } }) : prior(row));
  const job = started.buyer.agree().catch(() => null);
  const [record] = await eventually(() => admissionRecords(world).length > 0 && admissionRecords(world), 'the admission of the Vet write');
  assert.deepEqual([record.phase, record.observedBlockHeight, record.listingHash], ['sign-refusal', 120, sha256(canonicalize(world.listing))]);
  await job;
  assert.deepEqual(world.manual.asked, [], 'no write waits for a person');
});

test('testnet Listing admission refuses every chain identity except the pinned testnet identity', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t), started = await world.start();
  const { session, binding, observeIdentity } = hookInputs(started), appended = [];
  const read = (variant) => readTestnetListingAdmission({ jobId: HELD_JOB, listingPin: listingPin(world.listing), approvalHash: sha256('TEST request'),
    phase: 'sign-refusal', stage5: world.stage5, session: variant.session ?? session, binding: variant.binding ?? binding, observeIdentity,
    signal: new AbortController().signal, admissionLog: { append: async (record) => { appended.push(record); } } });
  assert.equal((await read({})).disposition, 'admitted', 'the finalized session on the pinned testnet is admitted');
  // The genuine finalized session with one identity field changed at a time.
  const { pins, transportBinding } = session.transport;
  const transport = (change) => ({ session: { ...session, transport: { pins: { ...pins, ...change.pins }, transportBinding: { ...transportBinding, ...change.binding } } } });
  const profile = (chainIdentity) => ({ binding: { ...binding, profile: { ...binding.profile, chainIdentity } } });
  const otherChain = sha256('TEST another chain');
  const cells = {
    'mainnet session pin': transport({ pins: { network: 'demos-mainnet' } }),
    'mainnet transport binding': transport({ binding: { network: 'demos-mainnet' } }),
    'another session pin chain': transport({ pins: { chainIdentity: otherChain } }),
    'another transport binding chain': transport({ binding: { chainIdentity: otherChain } }),
    'another profile chain': profile(otherChain),
    'the fixture chain': { ...transport({ pins: { chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY }, binding: { chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } }),
      ...profile(DEMOS_SR2_FIXTURE_CHAIN_IDENTITY) },
  };
  const reads = world.listingProgram.reads;
  for (const [label, variant] of Object.entries(cells)) assert.deepEqual(await read(variant), { disposition: 'refused' }, label);
  assert.equal(world.listingProgram.reads, reads, 'each is refused before any node read');
  assert.equal(appended.length, 1, 'only the pinned identity wrote an admission record');
});

// A new private directory, removed after the test.
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-admission-log-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// The prototype of the file handles node:fs/promises opens, whose sync a test can make fail.
async function fileHandlePrototype(path) {
  const handle = await open(path, 'w');
  try { return Object.getPrototypeOf(handle); } finally { await handle.close(); }
}

test('every testnet Listing admission logs its node endpoint height exact bytes and hash before broadcast', async (t) => {
  const dataDirectory = privateDirectory(t), path = join(dataDirectory, TESTNET_ADMISSION_LOG_FILE);
  const record = (name) => ({ admissionId: sha256(`TEST ${name}`), phase: 'confirmation', jobId: HELD_JOB, listingCanonical: '{"TEST":"listing"}' });
  const linesOf = (name) => readFileSync(path, 'utf8').split('\n').filter((line) => line === JSON.stringify(record(name)));
  const log = createTestnetListingAdmissionLog({ dataDirectory });
  await log.append(record('first'));
  // The line is written and its sync fails: the append rejects with the sync's error and closes its file; a retry only syncs.
  const proto = await fileHandlePrototype(join(dataDirectory, 'TEST-probe')), sync = proto.sync, failedHandles = [];
  t.mock.method(proto, 'sync', function syncOnce() {
    if (failedHandles.length > 0) return sync.call(this);
    failedHandles.push(this);
    return Promise.reject(Object.assign(new Error('TEST sync failed'), { code: 'EIO' }));
  });
  await assert.rejects(log.append(record('second')), { code: 'EIO' });
  assert.equal(failedHandles[0].fd, -1, 'the failed append left no open file');
  assert.equal(linesOf('second').length, 1, 'the complete line is in the file');
  await log.append(record('second'));
  assert.equal(linesOf('second').length, 1, 'the retry appended nothing');
  // After a restart the first append of a record already in the file only syncs.
  const restarted = createTestnetListingAdmissionLog({ dataDirectory });
  await restarted.append(record('second'));
  assert.equal(linesOf('second').length, 1, 'the restart appended nothing');
  // A torn trailing line stays as a skipped incomplete line; the next record follows it on its own line.
  writeFileSync(path, '{"admissionId":"TEST-torn', { flag: 'a' });
  await restarted.append(record('third'));
  assert.deepEqual(readFileSync(path, 'utf8').split('\n').slice(-3), ['{"admissionId":"TEST-torn', JSON.stringify(record('third')), '']);
  // The size bound: a file over it refuses at load, a line that would take a full file over it refuses, and a record already
  // in the full file still resolves.
  truncateSync(path, TESTNET_ADMISSION_LOG_MAX_BYTES + 1);
  await assert.rejects(createTestnetListingAdmissionLog({ dataDirectory }).append(record('third')), { code: 'testnet_admission_log_too_large' });
  truncateSync(path, TESTNET_ADMISSION_LOG_MAX_BYTES);
  const full = createTestnetListingAdmissionLog({ dataDirectory });
  await full.append(record('third'));
  await assert.rejects(full.append(record('fourth')), { code: 'testnet_admission_log_too_large' });
  assert.deepEqual(START_SOURCE_STORE_INVENTORY.find((row) => row.path === TESTNET_ADMISSION_LOG_FILE),
    { path: TESTNET_ADMISSION_LOG_FILE, kind: 'plain', requirement: 'optional', creator: 'testnet Listing admission logger' }, 'the start inventory names the log');
});

test('two overlapping testnet Listing admissions for one job and pin produce one admission and one sign authority', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t), started = await world.start(), jobId = started.buyer.newJobId();
  const stderr = [];
  t.mock.method(process.stderr, 'write', (chunk) => { stderr.push(String(chunk)); return true; });
  const fenceLines = () => stderr.filter((line) => line.startsWith('seller-testnet-admission'));
  // The first Vet write's admission is held at its Listing read; a second request of the same job is refused at once.
  const held = holdNext(world, listingRead(world)), agreed = started.buyer.agree(jobId);
  await held.reached;
  const ledgerAtOverlap = ledgerLines(world).length;
  const loser = await started.approve({ method: 'TEST', content: { jobId, artifactKind: 'FinalityCommitmentRecord', nonce: 999 } });
  assert.equal(loser, false, 'the overlapping request answers exactly false, without waiting for the first');
  assert.deepEqual(fenceLines(), [FENCE_LINE], 'with one diagnostic line naming nothing of the request');
  assert.equal(ledgerLines(world).length, ledgerAtOverlap, 'and no ledger line');
  held.release();
  await agreed;
  // The winner: one sign line, its three admission records and one broadcast.
  const afterOverlap = prePaymentSigns(world), [winner] = afterOverlap;
  assert.deepEqual(afterOverlap.map(requestKind), ['CompositeVerificationRecord', 'CompositeVerificationRecord'], 'the job\'s two Vet writes, and no sign line for the refused request');
  assert.deepEqual([requestKind(winner), phasesOf(world, winner), sentAt(world, winner).length, world.node.broadcasts.length], ['CompositeVerificationRecord', ADMISSION_PHASES, 1, afterOverlap.length], 'one broadcast per sign line');
  // A later request of the same job, its commitment, is no overlap: it is admitted on its own reads with its own sign line.
  assert.equal((await started.buyer.commit(jobId)).status, 200);
  const signs = prePaymentSigns(world), commitment = signs.find((line) => requestKind(line) === 'FinalityCommitmentRecord');
  assert.deepEqual([phasesOf(world, commitment), sentAt(world, commitment).length], [ADMISSION_PHASES, 1]);
  assert.equal(new Set(signs.map(({ approvalHash }) => approvalHash)).size, signs.length, 'each sign line is its own request');
  const signed = new Set(signs.map(({ approvalHash }) => approvalHash));
  assert.ok(admissionRecords(world).every(({ approvalHash }) => signed.has(approvalHash)), 'no admission record of the refused request');
  assert.ok(ledgerLines(world).every((line) => line.requestBytes === undefined || JSON.parse(line.requestBytes).content.nonce !== 999), 'nor any ledger line');
  assert.deepEqual(fenceLines(), [FENCE_LINE], 'and only the overlap was refused');
});

// Answers the `count`-th node request `matches(row)` accepts with `response()`, and every other as the node does. With `after`,
// only requests that follow one `after(row)` accepts are counted.
function answerNth(world, matches, count, response, { after = () => true } = {}) {
  const answer = world.node.intercept;
  let seen = 0, armed = false;
  world.node.intercept = async (row) => {
    armed ||= after(row);
    return armed && matches(row) && ++seen === count ? response() : answer(row);
  };
}
const unavailable = () => new Response('TEST unavailable', { status: 503 });
// The node call of the Listing's revocation marker name-index read.
const markerSearch = (world) => {
  const { presentedBy } = world.listing.seller.identity;
  const name = logicalToStorageProgramName(`dacs1-revoked:${encodeAddressSegment(presentedBy)}:${world.listing.listingId}:v${world.listing.listingVersion}`);
  return (row) => row.body?.params?.[0]?.message === 'searchStoragePrograms' && row.body.params[0].data?.query === name;
};
// Sign authorizations still open with no confirmation: a reservation whose write is neither confirmed nor settled. (The paid
// job's retained payment-evidence authorization stays open once confirmed, by its own design.)
const openReservations = (world) => world.ledger().rows.filter((row) => row.signAuthorized && row.outcome === null && row.confirmed === null);

// Starts `world` with every manual ask declined, runs `afterStart(world)`, sends one context request and asserts the seller Vet
// write was held for its exact manual ask with no admission record, sign line or broadcast.
async function assertHeldWithoutAdmission(world, label, afterStart = () => {}) {
  world.manual.answer = () => false;
  const started = await world.start();
  afterStart(world);
  const refusal = await started.buyer.admit().then(() => null, (error) => error);
  assert.ok(refusal instanceof Error, `${label}: the declined Vet write refuses the context request`);
  assert.deepEqual(askedKinds(world), ['CompositeVerificationRecord'], `${label}: the exact manual ask`);
  assert.deepEqual(policyLines(world).map((line) => line.policyReason), ['seller-record-missing'], `${label}: after the policy's hold line`);
  assert.deepEqual([admissionRecords(world).length, signLines(world).length, world.node.broadcasts.length], [0, 0, 0], `${label}: nothing admitted or signed`);
  await started.close();
}

test('testnet pre-payment approval requires an admitted Listing and exact named kinds', { timeout: 3 * PAID_TIMEOUT_MS }, async (t) => {
  // A Listing CREATE that does not record this session's binding is not the seller's own Listing on this connection.
  await assertHeldWithoutAdmission(await purchaseWorld(t, { config: nullApproval }), 'another connection');
  // The admission's revocation marker read, after its Listing read, fails other than by missing the name index.
  await assertHeldWithoutAdmission(await admittedWorld(t), 'an unreadable marker', (world) => answerNth(world, markerSearch(world), 1,
    () => new Response(JSON.stringify({ result: 200, response: 'TEST not a page' })), { after: listingRead(world) }));
  // The admission's Listing read finds no program at the Listing's native address.
  await assertHeldWithoutAdmission(await admittedWorld(t), 'a native-address miss', (world) => answerNth(world, listingRead(world), 1, () => new Response('TEST not found', { status: 404 })));
  // An admission log that cannot be opened.
  const unlogged = await admittedWorld(t);
  mkdirSync(admissionPath(unlogged));
  await assertHeldWithoutAdmission(unlogged, 'an unwritable log');

  // A node read between the Vet CREATE's sign line and its key fails: the key is not asked, and the installed wallet releases the line.
  await assertReleasedBeforeKey(await admittedWorld(t));

  // The confirmation-phase Listing read of a signed but unsent Vet CREATE fails: nothing is broadcast, and the line stays held,
  // because the node was given the signed bytes to confirm.
  await assertConfirmationUnsent(await admittedWorld(t), (world) => answerNth(world, listingRead(world), 1, unavailable,
    { after: () => admissionRecords(world).some(({ phase }) => phase === 'sign-reread') }));
  // The same for a confirmation record the admission log cannot write.
  const proto = await fileHandlePrototype(join(privateDirectory(t), 'TEST-probe')), writeFile = proto.writeFile;
  let failures = 0;
  t.mock.method(proto, 'writeFile', function writeOnce(data, ...rest) {
    if (failures > 0 || !String(data).includes('"phase":"confirmation"')) return writeFile.call(this, data, ...rest);
    failures += 1;
    return Promise.reject(Object.assign(new Error('TEST write failed'), { code: 'EIO' }));
  });
  await assertConfirmationUnsent(await admittedWorld(t), () => {});
  assert.equal(failures, 1, 'the confirmation record was refused once');
});

// Starts `world`, fails the first node read after the job's first sign line and asserts that nothing was signed or sent and that the
// installed wallet released the line, with none left open.
async function assertReleasedBeforeKey(world) {
  const started = await world.start();
  answerNth(world, () => true, 1, unavailable, { after: () => signLines(world).length > 0 });
  await assert.rejects(started.buyer.admit(), 'the Vet write was not made');
  const [line] = signLines(world), row = world.ledger().rows.find(({ signAuthorized, approvalHash }) => signAuthorized && approvalHash === line.approvalHash);
  assert.equal(requestKind(line), 'CompositeVerificationRecord');
  assert.deepEqual([row.outcome, Boolean(row.walletAsked)], ['released', false], 'the line whose key was never asked is released');
  assert.deepEqual([openReservations(world), world.node.broadcasts.length], [[], 0], 'with nothing broadcast and no open reservation');
  await started.close();
}

// Starts `world`, runs `afterStart(world)`, which makes the next write's confirmation-phase admission fail, and asserts that the
// job's first Vet write was admitted before signing and never broadcast, and that its line, and no other, stays held as asked.
async function assertConfirmationUnsent(world, afterStart) {
  const started = await world.start();
  afterStart(world);
  await assert.rejects(started.buyer.admit(), 'the Vet write was not approved');
  const [line] = signLines(world);
  assert.deepEqual([requestKind(line), phasesOf(world, line)], ['CompositeVerificationRecord', ADMISSION_PHASES.slice(0, 2)], 'admitted before signing');
  assert.deepEqual(openReservations(world).map((row) => [row.approvalHash, row.walletAsked]), [[line.approvalHash, true]], 'the write the node has signed bytes of stays held');
  assert.equal(world.node.broadcasts.length, 0, 'with nothing broadcast');
  await started.close();
}

test('production still requires positive authenticated unrevoked Listing admission', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  // Without the policy, as in explicit manual mode, no testnet admission is installed: the Listing is not read for a write,
  // and the Vet write takes its exact manual ask.
  const world = await admittedWorld(t, { config: (config) => ({ ...config, sellerApproval: { mode: 'manual' } }) });
  world.manual.answer = () => false;
  const started = await world.start(), reads = world.listingProgram.reads;
  await assert.rejects(started.buyer.admit());
  assert.deepEqual(askedKinds(world), ['CompositeVerificationRecord']);
  assert.deepEqual([world.listingProgram.reads, admissionRecords(world).length, signLines(world).length, world.node.broadcasts.length], [reads, 0, 0, 0]);
});

test('an in-flight buyer enrollment read stops for its caller and admits nothing late', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t);
  let enrollment = null;
  await world.start({ afterFactory: (result) => { enrollment = result.participantImplementations; } });
  const held = holdNext(world, (row) => row.body?.params?.[0]?.message === 'getParticipantEnrollmentProof');
  const caller = new AbortController(), reason = new Error('TEST the buyer left');
  const read = enrollment.entriesFor(fixtureBuyer.claim, { sessionId: 'TEST-session', signal: caller.signal });
  read.catch(() => {});
  await held.reached;
  caller.abort(reason);
  // The caller is answered while the node's reply is still held.
  await assert.rejects(read, (error) => error.code === 'enrollment_unavailable' && error.cause === reason);
  held.release();
  await delay(WAIT_STEP_MS);
  assert.deepEqual([admissionRecords(world).length, ledgerLines(world).length, world.node.broadcasts.length], [0, 0, 0], 'the late reply admits nothing');
});

test('a buyer that abandons its context request while the enrollment read is held is answered at once, and the late reply admits nothing', { timeout: PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t), started = await world.start(), jobId = started.buyer.newJobId();
  const buyer = await hostBuyer(started.host, world.listing, { buyer: fixtureBuyer, seller: world.signer, clock: () => T0 }), issued = await buyer.challenge(jobId);
  assert.equal(issued.status, 200);
  const held = holdNext(world, (row) => row.body?.params?.[0]?.message === 'getParticipantEnrollmentProof');
  const caller = new AbortController(), reason = new Error('TEST the buyer left');
  const request = buyer.context(jobId, issued.body.sessionNonce, { signal: caller.signal });
  request.catch(() => {});
  await held.reached;
  caller.abort(reason);
  await assert.rejects(request, (error) => error === reason || error.cause === reason || error.name === 'AbortError', 'the buyer is answered while the node reply is held');
  held.release();
  await delay(WAIT_STEP_MS);
  assert.deepEqual([admissionRecords(world).length, ledgerLines(world).length, world.node.broadcasts.length], [0, 0, 0], 'the late reply admits nothing');
});

test('successive installed seller starts retain one write budget and refuse the next debit', { timeout: 2 * PAID_TIMEOUT_MS }, async (t) => {
  const sellerApproval = { mode: 'policy', maxWritesPerHour: 12 };
  const world = await admittedWorld(t, { config: config => ({ ...config, sellerApproval }), keepChain: true });
  const admission = createSellerContextAdmission({ evidencePath: ledgerPath(world), sellerApproval, now: () => T0 });
  assert.equal(await admission.reserve({ jobId: '01J8N4YV7YVYQ4DB7M8T000003', effect: 'a'.repeat(64), writes: 4, hold: 'TEST prior' }), null);
  const first = await world.start();
  await first.buyer.agree();
  await first.close();
  // The two Vet writes take the last two places in the unpaid share.
  const decided = policyLines(world).filter((line) => line.decision === 'approved');
  assert.deepEqual(decided.map(requestKind), ['CompositeVerificationRecord', 'CompositeVerificationRecord'], 'two decision lines');
  for (const line of decided) assert.equal(line.approvalHash, sha256(line.requestBytes), 'each for its exact bytes');
  const sent = world.node.broadcasts.length;
  const reopened = await purchaseWorld(t, { dataDirectory: world.dataDirectory, listingBinding: await sessionListingBinding(t) });
  const second = await reopened.start(), signatures = reopened.signatures.length;
  const decidedLines = policyLines(reopened).length;
  await assert.rejects(second.buyer.admit(OTHER_JOB), 'the next debit is refused');
  const refused = policyLines(reopened).at(-1);
  assert.equal(policyLines(reopened).length, decidedLines + 1, 'one refusal line');
  assert.deepEqual([refused.decision, refused.policyReason, refused.approvalHash, JSON.parse(refused.requestBytes).content.jobId],
    ['rejected', 'hourly-write-limit', sha256(refused.requestBytes), OTHER_JOB], 'for the next job\'s exact Vet write');
  assert.deepEqual([reopened.signatures.length, reopened.node.broadcasts.length, signLines(reopened).length], [signatures, sent, 2], 'with no further signature');
});

test('seller shutdown and startup retain the exact policy ledger and public listener', { timeout: 2 * PAID_TIMEOUT_MS }, async (t) => {
  const world = await admittedWorld(t, { keepChain: true });
  const first = await world.start();
  await paidJob(world, first);
  assert.deepEqual(openReservations(world), [], 'every paid write settled before the close');
  const { publicOrigin } = first.host;
  await first.close();
  const ledger = readFileSync(ledgerPath(world));
  const reopened = await purchaseWorld(t, { dataDirectory: world.dataDirectory, listingBinding: await sessionListingBinding(t) });
  const second = await reopened.start();
  assert.deepEqual(readFileSync(ledgerPath(reopened)), ledger, 'the restart keeps the ledger exactly');
  assert.deepEqual(openReservations(reopened), [], 'with nothing reopened');
  assert.equal(second.host.publicOrigin, publicOrigin, 'and serves the same public origin');
});
