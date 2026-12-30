import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevnetDemoAgreementContextProvider } from '../src/devnet-demo/agreement-context.mjs';
import { lateSellerCreatePass } from '../src/devnet-demo/create-pass.mjs';
import { NEVER_DISPATCHED } from '../src/devnet-demo/withheld-vet.mjs';
import { createVetAddressEvidence } from '../src/dacs/unpaid-reservation.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { seller as listingSeller } from './helpers/protocol-fixture.mjs';
import { BASE_REQUIREMENT, canonicalize, expectedEvaluations, otherSide, possibleRequirements, signedRecord } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { verifySessionAnswer } from '../../dacs-client/src/dacs/session-answer-proof.mjs';
import { createInMemoryPartyVetStore } from '../src/devnet-demo/party-vet-store.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';
import { bindSellerReplies, createSellerReplies } from '../src/dacs/seller-replies.mjs';
import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { bindSellerProvider, sellerPolicyDigest, wireTwoSidedHost } from '../src/dacs/two-sided-host.mjs';
import { twoSidedParts } from '../src/dacs/two-sided-parts.mjs';
import { ENDPOINT, buyer, pendingIdentity, seller, sessionAnswerWorld } from './helpers/session-answer-world.mjs';
import { LISTING } from './helpers/wire-routes-world.mjs';

const repliesPath = DACS_SELLER_SESSION_PATHS.replies;
const genesisHash = 'd'.repeat(64);
const bytes = (value) => Buffer.from(canonicalize(value));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'seller-parts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Existing component tests supply signing rules and refuse every storage proof.
function testCompleteParts() {
  return {
    ...twoSidedParts,
    stored: async () => false,
    signing: { shardSize: 4, commitLock: true, widePoolFrom: null },
  };
}

function makeWireInputs(t, { db, dataDirectory, nodeSource, anchor = {}, reader, vetStore = { entries: async () => [] } } = {}) {
  const context = {};
  const controller = new AbortController();
  t.after(() => controller.abort());
  const policyDigest = 'p'.repeat(64);
  let boundProvider = null;
  bindSellerProvider(context, {
    provider: { bindCounterparty(inputs) { boundProvider = inputs; } },
    vetStore,
    policyDigest,
    chosen: [],
    node: 'http://127.0.0.1:1',
    chain: { genesisHash },
    recordProof: { finalResultFrom: 'not-active' },
    fetchImpl: async () => { throw new Error('unexpected fetch'); },
    anchor, reader,
    runCreate: async (_, fn) => fn(),
    signBytes: async () => new Uint8Array(64),
    ...(nodeSource === undefined ? {} : { nodeSource }),
  });
  const admission = {
    admissionRecord: () => null,
    credentialRead: () => null,
    vetOperation: () => null,
    keepVetOperation: () => {},
  };
  const store = {
    readSavedRequest: () => null,
    purchaseProfile: () => ({}),
  };
  const agent = {
    retainsCommitmentWork: () => false,
    retainsPaymentWork: () => false,
    holdsRecordedPayment: () => false,
  };
  const options = {
    context,
    db,
    store,
    dataDirectory,
    seller: seller.claim,
    listing: LISTING,
    profile: {},
    admission: () => admission,
    agent,
    inspectWireOperation: () => ({ state: 'none' }),
    track: (fn) => Promise.resolve().then(fn),
    stopped: () => false,
    signal: controller.signal,
    now: () => 1_800_000_000_000,
    log: () => {},
  };
  return { context, policyDigest, options, controller, getBoundProvider: () => boundProvider };
}

function limitFor(internals) {
  return {
    enter({ connection, jobId, opens }) {
      opens(jobId);
      internals.transaction(() => opens(jobId));
      return { answered() {} };
    },
    refused() {},
  };
}

test('real twoSidedParts refuses at startup when called with one argument (missing parts at START)', (t) => {
  const dir = tempDir(t);
  const { context, policyDigest, options } = makeWireInputs(t, { db: null, dataDirectory: dir });
  assert.throws(
    () => wireTwoSidedHost(options),
    (error) => error instanceof TypeError && error.code === 'two_sided_part_missing' && ['createDemosSource', 'signing', 'stored'].includes(error.part),
  );
  // Refusal happens before consuming the bound provider inputs.
  assert.equal(sellerPolicyDigest(context), policyDigest);
});

const missingPartCases = [
  'createSellerDirectedVet',
  'createOwnRecord',
  'createSellerReplies',
  'createUnpaidReservation',
  'createSellerVetRowState',
  'createCheckEnd',
  'recoverSellerVetAtStartup',
  'requiredStanding',
  'stored',
  'signing',
  'provePayment',
  'trustFrom',
  'createDemosSource',
];

for (const part of missingPartCases) {
  test(`missing part ${part} refuses at startup with two_sided_part_missing`, (t) => {
    const dir = tempDir(t);
    const { options } = makeWireInputs(t, { db: null, dataDirectory: dir });
    const parts = testCompleteParts();
    delete parts[part];
    assert.throws(
      () => wireTwoSidedHost(options, parts),
      (error) => error instanceof TypeError && error.code === 'two_sided_part_missing' && error.part === part,
    );
  });
}

test('invalid signing rules, invalid provenLink, and missing genesisHash refuse at startup', (t) => {
  const dir = tempDir(t);
  const { options } = makeWireInputs(t, { db: null, dataDirectory: dir });
  for (const signing of [{ shardSize: 0, commitLock: true }, { shardSize: 4 }, { shardSize: '4', commitLock: true }, null]) {
    assert.throws(
      () => wireTwoSidedHost(options, { ...testCompleteParts(), signing }),
      (error) => error instanceof TypeError && error.code === 'two_sided_part_missing' && error.part === 'signing',
    );
  }
  assert.throws(
    () => wireTwoSidedHost(options, { ...testCompleteParts(), provenLink: 'not-a-function' }),
    (error) => error instanceof TypeError && error.code === 'two_sided_part_missing' && error.part === 'provenLink',
  );
  const noGenesis = {};
  bindSellerProvider(noGenesis, {
    provider: { bindCounterparty() {} },
    vetStore: { entries: async () => [] },
    policyDigest: 'q'.repeat(64),
    chosen: [],
    node: 'http://127.0.0.1:1',
    chain: {},
    fetchImpl: async () => { throw new Error('unused'); },
  });
  assert.throws(
    () => wireTwoSidedHost({ ...options, context: noGenesis }, testCompleteParts()),
    (error) => error instanceof TypeError && error.code === 'two_sided_part_missing' && error.part === 'chain.genesisHash',
  );
});

test('real parts wire one shared replies object across two-sided-host and the real replies route over a scratch store', async (t) => {
  const w = await sessionAnswerWorld(t);
  const { internals, sessions } = w.custody;
  const { db } = internals;
  const dir = w.dataDirectory;
  const vetStore = createInMemoryPartyVetStore();
  t.after(() => vetStore.close());
  const now = () => w.clock.time;
  const { options, controller, getBoundProvider } = makeWireInputs(t, { db, dataDirectory: dir, vetStore });
  options.now = now;
  const checks = wireTwoSidedHost(options, testCompleteParts());
  checks.bind();
  const boundProvider = getBoundProvider();
  assert.ok(boundProvider);

  const parties = await pendingIdentity(w, 1);
  const firstRequest = {
    jobId: parties.jobId,
    requestId: 'TEST-begin-1-reply-1',
    capability: parties.minted.capability,
    delegation: parties.delegation,
    answer: null,
  };
  const challenge = {
    jobId: parties.jobId,
    buyer: buyer.claim,
    seller: seller.claim,
    idempotencyKey: '8d2bbbf6-b604-4cc7-98b7-31f68dfd0cb0',
  };

  // Before createDelegatedSessionRoutes binds the handler, counterparty refuses immediately.
  await assert.rejects(
    boundProvider.counterparty.issueChallenge(challenge, { signal: controller.signal }),
    (error) => error instanceof SellerTransportError && error.code === 'seller_session_answer_unavailable' && error.status === 503,
  );

  const routeContext = {
    messageLimit: limitFor(internals),
    path: DACS_SELLER_HTTP_PATHS.context,
    challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge,
    challengeOnWire() {},
  };
  const sessionRoutes = createDelegatedSessionRoutes({
    twoSided: true,
    replies: checks.replies,
    listing: LISTING,
    wire: w.wire,
    store: w.answers,
    internals,
    sessions,
    hostLease: w.lease,
    publicEndpoint: ENDPOINT,
    now,
    context: routeContext,
    maxStartsPerHour: 12,
    capabilityStore: w.capabilities,
  });

  // One shared replies instance across provider binding and session route.
  assert.equal(sessionRoutes.counterparty, boundProvider.counterparty);
  assert.equal(sessionRoutes.handlers[repliesPath], checks.replies);

  // Re-binding or binding an unknown handler is refused.
  assert.throws(
    () => bindSellerReplies(checks.replies, { internals }),
    { name: 'TypeError', message: 'seller replies already bound' },
  );
  assert.throws(
    () => bindSellerReplies(() => {}, { internals }),
    { name: 'TypeError', message: 'seller replies handler required' },
  );

  const send = (body) => sessionRoutes.handlers[repliesPath]({ body, rawBody: bytes(body), signal: controller.signal, connection: 'loopback' });
  const asked = boundProvider.counterparty.issueChallenge(challenge, { signal: controller.signal });
  const questionReply = await send(firstRequest);
  assert.deepEqual(questionReply.bodyBytes, bytes({ kind: 'challenge', ...challenge }));
  verifySessionAnswer({
    header: questionReply.proofHeader,
    status: questionReply.status,
    bodyBytes: questionReply.bodyBytes,
    path: repliesPath,
    requestBytes: bytes(firstRequest),
    requestId: firstRequest.requestId,
    seller: seller.claim,
    endpoint: ENDPOINT,
    now,
  });

  const answerRequest = {
    ...firstRequest,
    requestId: 'TEST-begin-1-reply-2',
    answer: { to: firstRequest.requestId, status: 200, body: { accepted: true } },
  };
  const replyDone = send(answerRequest);
  assert.deepEqual(await asked, { accepted: true });
  // No second question queued, so the follow-up request settles with kind 'none'.
  const noneReply = await replyDone;
  assert.deepEqual(noneReply.bodyBytes, bytes({ kind: 'none', jobId: parties.jobId }));
});

test('createDelegatedSessionRoutes without replies creates its own replies object (two-sided off)', async (t) => {
  const w = await sessionAnswerWorld(t);
  const { internals, sessions } = w.custody;
  const now = () => w.clock.time;
  const standalone = createSellerReplies({ internals, capabilityStore: w.capabilities, hostLease: w.lease, wire: w.wire, publicEndpoint: ENDPOINT, now, messageLimit: limitFor(internals) });
  const sessionRoutes = createDelegatedSessionRoutes({
    twoSided: false,
    listing: LISTING,
    wire: w.wire,
    store: w.answers,
    internals,
    sessions,
    hostLease: w.lease,
    publicEndpoint: ENDPOINT,
    now,
    context: { messageLimit: limitFor(internals), path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge, challengeOnWire() {} },
    maxStartsPerHour: 12,
    capabilityStore: w.capabilities,
  });
  assert.notEqual(sessionRoutes.handlers[repliesPath], standalone.handler);
  assert.notEqual(sessionRoutes.counterparty, standalone.counterparty);
});

test('the actual agreement provider admits the seller checks and both directions use the same base', async t => {
  const w = await sessionAnswerWorld(t);
  const store = createInMemoryPartyVetStore();
  t.after(() => store.close());
  const { options, getBoundProvider } = makeWireInputs(t, { db: w.custody.internals.db, dataDirectory: w.dataDirectory, vetStore: store });
  const checks = wireTwoSidedHost(options, testCompleteParts());
  const route = checks.bind(), ports = getBoundProvider();
  assert.equal(ports.directedVet, route.directedVet);
  assert.equal(ports.BASE_REQUIREMENT, BASE_REQUIREMENT);
  assert.equal(route.BASE_REQUIREMENT, BASE_REQUIREMENT);
  assert.equal(ports.signedRecord, signedRecord);
  assert.equal(ports.otherSide, otherSide);
  assert.equal(ports.possibleRequirements, possibleRequirements);
  assert.equal(ports.expectedEvaluations, expectedEvaluations);
  assert.equal(await ports.receiptOf({ jobId: 'missing' }), null);
  const provider = createDevnetDemoAgreementContextProvider({
    wallet: listingSeller, listing: LISTING, store, vetMode: 'counterparty',
    anchor: { writer: listingSeller.claim, vetMode: 'counterparty', hasIntent: () => assert.fail() },
    runCreate: lateSellerCreatePass(() => assert.fail('binding cannot sign')),
  });
  provider.bindCounterparty(ports);
  assert.throws(() => provider.bindCounterparty(ports), /cannot be bound/);
  assert.equal(checks.agent.readSavedRequest('missing'), null);
  assert.equal(typeof checks.agent.ownList.read, 'function');
});

test('record recovery reads the existing address without publishing, even on proven unsigned absence', async t => {
  const w = await sessionAnswerWorld(t);
  const vetStore = createInMemoryPartyVetStore();
  t.after(() => vetStore.close());
  const record = { signature: { signer: seller.claim } };
  let reads = 0, ports;
  const anchor = {
    readRetained(input, options) {
      assert.equal(input.logicalAddress, 'vet');
      assert.equal(input.fresh, true);
      assert.equal(options.resend, false);
      if (++reads === 1) return provenUnsignedAbsence('no intent');
      return { status: 'present', artifact: record, receipt: { state: 'finalized', observationDisposition: 'established',
        substrate: 'demos-sr2-simulated-fixture' } };
    },
    publish() { assert.fail('no second write'); },
    verifyReceipt() { assert.fail('a fixture cannot prove storage'); },
  };
  const { options } = makeWireInputs(t, { db: w.custody.internals.db, dataDirectory: w.dataDirectory, vetStore, anchor });
  const parts = testCompleteParts();
  parts.stored = () => assert.fail('a fixture cannot enter the storage reader');
  parts.createOwnRecord = (direction, input) => {
    ports = input;
    return twoSidedParts.createOwnRecord(direction, input);
  };
  wireTwoSidedHost(options, parts).bind();
  for (let i = 0; i < 2; i++) {
    assert.equal(await ports.recover({ logicalAddress: 'vet', record, lastCheck: () => assert.fail('no signing') }), null);
  }
  assert.equal(reads, 2);
});

for (const [label, row, publishes, paid = false] of [
  ...['none', 'other', 'vet-non-pass'].map(contextOutcome => [contextOutcome, { state: 'settled', contextOutcome }, true]),
  ['success', { state: 'settled', contextOutcome: 'success' }, false],
  ['an unfinished cleanup', { state: 'compensating', contextOutcome: null }, false],
  ['a recorded payment', { state: 'settled', contextOutcome: 'other' }, false, true],
]) test(`a failed seller check ${publishes ? 'is published' : 'stays unpublished'} after an admission that ended with ${label}`, async t => {
  const w = await sessionAnswerWorld(t);
  const vetStore = createInMemoryPartyVetStore();
  t.after(() => vetStore.close());
  const jobId = '01J00000000000000000000001';
  const record = { jobId, overallDecision: 'fail', evaluatedParty: buyer.claim, signature: { signer: seller.claim } };
  let published = 0, ports;
  const anchor = {
    readRetained: () => provenUnsignedAbsence('no intent'),
    publish({ authorize }) { authorize(); published++; return { status: 'present', artifact: record, receipt: {} }; },
  };
  const { options } = makeWireInputs(t, { db: w.custody.internals.db, dataDirectory: w.dataDirectory, vetStore, anchor });
  const admission = { ...options.admission(), admissionRecord: () => ({ jobId, seller: seller.claim, buyer: buyer.claim, ...row }) };
  options.admission = () => admission;
  options.agent.holdsRecordedPayment = () => paid;
  const parts = testCompleteParts();
  parts.createOwnRecord = (direction, input) => {
    ports = input;
    return twoSidedParts.createOwnRecord(direction, input);
  };
  wireTwoSidedHost(options, parts).bind();
  const written = ports.write({ logicalAddress: 'vet', record, lastCheck: () => {} });
  if (publishes) await written; else await assert.rejects(written, /unpaid closing not established/);
  assert.equal(published, publishes ? 1 : 0);
});

test('only the kit cleanup reader’s original never-dispatched proof counts', async () => {
  const anchor = { readRetained: ({ logicalAddress }) => logicalAddress === 'a' ? NEVER_DISPATCHED : { ...NEVER_DISPATCHED } };
  const row = { vetAddresses: { buyer: 'a', seller: 'b' } };
  for (const kitCleanup of [false, true]) {
    const evidence = await createVetAddressEvidence({ anchor, kitCleanup })(row);
    assert.deepEqual(evidence.map(e => e.kind), [kitCleanup ? 'never-dispatched' : 'undetermined', 'undetermined']);
  }
});

test('two-sided wiring requires an explicit wide pool rule', async t => {
  const w = await sessionAnswerWorld(t);
  const base = { shardSize: 4, commitLock: true };
  for (const widePoolFrom of [undefined, -1, 0.1, '720', false, Number.MAX_SAFE_INTEGER + 1, null, 0, 720]) {
    const { options } = makeWireInputs(t, { db: w.custody.internals.db, dataDirectory: w.dataDirectory });
    const signing = widePoolFrom === undefined ? base : { ...base, widePoolFrom };
    const wire = () => wireTwoSidedHost(options, { ...testCompleteParts(), signing });
    if ([null, 0, 720].includes(widePoolFrom)) assert.doesNotThrow(wire);
    else assert.throws(wire, { code: 'two_sided_part_missing', part: 'signing' });
  }
});
