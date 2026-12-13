// The lock-fence cut on the installed rejection world (disposition-world.mjs), driven to a full paid purchase with no conflicting
// evidence. The shared node holds the installed seller's first guarded Deliverable nonce read; while it is held the test process
// deletes the job's lock row from the seller's own state file, and then lets the node answer from its live ledger. Every read here
// is the test process reading the seller's files or the node's records; nothing is substituted for a seller or node answer.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SELLER_APPROVAL_LEDGER_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { addressForClaim } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { parsePolicyLedger } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { disposeInReverse } from './client-purchase.mjs';
import { dispositionCounts } from './disposition-counts.mjs';
import { openRejectionWorld } from './disposition-world.mjs';

// The seller's durable state file under its data directory, and how long a read waits for the seller's own write lock.
const STATE_FILE = join('seller', 'seller-state.sqlite');
const BUSY_TIMEOUT_MS = 1000;
// The session members the seller persists right before its guarded Deliverable submission: its pending delivery intent.
const INTENT_MEMBERS = Object.freeze(['deliverySentReport', 'deliverySubmitted', 'deliveryAdapter']);

// A one-shot hold on the seller's nonce reads, for the node's `beforeReply`. `arm({ ready })` starts a fresh handle `{ reached,
// release() }`: the first `getAddressNonce` request whose address `ready(address)` accepts (a synchronous check) is held, and
// `reached` resolves `{ address, body }` for it. `release()` lets the node answer and resolves `{ delivered }`, true once that
// answer was written and false when the seller closed the request first. `disarm()` stops matching and lets any held request go.
// At most one handle is armed; a later arm replaces it.
function createNoncePause() {
  let armed = null;
  const beforeReply = async ({ body, replied }) => {
    const call = body?.params?.[0], handle = armed;
    if (handle === null || body.method !== 'nodeCall' || call?.message !== 'getAddressNonce' || !handle.ready(call.data?.address)) return;
    armed = null;
    handle.replied = replied;
    handle.reach({ address: call.data.address, body });
    await handle.released;
  };
  const arm = ({ ready }) => {
    const handle = { ready, replied: null };
    handle.reached = new Promise((resolve) => { handle.reach = resolve; });
    handle.released = new Promise((resolve) => { handle.open = resolve; });
    armed = handle;
    return { reached: handle.reached, release: async () => { handle.open(); return { delivered: handle.replied === null ? false : await handle.replied }; } };
  };
  const disarm = () => { armed?.open(); armed = null; };
  return { beforeReply, arm, disarm };
}

// `read(db)` over a new connection to the seller's state file in `dataDirectory`, closed afterwards.
function withStateFile(dataDirectory, read) {
  const db = new DatabaseSync(join(dataDirectory, STATE_FILE));
  try {
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    return read(db);
  } finally { db.close(); }
}

// Every job the seller stored in `dataDirectory`: `{ jobId, revision, session }`, the row's numeric revision and the session its
// signed envelope carries (read without checking the signature; the tests only compare reads).
const readJobSessions = (dataDirectory) => withStateFile(dataDirectory, (db) => db.prepare('SELECT job, revision, value FROM seller_jobs ORDER BY job').all()
  .map(({ job, revision, value }) => ({ jobId: job, revision: Number(revision), session: JSON.parse(value).payload.body.session })));

// The lock row `{ owner, pid }` that holds job `jobId` in the seller's state file, or null when none does.
const readJobHolder = (dataDirectory, jobId) => withStateFile(dataDirectory, (db) => {
  const row = db.prepare('SELECT owner, pid FROM seller_locks WHERE job=?').get(jobId);
  return row === undefined ? null : { owner: row.owner, pid: Number(row.pid) };
});

// Deletes the lock row of job `jobId` from the seller's state file, as a lost fence leaves it; returns the number of rows deleted.
const dropJobFence = (dataDirectory, jobId) => withStateFile(dataDirectory, (db) => Number(db.prepare('DELETE FROM seller_locks WHERE job=?').run(jobId).changes));

/** The intent members of `session`, each null when absent. */
export const retainedIntent = (session) => Object.fromEntries(INTENT_MEMBERS.map((name) => [name, structuredClone(session[name] ?? null)]));

// The sign-authorization rows (`parsePolicyLedger` rows) of the complete lines of the seller's approval ledger at `ledgerPath`.
function readDecisionRows(ledgerPath) {
  const text = readFileSync(ledgerPath, 'utf8');
  return parsePolicyLedger(text.slice(0, text.lastIndexOf('\n') + 1)).rows.filter((row) => row.signAuthorized === true);
}

// What the parent reads of the seller and the node at one moment: the stored jobs, the first job's lock row, the node's snapshot,
// the sign decisions, and the broadcasts the node received from `sellerAddress`.
function sellerReads({ dataDirectory, node, ledgerPath, sellerAddress }) {
  const jobs = readJobSessions(dataDirectory);
  const sellerBroadcasts = node.writeRecords().filter((record) => JSON.parse(record.signedTransaction ?? 'null')?.content?.from === sellerAddress);
  return { jobs, holder: jobs.length === 1 ? readJobHolder(dataDirectory, jobs[0].jobId) : null, snapshot: node.snapshot(), decisions: readDecisionRows(ledgerPath),
    sellerBroadcasts: sellerBroadcasts.map((record) => record.txHash) };
}

// True when the seller stored exactly one job and its session holds every intent member.
function intentRetained(dataDirectory) {
  const jobs = readJobSessions(dataDirectory);
  return jobs.length === 1 && INTENT_MEMBERS.every((name) => jobs[0].session[name] != null);
}

/**
 * Opens the installed rejection world for test `t` (every closer runs after it, last first) with the nonce pause on its node, and
 * drives one purchase in the buyer child with the driver's single-claim stop while the operator approves the seller's held writes.
 * The pause holds the seller's first nonce read after the job's session holds the intent; at it the parent reads the seller's state,
 * deletes the job's lock row and releases the read. Resolves `{ world, opened, sellerAddress, counts, before, prepared,
 * reached, atPause, dropped, delivered, completed, approved, afterAnswer, read }`: `reached` is null when the purchase ended before
 * the pause, and then `atPause`, `dropped` and `delivered` are absent; `read()` takes the same reads as `atPause` again.
 */
export async function runFenceCut(t) {
  const closers = [], pause = createNoncePause();
  t.after(() => disposeInReverse(closers));
  closers.push({ name: 'pause', close: () => pause.disarm() });
  const world = await openRejectionWorld({ close: (name, close) => closers.push({ name, close }), beforeReply: pause.beforeReply, delegatedSessions: false });
  const { buyer, node, install } = world, dataDirectory = install.dataDirectory, sellerAddress = addressForClaim(world.sellerClaim);
  const ledgerPath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), read = () => sellerReads({ dataDirectory, node, ledgerPath, sellerAddress });
  const counts = () => dispositionCounts({ node, sellerLedgerPath: ledgerPath, buyerEventsPath: world.paths.buyerEventsPath });
  const opened = await buyer.call({ type: 'open', access: 'installed' });
  const before = node.snapshot(), first = pause.arm({ ready: (address) => address === sellerAddress && intentRetained(dataDirectory) });
  const { result, approved } = await world.approving(async () => {
    const from = buyer.messages.length;
    buyer.send({ type: 'complete', stopAfterFirstClaim: true });
    const ended = buyer.waitFor('complete', from), reached = await Promise.race([first.reached, ended.then(() => null)]);
    if (reached === null) return { reached, prepared: await buyer.waitFor('prepared', from), completed: await ended };
    const atPause = read(), dropped = atPause.jobs.length === 1 ? dropJobFence(dataDirectory, atPause.jobs[0].jobId) : 0;
    const { delivered } = await first.release();
    return { reached, atPause, dropped, delivered, prepared: await buyer.waitFor('prepared', from), completed: await ended };
  });
  return { world, opened, sellerAddress, counts, before, ...result, approved, afterAnswer: read(), read };
}
