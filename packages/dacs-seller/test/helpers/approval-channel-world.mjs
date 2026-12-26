// Unshipped test world for the operator's approval channel: a private data directory, the channel opened over it with a wall
// and a monotonic clock the test sets and a poll timer the test ticks, and the real policy and manual approvers over the
// world's own ledger, composed as `start` composes them; and the abort server over such a directory with a ticked timer. The policy resolves purchases with sellerRecordsPurchaseResolver over the
// world's own session table (d5-policy-fixtures.mjs), so a commitment of an unpaid job is held for the operator.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApprovalChannel, serveApprovalAborts } from '../../src/cli/approval-channel.mjs';
import { abortRecord, approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } from '../../src/cli/approval-files.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from '../../src/cli/config.mjs';
import { runAheadApproval, runAheadOperation } from '../../src/devnet-demo/create-operation.mjs';
import { publishFileExclusive } from '../../src/devnet-demo/durable-file.mjs';
import { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger } from '../../src/devnet-demo/operator-approval.mjs';
import { address, artifactAuthority, deliveredHashFor, JOBS, pin, seller, buyer, sourceBinding, T0 } from './d5-policy-fixtures.mjs';

const MAX_TOTAL_OS = '10000000000';
// How many event-loop turns a bounded wait gives file operations and their syncs before it fails the test.
const WAIT_TURNS = 200_000;

/** A purchase the seller's records show as agreed and unpaid, whose cancellation is unknown: its commitment is held. */
export const unpaidPurchase = () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64),
  amountOs: '1000000000', paymentObserved: false, paymentTxRef: null, prePaymentOpen: null });

/** A new private (0700) data directory, removed after the test. */
export function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-approval-channel-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Waits, a bounded number of event-loop turns and with no timer, until `check()` answers truthy; resolves that answer. */
export async function until(check, what = 'the expected state') {
  for (let turn = 0; turn < WAIT_TURNS; turn += 1) {
    const answer = await check();
    if (answer) return answer;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`TEST ${what} was not reached`);
}

/** Records whether `promise` has settled and how, without consuming its rejection. */
export function watched(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  state.done = promise.then((value) => { Object.assign(state, { settled: true, value }); }, (error) => { Object.assign(state, { settled: true, error }); });
  return state;
}

/**
 * A job's operation scope for an ask: `run(work)` runs `work()` as an ask ahead of its pass for the job, ended by `endSignal`.
 * `close()` makes its current authorization throw, as a released job hold or a compensated admission does.
 */
export function jobOperation(endSignal, { operationId = 'TEST-operation-1', operationClass = 'job-create', currentAuthorization } = {}) {
  const job = { open: true, checks: 0 };
  const check = currentAuthorization ?? (() => {
    job.checks += 1;
    if (!job.open) throw Object.assign(new Error('TEST the job is no longer held'), { code: 'job_not_held' });
    return true;
  });
  job.run = (work) => runAheadOperation({ operationId, operationClass, currentAuthorization: check }, () => runAheadApproval({ signal: endSignal }, work));
  job.close = () => { job.open = false; };
  return job;
}

/** The path of the abort request file `name` in `dataDirectory`. */
export const abortPath = (dataDirectory, name) => join(approvalPaths(dataDirectory).aborts, name);

/** Writes an abort request file `name` (the job's own name by default) holding `record` (the job's abort record by default). */
export function requestAbort(dataDirectory, jobId, { name = `${jobId}.json`, record = abortRecord(jobId, T0) } = {}) {
  mkdirSync(approvalPaths(dataDirectory).aborts, { recursive: true, mode: 0o700 });
  writeFileSync(abortPath(dataDirectory, name), JSON.stringify(record));
}

/**
 * The abort server over `dataDirectory`'s aborts/ (created here) with a poll timer the test ticks, stopped after the test. Each
 * compensation call is counted in `calls` and answered by `answer(jobId)`. Returns `{ served, calls, tick() }`; `tick()` runs
 * one later pass and resolves once it settled.
 */
export function abortServer(t, dataDirectory, answer = async () => ({ code: 'unknown_job' })) {
  mkdirSync(approvalPaths(dataDirectory).aborts, { recursive: true, mode: 0o700 });
  const calls = [], stopping = new AbortController(), timer = { ticks: [], every(ms, run) { this.ticks.push(run); return () => {}; } };
  const served = serveApprovalAborts({ dataDirectory, signal: stopping.signal, timer,
    requestCompensation: async (jobId, options) => { calls.push({ jobId, options }); return answer(jobId); } });
  served.initial.catch(() => {});
  t.after(() => { stopping.abort(); return served.closed; });
  return { served, calls, tick: () => timer.ticks.at(-1)() };
}

/**
 * Opens the channel world over `dataDirectory` (a new private one by default). Resolves `{ dataDirectory, paths, clock, timer,
 * lifecycle, channel, seen, policy, manual, composed(mode), tick(), reopen(), pendingIds(), summary(id), decide(...), ledger() }`:
 * `clock.wallMs` and `clock.monoMs` are the channel's clocks; `tick()` runs one poll and resolves once it settled; `seen` lists
 * every authorize record the channel received; `reopen()` closes the channel and opens a new one over the same directory and
 * clocks, as a restart does; `afterAnswer(answer, record)`, when set, runs after the channel answered and before the manual
 * approver records it; `decide(approvalId, approvalHash, decision, { decidedAt, record })` publishes a decision file as the
 * operator's command does; `ledger()` is the parsed approval ledger, or null before its first line.
 */
export async function channelWorld(t, { dataDirectory = privateDirectory(t), resolvePurchase = unpaidPurchase, ledgerRetryMs = 1 } = {}) {
  const clock = { wallMs: T0, monoMs: 1_000, wall: () => clock.wallMs, monotonic: () => clock.monoMs };
  const world = { dataDirectory, paths: approvalPaths(dataDirectory), clock, seen: [] };
  const evidencePath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const open = async () => {
    world.timer = { ticks: [], cancelled: 0, every(ms, run) { this.ticks.push(run); return () => { this.cancelled += 1; }; } };
    world.lifecycle = new AbortController();
    world.channel = await openApprovalChannel({ dataDirectory, signal: world.lifecycle.signal, clock, timer: world.timer });
    const channel = world.channel;
    t.after(() => channel.close());
    const settings = { maxTotalOs: MAX_TOTAL_OS, evidencePath, now: () => clock.wallMs };
    world.policy = createExactOperatorApproval({ ...settings, sellerApproval: { mode: 'policy' }, ledgerRetryMs,
      policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => resolvePurchase(), paymentPhaseIndex: () => 2,
        deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor } });
    world.manual = createExactOperatorApproval({ ...settings, sellerApproval: { mode: 'manual' }, signal: world.lifecycle.signal,
      authorize: async (record, onApproval) => {
        world.seen.push(record);
        const answer = await channel.authorize(record, onApproval);
        await world.afterAnswer?.(answer, record);
        return answer;
      } });
    t.after(() => Promise.allSettled([world.policy.stop(), world.manual.stop()]));
  };
  await open();
  world.composed = (mode = 'policy') => composeSellerApproval({ mode, policy: world.policy, manual: world.manual });
  world.tick = () => world.timer.ticks.at(-1)();
  world.reopen = async () => { await world.channel.close(); await open(); };
  world.pendingIds = () => (existsSync(world.paths.pending) ? readdirSync(world.paths.pending).map(approvalIdOfName).filter(Boolean) : []);
  world.summary = (approvalId) => parseAskSummary(readFileSync(join(world.paths.pending, `${approvalId}.json`)));
  world.nextAsk = async (known = []) => until(() => world.pendingIds().find((id) => !known.includes(id)), 'a new pending ask');
  world.decide = (approvalId, approvalHash, decision = 'approve', { decidedAt = clock.wallMs, record } = {}) =>
    publishFileExclusive(join(world.paths.decisions, `${approvalId}.json`), JSON.stringify(record ?? decisionRecord({ approvalId, approvalHash, decision, decidedAt })));
  world.ledger = () => (existsSync(evidencePath) ? parsePolicyLedger(readFileSync(evidencePath, 'utf8')) : null);
  world.ledgerLines = () => (existsSync(evidencePath) ? readFileSync(evidencePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return world;
}
