// The explicit resume of the seller's own Listing publication whose first CREATE broadcast was withheld before it could reach
// the node: the shipped Listing publisher over the production wallet-session port, the client's scripted node, the real dispatch
// history and the kit's manual approval ledger, with process boundaries crossed by seller-withheld-crash-child.mjs. Every
// refusal is asserted by its thrown code and by what it left unchanged; every send by the node's broadcasts and confirmations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { jsonResponse, ok, setPurchaseAdmission } from './helpers/seller-node-wallet-world.mjs';
import { assertSentOnce, assertWithheld, copyWithheldState, forkWithheldChild, listingResumeWorld, reopenedWorld, resumePoints, settled, traceResume } from './helpers/seller-withheld-world.mjs';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook first.
const { anchorFixture, signSdkCreate } = await import('./helpers/anchor-isolated-fixture.mjs');
const { seller: fixtureSeller } = await import('./helpers/protocol-fixture.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { LISTING_RESUME_ACTION } = await import('../src/devnet-demo/artifact-anchor.mjs');
const { resumeDevnetDemoListingPublication } = await import('../src/devnet-demo/listing.mjs');
const { createEffectHistory } = await import('../../dacs-client/src/wallet/effect-history.mjs');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { OperationError } = await import('../../dacs-client/src/client-errors.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

const NOW = 1_800_000_000_000;
const states = (records) => records.map((record) => record.state);
// Registers nothing, observed from outside: no transaction or RPC-authentication signature, confirmation or broadcast, and both
// journals (history, lane, lease and retained rows) as they were.
async function assertNothingRegistered(w, { effects, snapshot }, label) {
  assert.deepEqual(w.effects(), effects, `${label}: nothing signed, confirmed or broadcast`);
  assert.deepEqual(await w.snapshot(), snapshot, `${label}: both journals unchanged`);
}
const before = async (w) => ({ effects: w.effects(), snapshot: await w.snapshot() });

const startStep = (_phase, start) => start();

// A withheld Listing in this process: the world, its retained bytes, and the effects and approvals at the start.
async function withheldListing(t, options, run = startStep) {
  const w = await run('world setup', (controls) => listingResumeWorld(t, options ?? controls));
  const outcome = await run('withhold', (controls) => controls ? publishWithCancellableHold(w, controls) : w.withhold());
  const retained = await run('check withheld', () => assertWithheld(w, outcome));
  return { w, outcome, retained, start: w.effects(), approvals: w.approvals() };
}

test('the real Listing publisher re-held as confirmation answers leaves the signed CREATE never-transmitted, with either its paired withheld dispatch or no new dispatch after confirm-acknowledged, and sends nothing', async (t) => {
  const { w, retained } = await withheldListing(t);
  const history = states(await w.history());
  const paired = history.slice(-2).join() === 'dispatch-started,dispatch-withheld';
  const unpaired = history.at(-1) === 'confirm-acknowledged' && !history.includes('dispatch-started');
  assert.ok(paired || unpaired, `a starting history the rows use: ${history}`);
  assert.deepEqual(w.effects().broadcastTx, 0);
  assert.deepEqual((await w.rows()).wallet.signedTransaction, retained, 'the retained row keeps the signed bytes');
  assert.equal(await w.eligibility(), 'never-transmitted');
});

const OVERLAP_LIMIT_MS = 10_000;

// Unlike withhold(), the overlap case can end before publish() settles.
// Only the active confirmation hook owns the hold, never a late completion.
async function publishWithCancellableHold(w, { signal, stopped }) {
  let armed = true, held = false;
  function disarm() {
    if (!armed) return;
    armed = false;
    w.onNode(null);
    if (held) setPurchaseAdmission('testnet-tp1');
  }
  signal.addEventListener('abort', disarm, { once: true });
  try {
    w.onNode((message) => {
      if (message !== 'confirmTx' || !armed || held || stopped()) return;
      held = true;
      setPurchaseAdmission('held');
    });
    return await w.publish();
  } finally {
    signal.removeEventListener('abort', disarm);
    disarm();
  }
}

// Only the calibrated request and the second resume's refusal advance the test.
// One deadline covers the whole case, including calibration and any cleanup.
async function concurrentResumes(t, checkRepeat) {
  const deadline = performance.now() + OVERLAP_LIMIT_MS;
  const controller = new AbortController();
  const cutoff = Promise.withResolvers();
  const timeout = Promise.withResolvers();
  const arrived = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const calls = [];
  const status = { winner: 'not started', loser: 'not started' };
  let step, currentPhase, race, hookRequest, held, earlyWinner;
  let requests = 0, released = false;
  const pending = () => step !== undefined || Object.values(status).includes('pending');

  function release() {
    if (!race || released) return;
    released = true;
    race.w.onNode(null);
    gate.resolve();
  }
  function stop() {
    cutoff.resolve();
    controller.abort();
  }
  const expired = () => controller.signal.aborted || t.signal.aborted || performance.now() >= deadline;
  const controls = { signal: controller.signal, stopped: expired, checkSetup: () => check('world setup') };
  const progress = () => [
    `request ${requests}/${hookRequest ?? '?'} (${held?.message ?? 'not held'})`,
    `winner ${status.winner}`, `loser ${status.loser}`,
    `broadcasts ${race?.w.node.broadcasts.length ?? 'unknown'}`,
  ].join(', ');
  function check(phase) {
    if (earlyWinner) throw earlyWinner;
    if (expired()) {
      const why = t.signal.aborted ? 'cancelled' : 'deadline exceeded';
      throw new Error(`${phase}: ${why}, ${progress()}`, { cause: t.signal.reason });
    }
  }
  async function run(phase, start) {
    check(phase);
    // Steps are sequential. Keep the current operation even if cancellation wins.
    currentPhase = phase;
    step = Promise.resolve(start(controls));
    const done = () => { step = undefined; };
    step.then(done, done);
    const result = await Promise.race([step, cutoff.promise]);
    check(phase);
    return result;
  }
  function assertHeld(phase) {
    check(phase);
    assert.equal(held?.request, hookRequest, 'the winner reached the reopen hook point');
    assert.equal(status.winner, 'pending', 'the first resume holds its reopen pass');
    assert.equal(race.w.node.broadcasts.length, 0, 'nothing sent while the winner is held');
  }
  function resume(side) {
    const call = race.w.resume();
    calls.push(call);
    status[side] = 'pending';
    function record(kind, error, code) {
      status[side] = [kind, code ?? error?.code, error?.reason].filter(Boolean).join(' ');
      if (side === 'winner' && !released && !expired()) {
        earlyWinner = new Error(`winner finished before release: ${progress()}`, { cause: error });
      }
    }
    call.then(
      (result) => record('fulfilled', result?.error, result?.code),
      (error) => record('rejected', error),
    );
    return call;
  }

  const timer = setTimeout(() => {
    timeout.resolve();
    stop();
  }, deadline - performance.now());
  t.signal.addEventListener('abort', stop);
  try {
    if (checkRepeat) await checkRepeat(run);
    ({ hookRequest } = await calibratedPoints(t, run));
    race = await withheldListing(t, undefined, run);
    race.w.onNode((message) => {
      if (++requests !== hookRequest) return;
      held = { request: requests, message };
      arrived.resolve();
      return gate.promise;
    });

    check('winner launch');
    const winner = resume('winner');
    await run('arrival', () => Promise.race([arrived.promise, winner]));
    assertHeld('loser launch');
    const lost = await run('refusal', () => Promise.race([resume('loser'), winner]));
    assertHeld('release');
    assert.equal(lost.code, 'resume_in_progress', lost.error?.message);
    release();
    const [won] = await run('settlement', () => Promise.all(calls));
    check('settlement');
    return { race, won, lost };
  } finally {
    release();
    // Cancellation stops new work immediately. Only the original deadline ends the drain.
    if (pending()) {
      controller.abort();
      const work = step ? [...calls, step] : calls;
      if (performance.now() < deadline) await Promise.race([Promise.allSettled(work), timeout.promise]);
    }
    clearTimeout(timer);
    t.signal.removeEventListener('abort', stop);
    if (pending()) t.diagnostic(`cleanup at cutoff: ${currentPhase}${step ? ' pending' : ''}, ${progress()}`);
  }
}

test('a repeated Listing resume, two concurrent Listing resumes and a resume after the resumed CREATE is included make no second broadcast: a resume while another of the same CREATE runs refuses resume_in_progress, and one after it refuses once the row is verified', async (t) => {
  const { race, won, lost } = await concurrentResumes(t, async (run) => {
    const { w, retained, start, approvals } = await withheldListing(t, undefined, run);
    const first = await run('first resume', () => w.resume());
    assertSentOnce(w, first, { retained, before: start, approvals, confirms: start.confirmTx });
    assert.equal((await run('verified row', () => w.rows())).intent.stage, 'verified');
    const again = await run('repeat resume', () => w.resume());
    assert.deepEqual([again.code, again.error?.reason], ['not_resumable', 'already-verified'], again.error?.message);
    assert.equal(w.node.broadcasts.length, 1, 'a repeat after inclusion makes no second broadcast');
  });
  assertSentOnce(race.w, won, { retained: race.retained, before: race.start, approvals: race.approvals, confirms: race.start.confirmTx });
  assert.equal(lost.code, 'resume_in_progress', lost.error?.message);
  assert.equal(race.w.node.broadcasts.length, 1, 'one broadcast for two concurrent resumes');
});

test('a Listing resume of an address that was never published, and of a publication whose manual approval was denied, each refuses not_resumable with no registration and no broadcast', async (t) => {
  const { w } = await withheldListing(t);
  const start = await before(w);
  const never = await w.resume('dacs1:listing:TEST-never-published');
  assert.equal(never.code, 'not_resumable', never.error?.message);
  await assertNothingRegistered(w, start, 'never published');

  const denied = await listingResumeWorld(t, { operator: async () => false });
  const publication = await denied.publish();
  assert.ok(publication.error, 'the denied publication rejects');
  assert.equal((await denied.rows()).intent.stage, 'denied');
  const deniedStart = await before(denied);
  const outcome = await denied.resume();
  assert.equal(outcome.code, 'not_resumable', outcome.error?.message);
  await assertNothingRegistered(denied, deniedStart, 'denied');
});

test('a retained Listing whose dispatch history is unavailable refuses the explicit Listing resume as resume_not_eligible with eligibility unavailable before registration: zero registration, zero broadcasts and unchanged history', async (t) => {
  const w = await reopenedWorld(t, (await reheldInChild(t)).pair);
  const signed = (await w.history()).find((record) => record.state === 'signed');
  const { operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash } = signed;
  // A withheld record with no start of its own, appended as the history appends any record.
  await createEffectHistory({ journal: w.session.transport.journal }).append({ operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash,
    passId: 'TEST-unpaired-pass', state: 'dispatch-withheld', cause: { code: 'TEST-unpaired' } });
  assert.equal(await w.eligibility(), 'unavailable');
  const start = await before(w);
  const outcome = await w.resume();
  assert.deepEqual([outcome.code, outcome.error?.eligibility], ['resume_not_eligible', 'unavailable'], outcome.error?.message);
  await assertNothingRegistered(w, start, 'unavailable history');
});

test('in policy approval mode, a Listing CREATE withheld by a re-applied purchase hold is sent once by the explicit Listing resume: its restored confirmation passes once the policy is asked again for those exact bytes', async (t) => {
  const { w, retained, start, approvals } = await withheldListing(t, { policy: true });
  assert.deepEqual(approvals, { asks: 1, confirmed: 0, decisions: 1 }, 'the publication asked the operator once, which was recorded, and confirmed through the policy nothing');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained, before: start, approvals, confirms: start.confirmTx });
});

test('the recorded manual approval of a withheld Listing CREATE does not authorize its resume: a declined new approval refuses approval_required with nothing signed, registered or sent, and once the operator approves again the resume sends the retained transaction once', async (t) => {
  let answer = true;
  const { w, retained, start, approvals } = await withheldListing(t, { operator: async () => answer });
  const approvedLines = () => w.world.ledgerLines().filter((line) => line.decision === 'approved');
  const [first, ...others] = approvedLines();
  assert.deepEqual(others, [], 'the publication\'s own decision is the one recorded for its CREATE');
  answer = false;
  const declined = await w.resume();
  assert.equal(declined.code, 'approval_required', declined.error?.message);
  assert.equal(w.approvals().asks, approvals.asks + 1, 'the resume asked for a new approval');
  assert.equal(approvedLines().length, 1, 'the declined ask recorded no approval');
  assert.deepEqual(w.effects(), start,'nothing was signed, confirmed or broadcast');
  assert.equal(w.node.broadcasts.length, 0);
  assert.equal(await w.eligibility(), 'never-transmitted');
  const afterDeclined = w.approvals();
  answer = true;
  assertSentOnce(w, await w.resume(), { retained, before: start, approvals: afterDeclined, confirms: start.confirmTx });
  const [, second, ...rest] = approvedLines();
  assert.deepEqual(rest, [], 'one new approval was recorded');
  assert.deepEqual([second.requestBytes, second.approvalHash], [first.requestBytes, first.approvalHash], 'it approves the same exact bytes');
});

test('an isolated Listing resume asks for a new approval of exactly the recorded request once the history shows the CREATE withheld, and registers nothing when none is given; a resume refused earlier asks no one', async () => {
  const early = await isolatedListing();
  const refused = await early.resume();
  assert.equal(refused.code, 'resume_not_eligible', refused.error?.message);
  assert.deepEqual(early.asked, [], 'a resume refused for its history asked no approval');

  const f = await isolatedListing({ eligibility: async () => ({ status: 'never-transmitted' }), declined: true });
  const before = f.snapshot();
  const outcome = await f.resume();
  assert.equal(outcome.code, 'approval_required', outcome.error?.message);
  assert.deepEqual(f.asked, [f.request], 'the new approval asked is of the recorded request');
  assert.deepEqual(f.released, [], 'no approval was given, so none is released');
  assert.equal(f.snapshot(), before, 'nothing was written');
});

// The reopen hook point and the boundary's final stop check, found on a traced control resume of its own withheld Listing.
async function calibratedPoints(t, run = startStep) {
  const { w } = await withheldListing(t, undefined, run);
  try {
    const trace = traceResume(w);
    await run('trace baseline', () => trace.start());
    const result = await run('control resume', () => w.resume());
    assert.equal(result.error, undefined, 'the control resume sends');
    return resumePoints(trace.events);
  } finally {
    w.onNode(null);
    w.onStop(null);
  }
}

test('a Listing resume refused by a purchase hold applied inside the final stopped check leaves a paired dispatch-started and dispatch-withheld history; after the hold is lifted, one explicit Listing resume sends the identical retained transaction once and passes the publisher\'s receipt and independent readback checks', async (t) => {
  const point = (await calibratedPoints(t)).stopCheck;
  const { w, retained, start, approvals } = await withheldListing(t);
  const history = states(await w.history());
  let checks = 0;
  w.onStop(() => { if (++checks === point) setPurchaseAdmission('held'); });
  const refused = await w.resume();
  w.onStop(null);
  assert.equal(refused.code, 'profile_not_admitted', refused.error?.message);
  const added = (await w.history()).slice(history.length);
  assert.deepEqual(states(added).filter((state) => state.startsWith('dispatch-')), ['dispatch-started', 'dispatch-withheld'], `the pass's own pair: ${states(added)}`);
  assert.equal(new Set(added.map((record) => record.passId)).size, 1, 'one pass');
  assert.equal(await w.eligibility(), 'never-transmitted');
  assert.deepEqual([w.node.broadcasts.length, await w.signedRecord()], [0, retained]);
  assert.equal(w.approvals().asks, approvals.asks + 1, 'the refused resume had asked for its own new approval');
  const refusedApprovals = w.approvals();
  setPurchaseAdmission('testnet-tp1');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained, before: start, approvals: refusedApprovals, confirms: start.confirmTx });
  assert.equal((await w.resume()).code, 'not_resumable', 'a repeated resume sends nothing');
  assert.equal(w.node.broadcasts.length, 1);
});

test('a Listing resume whose sent CREATE has no authenticated finalized receipt, whose inclusion is still pending after its broadcast, or whose fresh independent readback is not final or differs, rejects with the publisher\'s own error and never a TypeError after its one broadcast, a repeated resume then refuses, resume_not_eligible after pending inclusion or not_resumable after a present answer, and broadcasts nothing, and the publisher\'s own path gives the same errors through the shared check', async (t) => {
  const NO_RECEIPT = 'native Listing publication has no authenticated finalized receipt', DIFFERS = 'native Listing independent readback differs';
  // Each case's anchor as the caller passes it: the composed anchor with its receipt check or its readback answering otherwise.
  const cases = {
    'no authenticated finalized receipt': [(anchor) => ({ ...anchor, verifyReceipt: async () => 'indeterminate' }), NO_RECEIPT, 'not_resumable'],
    'a readback that is not final': [(anchor) => ({ ...anchor, read: async (input) => {
      const answer = await anchor.read(input);
      return { ...answer, receipt: { ...answer.receipt, state: 'observed' } };
    } }), DIFFERS, 'not_resumable'],
    'a readback that differs': [(anchor) => ({ ...anchor, read: async (input) => ({ ...await anchor.read(input), artifact: { TEST: 'other' } }) }), DIFFERS, 'not_resumable'],
  };
  for (const [name, [wrap, message, repeated]] of Object.entries(cases)) {
    const { w } = await withheldListing(t);
    const logicalAddress = await w.logicalAddress();
    const outcome = await settled(resumeDevnetDemoListingPublication({ anchor: wrap(w.anchor), logicalAddress }));
    assert.equal(outcome.error?.message, message, name);
    assert.notEqual(outcome.error?.name, 'TypeError', name);
    assert.equal(w.node.broadcasts.length, 1, `${name}: one broadcast`);
    assert.equal((await w.resume()).code, repeated, `${name}: the repeat refuses`);
    assert.equal(w.node.broadcasts.length, 1, `${name}: the repeat broadcasts nothing`);
  }

  let monotonic = 0;
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => realNow() + monotonic);
  const { w } = await withheldListing(t);
  // The node never reports the sent CREATE included: each status read also moves the transport's inclusion wait past its end.
  w.onNode((message) => (message === 'getTransactionStatus' ? (monotonic += 200_000, jsonResponse(ok({ state: 'unknown' }))) : undefined));
  const pending = await w.resume();
  assert.match(pending.error?.message ?? '', /^the original demo CREATE has no authenticated inclusion readback/, pending.error?.message);
  assert.notEqual(pending.error?.name, 'TypeError');
  assert.equal(w.node.broadcasts.length, 1);
  const repeat = await w.resume();
  assert.deepEqual([repeat.code, repeat.error?.eligibility], ['resume_not_eligible', 'earlier-possible'], repeat.error?.message);
  assert.equal(w.node.broadcasts.length, 1);
  monotonic = 0;

  for (const [name, [wrap, message]] of Object.entries(cases)) {
    const world = await listingResumeWorld(t);
    const publisher = (await import('../src/devnet-demo/listing.mjs')).createDevnetDemoListingPublisher;
    const { railAuthority } = await import('./helpers/effect-path-controls.mjs');
    const draft = fixtureListing(world.world.signer, { now: NOW });
    delete draft.signature;
    const publish = publisher({ anchor: wrap(world.anchor), sign: (bytes) => world.world.signer.signBytes(bytes), scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
      loadRailResolution: railAuthority, runCreate: world.world.port.runCreate });
    const outcome = await settled(publish(draft));
    // The publication reports the write's own error as its cause.
    assert.equal(outcome.error?.cause?.message, message, `the publisher's ${name}: ${outcome.error?.message} <- ${outcome.error?.cause?.message}`);
    assert.equal(world.node.broadcasts.length, 1, `the publisher's ${name}: one broadcast`);
  }
});

// The request the operator approved for a retained Listing CREATE, as the approval ledger records it, rebuilt from the signed transaction.
function approvedListingRequest(signed, { logicalAddress, seller }) {
  const { content } = signed, create = content.data[1], { metadata } = create, network = content.transaction_fee.network_fee, total = 2 + network;
  const debit = { storageFeeDem: '1', sellerAmountDem: '0', sdkGasDem: '1', networkFeeDem: String(network), rpcFeeDem: '0', additionalFeeDem: '0', totalDem: String(total), totalOs: `${total}000000000`, note: 'TEST' };
  return { method: 'sendTransaction', address: content.from, purpose: 'TEST approved Listing CREATE', content: { kind: 'devnet-demo-artifact-storage-create', action: 'immutable DACS storage anchor CREATE',
    artifactKind: metadata.artifactKind, jobId: metadata.artifactBinding.jobId, owner: seller, wallet: content.from, logicalAddress, storageAddress: content.to, programName: create.programName,
    contentHash: metadata.contentHash, envelopeHash: metadata.envelopeHash, exactStorageBytes: JSON.stringify(create.data), exactCreate: JSON.stringify(create), nonce: content.nonce,
    timestamp: content.timestamp, network: content.network, chainIdentity: content.chainIdentity, debit } };
}

// An isolated anchor with one retained Listing CREATE, signed and withheld (stage issued), opened past the resume's shape checks:
// a Listing kind and an RPC signer that must not be reached. Its withheldReopen is a stub: `eligibility(scope)` answers, and
// register and reopen fail the test. The operator's approval of that CREATE is on record, and `asked` lists each new approval the
// resume asks for, answered with a hold (`released` lists the requests whose hold was released), or with none when `declined` is set.
async function isolatedListing({ eligibility = async () => ({ status: 'earlier-possible' }), declined = false } = {}) {
  const w = await anchorFixture({ artifactKinds: ['Listing', 'FinalityCommitmentRecord', 'CompositeVerificationRecord'], signRpc: () => assert.fail('TEST no RPC signature before registration'),
    now: () => NOW });
  const reached = { eligibility: [] };
  w.controls.withheldReopen = { register: () => assert.fail('TEST registered'), reopen: async () => assert.fail('TEST reopened'),
    eligibility: async (scope) => { reached.eligibility.push(scope); return eligibility(scope); } };
  w.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction);
    await w.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: signedTransaction.hash, signedTransaction });
    return { success: false, error: { code: 'outcome_unknown', message: 'TEST withheld at the last check' } };
  };
  const listing = fixtureListing({ claim: fixtureSeller.claim, signBytes: fixtureSeller.signBytes }, { now: NOW });
  const logicalAddress = logicalListingAddress(listing);
  const published = await w.open().publish({ logicalAddress, artifact: listing, artifactKind: 'Listing' });
  assert.equal(published.status, 'indeterminate', published.reason);
  const [intentKey, intent] = [...w.journal.rows].find(([key]) => key.startsWith('demo/artifact/'));
  assert.equal(intent.stage, 'issued');
  const resume = (overrides = {}) => settled(w.open().resumeRetained({ logicalAddress, artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION, currentAuthorization: () => true, ...overrides }));
  const snapshot = () => JSON.stringify([[...w.journal.rows], [...w.sourceJournal.rows]]);
  const signed = w.journal.rows.get('demo/wallet/lane').signedTransaction;
  const asked = [], released = [], request = approvedListingRequest(signed, { logicalAddress, seller: w.seller });
  w.controls.approvedCreateRequests = async () => [{ request, approvalHash: 'TEST-approval' }];
  w.controls.approveRecorded = async (recorded) => {
    asked.push(recorded);
    return declined ? { answer: { success: false, error: { code: 'approval_denied', message: 'TEST the operator declined' } } }
      : { approval: Object.freeze({ requestText: JSON.stringify(recorded), approvalHash: 'TEST-new-approval', revision: () => 'TEST-new-approval', release: async () => { released.push(recorded); }, finish: async () => {} }) };
  };
  return { w, reached, logicalAddress, intentKey, intent, signed, resume, snapshot, asked, released, request };
}
// The isolated refusal `code` of `outcome`, with the eligibility stub never reached and both journals as they were.
function assertIsolatedRefusal(f, outcome, code, before, label) {
  assert.equal(outcome.code, code, `${label}: ${outcome.error?.message}`);
  assert.equal(f.snapshot(), before, `${label}: journals unchanged`);
}

test('the isolated anchor requires the wallet\'s withheld reopen at construction and refuses resumeRetained with the kit guard off before any read', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const f = await isolatedListing();
  for (const reopen of [null, { register() {}, reopen() {} }]) {
    f.w.controls.withheldReopen = reopen;
    assert.throws(() => f.w.open(), { name: 'TypeError', message: /withheldReopen/ });
  }
  f.w.controls.withheldReopen = { register: () => assert.fail('TEST registered'), reopen: async () => assert.fail('TEST reopened'), eligibility: async () => assert.fail('TEST read') };
  const anchor = f.w.open(), before = f.snapshot();
  guard.setKitOperationGuardForTest('off');
  const outcome = await settled(anchor.resumeRetained({ logicalAddress: f.logicalAddress, artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION, currentAuthorization: () => true }));
  assertIsolatedRefusal(f, outcome, 'kit_operation_guard_off', before, 'guard off');
});

test('resumeRetained refuses an explicit value that is neither the Listing marker nor a verified action, and the Listing marker for any other kind, before any lock or read', async () => {
  const f = await isolatedListing();
  let locks = 0;
  const lock = f.w.source.withWalletNonceLock;
  f.w.source.withWalletNonceLock = (...args) => { locks += 1; return lock(...args); };
  const before = f.snapshot();
  for (const explicit of [undefined, true, 'Listing', {}, Object.freeze({}), { ...LISTING_RESUME_ACTION }]) {
    assertIsolatedRefusal(f, await f.resume({ explicit }), 'not-authorized', before, `explicit ${JSON.stringify(explicit)}`);
  }
  assertIsolatedRefusal(f, await f.resume({ artifactKind: 'FinalityCommitmentRecord' }), 'not-authorized', before, 'the marker for another kind');
  assert.deepEqual([locks, f.reached.eligibility.length], [0, 0], 'no lock taken and nothing read');
  const control = await f.resume();
  assert.equal(control.code, 'resume_not_eligible', 'the marker with a Listing reaches the eligibility read');
});

test('an isolated retained Listing with a different saved writer, kind or address refuses rejected before registration', async () => {
  for (const [field, value] of [['writer', 'did:demos:agent:TEST-other'], ['artifactKind', 'FinalityCommitmentRecord'], ['logicalAddress', 'dacs1:listing:TEST-other']]) {
    const f = await isolatedListing();
    f.w.journal.rows.set(f.intentKey, { ...f.intent, input: { ...f.intent.input, [field]: value } });
    const before = f.snapshot();
    assertIsolatedRefusal(f, await f.resume(), 'rejected', before, field);
    assert.equal(f.reached.eligibility.length, 0, field);
  }
  const control = await isolatedListing();
  assert.equal((await control.resume()).code, 'resume_not_eligible', 'the matching row reaches the eligibility read');
  assert.equal(control.reached.eligibility.length, 1);
});

test('an isolated retained Listing with no saved hash and two unresolved hashes refuses indeterminate before registration', async () => {
  const f = await isolatedListing();
  assert.equal(f.intent.hash, undefined, 'no hash is saved on the intent');
  const other = await signSdkCreate({ ...f.intent.transaction, content: { ...f.intent.transaction.content, timestamp: f.intent.transaction.content.timestamp + 1 } });
  assert.notEqual(other.hash, f.signed.hash);
  await f.w.journal.put('demo/wallet/TEST-other', { stage: 'broadcast-started', hash: other.hash, signedTransaction: other });
  const before = f.snapshot();
  assertIsolatedRefusal(f, await f.resume(), 'indeterminate', before, 'two hashes');
  assert.equal(f.reached.eligibility.length, 0);
});

test('an isolated retained Listing whose public projection fails authentication refuses indeterminate, and whose authenticated projection has a different binding or artifact data refuses invalid, all before registration', async () => {
  // Each change replaces the retained wallet row's signed CREATE: an unsigned copy, or a CREATE signed over other metadata or data.
  const changes = {
    'a projection that fails authentication': [async (signed) => ({ ...signed, signature: { ...signed.signature, data: `0x${'0'.repeat(128)}` } }), 'indeterminate'],
    'a different binding': [async (_, transaction) => {
      const changed = structuredClone(transaction);
      changed.content.data[1].metadata.artifactBinding.jobId = 'listing:TEST-other';
      return signSdkCreate(changed);
    }, 'invalid'],
    'different artifact data': [async (_, transaction) => {
      const changed = structuredClone(transaction);
      changed.content.data[1].data.title = 'TEST-other-title';
      return signSdkCreate(changed);
    }, 'invalid'],
  };
  for (const [name, [change, code]] of Object.entries(changes)) {
    const f = await isolatedListing();
    const signedTransaction = await change(f.signed, f.intent.transaction);
    await f.w.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: signedTransaction.hash, signedTransaction });
    const before = f.snapshot();
    assertIsolatedRefusal(f, await f.resume(), code, before, name);
    assert.equal(f.reached.eligibility.length, 0, name);
  }
});

test('an isolated retained Listing whose current authorization is withdrawn after its eligibility read refuses before it asks for a new approval or registers', async () => {
  let answered = false;
  const f = await isolatedListing({ eligibility: async () => { answered = true; return { status: 'never-transmitted' }; } });
  const before = f.snapshot();
  const outcome = await f.resume({ currentAuthorization: () => !answered });
  assert.deepEqual([outcome.code, outcome.error?.reason], ['not-authorized', 'authorization-withdrawn'], outcome.error?.message);
  assert.equal(f.snapshot(), before);
  assert.deepEqual([f.asked.length, f.released.length], [0, 0], 'no new approval was asked for, so none was released');
  assert.equal(f.reached.eligibility.length, 1, 'the resume read the history once');
  assert.deepEqual(f.reached.eligibility[0], { operationId: f.intentKey, lane: nativeWalletLaneKey(f.w.source.pins, f.w.owner), hash: f.signed.hash },
    'the read names the publication operation, the seller wallet lane and the retained hash');
});

test('an isolated retained Listing whose eligibility read rejects with a retired pin version passes that refusal through unchanged before registration', async () => {
  const retired = new OperationError('pin_version_retired', 'TEST the history was written under another pin version');
  const f = await isolatedListing({ eligibility: async () => { throw retired; } });
  const before = f.snapshot();
  const outcome = await f.resume();
  assert.equal(outcome.error, retired, 'the same error object');
  assert.equal(f.snapshot(), before);
});

test('a retained Listing whose dispatch history cannot be read refuses the explicit Listing resume as resume_not_eligible with eligibility unavailable and keeps the read error as its cause', async () => {
  const readError = new Error('TEST-history-read');
  const cause = new OperationError('eb_history_unavailable', 'TEST the journal could not be read', undefined, { cause: readError });
  const f = await isolatedListing({ eligibility: async () => Object.freeze({ status: 'unavailable', message: 'the dispatch history cannot be read', cause }) });
  const before = f.snapshot();
  for (const [entry, outcome] of [['resumeRetained', await f.resume()],
    ['resumeDevnetDemoListingPublication', await settled(resumeDevnetDemoListingPublication({ anchor: f.w.open(), logicalAddress: f.logicalAddress }))]]) {
    assert.deepEqual([outcome.code, outcome.error?.eligibility], ['resume_not_eligible', 'unavailable'], entry);
    assert.equal(outcome.error.cause, cause, `${entry}: the history refusal is the cause`);
    assert.equal(outcome.error.cause.cause, readError, `${entry}: and keeps the journal read error`);
  }
  assert.equal(f.snapshot(), before);
});

test('a host stop that answers stopped as the resume\'s pass opens refuses seller_stopped before the reopen registers, and nothing is written or sent', async (t) => {
  let killed = false;
  const { w } = await withheldListing(t, { stopped: () => killed });
  killed = true;
  const start = await before(w);
  const outcome = await w.resume();
  assert.equal(outcome.code, 'seller_stopped', outcome.error?.message);
  await assertNothingRegistered(w, start, 'a stop at the pass');
  killed = false;
  assert.equal((await w.resume()).error, undefined, 'once the stop clears, the explicit resume sends');
});

test('a Listing resume started while another resume of the same CREATE holds its reopen pass refuses resume_in_progress and sends nothing, and the other resume sends once', async (t) => {
  const { race: { w, retained, start, approvals }, won } = await concurrentResumes(t);
  assertSentOnce(w, won, { retained, before: start, approvals, confirms: start.confirmTx });
});

test('an isolated Listing resume whose pass refuses before its work runs releases the new approval\'s unused hold and registers nothing', async () => {
  const f = await isolatedListing({ eligibility: async () => ({ status: 'never-transmitted' }) });
  const refusal = new OperationError('effect_pass_invalid', 'TEST the pass window ended before the fence');
  f.w.controls.runCreate = Object.assign(async () => { throw refusal; }, { recordStoppedBeforePass: () => {} });
  const before = f.snapshot();
  const outcome = await f.resume();
  assert.equal(outcome.error, refusal, 'the pass\'s own refusal');
  assert.deepEqual([f.asked, f.released], [[f.request], [f.request]], 'the hold asked for was released unused');
  assert.equal(f.snapshot(), before, 'nothing was written');
});

test('an isolated Listing resume whose node qualification moves to another connection generation, or is refused, while the operator answers refuses approval_request_changed and releases the unused hold', async () => {
  const drift = Object.assign(new OperationError('deployment_unqualified', 'TEST the node reports another build'), { details: 'node_build_drift' });
  for (const [label, qualify] of [['another generation', async () => 'TEST-other-generation'], ['a refused qualification', async () => { throw drift; }]]) {
    const f = await isolatedListing({ eligibility: async () => ({ status: 'never-transmitted' }) });
    const ask = f.w.controls.approveRecorded;
    f.w.controls.approveRecorded = async (recorded) => { f.w.controls.qualify = qualify; return ask(recorded); };
    const outcome = await f.resume();
    assert.equal(outcome.code, 'approval_request_changed', `${label}: ${outcome.error?.message}`);
    assert.deepEqual(f.released, [f.request], `${label}: the unused hold was released`);
  }
});

test('the reopen\'s own refusals, an unknown capability and an outcome that may have been sent, reach the caller of resumeRetained unchanged with nothing written', async () => {
  for (const code of ['reopen_capability_invalid', 'outcome_unknown']) {
    const refusal = new OperationError(code, `TEST the reopen refused (${code})`);
    const f = await isolatedListing({ eligibility: async () => ({ status: 'never-transmitted' }) });
    const registered = [];
    f.w.controls.withheldReopen = { eligibility: async () => ({ status: 'never-transmitted' }), register: (scope) => { registered.push(scope); return Object.freeze({}); },
      reopen: async () => { throw refusal; } };
    const before = f.snapshot();
    const outcome = await f.resume();
    assert.equal(outcome.error, refusal, `${code}: the same error object`);
    assert.deepEqual(registered.map(({ operationClass }) => operationClass), ['job-resume'], `${code}: registered once, as a job resume`);
    assert.equal(f.snapshot(), before, `${code}: nothing written`);
  }
});

// The rows below cross a process boundary: a child process makes or changes the state, exits or is killed, and this process
// opens the same directory and node state again. requestStop() is process-wide and one-way, so only children call it.
const newPair = (t) => ({ directory: privateDataDirectory(t), stateDirectory: privateDataDirectory(t) });
// A child that withheld its Listing's first CREATE broadcast with the re-applied purchase hold and exited 0: its files and report.
async function reheldInChild(t) {
  const pair = newPair(t);
  const child = await forkWithheldChild(t, 'rehold', pair);
  assert.deepEqual([child.code, child.signal], [0, null], child.stderr);
  assert.notEqual(child.report.pid, process.pid, 'the child is another process');
  assert.deepEqual([child.report.eligibility, child.report.broadcasts], ['never-transmitted', []], 'the child withheld its first broadcast');
  assert.deepEqual(child.report.signedRecord, child.report.retained);
  return { pair, report: child.report };
}
// A finished child's own report, after asserting it exited on its own (or, with `killed`, by SIGKILL).
async function childReport(t, mode, pair, point, { killed = false } = {}) {
  const child = await forkWithheldChild(t, mode, pair, point);
  assert.deepEqual([child.code, child.signal], killed ? [null, 'SIGKILL'] : [0, null], `${mode}: ${child.stderr}`);
  return child.report;
}
// The reopen hook point and the boundary's final stop check, from a traced control resume in a child over a copy of `held`.
async function childPoints(t, held) {
  const control = await childReport(t, 'resume', copyWithheldState(t, held.pair));
  assert.equal(control.refusal, null, `the control resume sends: ${control.refusal?.code}`);
  return resumePoints(control.events);
}
// What a resume of a reopened world sends nothing for: passive and active reads, the retained publish and a second publish.
async function readsAndPublishes(w) {
  const logicalAddress = await w.logicalAddress(), input = { logicalAddress, artifact: await w.listing(), artifactKind: 'Listing' };
  const active = { resend: true, authorizeResend: () => true };
  for (const read of [() => w.anchor.read(input), () => w.anchor.read(input, active), () => w.anchor.readRetained({ logicalAddress, artifactKind: 'Listing', fresh: true }, active)]) await settled(read());
  await w.publish();
  await w.publish();
}

test('in a child process, a Listing publish stopped as the node answers its confirmation leaves the broadcast withheld before any possible transmission: confirm-acknowledged, then dispatch-started and dispatch-withheld of one pass, both rows withheld, zero broadcasts; the anchor\'s own stop check sees the same stop and a read stays readback only', async (t) => {
  const report = await childReport(t, 'stop', newPair(t), '', { killed: true });
  assert.equal(report.stopped, true, 'the operator stop was requested');
  assert.ok(report.refusal, 'the publication did not resolve');
  const started = report.states.indexOf('dispatch-started');
  assert.ok(report.states.indexOf('confirm-acknowledged') >= 0 && report.states.indexOf('confirm-acknowledged') < started, `confirmed first: ${report.states}`);
  assert.deepEqual(report.states.slice(started), ['dispatch-started', 'dispatch-withheld'], `${report.states}`);
  assert.equal(report.passes[started], report.passes.at(-1), 'one pass');
  assert.deepEqual([report.rows.intent.stage, report.rows.intent.hash, report.rows.intent.receipt], ['issued', report.retained.hash, undefined],
    'the intent row stays issued with no receipt; the active read adopted the retained hash');
  assert.deepEqual(report.rows.wallet.signedTransaction, report.retained, 'the wallet row keeps the signed bytes');
  assert.ok((report.rows.lane ?? null) === null || report.rows.lane.failure?.withheld === true, `the client lane row is absent or finished withheld: ${JSON.stringify(report.rows.lane)}`);
  assert.deepEqual([report.broadcasts, report.effects.broadcastTx, report.eligibility], [[], 0, 'never-transmitted']);
  assert.notEqual(report.read.status, 'present', `the active read under the stop stays readback only: ${JSON.stringify(report.read)}`);
});

test('through the Listing publisher over the real session and its nonce lane, a first CREATE broadcast withheld by a re-applied purchase hold is sent by nothing but the explicit Listing resume after restart: reads, the retained publish, a second publish, timers and a startup pass send nothing and leave the history unchanged, and the resume broadcasts the identical retained transaction once with zero confirmTx, zero new transaction or Listing signatures and one new approval of those exact bytes, and resolves after the publisher\'s authenticated finalized receipt and fresh independent readback', async (t) => {
  const held = await reheldInChild(t);
  const w = await reopenedWorld(t, held.pair);
  assert.deepEqual(w.node.broadcasts, [], 'the startup pass sends nothing');
  assert.deepEqual(await w.retained(), held.report.retained, 'the reopened process finds the bytes the child retained');
  const history = await w.history(), start = w.effects(), approvals = w.approvals();
  await readsAndPublishes(w);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([await w.history(), w.effects(), w.approvals()], [history, start, approvals], 'reads, publishes and timers send, sign and ask nothing, and leave the history unchanged');
  assert.equal(await w.eligibility(), 'never-transmitted');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained: held.report.retained, before: start, approvals, confirms: held.report.effects.confirmTx });
});

test('an earlier possible broadcast, a crash before the withheld record commits, the kit guard off, a stop requested again in a child process and failed node qualification each refuse the Listing resume with their own cause and register and transmit nothing', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  // Refuses `code` (and `eligibility`, when given) with nothing signed, confirmed or sent and both journals unchanged.
  const refusesUnchanged = async (w, label, code, eligibility) => {
    const start = await before(w);
    const outcome = await w.resume();
    assert.deepEqual([outcome.code, outcome.error?.eligibility], [code, eligibility], `${label}: ${outcome.error?.message}`);
    await assertNothingRegistered(w, start, label);
  };
  const held = await reheldInChild(t);
  const sent = copyWithheldState(t, held.pair);
  await childReport(t, 'kill-at-broadcast', sent, '', { killed: true });
  const possible = await reopenedWorld(t, sent);
  assert.equal(possible.node.broadcasts.length, 1, 'the first broadcast reached the node');
  assert.equal(await possible.eligibility(), 'earlier-possible');
  await refusesUnchanged(possible, 'an earlier possible broadcast', 'resume_not_eligible', 'earlier-possible');

  const cut = newPair(t);
  await childReport(t, 'kill-before-withheld', cut, '', { killed: true });
  const unpaired = await reopenedWorld(t, cut);
  const recorded = states(await unpaired.history());
  assert.ok(recorded.includes('signed') && recorded.includes('confirm-acknowledged'), `the signature and its confirmation are durable: ${recorded}`);
  assert.deepEqual([recorded.at(-1), recorded.includes('dispatch-withheld'), unpaired.node.broadcasts.length], ['dispatch-started', false, 0], `an unpaired dispatch-started: ${recorded}`);
  assert.equal(await unpaired.eligibility(), 'earlier-possible');
  await refusesUnchanged(unpaired, 'a crash before the withheld record commits', 'resume_not_eligible', 'earlier-possible');

  const off = await withheldListing(t);
  guard.setKitOperationGuardForTest('off');
  await refusesUnchanged(off.w, 'the kit guard off', 'kit_operation_guard_off');
  guard.setKitOperationGuardForTest('testnet-tp1');

  const stopped = await childReport(t, 'resume-stopped', copyWithheldState(t, held.pair));
  assert.equal(stopped.refusal?.code, 'seller_stopped', stopped.refusal?.message);
  const { confirmTx, broadcastTx } = held.report.effects;
  assert.deepEqual([stopped.effects, stopped.states, stopped.eligibility], [{ signatures: 0, rpcSignatures: 0, confirmTx, broadcastTx }, held.report.states, 'never-transmitted'],
    'a stop requested again signs and sends nothing');

  const unqualified = await withheldListing(t);
  unqualified.w.controls.evidenceUnavailable = true;
  await refusesUnchanged(unqualified.w, 'failed node qualification', 'deployment_unqualified');
});

test('a Listing resume whose operator stop is requested in a child process inside the last awaited stop check before its transmit, and separately at the reopen hook point, rejects with the operator\'s own stop cause and makes no broadcast: the retained signed bytes and eligibility stay unchanged; the hook-point history and rows stay unchanged, while only the final-check point gains one dispatch-started and dispatch-withheld pair', async (t) => {
  const held = await reheldInChild(t);
  const { hookRequest, stopCheck } = await childPoints(t, held);
  const rowBytes = (rows) => ['intent', 'wallet'].map((name) => ({ hash: rows[name]?.hash, signedTransaction: rows[name]?.signedTransaction, stage: rows[name]?.stage }));
  for (const [mode, point] of [['stop-in-final-check', stopCheck], ['stop-in-reopen', hookRequest]]) {
    const report = await childReport(t, mode, copyWithheldState(t, held.pair), point);
    assert.deepEqual(report.refusal, { code: 'seller_stopped', message: 'the operator is stopping' }, mode);
    assert.deepEqual([report.broadcasts, report.retained, report.signedRecord, report.eligibility], [[], held.report.retained, held.report.retained, 'never-transmitted'], mode);
    const added = report.states.slice(held.report.states.length);
    assert.deepEqual(report.states.slice(0, held.report.states.length), held.report.states, `${mode}: the earlier history is kept`);
    if (mode === 'stop-in-reopen') {
      assert.deepEqual(added, [], `${mode}: the history is unchanged`);
      assert.deepEqual(report.rows, held.report.rows, `${mode}: the rows are unchanged`);
    } else {
      assert.deepEqual(added.filter((state) => state.startsWith('dispatch-')), ['dispatch-started', 'dispatch-withheld'], `${mode}: ${added}`);
      assert.equal(new Set(report.passes.slice(held.report.states.length)).size, 1, `${mode}: one pass`);
      assert.equal(report.causes.at(-1), 'seller_stopped', `${mode}: the withheld record keeps the stop's cause`);
      assert.deepEqual(rowBytes(report.rows), rowBytes(held.report.rows), `${mode}: the rows keep the same bytes and stages`);
    }
  }
});

test('a Listing CREATE whose process was killed after its signature, while the node held its confirmation request, is refused not_resumable by the explicit Listing resume after restart, with no signature, confirmation, broadcast or approval, because the anchor kept no signed bytes even though the history holds the signed record', async (t) => {
  const pair = newPair(t);
  await childReport(t, 'kill-at-confirm', pair, '', { killed: true });
  const w = await reopenedWorld(t, pair);
  assert.deepEqual(states(await w.history()), ['signed', 'confirm-started'], 'the signature and the confirmation request are the whole history');
  assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [1, 0], 'the node received the confirmation request and no broadcast');
  assert.equal(await w.eligibility(), 'never-transmitted');
  const rows = await w.rows();
  assert.deepEqual([rows.intent.stage, rows.wallet], ['intent', null], 'the wallet keeps its row only after the confirmation, so the anchor holds no signed bytes');
  const start = await before(w), approvals = w.approvals();
  const outcome = await w.resume();
  assert.equal(outcome.code, 'not_resumable', outcome.error?.message);
  await assertNothingRegistered(w, start, 'an intent whose signature is only in the history');
  assert.deepEqual(w.approvals(), approvals, 'no approval is asked');
  assert.equal(w.node.broadcasts.length, 0, 'nothing is broadcast');
});

test('a Listing resume killed inside its reopen pass at the reopen hook point, before its broadcast started, leaves the CREATE never-transmitted; after restart reads and publish send nothing, and a new explicit Listing resume sends the identical retained transaction once', async (t) => {
  const held = await reheldInChild(t);
  const { hookRequest } = await childPoints(t, held);
  const killed = copyWithheldState(t, held.pair);
  await childReport(t, 'kill-at-hook', killed, hookRequest, { killed: true });
  const w = await reopenedWorld(t, killed);
  assert.deepEqual(states(await w.history()), held.report.states, 'the history is as the withheld attempt left it');
  assert.equal(await w.eligibility(), 'never-transmitted');
  const start = w.effects(), approvals = w.approvals();
  await readsAndPublishes(w);
  assert.deepEqual([w.effects(), states(await w.history())], [start, held.report.states], 'reads and publish send nothing');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained: held.report.retained, before: start, approvals, confirms: start.confirmTx });
});

test('a Listing resume killed after its broadcast and before the readback write leaves the CREATE earlier-possible; after restart a new explicit Listing resume refuses resume_not_eligible and transmits nothing, and the publisher\'s retained readback reads it present', async (t) => {
  const held = await reheldInChild(t);
  const sent = copyWithheldState(t, held.pair);
  await childReport(t, 'kill-at-broadcast', sent, '', { killed: true });
  const w = await reopenedWorld(t, sent);
  assert.deepEqual(w.node.broadcasts, [held.report.retained], 'the killed resume sent the identical retained transaction');
  assert.equal(await w.eligibility(), 'earlier-possible');
  const start = w.effects();
  const outcome = await w.resume();
  assert.deepEqual([outcome.code, outcome.error?.eligibility], ['resume_not_eligible', 'earlier-possible'], outcome.error?.message);
  assert.deepEqual(w.effects(), start, 'nothing more is signed, confirmed or sent');
  const read = await w.anchor.readRetained({ logicalAddress: await w.logicalAddress(), artifactKind: 'Listing', fresh: true });
  assert.equal(read.status, 'present', read.reason);
  assert.equal(w.node.broadcasts.length, 1);
});

test('a resume of a retained intent the anchor holds invalid in its Vet mode refuses rejected before any history read, registration or send', async () => {
  const { resumeRetainedCreate } = await import('../src/devnet-demo/retained-resume.mjs');
  const calls = [];
  const touched = (name, answer) => (...args) => { calls.push(name); return answer(...args); };
  const row = { stage: 'intent', input: { artifactKind: 'Listing', writer: 'TEST-claim', logicalAddress: 'TEST-address' } };
  const anchor = {
    kinds: new Set(['Listing']), signRpc: () => 'TEST-signature', claim: 'TEST-claim', owner: 'TEST-owner', pins: {},
    keyFor: () => 'TEST-key', journal: { get: async () => row }, underPublicationLocks: (address, work) => work(), approvalQueue: (work) => work(),
    authorizeRetained: touched('authorizeRetained', () => undefined), retainedValidInVetMode: touched('retainedValidInVetMode', () => false),
    signedNothing: touched('signedNothing', async () => true), sourceJournal: { entries: touched('history', async () => []) },
    withheldReopen: { eligibility: touched('eligibility', async () => ({ status: 'never-transmitted' })), register: touched('register', () => ({})), reopen: touched('reopen', async () => ({})) },
    runCreate: touched('runCreate', async () => ({})),
  };
  await assert.rejects(resumeRetainedCreate(anchor, { logicalAddress: 'TEST-address', artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION, currentAuthorization: () => true }),
    (error) => error.code === 'rejected' && /Vet mode/.test(error.message));
  assert.deepEqual(calls, ['authorizeRetained', 'retainedValidInVetMode'], 'only the access and Vet-mode checks ran');
});
