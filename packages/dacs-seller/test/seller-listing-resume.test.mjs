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

// A withheld Listing in this process: the world, its retained bytes, and the effects and approvals at the start.
async function withheldListing(t, options) {
  const w = await listingResumeWorld(t, options);
  const outcome = await w.withhold();
  const retained = await assertWithheld(w, outcome);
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

test('a repeated Listing resume, two concurrent Listing resumes and a resume after the resumed CREATE is included make no second broadcast and refuse once the row is verified', async (t) => {
  const { w, retained, start, approvals } = await withheldListing(t);
  const first = await w.resume();
  assertSentOnce(w, first, { retained, before: start, approvals, confirms: start.confirmTx });
  assert.equal((await w.rows()).intent.stage, 'verified');
  const again = await w.resume();
  assert.deepEqual([again.code, again.error?.reason], ['not_resumable', 'already-verified'], again.error?.message);
  assert.equal(w.node.broadcasts.length, 1, 'a repeat after inclusion makes no second broadcast');

  const { hookRequest } = await calibratedPoints(t);
  const race = await withheldListing(t);
  let release, requests = 0, held = false;
  const gate = new Promise((resolve) => { release = resolve; });
  // The winner waits at the reopen hook point (its last node request before the broadcast) until the loser is queued.
  race.w.onNode(() => (++requests === hookRequest ? (held = true, gate.then(() => undefined)) : undefined));
  const winner = race.w.resume();
  for (let turn = 0; turn < 500 && !held; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(held, true, 'the winner reached the reopen hook point');
  const loser = race.w.resume();
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  release();
  const [won, lost] = await Promise.all([winner, loser]);
  assertSentOnce(race.w, won, { retained: race.retained, before: race.start, approvals: race.approvals, confirms: race.start.confirmTx });
  assert.deepEqual([lost.code, lost.error?.reason], ['not_resumable', 'already-verified'], lost.error?.message);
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
  const { w } = await withheldListing(t);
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

test('in policy approval mode, a Listing CREATE withheld by a re-applied purchase hold is sent once by the explicit Listing resume: its restored confirmation passes without the policy, and the policy is not asked', async (t) => {
  const { w, retained, start, approvals } = await withheldListing(t, { policy: true });
  assert.deepEqual(approvals, { asks: 1, confirmed: 0 }, 'the publication asked the policy once and confirmed through it nothing');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained, before: start, approvals, confirms: start.confirmTx });
});

// The reopen hook point and the boundary's final stop check, found on a traced control resume of its own withheld Listing.
async function calibratedPoints(t) {
  const control = await withheldListing(t);
  const trace = traceResume(control.w);
  await trace.start();
  assert.equal((await control.w.resume()).error, undefined, 'the control resume sends');
  return resumePoints(trace.events);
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
  setPurchaseAdmission('testnet-tp1');
  const outcome = await w.resume();
  assertSentOnce(w, outcome, { retained, before: start, approvals, confirms: start.confirmTx });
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

// An isolated anchor with one retained Listing CREATE, signed and withheld (stage issued), opened past the resume's shape checks:
// a Listing kind and an RPC signer that must not be reached. Its withheldReopen is a stub: `eligibility(scope)` answers, and
// register and reopen fail the test.
async function isolatedListing({ eligibility = async () => ({ status: 'earlier-possible' }) } = {}) {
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
  return { w, reached, logicalAddress, intentKey, intent, signed, resume, snapshot };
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

test('an isolated retained Listing whose current authorization is withdrawn after its eligibility read refuses before registration', async () => {
  let answered = false;
  const f = await isolatedListing({ eligibility: async () => { answered = true; return { status: 'never-transmitted' }; } });
  const before = f.snapshot();
  const outcome = await f.resume({ currentAuthorization: () => !answered });
  assert.deepEqual([outcome.code, outcome.error?.reason], ['not-authorized', 'authorization-withdrawn'], outcome.error?.message);
  assert.equal(f.snapshot(), before);
  assert.equal(f.reached.eligibility.length, 1);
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
