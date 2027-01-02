// `dacs-seller approvals`: the operator's side of the approval files the running host reads. It lists the host's live asks and
// the held attempts in the approval ledger, and publishes decisions and abort requests, each once and never replaced. It never
// writes the ledger and never removes a file: only the running host records an answer, closes an ask or serves an abort. Every
// directory, file and ledger it reads is bounded before it is parsed, and a bound shows as incomplete, never as healthy.
import { constants, open } from 'node:fs/promises';
import { join } from 'node:path';
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { SELLER_SENTENCES } from '../dacs/negotiation-rules.mjs';
import { publishFileExclusive, syncDirectory } from '../devnet-demo/durable-file.mjs';
import { heldPolicyBudget, parsePolicyLedger, withContextHolds } from '../devnet-demo/operator-approval.mjs';
import { SELLER_STATE_LOCK_FILE, sellerStateHolderState } from '../devnet-demo/seller-state-lock.mjs';
import { OperationError } from '../operations.mjs';
import { createPrivateDirectory, isPrivateDirectory } from '../private-directory.mjs';
import { abortRecord, approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } from './approval-files.mjs';
import { SELLER_APPROVAL_LEDGER_FILE, readBoundSellerConfig } from './config.mjs';
import { APPROVAL_SUMMARY_MAX_BYTES, REPORT_LEDGER_MAX_BYTES, escapeRawControls, filesystemCause, readBoundedDirectory, readBoundedFile } from './report-limits.mjs';
import { installedRelays } from '@kynesyslabs/dacs/wire';
import { parseTalkAction } from './talk-requests.mjs';
import { usageError } from './usage-error.mjs';

const REPORT_FORMAT = 'dacs-seller-approvals/v1';
const HASH = /^[0-9a-f]{64}$/;
// The ledger is read in pieces of this size, so a small ledger never costs a buffer of the whole bound.
const LEDGER_READ_CHUNK_BYTES = 1_048_576;
// A link is ELOOP and a FIFO never blocks the open.
const LEDGER_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OVER_BOUND = Object.freeze({ state: 'incomplete', cause: 'report_limit_exceeded' });
const MISSING = Object.freeze({ state: 'missing' });
const USAGE = 'approvals takes list, approve <approvalHash|approvalId>, decline <approvalHash|approvalId> or abort <jobId>';

const refusal = (code, details) => new OperationError(code, code, details);
const unavailable = (cause) => Object.assign(new Error('seller_data_directory_unavailable', { cause }), { code: 'seller_data_directory_unavailable' });
const isApprovalId = (text) => approvalIdOfName(`${text}.json`) === text;
const okSection = (entries) => ({ state: 'ok', entries });

// The subcommand and its operands, checked before any file is opened.
function parseOperands([action, operand, ...rest] = []) {
  if (action === 'talk' && installedRelays.length === 1) return { action, operand: parseTalkAction([operand, ...rest]) };
  if (rest.length === 0 && operand === undefined && action === 'list') return { action };
  const valid = rest.length === 0 && ((action === 'abort' && isCanonicalJobId(operand ?? ''))
    || ((action === 'approve' || action === 'decline') && (isApprovalId(operand) || HASH.test(operand ?? ''))));
  if (!valid) throw usageError(USAGE);
  return { action, operand };
}

// The state lock's holder state word; a lock read over its bound or unreadable is that state, never `held`.
async function hostState(dataDirectory) {
  const read = await readBoundedFile(join(dataDirectory, SELLER_STATE_LOCK_FILE));
  if (read.state !== 'ok' && read.state !== 'missing') return read.state;
  return sellerStateHolderState(dataDirectory, read.state === 'ok' ? read.bytes.toString('utf8') : null).state;
}

// The ask summary published as `pending/<approvalId>.json`, null when there is none for that id, or OVER_BOUND for one over its bound.
async function readAsk(pending, approvalId) {
  const read = await readBoundedFile(join(pending, `${approvalId}.json`));
  if (read.state === 'incomplete' || (read.state === 'ok' && read.bytes.length > APPROVAL_SUMMARY_MAX_BYTES)) return OVER_BOUND;
  const summary = read.state === 'ok' ? parseAskSummary(read.bytes) : null;
  return summary?.approvalId === approvalId ? summary : null;
}
const askIds = (listing) => listing.entries.filter(({ kind }) => kind === 'file').map(({ name }) => approvalIdOfName(name)).filter((id) => id !== null);

async function asksSection(pending) {
  const listing = await readBoundedDirectory(pending);
  if (listing.state === 'missing') return okSection([]);
  if (listing.state !== 'ok') return listing;
  const entries = [];
  for (const approvalId of askIds(listing)) {
    const summary = await readAsk(pending, approvalId);
    if (summary === OVER_BOUND) return OVER_BOUND;
    entries.push(summary === null ? { approvalId, unreadable: true } : { approvalId, approvalHash: summary.approvalHash, attemptId: summary.attemptId,
      artifactKind: summary.artifactKind, jobId: summary.jobId, totalOs: summary.totalOs, expiresAt: summary.expiresAt });
  }
  return okSection(entries);
}

// Reads the regular ledger file at `path` to its end, never following a link: its size is checked first, and one read may return
// fewer bytes than asked before the end, so only a read of 0 bytes ends it. More than REPORT_LEDGER_MAX_BYTES is OVER_BOUND, and
// no prefix is kept. Resolves `{ state: 'ok', text }`, MISSING, OVER_BOUND or `{ state: 'unreadable', cause }`.
export async function readLedger(path) {
  let handle;
  try {
    handle = await open(path, LEDGER_READ_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile()) return { state: 'unreadable', cause: 'not-file' };
    if (stat.size > REPORT_LEDGER_MAX_BYTES) return OVER_BOUND;
    const chunks = [];
    for (let total = 0; ;) {
      const chunk = Buffer.allocUnsafe(Math.min(LEDGER_READ_CHUNK_BYTES, REPORT_LEDGER_MAX_BYTES + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) return { state: 'ok', text: Buffer.concat(chunks, total).toString('utf8') };
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
      if (total > REPORT_LEDGER_MAX_BYTES) return OVER_BOUND;
    }
  } catch (error) {
    return error?.code === 'ENOENT' ? MISSING : { state: 'unreadable', cause: filesystemCause(error) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Status must also check ended approvals before reporting a signed CREATE as held.
export async function readStatusApprovals(dataDirectory, snapshot) {
  const read = snapshot ?? await readLedger(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
  if (read.state === 'missing') return [];
  if (read.state !== 'ok') throw new Error('seller approval ledger is unreadable');
  return parsePolicyLedger(read.text).rows;
}

// The held attempts not yet finished: open attempts and sign-authorized held reservations, one entry per attempt.
async function heldSection(dataDirectory) {
  const read = await readLedger(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
  if (read.state === 'missing') return { held: okSection([]), hourly: null };
  if (read.state !== 'ok') return { held: read, hourly: null };
  let rows;
  try { ({ rows } = parsePolicyLedger(read.text)); }
  catch { return { held: { state: 'unreadable', cause: 'seller_policy_ledger_unreadable' }, hourly: null }; }
  const held = new Map();
  for (const row of rows) {
    if (row.held !== true || row.decision !== 'approved' || row.outcome !== null || (row.openAttempt === true && held.has(row.attemptId))) continue;
    held.set(row.attemptId, { attemptId: row.attemptId, approvalHash: row.approvalHash, jobId: row.jobId, artifactKind: row.artifactKind, totalOs: row.totalOs, recordedAt: row.recordedAt });
  }
  const ledger = withContextHolds(rows), at = Date.now();
  const usage = phase => {
    const { writes, totalOs } = heldPolicyBudget(ledger, at, phase);
    return { writes, totalOs: totalOs.toString() };
  };
  return { held: okSection([...held.values()]), hourly: { before: usage('before'), after: usage('after') } };
}

async function list(dataDirectory, paths, stdout, config) {
  const [host, asks, { held, hourly }, talks] = await Promise.all([
    hostState(dataDirectory), asksSection(paths.pending), heldSection(dataDirectory), config.negotiation && installedRelays.length === 1
      ? import('./talk-approvals.mjs').then(({ talkReport }) => talkReport(dataDirectory, Date.now(), config)) : null,
  ]);
  const complete = asks.state === 'ok' && held.state === 'ok' && (!talks || (talks.state === 'ok' && talks.held === 0));
  const report = { format: REPORT_FORMAT, host, complete, asks, held, hourly, ...(talks && { talks }) };
  stdout.write(`${talks ? escapeRawControls(JSON.stringify(report)) : JSON.stringify(report)}\n`);
}

// The one open ask `operand` (an approvalId or an approval hash) names, else a refusal.
async function openAsk(pending, operand) {
  if (isApprovalId(operand)) {
    const summary = await readAsk(pending, operand);
    if (summary === null || summary === OVER_BOUND) throw refusal('approval_not_open');
    return summary;
  }
  const listing = await readBoundedDirectory(pending);
  if (listing.state === 'incomplete') throw refusal('report_limit_exceeded');
  const matches = [];
  for (const approvalId of listing.state === 'ok' ? askIds(listing) : []) {
    const summary = await readAsk(pending, approvalId);
    if (summary !== OVER_BOUND && summary?.approvalHash === operand) matches.push(summary);
  }
  if (matches.length === 0) throw refusal('approval_not_open');
  if (matches.length > 1) throw Object.assign(refusal('approval_ambiguous'), { approvalIds: matches.map((summary) => summary.approvalId).sort() });
  return matches[0];
}

// Publishes `record` at `path` once; false when a file is already there. A filesystem failure keeps its cause.
async function publish(path, record) {
  try { return await publishFileExclusive(path, JSON.stringify(record)); } catch (cause) { throw unavailable(cause); }
}

async function decide(dataDirectory, paths, decision, operand, stdout) {
  if (await hostState(dataDirectory) !== 'held') throw refusal('approval_host_not_running');
  const { approvalId, approvalHash } = await openAsk(paths.pending, operand);
  if (!isPrivateDirectory(paths.decisions)) throw refusal('data_directory_unsafe', 'not-private');
  const record = decisionRecord({ approvalId, approvalHash, decision, decidedAt: Date.now() });
  if (!await publish(join(paths.decisions, `${approvalId}.json`), record)) throw refusal('approval_already_decided');
  stdout.write(`${JSON.stringify(record)}\n`);
}

// A request made before any host started creates the two directories it needs, each private, with its parent synced.
async function requestAbort(dataDirectory, paths, jobId, stdout) {
  for (const [directory, parent] of [[paths.root, dataDirectory], [paths.aborts, paths.root]]) {
    await createPrivateDirectory(directory);
    try { await syncDirectory(parent); } catch (cause) { throw unavailable(cause); }
  }
  if (!await publish(join(paths.aborts, `${jobId}.json`), abortRecord(jobId, Date.now()))) throw refusal('approval_abort_already_requested');
  stdout.write(`${JSON.stringify({ jobId, requested: true })}\n`);
}

/**
 * Runs `approvals <operands>` over the canonical `dataDirectory`, writing one JSON line to `stdout`:
 * - `list` prints `{ format: 'dacs-seller-approvals/v1', host, complete, asks, held, hourly }`: `host` is the state lock's holder state
 *   (`absent`, `held`, `exited`, `doubt`, or `incomplete`/`unreadable` for a lock it could not read); `asks` and `held` are each
 *   `{ state: 'ok', entries }`, `{ state: 'incomplete', cause: 'report_limit_exceeded' }` or `{ state: 'unreadable', cause }`, and
 *   `complete` also requires a readable talk report without held jobs when present. `hourly` shows writes and totalOs before and after payment, or null without a readable ledger.
 * - `talk` publishes a local decision or job Stop separately from the write approval channel.
 * - `approve|decline <approvalId|approvalHash>` publishes the decision of the one open ask it names and prints it, only while a
 *   running host holds the state lock;
 * - `abort <jobId>` publishes the request that the host compensate that job's context admission and prints `{ jobId, requested:
 *   true }`; a host that is not running delivers it when it next starts, before it listens.
 * Throws `cli_usage` for other operands before any file opens; readBoundSellerConfig's refusals before anything else is read;
 * approval_host_not_running, approval_not_open, approval_ambiguous (with the sorted `approvalIds`), report_limit_exceeded,
 * approval_already_decided, approval_abort_already_requested, data_directory_unsafe and seller_data_directory_unavailable (with
 * the filesystem error as `cause`).
 */
export async function runApprovals({ dataDirectory, stdout, operands }) {
  const { action, operand } = parseOperands(operands);
  const config = await readBoundSellerConfig(dataDirectory);
  if (action === 'talk') {
    if (!config.negotiation) throw usageError(USAGE);
    const { requestTalkAction } = await import('./talk-approvals.mjs');
    const result = await requestTalkAction(dataDirectory, operand);
    // A repeated answer that the worker already refused says why once more.
    const sentence = result.ok !== true && Object.hasOwn(SELLER_SENTENCES, result.code) && SELLER_SENTENCES[result.code];
    if (sentence) throw Object.assign(refusal('changed'), { sentence });
    if (result.ok !== true) throw refusal('store');
    stdout.write(JSON.stringify({ requested: true }) + '\n');
    return;
  }
  const paths = approvalPaths(dataDirectory);
  if (action === 'list') return list(dataDirectory, paths, stdout, config);
  if (action === 'abort') return requestAbort(dataDirectory, paths, operand, stdout);
  return decide(dataDirectory, paths, action, operand, stdout);
}
