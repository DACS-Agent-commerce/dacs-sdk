// The explicit resume of a seller commitment CREATE withheld at its last check, through the commitment route over the real host:
// the withheld answer, the one resume a buyer's verified and used-up proof makes, and every path that sends nothing.
// Imported first: it hooks the host module, which the host world loads later.
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { reportDropped } from './helpers/lost-write-node.mjs';
import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import fs, { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_RESUME_HEADER, signExplicitCreateResume, wireEnvelopeSigningBytes, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { buyer } from './helpers/protocol-fixture.mjs';
import { COMPOSITION_JOURNAL, ok, setPurchaseAdmission } from './helpers/seller-node-wallet-world.mjs';
import * as resumeWorlds from './helpers/seller-resume-host-world.mjs';
import { APPROVAL_LEDGER } from './helpers/seller-wallet-session-world.mjs';

const { answerLastBlock, assertRefusedBeforeRegister, assertWithheld, resumeJob, sharedFiles } = resumeWorlds;
// Past the attempt's lease and past the first saved confirmation interval. The interval doubles after a retry, so two waits pass the
// second one; the Agreement's deadline ends the commitment within the hour.
const PAST_RESUME_WAIT_MS = 600_001;
// Every world runs on a listed node build with an execution window; only such a build can reopen a signed CREATE.
const resumeHostWorld = (t, options = {}) => resumeWorlds.resumeHostWorld(t, { deployment: lostDeployment(t), ...options });
const ownKeyWorld = (t, options = {}) => resumeWorlds.ownKeyWorld(t, { deployment: lostDeployment(t), ...options });
const forkResumeChild = (t, mode, shared, input) => resumeWorlds.forkResumeChild(t, mode, shared, { ...input, windowed: true });

const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const guard = await import('../src/kit-operation-guard.mjs');
const { createExplicitResume } = await import('../src/dacs/explicit-resume.mjs');
const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');
const { refusedBeforeRegister } = await import('../src/devnet-demo/artifact-anchor.mjs');
const { SELLER_POLICY_WINDOW_MS, heldPolicyBudget, parsePolicyLedger } = await import('../src/devnet-demo/operator-approval.mjs');

// The wire's longest signed lifetime of a proof.
const PROOF_LIFETIME_MS = 30_000;
// A request lifetime well inside a proof's, so a request that has expired still carries a live proof.
const SHORT_REQUEST_LIFETIME_MS = 1_000;
// How often the running host sweeps unfinished context rows (host.mjs).
const SWEEP_INTERVAL_MS = 60_000;
// The seller state's read of a job's lock row as a job fence is entered (seller-durable-state.mjs withJob).
const JOB_LOCK_READ = 'SELECT * FROM seller_locks WHERE job=?';
// The reservation id a repeated policy approval is recorded under.
const POLICY_SIGN = 'dacs-node2-seller-policy-sign-authorization/v1';
const SECOND_RESERVATION = '00000000-0000-4000-8000-000000000002';
// The PKCS#8 DER prefix of an Ed25519 private key; its 32-byte seed follows.
const ED25519_PKCS8_PREFIX = '302e020100300506032b657004220420';

const RESUME_TEST = { timeout: 300_000 };
const COMMITTED = (answer) => [answer.status, answer.body.status, answer.buyerClass];
// Whether an approval line's request is the commitment CREATE of `jobId`.
const isCommitmentApproval = (requestBytes, jobId) => {
  const content = JSON.parse(requestBytes ?? '{}').content;
  return content?.jobId === jobId && content.artifactKind === 'FinalityCommitmentRecord';
};

// A withheld commitment of a new job, then a restart of the host over the same files and a wait past the attempt's lease.
async function withheldAfterRestart(r, jobId) {
  const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  await r.restart();
  r.clock.advance(PAST_RESUME_WAIT_MS);
  return retained;
}

// Asserts the one send of a resume: the committed answer, one broadcast byte-equal to the withheld CREATE, no new confirmation
// (the reopen restores the withheld attempt's acknowledged one) and a commitment readback that reads it present.
async function assertSentOnce(r, jobId, answer, { retained, before }) {
  assert.deepEqual(COMMITTED(answer), [200, 'committed', 'result'], JSON.stringify(answer.body));
  assert.deepEqual(r.broadcasts(jobId), [retained], 'one broadcast of the identical retained CREATE');
  assert.equal(r.effects().confirmTx, before.confirmTx, 'the restored confirmation asks the node nothing');
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(read.status, 'present', 'the commitment readback reads it');
}

// The reopen hook point: how many node requests a resume makes up to the last one before its pass records dispatch-started,
// measured on an uncut control in a fresh world. That request follows the resume's deployment read and precedes its broadcast.
async function reopenHookPoint(t, jobId) {
  const control = await ownKeyWorld(t);
  await withheldAfterRestart(control, jobId);
  const trace = control.traceDispatch(jobId);
  const answer = await control.commit(jobId, { resume: true });
  trace.stop();
  assert.equal(answer.status, 200, 'the control resume sends');
  const point = trace.calls.findIndex((call) => call.dispatched), before = trace.calls.slice(0, point).map((call) => call.message);
  assert.ok(point > 0 && before.includes('getNetworkInfo') && !before.includes('broadcastTx'), `the hook point follows the deployment read and precedes the broadcast: ${before.slice(-4)}`);
  assert.equal(trace.calls.slice(point).findIndex((call) => call.message === 'broadcastTx') >= 0, true, 'the broadcast follows the dispatch');
  await control.world.close();
  return point;
}

test('with no cut, an ordinary commitment request over the real host sends its CREATE once and answers committed: the commitment pass\'s own revision check admits a first commitment', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t);
  const jobId = resumeJob(1);
  const answer = await r.commit(jobId);
  assert.deepEqual(COMMITTED(answer), [200, 'committed', 'result'], JSON.stringify(answer.body));
  assert.equal(r.broadcasts(jobId).length, 1, 'one commitment CREATE was broadcast');
  assert.deepEqual(await r.world.port.artifactAnchor.withheldCreates({ jobId }), [], 'nothing is withheld');
});

test('on a node build without an execution window a withheld commitment stays held under an explicit resume: nothing is signed, confirmed or sent again', RESUME_TEST, async (t) => {
  const r = await resumeWorlds.ownKeyWorld(t), jobId = resumeJob(21);
  const retained = await withheldAfterRestart(r, jobId), before = r.effects();
  const answer = await r.commit(jobId, { resume: true });
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(r.broadcasts(jobId), []);
  assert.equal(r.effects().confirmTx, before.confirmTx);
  assert.equal(await r.eligibility(jobId), 'never-transmitted');
  assert.deepEqual(await r.withheldTransaction(jobId), retained, 'the same signed CREATE is kept');
});

test('with commitment on signature, a commitment CREATE withheld on the signature route is sent once by an admitted new request on the ordinary commitment route carrying a verified proof for that route, and that request answers the committed commitment', RESUME_TEST, async (t) => {
  // The installed start's capability factory returns no commitOnSignature, so this world sets the host's setting to true through
  // signature-commitment-host.mjs; the session, the proof ledger and the manual approval are the host world's.
  withCommitmentOnSignature(t);
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(20);
  const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true, onSignature: true }));
  await r.restart();
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const before = r.effects();
  const answer = await r.commit(jobId, { resume: true });
  assert.equal(JSON.parse(Buffer.from(answer.header, 'base64url').toString('utf8')).payload.path, PATHS.commitments, 'the proof is for the ordinary commitment route');
  await assertSentOnce(r, jobId, answer, { retained, before });
  assert.equal(r.ledgerHas(answer.proof), true, 'the proof is used up durably');
});

test('an ordinary commitment request or recovery that finds its CREATE withheld answers 503 seller_stopped with cause explicit_resume_required and a message saying the resume runs after the attempt\'s lease, which the shipped buyer classes as suspended; a resume sent within that lease answers 503 seller_effect_pending with the proof unconsumed; an earlier possible broadcast keeps 503 operation_uncertain', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(3);
  await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  const early = await r.commit(jobId, { resume: true });
  assert.deepEqual([early.status, early.body.error, early.buyerClass], [503, 'seller_effect_pending', 'unknown']);
  assert.equal(r.ledgerHas(early.proof), false, 'the early proof was not used');
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  // The resume's broadcast answer is lost: the CREATE may have reached the node.
  const lose = r.world.addReply((row) => (row.body?.params?.[0]?.extra === 'broadcastTx' ? Promise.reject(new Error('TEST the broadcast answer was lost')) : undefined));
  const lost = await r.commit(jobId, { resume: true });
  lose();
  assert.deepEqual([lost.status, lost.body.error, lost.buyerClass], [503, 'operation_uncertain', 'unknown'], JSON.stringify(lost.body));
  assert.equal(await r.eligibility(jobId), 'earlier-possible');
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const after = await r.commit(jobId);
  assert.deepEqual([after.status, after.body.error], [503, 'operation_uncertain'], 'an earlier possible broadcast is not answered as withheld');
});

// A produced report text the test can change to one of another size, and the operator lines about `jobId`'s report, each with the proofs used by then.
function changingReport(t, jobId) {
  const report = { text: 'TEST report', lines: [], proofs: () => 0 };
  const { write } = fs;
  t.mock.method(fs, 'write', (fd, line, done, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, line, done, ...rest);
    if (String(line).startsWith('seller-deliverable:') && String(line).includes(jobId)) report.lines.push({ line: String(line), proofs: report.proofs() });
    if (typeof done === 'function') setImmediate(done);
  });
  return report;
}

test('an explicit resume of a commitment CREATE proven never sent is refused while the report size is wrong and keeps its proof unused; once the report is corrected a resume sends the identical CREATE once', RESUME_TEST, async (t) => {
  const jobId = resumeJob(30), report = changingReport(t, jobId);
  const r = await ownKeyWorld(t, { producedText: () => report.text });
  const retained = await withheldAfterRestart(r, jobId);
  const before = r.effects();
  report.text = 'TEST report of another size';
  const refused = await r.commit(jobId, { resume: true });
  await assertRefusedBeforeRegister(r, jobId, refused, 'deliverable_unavailable', before, { consumed: false });
  assert.equal(report.lines.length, 1, 'the operator is told once');
  assert.match(report.lines[0].line, /"detail":"size-mismatch"/);
  assert.ok(!refused.body.message.includes('another size'), 'the buyer sees no module text');

  report.text = 'TEST report';
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before });
});

test('an explicit resume of a commitment CREATE that may have been sent is not refused for a wrong report size: the operator is told before the resume uses its proof, and nothing is sent again', RESUME_TEST, async (t) => {
  const jobId = resumeJob(31), report = changingReport(t, jobId);
  const r = await ownKeyWorld(t, { producedText: () => report.text });
  await withheldAfterRestart(r, jobId);
  report.proofs = () => r.ledgerFiles().length;
  const lose = r.world.addReply((row) => (row.body?.params?.[0]?.extra === 'broadcastTx' ? Promise.reject(new Error('TEST the broadcast answer was lost')) : undefined));
  const lost = await r.commit(jobId, { resume: true });
  lose();
  assert.equal(lost.body.error, 'operation_uncertain', JSON.stringify(lost.body));
  assert.equal(await r.eligibility(jobId), 'earlier-possible');
  const before = r.effects(), proofs = report.proofs();
  report.text = 'TEST report of another size';
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const answer = await r.commit(jobId, { resume: true });
  assert.notEqual(answer.body.cause, 'deliverable_unavailable', JSON.stringify(answer.body));
  assert.equal(r.ledgerHas(answer.proof), true, 'the resume went on and used its proof');
  assert.deepEqual(r.effects(), before, 'nothing was confirmed or sent again');
  assert.equal(report.lines.length, 1, 'the operator is told once');
  assert.match(report.lines[0].line, /correct the service module.*"detail":"size-mismatch"/);
  assert.equal(report.lines[0].proofs, proofs, 'the operator was told before the resume used its proof');
});

test('a refusal raised before the reopen registers answers 503 seller_stopped with the original code as its cause and leaves the attempt open and the CREATE eligible; a failure after registration, a purchase hold re-applied at the reopen hook point, answers 503 operation_uncertain and leaves the CREATE never-transmitted', RESUME_TEST, async (t) => {
  const jobId = resumeJob(4);
  const hookPoint = await reopenHookPoint(t, jobId);
  const r = await ownKeyWorld(t);
  const retained = await withheldAfterRestart(r, jobId);
  const before = r.effects();
  await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: { hash: 'f'.repeat(64) } }), 'explicit_resume_mismatch', before);
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));

  r.clock.advance(PAST_RESUME_WAIT_MS);
  const history = (await r.history(jobId)).map((record) => record.state);
  r.onCalls(hookPoint, () => setPurchaseAdmission('held'));
  const failed = await r.commit(jobId, { resume: true });
  setPurchaseAdmission('testnet-tp1');
  assert.deepEqual([failed.status, failed.body.error, failed.buyerClass], [503, 'operation_uncertain', 'unknown'], JSON.stringify(failed.body));
  assert.equal(r.ledgerHas(failed.proof), true, 'the proof was used');
  assert.deepEqual(r.broadcasts(jobId), [], 'nothing was broadcast');
  assert.deepEqual((await r.history(jobId)).map((record) => record.state), history, 'the reopen\'s pass was refused before it recorded a dispatch');
  assert.equal(await r.eligibility(jobId), 'never-transmitted');

  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before: r.effects() });
});

test('in manual approval mode, the recorded APPROVE of a withheld commitment CREATE does not authorize its explicit resume once the attempt\'s approval hold ended (a re-applied purchase hold, one restart and the expired lease): a declined new approval broadcasts nothing and leaves the CREATE never-transmitted, and after a new exact APPROVE of the same bytes the identical retained transaction is sent once', RESUME_TEST, async (t) => {
  let operatorSays = true;
  const r = await ownKeyWorld(t, { operator: async () => operatorSays });
  const jobId = resumeJob(5);
  const retained = await withheldAfterRestart(r, jobId);
  const isDecided = (line) => isCommitmentApproval(line.requestBytes, jobId) && line.decision === 'approved';
  const [first, ...others] = r.approvals().filter(isDecided);
  assert.deepEqual(others, [], 'the withheld attempt\'s own decision is the one recorded for its CREATE');
  operatorSays = false;
  const before = r.effects(), since = r.world.trace.baseline();
  const declined = await r.commit(jobId, { resume: true });
  assert.deepEqual([declined.status, declined.body.error, declined.body.cause], [503, 'seller_stopped', 'approval_required'], JSON.stringify(declined.body));
  assert.equal(r.world.trace.events().slice(since).filter((event) => event === 'approve').length, 1, 'the resume asked for a new approval');
  assert.deepEqual(r.effects(), before, 'nothing was confirmed or broadcast without a new approval');
  assert.deepEqual(r.broadcasts(jobId), []);
  assert.equal(await r.eligibility(jobId), 'never-transmitted');
  assert.equal(r.approvals().filter(isDecided).length, 1, 'the declined ask recorded no approval');

  operatorSays = true;
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before: r.effects() });
  const [, second, ...rest] = r.approvals().filter(isDecided);
  assert.deepEqual(rest, [], 'one new approval was recorded');
  assert.deepEqual([second.requestBytes, second.approvalHash], [first.requestBytes, first.approvalHash], 'it approves the same exact bytes');
});

// The job's commitment CREATE approval in the ledger: its approved line (the manual APPROVE or the policy's sign decision) and every
// line naming the same approvalHash (the policy's reservation and outcome lines). The writers, each undone by `restore()`:
// `replace(change)` gives all of them the request `change(request)` makes, hash-valid (the approvalHash is recomputed); `remove()`
// drops them; `duplicate()` records the same approval again (a manual line once more, or the policy's reservation and decision lines
// under another reservation, as the policy ledger holds one decision per reservation); `conflict()` adds an approved line whose
// request differs only in its display text; `tamper()` breaks the approved line's hash.
function approvalLines(r, jobId) {
  const path = join(r.files.dataDirectory, APPROVAL_LEDGER), original = readFileSync(path, 'utf8'), lines = original.split('\n');
  const approved = lines.findIndex((line) => {
    if (!line) return false;
    const entry = JSON.parse(line);
    return (entry.format === POLICY_SIGN || entry.decision === 'approved') && isCommitmentApproval(entry.requestBytes, jobId);
  });
  assert.ok(approved >= 0, 'the commitment CREATE has a recorded approval');
  const row = JSON.parse(lines[approved]), named = (line) => line && JSON.parse(line).approvalHash === row.approvalHash;
  const rewritten = (line, requestBytes) => {
    const entry = JSON.parse(line);
    if (entry.format === POLICY_SIGN) entry.totalOs = JSON.parse(requestBytes).content.debit.totalOs;
    return JSON.stringify({ ...entry, approvalHash: sha256Hex(requestBytes), ...(entry.requestBytes === undefined ? {} : { requestBytes }) });
  };
  const requestWith = (change) => {
    const request = JSON.parse(row.requestBytes);
    change(request);
    return JSON.stringify(request);
  };
  const write = (next) => writeFileSync(path, next.join('\n'));
  return {
    restore: () => writeFileSync(path, original),
    replace: (change) => { const requestBytes = requestWith(change); write(lines.map((line) => (named(line) ? rewritten(line, requestBytes) : line))); },
    remove: () => write(lines.filter((line) => !named(line))),
    duplicate: () => {
      const prefix = lines.slice(0, approved);
      if (row.format === POLICY_SIGN) {
        // A prior identical approval returned before the key was asked. Copying the wallet ask would create
        // a second unresolved signature at the same number, which must block the new decision.
        const { approvalHash, recordedAt } = row;
        prefix.push(JSON.stringify({ ...row, reservationId: SECOND_RESERVATION }),
          JSON.stringify({ format: 'dacs-node2-seller-policy-attempt/v1', reservationId: SECOND_RESERVATION,
            approvalHash, recordedAt, outcome: 'released', reason: 'wallet-released' }));
      } else prefix.push(lines[approved]);
      write([...prefix, ...lines.slice(approved)]);
    },
    conflict: () => write([...lines.slice(0, approved + 1), rewritten(lines[approved], requestWith((request) => { request.purpose = `${request.purpose} (TEST another display text)`; })),
      ...lines.slice(approved + 1)]),
    tamper: () => write(lines.map((line, at) => (at === approved ? JSON.stringify({ ...row, approvalHash: 'f'.repeat(64) }) : line))),
  };
}

// The host's own explicit resume over its wire binding and proof ledger, and a proof the buyer signs (with `sign`, the buyer's key by
// default) for a new signed request of `jobId` on `path`, over the job's retained scope: `{ explicit, header, request, key }`.
let signedProofs = 0;
async function hostProof(r, jobId, { path = PATHS.commitments, sign = buyer.signBytes } = {}) {
  const { wire } = r.world.driver, { agreementHash } = r.job(jobId);
  const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger: createResumeProofLedger({ dataDirectory: r.files.dataDirectory }) });
  const signed = await wire.signRequest(path, { jobId }, { jobId, agreementHash });
  const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId, path,
    agreementHash, requestHash: wireRequestHash(signed.payload), nonce: Buffer.from(sha256Hex(`TEST-host-proof-${jobId}-${++signedProofs}`).slice(0, 32), 'hex').toString('base64url'),
    expiresAt: r.clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile, ...(await r.scope(jobId)) };
  const header = await signExplicitCreateResume(payload, { signer: { claim: buyer.claim, sign }, binding: wire.binding, local: wire.connection(), now: r.clock.now() });
  const key = sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce }));
  return { explicit, header, request: signed.payload, key };
}

// An action minted by the host's own explicit resume from a proof the buyer signed for a request of `jobId` on `path`.
async function mintAction(r, jobId, path = PATHS.commitments) {
  // These direct requests bypass the host world's commit() discovery refresh.
  await r.world.renewBuyer();
  const { explicit, header, request } = await hostProof(r, jobId, { path });
  return explicit.admitterFor({ header, request, delegation: null })();
}

// A buyer session key, and the delegation payload naming it for `request` (a delegated request's opened delegation).
function sessionKey(seed) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from(ED25519_PKCS8_PREFIX, 'hex'), Buffer.from(sha256Hex(seed), 'hex')]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { sign: (bytes) => sign(null, bytes, key), delegationFor: (request, now) => ({ version: '1', kind: 'seller-session-delegation', buyer: request.buyer, sessionPublicKey: publicKey,
    seller: request.seller, listingPin: request.listingPin, jobId: request.jobId, notBefore: now - 1, expiresAt: now + PROOF_LIFETIME_MS, profile: request.profile }) };
}

test('a commitment resume whose authenticated signed CREATE differs from the exact recorded and hash-checked APPROVE or policy sign request on nonce, timestamp, content hash or approved debit is refused with cause approval_bytes_mismatch before registration; identical duplicate approvals pass that check, and in each approval mode the resume then broadcasts once after a new approval of that request', RESUME_TEST, async (t) => {
  for (const mode of ['manual', 'policy']) {
    const r = await ownKeyWorld(t, { approval: mode });
    const jobId = resumeJob(mode === 'manual' ? 6 : 16);
    const retained = await withheldAfterRestart(r, jobId);
    const ledger = approvalLines(r, jobId), before = r.effects();
    // Each refusal answer is the one runExplicitResume gives only for a rejection the anchor marked as raised before registration.
    const fields = [['nonce', (q) => { q.content.nonce += 1; }], ['timestamp', (q) => { q.content.timestamp += 1; }], ['content hash', (q) => { q.content.contentHash = 'f'.repeat(64); }]];
    const variants = [...fields.map(([label, change]) => [label, () => ledger.replace(change), /no recorded approval is of exactly this signed CREATE/]),
      ['debit', () => ledger.replace((q) => { q.content.debit.totalOs = String(BigInt(q.content.debit.totalOs) - 1n); }), /nothing was sent/],
      ['missing', ledger.remove, /no recorded approval/], ['unreadable', ledger.tamper, /cannot be read/],
      ...(mode === 'manual' ? [['conflicting', ledger.conflict, /recorded approvals of this signed CREATE differ/]] : [])];
    for (const [label, write, message] of variants) {
      write();
      const answer = await r.commit(jobId, { resume: true });
      await assertRefusedBeforeRegister(r, jobId, answer, 'approval_bytes_mismatch', before);
      assert.match(answer.body.message, message, `${mode}, ${label}`);
      ledger.restore();
      // A refusal before registration starts no new confirmation interval.
      r.clock.advance(resumeWorlds.PAST_LEASE_MS);
    }
    ledger.duplicate();
    const matches = r.approvals().filter(line => isCommitmentApproval(line.requestBytes, jobId)
      && (mode === 'policy' ? line.format === POLICY_SIGN : line.decision === 'approved'));
    assert.equal(matches.length, 2);
    assert.deepEqual(matches.map(line => [line.requestBytes, line.approvalHash]),
      Array(2).fill([matches[0].requestBytes, sha256Hex(matches[0].requestBytes)]));
    // The recorded decision only names the request to approve again; the resume sends once, after that new approval.
    await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before });
    await r.world.close();
  }
});

test('in policy approval mode, after a re-applied purchase hold, one restart and the expired lease, an explicit commitment resume sends the identical retained transaction once only after a fresh policy decision on the exact bytes under their original logged hash; the withheld decision alone does not authorize it', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t, { approval: 'policy' });
  const jobId = resumeJob(15);
  const retained = await withheldAfterRestart(r, jobId);
  const { held } = await r.policy().reconcile();
  assert.deepEqual(held.map((reservation) => [reservation.jobId, reservation.artifactKind]), [[jobId, 'FinalityCommitmentRecord']],
    'the withheld attempt\'s reservation is outstanding after restart');
  const reservations = () => r.approvals().filter(line => line.format === POLICY_SIGN && isCommitmentApproval(line.requestBytes, jobId));
  const [first, ...others] = reservations();
  assert.deepEqual(others, [], 'only the withheld attempt reserved this debit');
  assert.equal(first.approvalHash, sha256Hex(first.requestBytes));
  assert.equal(first.reservationId, held[0].reservationId);
  const policy = r.policy(), decide = policy.decide, decisions = [];
  policy.decide = async request => {
    const decision = await decide(request);
    if (isCommitmentApproval(JSON.stringify(request), jobId)) {
      const open = openApprovals(policyLedger(r)).filter(line => line.jobId === jobId);
      decisions.push([decision.outcome, JSON.stringify(request), open.map(line => [line.reservationId, line.approvalHash]), r.broadcasts(jobId).length]);
    }
    return decision;
  };
  // The policy refuses the new decision (the purchase is no longer the buyer's agreed one): nothing is sent though the old decision stands.
  const { agreement } = r.job(jobId), before = r.effects();
  r.job(jobId).agreement = null;
  await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: true }), 'approval_required', before);
  r.job(jobId).agreement = agreement;
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before: r.effects() });
  // The policy decides again while the original sign line holds the debit. No release or second reservation intervenes.
  const snapshot = outcome => [outcome, first.requestBytes, [[first.reservationId, first.approvalHash]], 0];
  assert.deepEqual(decisions, [snapshot('refused'), snapshot('approved')]);
  assert.deepEqual(reservations(), [first]);
  assert.deepEqual(openApprovals(policyLedger(r)), [], 'inclusion settled the held reservation');
  assert.deepEqual(r.approvals().filter(line => line.reservationId === first.reservationId && line.outcome)
    .map(line => [line.outcome, line.approvalHash]), [['spent', first.approvalHash]]);
});

// The approval ledger of the world's data directory as the policy reads it (a malformed line rejects), and its approvals still open.
const policyLedger = (r) => parsePolicyLedger(readFileSync(join(r.files.dataDirectory, APPROVAL_LEDGER), 'utf8'));
const openApprovals = (ledger) => ledger.rows.filter((row) => row.policy && row.decision === 'approved' && row.outcome === null);

for (const prePaymentOpen of [true, null]) test(`an included policy commitment killed before settlement closes its approval once on startup, including a held decision (${prePaymentOpen})`, RESUME_TEST, async (t) => {
  const shared = sharedFiles(t), jobId = resumeJob(prePaymentOpen ? 31 : 32);
  const child = await forkResumeChild(t, 'included-before-settlement', shared, { jobId, prePaymentOpen });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(child.report.outcome, 'spent');
  assert.equal(child.report.broadcasts.length, 1);
  const before = parsePolicyLedger(readFileSync(join(shared.files.dataDirectory, APPROVAL_LEDGER), 'utf8'));
  const [pending] = openApprovals(before);
  assert.equal(pending.jobId, jobId);
  const r = await resumeHostWorld(t, { files: shared.files, stateFile: shared.stateFile, kept: child.report.kept, approval: 'policy', prePaymentOpen });
  const recovered = policyLedger(r);
  assert.deepEqual(openApprovals(recovered), [], 'startup reconciles the included retained CREATE');
  const spent = recovered.rows.filter((row) => row.reservationId === pending.reservationId && row.outcome === 'spent');
  assert.equal(spent.length, 1);
  assert.equal(r.approvals().filter((line) => line.reservationId === pending.reservationId && line.outcome === 'spent').length, 1);
  assert.equal(heldPolicyBudget(recovered.rows.filter((row) => row.reservationId === pending.reservationId), r.clock.now()).writes, 1);
  await Promise.all([r.policy().reconcile(), r.policy().reconcile()]);
  assert.equal(r.approvals().filter((line) => line.reservationId === pending.reservationId && line.outcome === 'spent').length, 1);
  r.clock.advance(SELLER_POLICY_WINDOW_MS + 1);
  assert.deepEqual(heldPolicyBudget(policyLedger(r).rows, r.clock.now()), { writes: 0, totalOs: 0n });
  const next = await r.commit(resumeJob(prePaymentOpen ? 33 : 34));
  assert.equal(policyLedger(r).rows.filter((row) => row.signAuthorized && row.artifactKind === 'FinalityCommitmentRecord' && row.jobId === resumeJob(prePaymentOpen ? 33 : 34)).length, 1,
    `the next write is admitted by policy after the hour: ${JSON.stringify(next.body)}`);
  assert.equal(r.broadcasts(jobId).length, 1, 'recovery never broadcasts the included CREATE again');
});

test('in policy approval mode over a purchase whose cancellation is unknown (the shipped purchase source\'s record), a resume whose first decision was a purchase hold releases that attempt\'s old sign line with its attempt id: the ledger stays readable, the resume sends once, and the policy reads its ledger and holds nothing', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t, { approval: 'policy', prePaymentOpen: null });
  const jobId = resumeJob(17);
  const retained = await withheldAfterRestart(r, jobId);
  assert.ok(policyLedger(r).rows.some((row) => row.attemptId && row.jobId === jobId && row.outcome === null), 'the withheld attempt\'s sign line is open and belongs to a held attempt');
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before: r.effects() });
  assert.deepEqual(openApprovals(policyLedger(r)), [], 'no approval is left open: the old sign line was released and the new one spent');
  assert.deepEqual((await r.policy().reconcile()).held, [], 'the policy still reads its ledger and holds nothing outstanding');
});

// The withheld CREATE names block 1: the closing block of its number is block 12, and the proof that it never ran is complete at block 28.
const CLOSING_BLOCK = 12, PROVEN_AT = 28;
// How the approval lines of the job's commitment ended, as the ledger file says: the reason, or the outcome when none is given.
function endsOf(r, jobId) {
  const ids = new Set(r.approvals().filter(line => line.format === POLICY_SIGN && isCommitmentApproval(line.requestBytes, jobId))
    .map(line => line.reservationId));
  return r.approvals().filter((line) => line.outcome && ids.has(line.reservationId)).map((line) => line.reason ?? line.outcome);
}
const FREED = ['never-executed'];

// A policy commitment that a killed process signed, gave to the node to confirm and withheld, in a host over that process's files which has
// read its number. The race starts while the approval is still open, before a closing mark can block admission.
async function leftWithheld(t, jobId, head = CLOSING_BLOCK) {
  const shared = sharedFiles(t), child = await forkResumeChild(t, 'withheld-then-die', shared, { jobId });
  assert.deepEqual([child.signal, child.report?.states], ['SIGKILL', ['signed', 'confirm-started', 'confirm-acknowledged']], child.stderr);
  const r = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile, kept: child.report.kept, approval: 'policy' }), chain = { head };
  answerLastBlock(r, chain);
  const { hash } = r.withheldTransaction(jobId);
  // The listed build names the height searched on both negative replies for this specific commitment.
  r.world.addReply(row => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash !== hash || r.node.applied.has(hash)) return;
    const absent = { result: 404, require_reply: false }, checkedThroughBlock = chain.head;
    if (call.message === 'getTransactionStatus') return Response.json({ ...absent, response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
    if (call.message === 'getTxByHash') return Response.json({ ...absent, response: null, extra: { reason: 'not_found', checkedThroughBlock } });
  });
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const { held } = await r.policy().reconcile();
  assert.deepEqual([held.map((line) => [line.jobId, line.openBecause]), endsOf(r, jobId)], [[[jobId, 'wallet-asked']], []], 'the line is held before full proof');
  const [reservation] = openApprovals(policyLedger(r));
  assert.equal(reservation.closingBlock?.number, head === CLOSING_BLOCK ? CLOSING_BLOCK : undefined);
  return { r, shared, chain };
}

// The ended approval cannot reopen its CREATE, even with fresh resume proofs.
async function retryResumes(r, jobId, before) {
  for (let ask = 0; ask < 2; ask++) {
    r.clock.advance(resumeWorlds.PAST_LEASE_MS);
    await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: true }), 'not_resumable', before);
  }
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
}

async function assertDropHeld(r, jobId, checkedThroughBlock) {
  const before = r.effects(), history = await r.history(jobId), approvals = r.approvals();
  const signatures = await r.signatures(jobId);
  await retryResumes(r, jobId, before);
  // The drop is current, but the body 404 was searched only to an earlier block or gives no search height.
  r.node.head = PROVEN_AT;
  const { hash } = r.withheldTransaction(jobId);
  let searches = 0;
  r.world.addReply(row => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash !== hash || r.node.applied.has(hash)) return;
    if (call.message === 'getTransactionStatus') return Response.json(ok({ state: 'dropped' }));
    if (call.message === 'getTxByHash') {
      searches++;
      return Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } });
    }
  });
  const retry = await r.commit(jobId);
  assert.deepEqual([retry.status, retry.signed, retry.body, retry.buyerClass], [503, true, {
    error: 'operation_uncertain',
    message: 'A retained operation needs authenticated reconciliation; its outcome is not established.',
  }, 'unknown']);
  assert.ok(searches > 0, 'the retry checked the dropped hash for a body');
  await resumeWorlds.assertNeverTransmitted(r, jobId);
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord' });
  assert.deepEqual([read.status, read.noResend], ['indeterminate', true]);
  assert.match(read.reason, /^the original demo CREATE has no authenticated inclusion readback \(pending:/);
  assert.deepEqual([r.effects(), r.broadcasts(jobId)], [before, []], 'nothing was confirmed or sent');
  assert.deepEqual(await r.signatures(jobId), signatures, 'nothing was signed');
  assert.deepEqual(await r.history(jobId), history, 'the dispatch history is as it was');
  assert.deepEqual(r.approvals(), approvals, 'no approval was asked, given or ended');
}

test('in policy approval mode, once the chain has proved that a withheld commitment never ran and its approval line has ended, no resume sends it even from a second process, and a drop with a stale body search before restart or a missing search height after restart leaves the retry and read pending', RESUME_TEST, async (t) => {
  const jobId = resumeJob(18), { r, shared, chain } = await leftWithheld(t, jobId), before = r.effects();
  // The other process must target these same bytes even if the closed line is no longer listed.
  const scope = await r.scope(jobId);
  chain.head = PROVEN_AT;
  await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: true }), 'not_resumable', before);
  assert.deepEqual(endsOf(r, jobId), FREED, 'the resume found the proof complete, ended the line and refused');
  await assertDropHeld(r, jobId, PROVEN_AT - 1);
  await r.restart();
  answerLastBlock(r, chain);
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  await assertDropHeld(r, jobId, undefined);
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  const resumeElsewhere = () => forkResumeChild(t, 'policy-resume', shared, { kept: r.snapshot(), jobId, scope, head: chain.head });
  const beside = await resumeElsewhere();
  assert.deepEqual([beside.code, beside.report], [0, { notOpened: 'seller_state_locked' }], beside.stderr);
  await r.world.close();
  const after = await resumeElsewhere();
  assert.deepEqual([after.code, after.report?.answer, after.report?.broadcasts], [0, { status: 503, cause: 'not_resumable' }, 0], after.stderr);
  assert.equal(after.report.proofUsed, true, 'the new process used its fresh proof');
  assert.deepEqual(after.report.effects, before, 'the new process confirmed and sent nothing');
  assert.deepEqual(endsOf(r, jobId), FREED, 'the line ended once');
});

for (const [status, restart] of [['unknown'], ['dropped'], ['dropped', true]]) test(`with fresh proof for the ended commitment (${status}${restart ? ' after restart' : ''}), an ordinary retry sends one replacement and never the withheld CREATE`, RESUME_TEST, async (t) => {
  const jobId = resumeJob(35), { r, chain } = await leftWithheld(t, jobId);
  const before = r.effects();
  chain.head = PROVEN_AT;
  await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: true }), 'not_resumable', before);
  assert.deepEqual(endsOf(r, jobId), FREED);
  if (restart) {
    await assertDropHeld(r, jobId, PROVEN_AT - 1);
    await r.restart();
    answerLastBlock(r, chain);
    r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  }
  await assertReplacement(r, jobId, status);
});

async function assertReplacement(r, jobId, status) {
  const original = r.withheldTransaction(jobId), before = r.effects(), approvals = r.approvals(), ends = endsOf(r, jobId);
  const history = await r.history(jobId), signatures = await r.signatures(jobId);
  await retryResumes(r, jobId, before);
  await resumeWorlds.assertNeverTransmitted(r, jobId);
  assert.deepEqual(r.approvals(), approvals, 'the resumes asked for no approval');
  if (status === 'dropped') {
    r.node.head = PROVEN_AT;
    reportDropped(r.node, original.hash);
  }
  const answer = await r.commit(jobId);
  assert.deepEqual(COMMITTED(answer), [200, 'committed', 'result'], JSON.stringify(answer.body));
  assert.equal(r.broadcasts(jobId).length, 1);
  const [replacement] = r.broadcasts(jobId);
  assert.notEqual(replacement.hash, original.hash);
  assert.deepEqual(r.confirms(jobId), [original, replacement]);
  assert.deepEqual(await r.history(jobId), history, 'the original dispatch stayed withheld');
  assert.deepEqual(await r.signatures(jobId), { ...signatures, total: signatures.total + 1 });
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(read.status, 'present');
  assert.deepEqual(read.signedProjection, replacement);
  assert.deepEqual(r.effects(), { confirmTx: before.confirmTx + 1, broadcastTx: before.broadcastTx + 1 });
  const added = r.approvals().slice(approvals.length).filter(line => isCommitmentApproval(line.requestBytes, jobId));
  assert.equal(added.filter(line => line.format === POLICY_SIGN).length, 1);
  assert.deepEqual(added.filter(line => line.decision).map(line => [line.decision, line.confirmation?.hash]), [['approved', replacement.hash]]);
  assert.deepEqual(endsOf(r, jobId), [...ends, 'spent']);
  const journal = openDurableWalletJournal({ path: join(r.files.dataDirectory, COMPOSITION_JOURNAL), mode: 'open' });
  try {
    const ended = await journal.get(`devnet/native-transfer/${original.hash}`);
    assert.deepEqual(ended.signedTransaction, original);
    assert.deepEqual([ended.hash, ended.stage, ended.closing.block.number, ended.failure],
      [original.hash, 'failed', CLOSING_BLOCK, { blockNumber: CLOSING_BLOCK, nonceFence: original.content.nonce - 1 }]);
  } finally { journal.close(); }
}

test('in policy approval mode, a resume that read the approval line as held sends nothing once another write has ended that line on the chain\'s proof, and its own new line is released', RESUME_TEST, async (t) => {
  const jobId = resumeJob(19), { r, chain } = await leftWithheld(t, jobId, 1), before = r.effects(), policy = r.policy(), read = policy.approvedCreateRequests;
  let reads = 0;
  policy.approvedCreateRequests = async (scope) => {
    const held = await read(scope);
    // The resume's last read of the lines before it asks for its new decision.
    if (++reads === 2) {
      chain.head = CLOSING_BLOCK;
      await policy.reconcile();
      assert.equal(openApprovals(policyLedger(r))[0].closingBlock.number, CLOSING_BLOCK);
      assert.deepEqual(endsOf(r, jobId), []);
      chain.head = PROVEN_AT;
      await policy.reconcile();
      assert.deepEqual(endsOf(r, jobId), FREED);
    }
    return held;
  };
  await assertRefusedBeforeRegister(r, jobId, await r.commit(jobId, { resume: true }), 'approval_request_changed', before);
  assert.deepEqual([reads, endsOf(r, jobId), openApprovals(policyLedger(r))], [4, [...FREED, 'wallet-released'], []], 'the lines were read again after the new decision');
  // The other write ended the approval line only. The first retry saves the end of these bytes and sends nothing.
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  reportDropped(r.node, r.withheldTransaction(jobId).hash);
  const effects = r.effects(), signatures = await r.signatures(jobId), first = await r.commit(jobId);
  assert.deepEqual([first.status, first.body.error, r.effects()], [503, 'operation_uncertain', effects]);
  assert.deepEqual(await r.signatures(jobId), signatures, 'and signs nothing');
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  await assertReplacement(r, jobId, 'dropped');
});

test('in policy approval mode, the new approval of an included resume is spent, so its write stops counting against the hourly limits once the hour has passed', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t, { approval: 'policy' });
  const jobId = resumeJob(21);
  const retained = await withheldAfterRestart(r, jobId);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before: r.effects() });
  const ledger = policyLedger(r);
  assert.deepEqual(openApprovals(ledger), [], 'the resumed approval is settled');
  const later = r.clock.now() + SELLER_POLICY_WINDOW_MS + 1;
  assert.deepEqual(heldPolicyBudget(ledger.rows, later), { writes: 0, totalOs: 0n }, 'an hour later no write of the ledger counts');
  const spent = ledger.rows.filter((row) => row.jobId === jobId && row.artifactKind === 'FinalityCommitmentRecord' && row.outcome === 'spent');
  assert.equal(spent.length, 1, 'the resumed write is recorded spent once');
});

test('an ordinary freshly authenticated retry, a read, a discovery request, a cached replay, a read-only recovery, the host\'s startup reconciliation and admission sweep, the running sweep timer, another job\'s request and a request field naming a capability register and transmit nothing for a withheld commitment; the next seller CREATE is refused and the retained publish branch sends nothing; a header on discovery, the context challenge or a signed read refuses explicit_resume_mismatch before any work, and a header on a cached replay, a read-only recovery, a proposal or a bundle request is ignored, unverified and unconsumed', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(7), otherJob = resumeJob(8);
  assert.deepEqual(COMMITTED(await r.commit(otherJob)), [200, 'committed', 'result'], 'another job commits');
  const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  const before = r.effects();
  await assert.rejects(r.commit(resumeJob(11)), /context request was refused: 503/, 'the next seller CREATE, a new job\'s Vet, is refused while the withheld one holds the lane');
  assert.deepEqual(r.effects().broadcastTx, before.broadcastTx, 'and it sends nothing');
  const challenge = await r.world.driver.http.challenge(resumeJob(10), { headers: { [DACS_SELLER_RESUME_HEADER]: 'A'.repeat(43) } });
  assert.deepEqual([challenge.status, challenge.body.error], [409, 'explicit_resume_mismatch'], 'a header on the context challenge');
  const misplaced = await r.state(jobId, { header: 'A'.repeat(43) });
  assert.deepEqual([misplaced.status, misplaced.body.error, r.ledgerFiles()], [409, 'explicit_resume_mismatch', []], 'a header on a signed read');
  assert.equal((await r.state(jobId)).status, 200, 'a signed read without one answers');
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertWithheld(r, jobId, await r.commit(jobId));
  const timer = sweepTimer(t);
  await r.restart();
  r.clock.advance(PAST_RESUME_WAIT_MS);
  assert.deepEqual(r.effects(), before, 'the startup reconciliation and sweep sent nothing');
  const field = await r.send(PATHS.commitments, jobId, { jobId, admitResume: true, explicit: true });
  assert.notEqual(field.status, 200, `a request field naming a capability resumes nothing: ${JSON.stringify(field.body)}`);
  const replay = await r.commit(otherJob, { resume: { operationId: 'demo/artifact/TEST-none', lane: 'TEST-lane', hash: 'f'.repeat(64) } });
  assert.deepEqual([replay.status, replay.body.status, r.ledgerHas(replay.proof)], [200, 'committed', false], 'a header on a cached replay is ignored, unverified and unconsumed');
  // Discovery runs no effect: a header there is refused before any work, and without one it sends nothing.
  const { http } = r.world.driver, discovery = { header: 'TEST-unsigned', text: '' };
  const discovered = await http.post(DACS_SELLER_DISCOVERY_PATH, discovery, { headers: { [DACS_SELLER_RESUME_HEADER]: 'A'.repeat(43) } });
  assert.deepEqual([discovered.status, discovered.body.error], [409, 'explicit_resume_mismatch'], 'a header on discovery');
  await http.post(DACS_SELLER_DISCOVERY_PATH, discovery);
  // A proposal and a bundle request cannot resume a CREATE: a header on either is ignored, so each answers as the same request
  // without one. The buyer's wire signs no bundle request without the commitment's evidence, so the test signs that one itself.
  const proposal = { transportIdentity: r.job(jobId).transportIdentity };
  const plainProposal = await r.send(PATHS.proposals, jobId, proposal), carrying = await r.send(PATHS.proposals, jobId, proposal, { header: 'A'.repeat(43) });
  assert.deepEqual([carrying.status, carrying.body.error], [plainProposal.status, plainProposal.body.error], 'a header on a proposal is ignored');
  const validHeader = (await hostProof(r, jobId)).header;
  const plainBundle = await bundleRequest(r, jobId), carryingBundle = await bundleRequest(r, jobId, validHeader);
  assert.deepEqual([plainBundle.status, plainBundle.body.error], [409, 'peer_agreement_uncommitted'], JSON.stringify(plainBundle.body));
  assert.deepEqual([carryingBundle.status, carryingBundle.body.error], [plainBundle.status, plainBundle.body.error], 'a header on a bundle request is ignored');
  // The anchor's own publish of the retained commitment, even with its resend allowed, reads back only.
  const published = await r.world.port.artifactAnchor.publish({ logicalAddress: finalityCommitmentAddress(jobId), artifact: retained.content.data[1].data,
    artifactKind: 'FinalityCommitmentRecord', authorize: () => {}, authorizeSigning: () => {}, operationClass: 'job-create', currentAuthorization: () => true }).catch((error) => error);
  assert.notEqual(published?.status, 'present', `the retained publish branch sends nothing: ${published?.code ?? published?.status}`);
  assert.deepEqual(r.effects(), before, 'nothing was confirmed or broadcast');

  // A live commitment request carrying a valid proof, whose own lifetime ends after the handler built its resume and before the
  // recovery's claim, is recovered read only: the header is ignored though the proof is still live. The running sweep timer fires
  // while that request is in flight.
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const expiring = expireAtJobLock(t, r, { lifetimeMs: SHORT_REQUEST_LIFETIME_MS, then: timer.fire });
  const readOnly = await r.commit(jobId, { resume: true, lifetimeMs: SHORT_REQUEST_LIFETIME_MS });
  assert.equal(expiring.fired(), true, 'the request expired between the handler and the claim');
  assert.deepEqual([readOnly.status, readOnly.body.error, readOnly.body.cause, r.ledgerHas(readOnly.proof)], [503, 'seller_stopped', 'explicit_resume_required', false],
    `a read-only recovery ignores its header: ${JSON.stringify(readOnly.body)}`);
  await r.world.close();
  assert.equal(timer.fired(), 1, 'the running sweep timer ran once, and the host waited for it as it closed');
  assert.deepEqual(r.ledgerFiles(), [], 'no header was verified or used');
  assert.deepEqual(r.effects(), before, 'nothing was confirmed or broadcast');
  assert.equal(await r.eligibility(jobId), 'never-transmitted');
});

// A bundle request for `jobId`, signed by the test buyer over the host's binding without the commitment evidence the buyer's wire
// requires, carrying `header` as its resume header when given. Resolves `{ status, body }`.
async function bundleRequest(r, jobId, header = null) {
  const { http, wire } = r.world.driver, text = JSON.stringify({ jobId });
  const { payload: commitment } = await wire.signRequest(PATHS.commitments, { jobId }, { jobId, agreementHash: r.job(jobId).agreementHash });
  const nonce = Buffer.from(commitment.nonce, 'base64url');
  nonce[0] ^= 1;
  const payload = { ...commitment, path: PATHS.bundleRequest, bodyHash: sha256Hex(text), nonce: nonce.toString('base64url') };
  const signature = buyer.signBytes(wireEnvelopeSigningBytes(payload)).toString('base64url');
  const signed = { header: Buffer.from(canonicalize({ payload, signature })).toString('base64url'), text };
  const answer = await http.post(PATHS.bundleRequest, signed, { headers: header === null ? {} : { [DACS_SELLER_RESUME_HEADER]: header } });
  return { status: answer.status, body: answer.body };
}

// Keeps the running host's admission sweep timer. `fire()` runs it as the timer would; `fired()` counts the runs.
function sweepTimer(t) {
  const callbacks = [], setInterval = globalThis.setInterval;
  let runs = 0;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) callbacks.push(callback); return setInterval(callback, ms, ...rest); });
  return { fire: () => { runs++; callbacks.at(-1)(); }, fired: () => runs };
}

// Moves the host clock past a request's `lifetimeMs` as the next job lock is taken (the recovery's fence, entered after the handler
// built the request's resume and before the recovery claims it), then runs `then` on the next turn. `fired()` says whether it did.
function expireAtJobLock(t, r, { lifetimeMs, then }) {
  const prepare = Database.prototype.prepare;
  let armed = true;
  t.mock.method(Database.prototype, 'prepare', function (sql) {
    if (armed && sql === JOB_LOCK_READ) {
      armed = false;
      r.clock.advance(lifetimeMs);
      setImmediate(then);
    }
    return prepare.call(this, sql);
  });
  return { fired: () => !armed };
}

test('a lost owner (both a removed row and a row taken by another holder) and the kit guard off send nothing for the commitment resume, each with the answer predicted for it; an owner lost before the hook leaves the proof unconsumed', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(12);
  await withheldAfterRestart(r, jobId);
  const before = r.effects();
  const state = new Database(join(r.files.dataDirectory, 'seller', 'seller-state.sqlite'));
  t.after(() => state.close());
  const removeOwner = () => state.prepare('DELETE FROM seller_locks WHERE job=?').run(jobId);
  const takeOwner = () => state.prepare('UPDATE seller_locks SET owner=? WHERE job=?').run('TEST-another-holder', jobId);
  // As the host reads the Agreement back, before the commitment hook: commit's own save is fenced first.
  r.onAgreementRead = () => { r.onAgreementRead = null; removeOwner(); };
  const early = await r.commit(jobId, { resume: true });
  assert.deepEqual([early.status, early.body.cause, r.ledgerHas(early.proof)], [503, 'explicit_resume_required', false],
    `an owner lost before the hook reaches no hook: the withheld answer, with the proof unused: ${JSON.stringify(early.body)}`);
  assert.deepEqual(r.effects(), before);
  // At the first node request after the proof is claimed, the owner row is removed, then taken by another holder: the lane's
  // check before registration refuses.
  for (const lose of [removeOwner, takeOwner]) {
    r.clock.advance(PAST_RESUME_WAIT_MS);
    const claimed = r.ledgerFiles().length;
    const remove = r.world.addReply(() => { if (r.ledgerFiles().length > claimed) { remove(); lose(); } return undefined; });
    const answer = await r.commit(jobId, { resume: true });
    remove();
    await assertRefusedBeforeRegister(r, jobId, answer, 'seller_state_fenced', before);
  }
  // The kit guard is off from the moment the proof's file is linked into the ledger until the first guard check refuses, which
  // must be the anchor's own first step; the rest of the request runs with the guard on again. The row the other holder took is
  // removed first, so this request owns the job again.
  removeOwner();
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const promises = createRequire(import.meta.url)('node:fs/promises'), link = promises.link, refusedEntries = [];
  promises.link = async (from, to) => {
    await link(from, to);
    if (dirname(String(to)) === join(r.files.dataDirectory, 'resume-proofs')) guard.setKitOperationGuardForTest('off');
  };
  syncBuiltinESMExports();
  Object.defineProperty(guard.KitOperationGuardError.prototype, 'entry', { configurable: true, set(entry) {
    Object.defineProperty(this, 'entry', { value: entry, enumerable: true, writable: true, configurable: true });
    refusedEntries.push(entry);
    guard.setKitOperationGuardForTest('testnet-tp1');
  } });
  let guardOff;
  try { guardOff = await r.commit(jobId, { resume: true }); } finally {
    promises.link = link;
    syncBuiltinESMExports();
    delete guard.KitOperationGuardError.prototype.entry;
    guard.setKitOperationGuardForTest('testnet-tp1');
  }
  assert.deepEqual(refusedEntries, ['resumeRetained'], 'the guard refused the anchor\'s resume at its first step');
  await assertRefusedBeforeRegister(r, jobId, guardOff, 'kit_operation_guard_off', before);
});

test('a process killed between the durable claim and the registration leaves the proof consumed: replay registers nothing; a new explicit invocation with a fresh proof resumes the still-eligible CREATE', RESUME_TEST, async (t) => {
  const shared = sharedFiles(t), jobId = resumeJob(13);
  const first = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile });
  const retained = await assertWithheld(first, jobId, await first.commit(jobId, { withhold: true }));
  first.clock.advance(PAST_RESUME_WAIT_MS);
  const before = first.effects(), history = (await first.history(jobId)).map((record) => record.state);
  await first.world.close();
  // The restarted seller is a child process, killed once its proof ledger has durably used the proof.
  const nonce = Buffer.from(sha256Hex('TEST-crash-P-proof').slice(0, 32), 'hex').toString('base64url');
  const child = await forkResumeChild(t, 'claim-then-die', shared, { kept: first.snapshot(), jobId, nonce });
  assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], `${child.stderr} ${JSON.stringify(child.report)}`);

  const r = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile, kept: first.snapshot() });
  assert.equal(r.ledgerFiles().length, 1, 'the killed process left its proof used');
  assert.deepEqual(r.effects(), before, 'and confirmed and broadcast nothing');
  assert.deepEqual((await r.history(jobId)).map((record) => record.state), history, 'and registered nothing');
  assert.equal(await r.eligibility(jobId), 'never-transmitted');
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const replayed = await r.commit(jobId, { resume: { nonce } });
  assert.deepEqual([replayed.status, replayed.body.cause, replayed.buyerClass], [503, 'explicit_resume_used', 'suspended'], JSON.stringify(replayed.body));
  assert.deepEqual(r.effects(), before, 'the replay registered and sent nothing');
  r.clock.advance(PAST_RESUME_WAIT_MS);
  await assertSentOnce(r, jobId, await r.commit(jobId, { resume: true }), { retained, before });
});

test('set KILL, lose the stop response in a child process, restart both peers, clear KILL and expire the lease: an ordinary freshly authenticated commitment retry registers and transmits nothing', RESUME_TEST, async (t) => {
  const shared = sharedFiles(t), jobId = resumeJob(14);
  const child = await forkResumeChild(t, 'host-stop', shared, { jobId });
  assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], child.stderr);
  const { stopped, answer, kept, states } = child.report;
  assert.equal(stopped, true, 'KILL was written as the node answered the commitment CREATE\'s confirmation');
  assert.equal(answer.status, 503, `the stopped seller's answer, which the buyer loses: ${JSON.stringify(answer.body)}`);
  assert.ok(Array.isArray(states) && states.includes('confirm-acknowledged') && !states.includes('broadcast-started'), `the stopped history: ${JSON.stringify(states)}`);

  // Both peers start again: the host over the child's files and the node's state, and a new buyer.
  const r = await ownKeyWorld(t, { files: shared.files, stateFile: shared.stateFile, kept });
  rmSync(join(shared.files.dataDirectory, 'KILL'));
  r.clock.advance(PAST_RESUME_WAIT_MS);
  const before = r.effects();
  const retry = await r.commit(jobId);
  await assertWithheld(r, jobId, retry);
  assert.deepEqual(r.effects(), before, 'the retry confirmed and broadcast nothing');
  assert.deepEqual((await r.history(jobId)).map((record) => record.state), states, 'and registered nothing');
  assert.deepEqual(r.ledgerFiles(), [], 'and used no proof');
});

test('on the recovery path, proof replay after restart, two concurrent consumers of one proof, two concurrent explicit actions with separate valid proofs for the commitment and signature routes of one job, a fresh-proof repeat after the resumed CREATE is included, a refused pass then replay, another signed request, another route or job, changed or revoked delegation between hint and admission, and every malformed, oversized or expired proof register and transmit nothing; each in-execution refusal answers 503 seller_stopped with the wire\'s code as its cause, which the shipped buyer classes as suspended; an in-process non-durable caller handed a valid proof refuses explicit_resume_unavailable and sends nothing', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(9);
  const retained = await withheldAfterRestart(r, jobId);
  const before = r.effects();
  const malformed = await r.commit(jobId, { header: 'not base64url!' });
  assert.deepEqual([malformed.status, malformed.body.error], [401, 'explicit_resume_invalid'], 'a malformed header is refused in the prefix');
  const oversized = await r.commit(jobId, { header: 'A'.repeat(4097) });
  assert.deepEqual([oversized.status, oversized.body.error], [401, 'explicit_resume_invalid'], 'an oversized header is refused in the prefix');
  assert.deepEqual(r.ledgerFiles(), [], 'neither reached the ledger');

  const expired = await r.commit(jobId, { resume: { expiresAt: r.clock.now() + 1 }, afterSign: () => r.clock.advance(2) });
  assert.deepEqual([expired.status, expired.body.cause, expired.buyerClass, r.ledgerHas(expired.proof)], [503, 'explicit_resume_expired', 'suspended', false], JSON.stringify(expired.body));
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  const otherRoute = await r.commit(jobId, { resume: { path: PATHS.payments } });
  assert.deepEqual([otherRoute.status, otherRoute.body.cause, otherRoute.buyerClass, r.ledgerHas(otherRoute.proof)], [503, 'explicit_resume_mismatch', 'suspended', false], 'a proof for another route');
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  const refused = await r.commit(jobId, { resume: { lane: 'TEST-another-lane' } });
  await assertRefusedBeforeRegister(r, jobId, refused, 'explicit_resume_mismatch', before);
  await r.restart();
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  const nonce = JSON.parse(Buffer.from(refused.header, 'base64url').toString('utf8')).payload.nonce;
  const replayed = await r.commit(jobId, { resume: { nonce } });
  assert.deepEqual([replayed.status, replayed.body.cause, replayed.buyerClass], [503, 'explicit_resume_used', 'suspended'], 'a used proof replayed after restart on another signed request');
  assert.deepEqual(r.effects(), before, 'nothing was registered or transmitted');
  assert.equal(await r.eligibility(jobId), 'never-transmitted');
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  // The host's wire refuses a proof naming a job it never admitted with its participant check, before the proof is used.
  const otherJob = await r.commit(jobId, { resume: { jobId: resumeJob(19) } });
  assert.deepEqual([otherJob.status, otherJob.body.cause, otherJob.buyerClass, r.ledgerHas(otherJob.proof)], [503, 'tp1_participant_profile_mismatch', 'suspended', false], 'a proof for another job');

  // At admission, in the host's own explicit resume: one proof given to two concurrent admissions is used once, and a proof signed by
  // a session key whose delegation changed or was revoked before admission is refused and stays unused.
  const shared = await hostProof(r, jobId);
  const twice = await Promise.allSettled([0, 1].map(() => shared.explicit.admitterFor({ header: shared.header, request: shared.request, delegation: null })()));
  assert.deepEqual(twice.map((one) => one.status).sort(), ['fulfilled', 'rejected'], 'one of two concurrent consumers admits the proof');
  assert.equal(twice.find((one) => one.status === 'rejected').reason.code, 'explicit_resume_used');
  assert.equal(r.ledgerHas(shared.key), true);
  const session = sessionKey('TEST-session-key'), replaced = sessionKey('TEST-replaced-session-key');
  const delegated = await hostProof(r, jobId, { sign: session.sign });
  for (const [label, delegation] of [['changed', replaced.delegationFor(delegated.request, r.clock.now())], ['revoked', null]]) {
    await assert.rejects(delegated.explicit.admitterFor({ header: delegated.header, request: delegated.request, delegation })(), { code: 'explicit_resume_signature_invalid' }, label);
  }
  assert.equal(r.ledgerHas(delegated.key), false, 'the refused delegated proof is unused');
  const admitted = await delegated.explicit.admitterFor({ header: delegated.header, request: delegated.request, delegation: session.delegationFor(delegated.request, r.clock.now()) })();
  assert.equal(admitted.jobId, jobId, 'under its unchanged delegation the same proof admits');
  assert.deepEqual(r.effects(), before, 'no admission registered or transmitted anything');

  // Two explicit actions with separate valid proofs, for the commitment and the signature route of the job, race: one sends the
  // retained CREATE and the other registers nothing.
  r.clock.advance(resumeWorlds.PAST_LEASE_MS);
  const actions = [await mintAction(r, jobId, PATHS.commitments), await mintAction(r, jobId, PATHS.commitmentSignature)];
  const raced = await Promise.allSettled(actions.map((action) => r.world.port.artifactAnchor.resumeRetained({ logicalAddress: finalityCommitmentAddress(jobId),
    artifactKind: 'FinalityCommitmentRecord', explicit: action, currentAuthorization: () => true })));
  assert.deepEqual(raced.map((one) => one.status).sort(), ['fulfilled', 'rejected'], JSON.stringify(raced.map((one) => one.reason?.code ?? one.value?.status)));
  const lost = raced.find((one) => one.status === 'rejected').reason;
  assert.equal(refusedBeforeRegister(lost), true, `the other action registered nothing: ${lost.code}`);
  assert.deepEqual(r.broadcasts(jobId), [retained], 'one broadcast of the retained CREATE');
  // Once it is included, the job's commitment answers committed, and a fresh proof's repeat uses nothing and sends nothing.
  r.clock.advance(PAST_RESUME_WAIT_MS);
  assert.deepEqual(COMMITTED(await r.commit(jobId)), [200, 'committed', 'result'], 'the commitment readback reads it');
  const repeat = await r.commit(jobId, { resume: true });
  assert.deepEqual([repeat.status, repeat.body.status, r.ledgerHas(repeat.proof)], [200, 'committed', false], 'a fresh proof after inclusion is not used');
  assert.deepEqual(r.broadcasts(jobId), [retained], 'and no second broadcast');

  // An in-process agent without durable state (and so without the native evidence and DEM delivery context that need it), handed a valid proof, refuses
  // before the proof is used. Its fixture is loaded last: loading it changes how the host world's next context request is answered.
  const unused = await hostProof(r, jobId), sent = r.effects();
  const { proposalAdmissionFixture } = await import('./helpers/proposal-admission-fixture.mjs');
  const nonDurable = await (await proposalAdmissionFixture(t)).open({ durableDirectory: null, nativePaymentEvidence: undefined, demDeliveryContext: undefined });
  const unavailable = await nonDurable.commit({ jobId }, { admitResume: unused.explicit.admitterFor({ header: unused.header, request: unused.request, delegation: null }) })
    .then(() => assert.fail('the non-durable commit resolved'), (error) => error);
  assert.deepEqual([unavailable.code, unavailable.cause, r.ledgerHas(unused.key)], ['seller_stopped', 'explicit_resume_unavailable', false], unavailable.message);
  assert.deepEqual(r.effects(), sent, 'and nothing was sent');
});

test('a verified commitment resume action over a retained intent whose signature the anchor does not hold refuses not_resumable before any qualification, registration or send', RESUME_TEST, async (t) => {
  const r = await ownKeyWorld(t);
  const jobId = resumeJob(16);
  await withheldAfterRestart(r, jobId);
  const action = await mintAction(r, jobId), address = finalityCommitmentAddress(jobId), before = r.effects();
  const { resumeRetainedCreate } = await import('../src/devnet-demo/retained-resume.mjs');
  const calls = [];
  const touched = (name, answer) => (...args) => { calls.push(name); return answer(...args); };
  const row = { stage: 'intent', input: { artifactKind: 'FinalityCommitmentRecord', writer: 'TEST-claim', logicalAddress: address } };
  const anchor = {
    kinds: new Set(['FinalityCommitmentRecord']), signRpc: () => 'TEST-signature', claim: 'TEST-claim', owner: 'TEST-owner', pins: {},
    keyFor: () => 'TEST-key', journal: { get: async () => row }, underPublicationLocks: (_address, work) => work(), approvalQueue: (work) => work(),
    authorizeRetained: touched('authorizeRetained', () => undefined), retainedValidInVetMode: touched('retainedValidInVetMode', () => true),
    signedNothing: touched('signedNothing', async () => true), qualify: touched('qualify', async () => undefined),
    withheldReopen: { eligibility: touched('eligibility', async () => ({ status: 'never-transmitted' })), register: touched('register', () => ({})), reopen: touched('reopen', async () => ({})) },
    runCreate: touched('runCreate', async () => ({})),
  };
  await assert.rejects(resumeRetainedCreate(anchor, { logicalAddress: address, artifactKind: 'FinalityCommitmentRecord', explicit: action, currentAuthorization: () => true }),
    (error) => error.code === 'not_resumable' && /signed nothing/.test(error.message));
  assert.deepEqual(calls, ['authorizeRetained', 'retainedValidInVetMode', 'signedNothing'], 'only the access, Vet-mode and signedness checks ran');
  assert.deepEqual(r.effects(), before, 'nothing was signed, confirmed or sent');
});
