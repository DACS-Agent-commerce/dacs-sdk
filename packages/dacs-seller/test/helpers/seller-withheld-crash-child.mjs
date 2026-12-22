// Unshipped test child: opens the Listing world of seller-withheld-world.mjs in the directory given as the second argument, over
// the scripted node kept in the state file given as the third, runs MODE (the first argument) and writes its report (JSON) to
// the file given as the fourth. POINT (the fifth) is the 1-based call a cut mode acts at, counted from the resume's start. Modes:
// - 'rehold': publishes the Listing with its first CREATE broadcast withheld by the re-applied purchase hold, reports, exits 0;
// - 'stop': publishes with the host stop check reading the operator's stop, requested as the node answers the first confirmTx;
//   reports the history and an active read's answer, then is killed;
// - 'resume': the explicit Listing resume, traced (traceResume); reports its events, exits 0;
// - 'resume-stopped': requests the operator's stop, then the explicit Listing resume; reports its refusal, exits 0;
// - 'stop-in-final-check' and 'stop-in-reopen': the explicit Listing resume, with the operator's stop requested inside the
//   POINT-th host stop check (which still answers not stopped) or the POINT-th node request; reports the refusal, exits 0;
// - 'kill-before-withheld': as 'stop', and killed as its dispatch-withheld history record is about to be inserted;
// - 'kill-at-confirm': publishes, and is killed when the node receives the first confirmTx, before it answers;
// - 'kill-at-hook': the explicit Listing resume, killed at the POINT-th node request;
// - 'kill-at-broadcast': the explicit Listing resume, killed once the node applied its broadcastTx, before the answer arrives.
import { mock } from 'node:test';
import { writeFileSync } from 'node:fs';
import { StatementSync } from 'node:sqlite';

const [mode, directory, stateFile, reportFile, pointText] = process.argv.slice(2);
const MODES = ['rehold', 'stop', 'resume', 'resume-stopped', 'stop-in-final-check', 'stop-in-reopen', 'kill-before-withheld', 'kill-at-confirm', 'kill-at-hook', 'kill-at-broadcast'];
if (!MODES.includes(mode)) throw new TypeError(`unknown mode ${mode}`);
const point = Number(pointText);
const killNow = () => process.kill(process.pid, 'SIGKILL');
const report = (value) => writeFileSync(reportFile, JSON.stringify(value));

if (mode === 'kill-before-withheld') {
  // The durable journal inserts each record with one prepared statement; the dispatch-withheld history insert is cut here.
  const run = StatementSync.prototype.run;
  StatementSync.prototype.run = function cutWithheldInsert(...args) {
    if (this.sourceSQL.startsWith('INSERT INTO records') && String(args[0]).startsWith('eb/') && JSON.parse(args[2]).state === 'dispatch-withheld') killNow();
    return Reflect.apply(run, this, args);
  };
}
const { replayNode } = await import('./seller-node-wallet-world.mjs');
const { listingResumeWorld, traceResume } = await import('./seller-withheld-world.mjs');
const { requestStop, stopRequested } = await import('../../src/devnet-demo/stop-request.mjs');

// The child is killed or exits, so the worlds' cleanups never run: a test context whose after() keeps nothing.
const context = { after() {}, mock };
const publishes = ['rehold', 'stop', 'kill-before-withheld', 'kill-at-confirm'].includes(mode), stops = ['stop', 'kill-before-withheld'].includes(mode);
const w = await listingResumeWorld(context, { directory, node: replayNode(stateFile), journalMode: publishes ? 'create' : 'open', ...(stops ? { stopped: stopRequested } : {}) });
const state = async () => {
  const history = await w.history();
  return { pid: process.pid, effects: w.effects(), states: history.map((record) => record.state), causes: history.map((record) => record.cause?.code ?? null),
    passes: history.map((record) => record.passId), eligibility: await w.eligibility(), rows: await w.rows(), retained: await w.retained(), signedRecord: await w.signedRecord(),
    broadcasts: w.node.broadcasts };
};
const refusal = (outcome) => (outcome.error ? { code: outcome.error.code ?? null, message: outcome.error.message } : null);

// Counts from the resume's start: the host stop checks and the node requests.
let stopChecks = 0, requests = 0;
if (mode === 'stop-in-final-check') w.onStop(() => { if (++stopChecks === point) requestStop(); });
if (mode === 'stop-in-reopen') w.onNode(() => { if (++requests === point) requestStop(); });
if (mode === 'kill-at-hook') w.onNode(() => { if (++requests === point) killNow(); });
if (mode === 'kill-at-confirm') w.onNode((message) => { if (message === 'confirmTx') killNow(); });
if (stops) w.onNode((message) => { if (message === 'confirmTx' && !stopRequested()) requestStop(); });
if (mode === 'kill-at-broadcast') {
  // The node applies the broadcast before the process dies, as a send that reached the node and whose answer was lost.
  const intercept = w.node.intercept;
  w.node.intercept = async (row) => {
    if (row.body?.params[0]?.extra !== 'broadcastTx') return intercept(row);
    const tx = row.body.params[0].data.response.data.transaction;
    w.node.broadcasts.push(structuredClone(tx));
    w.node.applied.set(tx.hash, structuredClone(tx)); w.node.nonce = tx.content.nonce; w.node.save();
    return killNow();
  };
}

if (mode === 'rehold') {
  const outcome = await w.withhold();
  report({ ...await state(), refusal: refusal(outcome), approvals: w.approvals() });
} else if (publishes) {
  const outcome = await w.publish();
  const read = await w.anchor.read({ logicalAddress: await w.logicalAddress(), artifact: await w.listing(), artifactKind: 'Listing' }, { resend: true, authorizeResend: () => true })
    .then((answer) => ({ status: answer.status }), (error) => ({ code: error.code ?? null }));
  report({ ...await state(), refusal: refusal(outcome), read, stopped: stopRequested() });
  killNow();
} else if (mode === 'resume') {
  const trace = traceResume(w);
  await trace.start();
  const outcome = await w.resume();
  report({ ...await state(), refusal: refusal(outcome), events: trace.events });
} else {
  if (mode === 'resume-stopped') requestStop();
  const outcome = await w.resume();
  report({ ...await state(), refusal: refusal(outcome) });
}
process.exit(0);
