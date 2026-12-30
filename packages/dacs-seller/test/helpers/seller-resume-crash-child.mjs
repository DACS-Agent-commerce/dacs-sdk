// Unshipped test child: opens the commitment resume world of seller-resume-host-world.mjs over the data and Vet directories given
// as the second and third arguments and the scripted node kept in the state file given as the fourth, runs MODE (the first
// argument) and writes its report (JSON) to the file given as the fifth. The sixth is the JSON input of the mode. Modes:
// - 'claim-then-die': the input is `{ kept, jobId, nonce, payment }` (`kept` an earlier world's snapshot); sends the job's commitment
//   request (with `payment`, the logical address of a withheld payments CREATE, a payments request over that CREATE instead) with an
//   explicit resume proof of `nonce`, and is killed as the sync of the proof ledger's directory completes after the proof's file was
//   linked there: the proof is durably used and nothing was registered yet. Exits 1 if it was never killed;
//   With `windowed: true` the node names its reference block window (asked-line-deployment.mjs);
// - 'host-stop': the input is `{ jobId }`; drives a new job to its commitment request with KILL written into the data directory as
//   the node answers the commitment CREATE's first confirmTx, reports the answer the buyer then loses, the world's snapshot and the
//   commitment's history, and is killed;
// - 'vet-stop': the input is `{ jobId }`; the same for a new job's first context request, with the context capability's Vet resume
//   members and KILL written as the node answers the first confirmTx of the seller's Vet CREATE; the report also holds the accepted
//   request's body.
// - 'vet-die': the input is `{ jobId, at, lands }`; sends a new job's first context request and is killed as the node gets the seller Vet
//   CREATE's `at` request: 'confirmTx' is after its signature was saved and before it was sent, 'broadcastTx' after it was sent and before
//   its answer was saved (with `lands` the CREATE lands). The report holds the signed request and the world's snapshot;
// - 'acknowledged-then-die': the input is `{ kept, jobId, nonce }`; sends the job's commitment request with an explicit resume
//   proof of `nonce`, and is killed as soon as the resume pass's own acknowledged check returned true for the node's accepted
//   reopen answer, before the boundary could record the resume. The report says so;
// - 'resumed-write-die': the same request, killed as the suspension store opens the file of its next record (the resume's),
//   after the node accepted the reopen. Both exit 1 if they were never killed;
// - 'included-before-settlement': resumes a withheld policy commitment and is killed after inclusion, before its approval completion;
// - 'withheld-then-die': the input is `{ jobId }`; in policy mode, withholds a new job's commitment, reports the world's snapshot and
//   the commitment's saved states, and is killed;
// - 'challenge-then-die': the input is `{ kept, jobId, retiredJob, advanceMs, deadlineSecAfterCommit }`; opens the saved world,
//   advances the clock by `advanceMs`, answers a challenge for `jobId`, reports the status, row counts for `retiredJob` before
//   and after the challenge, and the world's snapshot, and is killed with the database left open;
// - 'policy-resume': the input is `{ kept, jobId, scope, head }`; in policy mode over a node whose last block is `head`, sends the job's commitment
//   request with an explicit resume proof and reports the answer and the node's counts, or the code by which the directory was not opened.
// The anchor's runCreate spy is loaded first, so the resume pass's input can be wrapped where the anchor is assembled.
import { runCreateHooks } from './anchor-run-create-spy.mjs';
import { mock } from 'node:test';
import { readdirSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { compositeVerificationAddress, finalityCommitmentAddress } from '@kynesyslabs/dacs';

const [mode, dataDirectory, vetDirectory, stateFile, reportFile, inputText] = process.argv.slice(2);
const RESUME_CUTS = ['acknowledged-then-die', 'resumed-write-die'];
if (!['claim-then-die', 'host-stop', 'vet-stop', 'vet-die', 'included-before-settlement', 'withheld-then-die', 'challenge-then-die', 'policy-resume', ...RESUME_CUTS].includes(mode)) throw new TypeError(`unknown mode ${mode}`);
const input = JSON.parse(inputText);
const killNow = () => process.kill(process.pid, 'SIGKILL');
const report = (value) => writeFileSync(reportFile, JSON.stringify(value));
const PROOF_FILE = /^[0-9a-f]{64}$/;

if (mode === 'claim-then-die') {
  // The proof ledger publishes a proof's file, links it into place, then syncs the directory: the claim is durable once that sync completes.
  const proofs = join(dataDirectory, 'resume-proofs'), promises = createRequire(import.meta.url)('node:fs/promises'), open = promises.open;
  promises.open = async (path, ...rest) => {
    const handle = await open(path, ...rest);
    if (String(path) !== proofs) return handle;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      await sync();
      if (readdirSync(proofs).some((name) => PROOF_FILE.test(name))) killNow();
    };
    return handle;
  };
  syncBuiltinESMExports();
}
if (mode === 'acknowledged-then-die') {
  // The resume pass's acknowledged check, wrapped: the original decides, and an accepted answer ends the process at once.
  runCreateHooks.input = (input) => {
    if (input.operationClass !== 'job-resume') return input;
    const { acknowledged } = input.resume;
    return { ...input, resume: { ...input.resume, acknowledged: (answer) => {
      const accepted = acknowledged(answer);
      if (accepted === true) { report({ killed: 'acknowledged' }); killNow(); }
      return accepted;
    } } };
  };
}
if (mode === 'resumed-write-die') {
  // A suspension record is written through a temporary file first; opening the resume's is the cut.
  const promises = createRequire(import.meta.url)('node:fs/promises'), open = promises.open;
  promises.open = async (path, ...rest) => {
    if (String(path).includes(join('effects', 'suspensions')) && String(path).endsWith('.tmp')) { report({ killed: 'resumed-write' }); killNow(); }
    return open(path, ...rest);
  };
  syncBuiltinESMExports();
}

// With `windowed` in the input, the world runs on a listed node build with an execution window. That module loads before the wallet.
const windowed = input.windowed === true ? await import('./asked-line-deployment.mjs') : null;
const worlds = await import('./seller-resume-host-world.mjs');
// The child is killed, so the world's cleanups never run: a test context whose after() keeps nothing.
const context = { after() {}, mock };
const ownKeyWorld = (t, options) => worlds.ownKeyWorld(t, { ...listed, ...options });
const resumeHostWorld = (t, options) => worlds.resumeHostWorld(t, { ...listed, ...options });
const files = { dataDirectory, vetDirectory };
const deployment = windowed?.windowDeployment(context), listed = windowed ? { deployment } : {};

if (RESUME_CUTS.includes(mode)) {
  const r = await resumeHostWorld(context, { files, stateFile, kept: input.kept, deployment });
  const answer = await r.commit(input.jobId, { resume: { nonce: input.nonce } });
  report({ killed: false, answer: { status: answer.status, body: answer.body } });
  process.exit(1);
}

if (mode === 'included-before-settlement') {
  const { PAST_LEASE_MS } = await import('./seller-resume-host-world.mjs');
  const r = await resumeHostWorld(context, { files, stateFile, approval: 'policy', prePaymentOpen: input.prePaymentOpen });
  await r.commit(input.jobId, { withhold: true });
  r.clock.advance(input.windowed === true ? 2 * PAST_LEASE_MS : PAST_LEASE_MS);
  const policy = r.policy(), settle = policy.settle;
  policy.settle = async (request, outcome, ...rest) => {
    if (request.content.jobId === input.jobId && request.content.artifactKind === 'FinalityCommitmentRecord' && outcome === 'spent') {
      report({ kept: r.snapshot(), broadcasts: r.broadcasts(input.jobId), outcome });
      killNow();
    }
    return settle(request, outcome, ...rest);
  };
  await r.commit(input.jobId, { resume: true });
  process.exit(1);
}

if (mode === 'withheld-then-die') {
  const r = await resumeHostWorld(context, { files, stateFile, approval: 'policy' });
  await r.commit(input.jobId, { withhold: true });
  report({ kept: r.snapshot(), states: (await r.history(input.jobId)).map((record) => record.state) });
  killNow();
}

if (mode === 'challenge-then-die') {
  const r = await resumeHostWorld(context, { files, stateFile, kept: input.kept, deadlineBlock: input.deadlineBlock, deadlineSecAfterCommit: input.deadlineSecAfterCommit });
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'));
  const jobRows = (job) => ({
    job: db.prepare('SELECT count(*) FROM peer_jobs WHERE job = ?').pluck().get(job),
    retired: db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').pluck().get(job) ?? 0,
    closed: db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').pluck().get(job),
  });
  if (input.advanceMs) r.clock.advance(input.advanceMs);
  const before = jobRows(input.retiredJob);
  await r.world.renewBuyer();
  const issued = await r.world.driver.http.challenge(input.jobId);
  const after = jobRows(input.retiredJob);
  report({ status: issued.status, before, after, kept: r.snapshot() });
  if (issued.status !== 200) process.exit(1);
  killNow();
}

if (mode === 'policy-resume') {
  const { answerLastBlock } = await import('./seller-resume-host-world.mjs');
  const r = await ownKeyWorld(context, { files, stateFile, kept: input.kept, approval: 'policy' }).catch((error) => { report({ notOpened: error.code ?? error.message }); process.exit(0); });
  answerLastBlock(r, input);
  const answer = await r.commit(input.jobId, { resume: input.scope });
  report({ answer: { status: answer.status, cause: answer.body.cause }, proofUsed: r.ledgerHas(answer.proof),
    broadcasts: r.broadcasts(input.jobId).length, effects: r.effects() });
  process.exit(0);
}

if (mode === 'claim-then-die') {
  const r = await resumeHostWorld(context, { files, stateFile, kept: input.kept, deployment });
  const resume = { nonce: input.nonce };
  const answer = input.payment ? await r.payment(input.jobId, { resume, address: input.payment }) : await r.commit(input.jobId, { resume });
  report({ killed: false, answer: { status: answer.status, body: answer.body }, ledger: r.ledgerFiles() });
  process.exit(1);
}

if (mode === 'vet-die') {
  const { DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
  const r = await resumeHostWorld(context, { files, stateFile }), { http } = r.world.driver;
  const address = compositeVerificationAddress(input.jobId, r.world.signer.claim), issued = await http.challenge(input.jobId);
  const signed = await http.signContext(input.jobId, issued.body.sessionNonce);
  r.world.addReply((row) => {
    const call = row.body?.params?.[0], transaction = call?.extra === 'broadcastTx' ? call.data.response.data.transaction : call?.data;
    if (call?.extra !== input.at || transaction?.content?.data?.[1]?.metadata?.logicalAddress !== address) return undefined;
    if (input.lands) { r.node.applied.set(transaction.hash, structuredClone(transaction)); r.node.nonce = transaction.content.nonce; r.node.save(); }
    report({ signed, kept: r.snapshot(), effects: r.effects() });
    return killNow();
  });
  await http.post(PATHS.context, signed);
  process.exit(1);
}

const r = await resumeHostWorld(context, { files, stateFile, vetResume: mode === 'vet-stop', deployment });
const stoppedAt = mode === 'vet-stop' ? compositeVerificationAddress(input.jobId, r.world.signer.claim) : finalityCommitmentAddress(input.jobId);
let stopped = false;
r.world.addReply((row) => {
  const call = row.body?.params?.[0];
  if (!stopped && call?.extra === 'confirmTx' && call.data?.content?.data?.[1]?.metadata?.logicalAddress === stoppedAt) {
    stopped = true;
    writeFileSync(join(dataDirectory, 'KILL'), '');
  }
  return undefined;
});
const { answer, body } = mode === 'vet-stop' ? await r.firstContext(input.jobId) : { answer: await r.commit(input.jobId), body: null };
const states = await r.history(input.jobId, stoppedAt).then((records) => records.map((record) => record.state), (error) => ({ error: error.message }));
report({ stopped, answer: { status: answer.status, body: answer.body }, kept: r.snapshot(), states, effects: r.effects(), body });
killNow();
