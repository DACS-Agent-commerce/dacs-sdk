// The explicit resume of a suspended seller operation: the two variants of the resumed record, the resume context and the
// boundary's one exception to its suspension consult, the acknowledged-answer gate and the compare-and-set that clears a
// suspension once, and the job and Listing resumes over the real host, wallet session and scripted node.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, wireRequestHash } from '@kynesyslabs/dacs/wire';
// First, so that every artifact anchor assembled below records its runCreate inputs and answers.
import { runCreateAnswers, runCreateHooks } from './helpers/anchor-run-create-spy.mjs';

const { ebWorld } = await import('./helpers/effect-boundary-fixture.mjs');
const { suspensionLines, storeOver } = await import('./helpers/suspension-world.mjs');
const { COMPOSITION_JOURNAL, privateDataDirectory, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { createEffectHistoryReader } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { forkWithheldChild, listingResumeWorld, reopenedWorld } = await import('./helpers/seller-withheld-world.mjs');
const { PAST_LEASE_MS, forkResumeChild, resumeHostWorld, resumeJob, sharedFiles } = await import('./helpers/seller-resume-host-world.mjs');
const { resumeBuyer } = await import('./helpers/seller-resume-buyer-world.mjs');
const { jobPassContext } = await import('../src/dacs/effect-boundary.mjs');
const { createOperationSuspensions, suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { DEFAULT_HISTORY_IO, SUSPENSIONS_ROOT } = await import('../src/dacs/effect-history.mjs');
const { classifyStorageWriteSubmission } = await import('../src/devnet-demo/storage-write-recovery.mjs');
const { createDevnetDemoListingPublisher, resumeDevnetDemoListingPublication } = await import('../src/devnet-demo/listing.mjs');
const { railAuthority } = await import('./helpers/effect-path-controls.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const RESUME_TEST = { timeout: 300_000 };
// How often the running host sweeps unfinished work (host.mjs), and one millisecond.
const SWEEP_INTERVAL_MS = 60_001;
const REQUEST_HASH = 'a'.repeat(64), RETAINED_HASH = 'b'.repeat(64);
const SUSPENDED = { code: 'seller_stopped', cause: 'operation_suspended' };
const NODE_ANSWER = { 'content-type': 'application/json' };
const check = () => true;
const laneDirectory = (dataDirectory, operationId) => join(dataDirectory, ...SUSPENSIONS_ROOT, sha256Hex(operationId));
// Every file of an operation's suspension lane, by name and text.
const laneBytes = (dataDirectory, operationId) => {
  const directory = laneDirectory(dataDirectory, operationId);
  return readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), 'utf8')]);
};
const states = async (dataDirectory, operationId) => {
  const directory = laneDirectory(dataDirectory, operationId);
  return readdirSync(directory).sort().map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
};
// The seller wallet's dispatch records of the CREATE `scope` names, read from the composition journal in `dataDirectory`.
async function dispatchHistory(dataDirectory, { operationId, lane }) {
  const journal = openDurableWalletJournal({ path: join(dataDirectory, COMPOSITION_JOURNAL), mode: 'open' });
  try { return await createEffectHistoryReader(journal).readOperation({ lane, operationId }); } finally { journal.close(); }
}
const resumeContext = (operationId, acknowledged, hash = { requestHash: REQUEST_HASH }) => jobPassContext('job-resume', check, { operationId, ...hash, acknowledged });
const nodeReply = (answer) => new Response(JSON.stringify(answer), { headers: NODE_ANSWER });
const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error, code: error?.code }));

// A Listing publication whose CREATE pass observes a stop as the scripted node answers its first confirmTx, after the CREATE was
// signed and before its broadcast; the stop is then lifted without a restart. Resolves the world, the suspended record and the
// retained signed CREATE.
async function suspendedListing(t) {
  let stop = false, requested = false;
  const w = await listingResumeWorld(t, { stopped: () => stop });
  w.onNode((message) => { if (message === 'confirmTx' && !requested) { requested = true; stop = true; } });
  const outcome = await w.publish();
  w.onNode(null);
  stop = false;
  assert.ok(outcome.error, 'the stopped publication did not resolve');
  const operationId = await w.operationId(), suspended = await storeOver(w.directory).latest(operationId);
  assert.equal(suspended?.state, 'suspended', 'the stop is recorded under the publication operation id');
  assert.equal(await w.eligibility(), 'never-transmitted');
  return { w, operationId, suspended, retained: await w.retained() };
}

test('a resumed record carries exactly one of requestHash and retainedHash: a job resume\'s carries the wire request hash and a Listing resume\'s the retained CREATE\'s hash; resumeIfLatest and jobPassContext refuse both members, neither and a malformed hash, and write nothing', async (t) => {
  const e = await ebWorld(t), store = createOperationSuspensions({ dataDirectory: e.dataDirectory, now: () => 0 });
  const job = 'demo/artifact/TEST-job', listing = 'demo/artifact/TEST-listing', refused = 'demo/artifact/TEST-refused';
  for (const operationId of [job, listing, refused]) await store.suspend({ operationId, cause: 'seller_stopped', boundary: 'EB2' });
  assert.deepEqual({ ...await store.resumeIfLatest({ operationId: job, of: 1, requestHash: REQUEST_HASH }) },
    { seq: 2, lane: sha256Hex(job), operationId: job, state: 'resumed', of: 1, requestHash: REQUEST_HASH });
  assert.deepEqual({ ...await store.resumeIfLatest({ operationId: listing, of: 1, retainedHash: RETAINED_HASH }) },
    { seq: 2, lane: sha256Hex(listing), operationId: listing, state: 'resumed', of: 1, retainedHash: RETAINED_HASH });
  const reported = (await suspensionState(e.dataDirectory)).map(({ operationId, state }) => [operationId, state]).sort();
  assert.deepEqual(reported, [[job, 'resumed'], [listing, 'resumed'], [refused, 'suspended']].sort());

  const before = laneBytes(e.dataDirectory, refused);
  for (const [label, hash] of [['both members', { requestHash: REQUEST_HASH, retainedHash: RETAINED_HASH }], ['neither member', {}],
    ['a 63-character hash', { requestHash: 'a'.repeat(63) }], ['an upper-case hash', { retainedHash: RETAINED_HASH.toUpperCase() }], ['a hash that is no string', { requestHash: 7 }]]) {
    await assert.rejects(store.resumeIfLatest({ operationId: refused, of: 1, ...hash }), TypeError, label);
    assert.throws(() => jobPassContext('job-resume', check, { operationId: refused, ...hash, acknowledged: check }), TypeError, label);
  }
  for (const [label, resume] of [['no acknowledged check', { operationId: refused, requestHash: REQUEST_HASH }],
    ['an acknowledged that is no function', { operationId: refused, requestHash: REQUEST_HASH, acknowledged: true }]]) {
    assert.throws(() => jobPassContext('job-resume', check, resume), TypeError, label);
  }
  assert.throws(() => jobPassContext('job-create', check, { operationId: refused, requestHash: REQUEST_HASH, acknowledged: check }), TypeError, 'another class');
  assert.deepEqual(laneBytes(e.dataDirectory, refused), before, 'the refused lane is byte-identical');

  // A resumed record written by hand with both members, or with neither, makes its lane unreadable.
  for (const [label, members] of [['both members', { requestHash: REQUEST_HASH, retainedHash: RETAINED_HASH }], ['neither member', {}]]) {
    const hand = await ebWorld(t), handStore = createOperationSuspensions({ dataDirectory: hand.dataDirectory, now: () => 0 }), operationId = 'demo/artifact/TEST-hand';
    await handStore.suspend({ operationId, cause: 'seller_stopped', boundary: 'EB2' });
    const record = { seq: 2, lane: sha256Hex(operationId), operationId, state: 'resumed', of: 1, ...members };
    writeFileSync(join(laneDirectory(hand.dataDirectory, operationId), '00000002.json'), `${canonicalize(record)}\n`);
    const [item] = await suspensionState(hand.dataDirectory);
    assert.deepEqual([item.state, item.problem], ['unavailable', 'lane-invalid'], label);
    await assert.rejects(handStore.latest(operationId), { code: 'eb_history_unavailable' }, label);
  }
});

test('a resume whose reopened storage broadcast is refused, or returns result 200 with a failed body or unbound hash, appends no resumed record and stays suspended; an ordinary retry sends nothing; a hash-bound accepted node answer returned with referenceBlock and optional writeProof appends one resumed record', RESUME_TEST, async (t) => {
  const lines = suspensionLines(t), failing = { publish: false };
  const suspensionIo = { ...DEFAULT_HISTORY_IO, publish: (...args) => (failing.publish ? Promise.reject(Object.assign(new Error('TEST-publish-failed'), { code: 'EIO' })) : DEFAULT_HISTORY_IO.publish(...args)) };
  const e = await ebWorld(t, { suspensionIo });
  const { boundary, suspensions } = e.build();
  let n = 0;
  const suspend = async () => { const operationId = `demo/artifact/TEST-resume-${++n}`; return (await suspensions.suspend({ operationId, cause: 'seller_stopped', boundary: 'EB2' })).record; };
  const run = (operationId, acknowledged, work = async () => 'TEST-node-answer') => boundary.withFence(e.op({ operationId }), work, { context: resumeContext(operationId, acknowledged) });

  // The boundary half: only an answer the context's check returns exactly true for clears the suspension.
  for (const [label, acknowledged] of [['false', () => false], ['undefined', () => undefined], ['a string', () => 'yes'], ['a throw', () => { throw new Error('TEST-check-failed'); }]]) {
    const suspended = await suspend();
    assert.equal(await run(suspended.operationId, acknowledged), 'TEST-node-answer', `${label}: the pass's answer reaches the caller`);
    assert.deepEqual(await suspensions.latest(suspended.operationId), suspended, `${label}: the same suspended record is latest`);
  }
  assert.deepEqual(lines, [], 'no unacknowledged answer writes a line');
  const cleared = await suspend();
  let given;
  assert.equal(await run(cleared.operationId, (answer) => { given = answer; return true; }), 'TEST-node-answer');
  assert.equal(given, 'TEST-node-answer', 'the check is given what the pass\'s work resolved with');
  assert.deepEqual((await states(e.dataDirectory, cleared.operationId)).map((record) => [record.state, record.of, record.requestHash]),
    [['suspended', undefined, undefined], ['resumed', 1, REQUEST_HASH]], 'exactly one resumed record follows');
  assert.equal(await boundary.withFence(e.op({ operationId: cleared.operationId }), async () => 'TEST-ordinary'), 'TEST-ordinary', 'an ordinary pass runs once it is cleared');
  // A resume context over a lane with no suspension, or one already resumed, is an ordinary pass: nothing is appended or logged.
  for (const operationId of [cleared.operationId, 'demo/artifact/TEST-never-suspended']) {
    assert.equal(await run(operationId, () => true), 'TEST-node-answer');
    assert.ok((await suspensions.latest(operationId))?.seq !== 3, 'nothing is appended');
  }
  assert.equal(await suspensions.latest('demo/artifact/TEST-never-suspended'), null);
  // A work that throws never reaches the check.
  const thrown = await suspend();
  await assert.rejects(run(thrown.operationId, () => true, async () => { throw Object.assign(new Error('TEST-approval-required'), { code: 'approval_required' }); }), { code: 'approval_required' });
  assert.deepEqual(await suspensions.latest(thrown.operationId), thrown);
  assert.deepEqual(lines, []);

  // An accepted answer whose compare-and-set write fails, or is lost to a clear made during the pass, keeps the suspension, logs
  // one line each, and the pass's answer stands.
  const rejected = await suspend();
  failing.publish = true;
  assert.equal(await run(rejected.operationId, () => true), 'TEST-node-answer');
  failing.publish = false;
  assert.deepEqual(await suspensions.latest(rejected.operationId), rejected);
  assert.deepEqual(lines, [{ code: 'seller_suspension_resume_lost' }]);
  const lost = await suspend(), other = createOperationSuspensions({ dataDirectory: e.dataDirectory, now: () => 0 });
  const raced = await run(lost.operationId, () => true, async () => { await other.resumeIfLatest({ operationId: lost.operationId, of: lost.seq, retainedHash: RETAINED_HASH }); return 'TEST-node-answer'; });
  assert.equal(raced, 'TEST-node-answer');
  assert.deepEqual((await states(e.dataDirectory, lost.operationId)).map((record) => record.state), ['suspended', 'resumed'], 'only the other clear was appended');
  assert.deepEqual(lines, [{ code: 'seller_suspension_resume_lost' }, { code: 'seller_suspension_resume_lost' }]);

  // The world half, Listing: the node refuses the reopened broadcast, or answers 200 with a failed body or another hash.
  const answers = {
    'a refused broadcast': () => ({ result: 400, response: 'TEST-refused', require_reply: false, extra: null }),
    'a 200 answer with a failed body': () => ({ result: 200, response: { success: false }, require_reply: false, extra: null }),
    'a 200 answer with an unbound hash': () => ({ result: 200, response: { hash: 'c'.repeat(64) }, require_reply: false, extra: null }),
  };
  for (const [label, answer] of Object.entries(answers)) {
    const { w, operationId, suspended } = await suspendedListing(t);
    w.onNode((message) => (message === 'broadcastTx' ? nodeReply(answer()) : undefined));
    await w.resume();
    w.onNode(null);
    assert.deepEqual(await storeOver(w.directory).latest(operationId), suspended, `${label}: the lane stays suspended`);
    const broadcasts = w.effects().broadcastTx;
    const again = await w.publish();
    assert.ok(again.error, `${label}: an ordinary publication does not resolve`);
    assert.equal(w.effects().broadcastTx, broadcasts, `${label}: and sends nothing`);
    const second = await w.resume();
    assert.equal(second.error?.code, 'resume_not_eligible', `${label}: the history shows the reopen's dispatch`);
    assert.deepEqual([w.effects().broadcastTx, (await storeOver(w.directory).latest(operationId)).seq], [broadcasts, suspended.seq], `${label}: nothing more was sent or appended`);
  }

  // The control, with the real transport return: the hash-bound accepted answer, with the transport's referenceBlock, clears once.
  const { w, operationId, suspended, retained } = await suspendedListing(t);
  const from = runCreateAnswers.length;
  const resumed = await w.resume();
  assert.equal(resumed.error, undefined, resumed.error?.message);
  assert.deepEqual((await states(w.directory, operationId)).slice(-1).map(({ state, of, retainedHash, requestHash }) => ({ state, of, retainedHash, requestHash })),
    [{ state: 'resumed', of: suspended.seq, retainedHash: retained.hash, requestHash: undefined }]);
  const { input, answer: reopened } = runCreateAnswers.slice(from).find((entry) => entry.input.operationClass === 'job-resume');
  assert.ok(Object.hasOwn(reopened, 'referenceBlock'), 'the transport return carries referenceBlock');
  const { acknowledged } = input.resume;
  assert.equal(acknowledged(reopened), true, 'the projected node members are an accepted submission of the retained hash');
  assert.equal(acknowledged({ ...reopened, writeProof: { TEST: 'included' } }), true, 'an included answer\'s writeProof changes nothing');
  assert.equal(classifyStorageWriteSubmission(reopened, retained.hash), 'unknown', 'the decorated return, unprojected, is not an exact node answer');
  for (const member of ['result', 'response', 'require_reply', 'extra']) {
    const without = { ...reopened };
    delete without[member];
    assert.equal(acknowledged(without), false, `a return without ${member} is not accepted`);
  }
});

test('a KILL observed in a Listing publication\'s CREATE pass after its signature is recorded under the publication operation id; after restart one explicit Listing resume sends the retained CREATE once and appends one resumed record carrying retainedHash, and a second resume appends nothing', RESUME_TEST, async (t) => {
  const pair = { directory: privateDataDirectory(t), stateDirectory: privateDataDirectory(t) };
  const child = await forkWithheldChild(t, 'stop', pair);
  assert.deepEqual([child.code, child.signal, child.report?.stopped], [null, 'SIGKILL', true], child.stderr);
  assert.deepEqual([child.report.broadcasts, child.report.eligibility], [[], 'never-transmitted']);
  const w = await reopenedWorld(t, pair);
  const operationId = await w.operationId(), retained = await w.retained();
  const [suspension] = await suspensionState(w.directory);
  assert.deepEqual([suspension.operationId, suspension.state, suspension.acknowledged], [operationId, 'suspended', true], 'the stop is recorded under the publication operation id');
  const before = w.effects();
  const resumed = await w.resume();
  assert.equal(resumed.error, undefined, resumed.error?.message);
  assert.deepEqual(w.node.broadcasts, [retained], 'one broadcast of the identical retained CREATE');
  assert.equal(w.effects().signatures, before.signatures, 'nothing was signed again');
  const lane = await states(w.directory, operationId);
  assert.deepEqual(lane.map((record) => record.state), ['suspended', 'resumed']);
  assert.deepEqual([lane[1].retainedHash, Object.hasOwn(lane[1], 'requestHash')], [retained.hash, false], 'the resumed record names the retained CREATE\'s hash');
  const again = await w.resume();
  assert.ok(again.error, 'the second resume is refused');
  assert.deepEqual([w.node.broadcasts.length, (await states(w.directory, operationId)).length], [1, 2], 'and sends and appends nothing');
});

// A Listing's signature pass that observes KILL, then KILL removed and the host restarted. Resolves the world, the suspended record
// and a publisher over the restarted host's anchor whose Listing signer is counted.
async function stoppedListingSignature(t) {
  let stop = true;
  const w = await listingResumeWorld(t, { stopped: () => stop });
  const draft = fixtureListing(w.world.signer, { now: T0 });
  const stopped = await w.publish();
  assert.ok(stopped.error, 'the stopped publication did not resolve');
  const [suspension, ...others] = await suspensionState(w.directory);
  assert.match(suspension?.operationId ?? '', /^listing-signature-[0-9a-f]{64}$/, 'the stop is recorded under the signature pass id');
  assert.deepEqual([suspension.state, suspension.boundary, others], ['suspended', 'EB2', []]);
  assert.deepEqual([w.effects().signatures, w.effects().rpcSignatures, w.effects().broadcastTx], [0, 0, 0], 'nothing was signed or sent');
  stop = false;
  await w.world.restart();
  const anchor = w.world.port.artifactAnchor;
  const counted = { signerCalls: 0 };
  // The restarted host's publisher, as the world composes one.
  const publisher = createDevnetDemoListingPublisher({ anchor, sign: (bytes) => { counted.signerCalls += 1; return w.world.signer.signBytes(bytes); },
    scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority, runCreate: w.world.port.runCreate });
  return { w, draft, anchor, suspension, publisher, counted };
}

test('a KILL observed at a Listing\'s signature pass is recorded under its listing-signature id; after restart the explicit Listing resume refuses not_resumable and appends nothing, the record stays suspended, and publishing the same draft is refused operation_suspended with zero signer calls', RESUME_TEST, async (t) => {
  const { w, draft, anchor, suspension, publisher, counted } = await stoppedListingSignature(t);
  const before = laneBytes(w.directory, suspension.operationId);
  const resumed = await settled(resumeDevnetDemoListingPublication({ anchor, logicalAddress: logicalListingAddress(draft) }));
  assert.equal(resumed.code, 'not_resumable', resumed.error?.message);
  assert.deepEqual(laneBytes(w.directory, suspension.operationId), before, 'the signature lane is unchanged');
  const unsigned = () => { const value = fixtureListing(w.world.signer, { now: T0 }); delete value.signature; return value; };
  const again = await settled(publisher(unsigned()));
  assert.deepEqual([again.error?.code, again.error?.cause], [SUSPENDED.code, SUSPENDED.cause], 'the same draft is refused by its consult');
  assert.deepEqual([counted.signerCalls, w.signatures.length], [0, 0], 'with zero signer calls');
  assert.equal((await storeOver(w.directory).latest(suspension.operationId)).state, 'suspended');
});

test('after a Listing signature pass was stopped and the host restarted, a changed draft is another signature pass under another id: it signs once under its new operation id, and the first suspension stays', RESUME_TEST, async (t) => {
  const { w, suspension, publisher, counted } = await stoppedListingSignature(t);
  const changed = () => { const value = fixtureListing(w.world.signer, { now: T0, title: 'Fixture market report, changed title' }); delete value.signature; return value; };
  const published = await settled(publisher(changed()));
  assert.equal(published.error, undefined, published.error?.message);
  assert.equal(counted.signerCalls, 1, 'the changed draft signs once');
  const lanes = (await suspensionState(w.directory)).map(({ operationId, state }) => [operationId, state]);
  assert.deepEqual(lanes, [[suspension.operationId, 'suspended']], 'the changed draft recorded no suspension and the first one stays');
});

// A job's commitment CREATE whose pass observes KILL as the node answers its first confirmTx: signed, never transmitted. KILL is
// then removed and the host restarts. Resolves the suspended record and the retained CREATE.
async function stoppedCommitment(r, jobId, send) {
  const kill = join(r.files.dataDirectory, 'KILL'), address = finalityCommitmentAddress(jobId);
  let stopped = false;
  r.world.addReply((row) => {
    const call = row.body?.params?.[0];
    if (!stopped && call?.extra === 'confirmTx' && call.data?.content?.data?.[1]?.metadata?.logicalAddress === address) { stopped = true; writeFileSync(kill, ''); }
    return undefined;
  });
  const answer = await send();
  assert.equal(stopped, true, 'KILL was written as the node answered the commitment CREATE\'s confirmation');
  const { operationId } = await r.scope(jobId);
  const suspended = await storeOver(r.files.dataDirectory).latest(operationId);
  assert.equal(suspended?.state, 'suspended', 'the stop is recorded under the commitment\'s operation id');
  assert.deepEqual([r.broadcasts(jobId), await r.eligibility(jobId)], [[], 'never-transmitted']);
  const [item] = (await suspensionState(r.files.dataDirectory)).filter((entry) => entry.operationId === operationId);
  assert.equal(item.acknowledged, true, 'the suspension is durably acknowledged');
  rmSync(kill);
  await r.restart();
  r.clock.advance(PAST_LEASE_MS);
  return { answer, operationId, suspended, retained: r.withheldTransaction(jobId) };
}

test('KILL observed by an EB pass suspends the operation durably; removing KILL and restarting resumes nothing until a new explicit buyer request', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t), jobId = resumeJob(31);
  const { operationId, suspended, retained } = await stoppedCommitment(r, jobId, () => r.commit(jobId));
  const before = r.effects();
  // The restart's sweeps, a running sweep timer and an ordinary freshly authenticated retry send nothing and clear nothing.
  r.clock.advance(PAST_LEASE_MS);
  const retry = await r.commit(jobId);
  assert.equal(retry.status, 503, JSON.stringify(retry.body));
  assert.deepEqual([r.effects(), r.ledgerFiles()], [before, []], 'nothing was sent and no proof was used');
  assert.deepEqual(await storeOver(r.files.dataDirectory).latest(operationId), suspended, 'the suspension is unchanged');
  r.clock.advance(PAST_LEASE_MS);
  const sent = await r.commit(jobId, { resume: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(r.broadcasts(jobId), [retained], 'the explicit request sends the retained CREATE once');
  const lane = await states(r.files.dataDirectory, operationId);
  assert.deepEqual(lane.map(({ state, of, requestHash }) => [state, of, requestHash]), [['suspended', undefined, undefined], ['resumed', suspended.seq, sent.requestHash]],
    'one resumed record names the explicit request\'s wire hash');
});

test('a KILL observed after a job CREATE signature leaves a retained, never-transmitted candidate; after restart timers and sweeps send nothing, and a new explicit buyer request resumes that candidate once', RESUME_TEST, async (t) => {
  const r = await resumeHostWorld(t), jobId = resumeJob(32);
  await r.agree(jobId);
  const buyerSide = await resumeBuyer(t, r, jobId);
  const { operationId, suspended, retained } = await stoppedCommitment(r, jobId, () => buyerSide.service.submitAgreement(buyerSide.get()).catch(() => {}));
  buyerSide.reload();
  const before = r.effects();
  // Timers and sweeps after the restart: the startup sweep ran, and a running sweep interval passes with no send.
  r.clock.advance(SWEEP_INTERVAL_MS);
  assert.deepEqual(r.effects(), before, 'timers and sweeps sent nothing');
  // The stopped attempt answered that its CREATE is withheld; the buyer's named resume reads the hint and sends one proof.
  const stored = buyerSide.get().state.protocol.sellerSuspension;
  assert.deepEqual([stored?.cause, stored?.path], ['explicit_resume_required', PATHS.commitments], 'the buyer recorded the withheld answer');
  await buyerSide.service.recheck(buyerSide.get(), undefined, { resumeSuspensionId: stored.id });
  const resumed = buyerSide.sent.find((entry) => entry.resumeProof !== null);
  assert.ok(resumed, `one request carried the explicit resume proof: ${JSON.stringify(buyerSide.sent.map(({ path, status, answer, suspended }) => [path, status, answer?.error, answer?.cause, suspended]))} ${JSON.stringify(buyerSide.get().state.protocol.sellerSuspension)}`);
  assert.deepEqual([resumed.path, resumed.status, resumed.answer.status], [PATHS.commitments, 200, 'committed'], JSON.stringify(resumed.answer));
  assert.deepEqual(r.broadcasts(jobId), [retained], 'the retained CREATE is sent once');
  const requestHash = wireRequestHash(JSON.parse(Buffer.from(resumed.header, 'base64url').toString('utf8')).payload);
  const lane = await states(r.files.dataDirectory, operationId);
  assert.deepEqual(lane.map(({ state, of, requestHash: hash }) => [state, of, hash]), [['suspended', undefined, undefined], ['resumed', suspended.seq, requestHash]]);
  r.clock.advance(PAST_LEASE_MS);
  const repeat = await r.commit(jobId, { resume: true });
  assert.equal(repeat.status, 200, 'the commitment reads back committed');
  assert.deepEqual([r.broadcasts(jobId).length, (await states(r.files.dataDirectory, operationId)).length], [1, 2], 'a repeat sends and appends nothing');
});

test('a new explicit authorized request resumes a suspended operation once by compare-and-set; a compensated authorization revision is never revived; earlier dispatch history is kept. A stop during a Listing CREATE is recorded under its publication operation id and only the operator\'s explicit publication command resumes it; a buyer request, timer and startup sweep do not. A lost stop response retried through HTTP after both peers restart leaves the suspension intact and makes no registration or transmission with fresh ordinary authentication. Explicit public resume obtains the bound proof and broadcasts once; replayed, mismatched, malformed, oversized and expired proofs register nothing and leave the suspension intact; concurrent consumers have one winner and the loser registers nothing; a pass refusing after registration registers once, sends nothing and keeps the suspension, while replay adds no registration or transmission; and an ordinary retry for work never suspended or withheld still succeeds', RESUME_TEST, async (t) => {
  // The boundary: a context naming another operation, a job-resume context without a resume, and a moved authorization
  // revision each leave a suspension as it is; a retry that signs new bytes runs under its own id.
  const e = await ebWorld(t);
  const { boundary, suspensions } = e.build();
  const held = 'demo/artifact/TEST-held', { record } = await suspensions.suspend({ operationId: held, cause: 'seller_stopped', boundary: 'EB2' });
  const ran = [];
  const work = async () => { ran.push('work'); return 'TEST-answer'; };
  await assert.rejects(boundary.withFence(e.op({ operationId: held }), work, { context: resumeContext('demo/artifact/TEST-other', () => true) }), SUSPENDED, 'a context naming another operation');
  await assert.rejects(boundary.withFence(e.op({ operationId: held }), work, { context: jobPassContext('job-resume', check) }), SUSPENDED, 'a job-resume context without a resume');
  let revision = 1;
  const moved = e.op({ operationId: held, k1Rev: { expected: 1, current: () => revision } });
  await assert.rejects(boundary.pass(moved, () => { revision = 2; return e.sign()(); }, e.send(), { context: resumeContext(held, () => true) }), { code: 'context_admission_closed' }, 'the revision moved during the pass');
  assert.deepEqual([ran, e.counts.transport], [[], 0], 'nothing ran or was sent');
  assert.equal(await boundary.withFence(e.op({ operationId: 'demo/artifact/TEST-new-bytes' }), work), 'TEST-answer', 'a retry that signs new bytes runs under its own id');
  assert.deepEqual(await suspensions.latest(held), record, 'the suspension is unchanged');

  // The job: a commitment CREATE stopped after its signature, through HTTP, then both peers restart with KILL cleared.
  const r = await resumeHostWorld(t), jobId = resumeJob(41), dataDirectory = r.files.dataDirectory;
  const { operationId, suspended, retained } = await stoppedCommitment(r, jobId, () => r.commit(jobId));
  const history = (await r.history(jobId)).map((entry) => entry.state), lane = laneBytes(dataDirectory, operationId), before = r.effects();
  const unchanged = async (label) => {
    assert.deepEqual(laneBytes(dataDirectory, operationId), lane, `${label}: the suspension lane is byte-identical`);
    assert.deepEqual(r.effects(), before, `${label}: nothing was confirmed or broadcast`);
    assert.equal(await r.eligibility(jobId), 'never-transmitted', label);
  };
  const ordinary = await r.commit(jobId);
  assert.equal(ordinary.status, 503, 'fresh ordinary authentication');
  await unchanged('an ordinary retry');
  for (const [label, header] of [['a malformed proof', 'not base64url!'], ['an oversized proof', 'A'.repeat(4097)]]) {
    const refused = await r.commit(jobId, { header });
    assert.deepEqual([refused.status, refused.body.error], [401, 'explicit_resume_invalid'], label);
    await unchanged(label);
  }
  assert.deepEqual(r.ledgerFiles(), [], 'no proof was used');
  r.clock.advance(PAST_LEASE_MS);
  const expired = await r.commit(jobId, { resume: { expiresAt: r.clock.now() + 1 }, afterSign: () => r.clock.advance(2) });
  assert.deepEqual([expired.status, expired.body.cause, r.ledgerHas(expired.proof)], [503, 'explicit_resume_expired', false], 'an expired proof');
  await unchanged('an expired proof');
  r.clock.advance(PAST_LEASE_MS);
  const mismatched = await r.commit(jobId, { resume: { lane: 'TEST-another-lane' } });
  assert.deepEqual([mismatched.status, mismatched.body.cause], [503, 'explicit_resume_mismatch'], 'a mismatched proof');
  await unchanged('a mismatched proof');
  await r.restart();
  r.clock.advance(PAST_LEASE_MS);
  const nonce = JSON.parse(Buffer.from(mismatched.header, 'base64url').toString('utf8')).payload.nonce;
  const replayed = await r.commit(jobId, { resume: { nonce } });
  assert.deepEqual([replayed.status, replayed.body.cause], [503, 'explicit_resume_used'], 'a replayed proof after restart');
  await unchanged('a replayed proof');

  // A valid proof whose pass is refused after its reopen registered sends nothing and keeps the suspension; its replay adds nothing.
  r.clock.advance(PAST_LEASE_MS);
  runCreateHooks.input = (input) => (input.operationClass === 'job-resume' ? { ...input, currentAuthorization: () => false } : input);
  const refusedPass = await r.commit(jobId, { resume: true }).finally(() => { runCreateHooks.input = null; });
  assert.notEqual(refusedPass.status, 200, JSON.stringify(refusedPass.body));
  assert.deepEqual([laneBytes(dataDirectory, operationId), r.broadcasts(jobId), r.ledgerHas(refusedPass.proof)], [lane, [], true], 'consumed, unsent, still suspended');
  r.clock.advance(PAST_LEASE_MS);
  const refusedNonce = JSON.parse(Buffer.from(refusedPass.header, 'base64url').toString('utf8')).payload.nonce;
  const refusedReplay = await r.commit(jobId, { resume: { nonce: refusedNonce } });
  assert.deepEqual([refusedReplay.body.cause, r.broadcasts(jobId)], ['explicit_resume_used', []], 'its replay registers and sends nothing');
  assert.deepEqual(laneBytes(dataDirectory, operationId), lane);

  // Two concurrent explicit requests with separate valid proofs: one sends the retained CREATE and clears the suspension once.
  r.clock.advance(PAST_LEASE_MS);
  const [first, second] = await Promise.all([r.commit(jobId, { resume: true }), r.commit(jobId, { resume: true })]);
  assert.deepEqual([first.status, second.status].filter((status) => status === 200).length >= 1, true, JSON.stringify([first.body, second.body]));
  assert.deepEqual(r.broadcasts(jobId), [retained], 'one broadcast of the retained CREATE');
  const cleared = await states(dataDirectory, operationId);
  const winner = first.status === 200 && cleared[1]?.requestHash === first.requestHash ? first : second;
  assert.deepEqual(cleared.map(({ state, of, requestHash }) => [state, of, requestHash]), [['suspended', undefined, undefined], ['resumed', suspended.seq, winner.requestHash]],
    'one resumed record, carrying the winning request\'s wire hash');
  assert.deepEqual((await r.history(jobId)).slice(0, history.length).map((entry) => entry.state), history, 'earlier dispatch history is kept');
  // A completed request and a read-only read append nothing.
  r.clock.advance(PAST_LEASE_MS);
  assert.equal((await r.commit(jobId)).status, 200, 'the completed commitment reads back');
  assert.equal((await r.state(jobId)).status, 200, 'the Agreement state read');
  assert.equal((await states(dataDirectory, operationId)).length, 2, 'neither appended a record');
  // The positive control, in a new host: an ordinary request for a job never suspended or withheld sends its CREATE once.
  const fresh = await resumeHostWorld(t), control = resumeJob(42), sent = await fresh.commit(control);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(fresh.broadcasts(control).length, 1);

  // The Listing: a stop in its CREATE pass is recorded under its publication id; a restart (the startup sweep) and the running
  // timers clear nothing, and the operator's explicit publication command resumes it once.
  const listing = await suspendedListing(t), logicalAddress = await listing.w.logicalAddress();
  await listing.w.world.restart();
  r.clock.advance(SWEEP_INTERVAL_MS);
  assert.deepEqual(await storeOver(listing.w.directory).latest(listing.operationId), listing.suspended, 'a restart and timers clear nothing');
  const resumed = await settled(resumeDevnetDemoListingPublication({ anchor: listing.w.world.port.artifactAnchor, logicalAddress }));
  assert.equal(resumed.error, undefined, resumed.error?.message);
  assert.deepEqual((await states(listing.w.directory, listing.operationId)).map((entry) => [entry.state, entry.retainedHash]), [['suspended', undefined], ['resumed', listing.retained.hash]]);
});

test('a crash after proof consumption, after an accepted reopened broadcast or before the resumed-record write keeps the proof consumed; each restart leaves the suspension and prior dispatch history intact, makes no automatic send, and passively reads back an already sent CREATE without resending it', RESUME_TEST, async (t) => {
  let suffix = 50;
  for (const [cut, mode, killed] of [['after the durable claim', 'claim-then-die', undefined], ['after the accepted answer', 'acknowledged-then-die', 'acknowledged'],
    ['before the resumed write', 'resumed-write-die', 'resumed-write']]) {
    const shared = sharedFiles(t), jobId = resumeJob(++suffix);
    // A seller process sees KILL after the commitment CREATE's signature and dies; the restarted host has KILL cleared.
    const stopped = await forkResumeChild(t, 'host-stop', shared, { jobId });
    assert.deepEqual([stopped.code, stopped.signal, stopped.report?.stopped], [null, 'SIGKILL', true], `${cut}: ${stopped.stderr}`);
    rmSync(join(shared.files.dataDirectory, 'KILL'));
    const first = await resumeHostWorld(t, { files: shared.files, stateFile: shared.stateFile, kept: stopped.report.kept });
    const scope = await first.scope(jobId), { operationId } = scope, suspended = await storeOver(shared.files.dataDirectory).latest(operationId);
    assert.equal(suspended?.state, 'suspended', cut);
    first.clock.advance(PAST_LEASE_MS);
    const history = (await first.history(jobId)).map((record) => record.state), kept = first.snapshot();
    await first.world.close();
    const nonce = Buffer.from(sha256Hex(`TEST-crash-${mode}`).slice(0, 32), 'hex').toString('base64url');
    const child = await forkResumeChild(t, mode, shared, { kept, jobId, nonce });
    assert.deepEqual([child.code, child.signal], [null, 'SIGKILL'], `${cut}: ${child.stderr} ${JSON.stringify(child.report)}`);
    if (killed !== undefined) assert.equal(child.report?.killed, killed, `${cut}: the child died at its cut, after the original check accepted the answer`);

    const r = await resumeHostWorld(t, { files: shared.files, stateFile: shared.stateFile, kept });
    assert.deepEqual(await states(shared.files.dataDirectory, operationId), [{ ...suspended }], `${cut}: the lane still ends in the same suspended record`);
    assert.equal(r.ledgerFiles().length, 1, `${cut}: the proof is consumed`);
    const sent = r.broadcasts(jobId).length, after = (await dispatchHistory(shared.files.dataDirectory, scope)).map((record) => record.state);
    assert.deepEqual(after.slice(0, history.length), history, `${cut}: prior dispatch history is kept`);
    if (killed === undefined) {
      assert.deepEqual([after, sent], [history, 0], `${cut}: no reopen dispatch`);
    } else {
      assert.ok(after.slice(history.length).includes('dispatch-started') && after.slice(history.length).includes('dispatch-acknowledged'), `${cut}: ${after}`);
      assert.equal(sent, 1, `${cut}: the node took the reopened CREATE once`);
      const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord' });
      assert.equal(read.status, 'present', `${cut}: the passive readback reads it`);
    }
    // Restart, the sweep timer, an ordinary retry and the old proof's replay send nothing more.
    await r.restart();
    r.clock.advance(PAST_LEASE_MS + SWEEP_INTERVAL_MS);
    await r.commit(jobId);
    r.clock.advance(PAST_LEASE_MS);
    // The proofs sign the scope read before the cut: once the reopen was dispatched the CREATE is no longer listed withheld.
    // Before the reopen the old proof is used up; after it, the route reads the sent commitment back and uses no proof.
    const replayed = await r.commit(jobId, { resume: { ...scope, nonce } });
    if (killed === undefined) assert.equal(replayed.body.cause, 'explicit_resume_used', `${cut}: ${JSON.stringify(replayed.body)}`);
    else assert.deepEqual([replayed.status, replayed.body.status], [200, 'committed'], `${cut}: ${JSON.stringify(replayed.body)}`);
    assert.equal(r.broadcasts(jobId).length, sent, `${cut}: nothing more was sent`);
    assert.deepEqual(await storeOver(shared.files.dataDirectory).latest(operationId), suspended, `${cut}: still suspended`);
    // A new explicit request: it resumes the still-eligible CREATE after the claim cut; after the reopen it only reads back.
    r.clock.advance(PAST_LEASE_MS);
    const fresh = await r.commit(jobId, { resume: { ...scope } });
    assert.deepEqual([fresh.status, fresh.body.status], [200, 'committed'], `${cut}: ${JSON.stringify(fresh.body)}`);
    const lane = (await states(shared.files.dataDirectory, operationId)).map((record) => record.state);
    assert.deepEqual(lane, killed === undefined ? ['suspended', 'resumed'] : ['suspended'], `${cut}: a readback clears nothing`);
    assert.equal(r.broadcasts(jobId).length, 1, `${cut}: one broadcast in all`);
  }
});
