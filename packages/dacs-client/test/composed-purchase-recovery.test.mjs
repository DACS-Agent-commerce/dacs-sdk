// The client's protocol factory and purchase service buy from the kit's composed seller host through verified delivery, in both
// commitment modes, while the seller drains at its capacity limit, answers are lost and either process restarts between routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REASK_GAP_MS, delegatedCommandBody } from '../src/dacs/delegated-commands.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { JOB2, PATHS, TEST_CONNECTION, allotmentUnits, composedWorld, deliveryEvidenceAddress, walletSign } from './helpers/composed-recovery-world.mjs';
import { load } from './helpers/composed-recovery-hooks.mjs';
import { onPackagedDeployment, onWindowDeployment } from '../../dacs-seller/test/helpers/order-deployment.mjs';
import { canonicalize, createFixedPriceAgreementSignatureContribution, fixedPriceAgreementLogicalAddress, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_SESSION_PATHS, signSellerSessionDelegation } from '@kynesyslabs/dacs/wire';

const { createWalletJournalRoom } = await import('../../dacs-seller/src/devnet-demo/wallet-journal-room.mjs');

const MODES = [false, true];
const modeName = (commitOnSignature) => (commitOnSignature ? 'commitment on signature' : 'payment-commit mode');
const DELIVERY_RECHECKS = 4;
// Past the slot-retirement age window, which also passes the nonce window and the request lifetime.
const PAST_RETIREMENT_WINDOW_MS = 3_600_001;
const TEST_TIMEOUT_MS = 900_000;
const NOT_READY = { code: 'seller_not_ready' };
const DRAINING = { ready: false, causes: ['kit_capacity_drain'] };
// A first context request is charged as one general unit after its purchase's allocation, so the exact limit holds one more.
const CONTEXT_REQUEST_UNIT = 1;
const CUTS = 17;
const APPROVAL_MS = 30 * 60_000;
const HOUR_MS = 60 * 60_000;
// The dispatch history rows a seller keeps for one order: five writes of eighteen.
const ORDER_HISTORY_ROWS = 90;
const SELLER_ARTIFACT_KINDS = ['Listing', 'CompositeVerificationRecord', 'FinalityCommitmentRecord', 'Deliverable', 'SettlementEvidence'];

/** Prepares a purchase and completes its signed begin exchange. */
async function begin(world, key) {
  const purchase = await world.purchase(key);
  const begin = await world.protocol().sessionBeginRequest(purchase.get(), world.buyer.address);
  await world.protocol().sessionBeginAccept(purchase.get(), walletSign(begin.message));
  return purchase;
}
/** Accepts the wallet delegation and identity; returns the purchase and presentation signature. */
const start = async (world, key) => identify(world, await begin(world, key));
async function identify(world, purchase) {
  const { delegation } = await world.protocol().identityRequest(purchase.get(), world.buyer.address);
  const { message } = await world.protocol().agreementDelegation(purchase.get(), walletSign(delegation.message));
  const presentation = walletSign(message);
  await world.protocol().sessionIdentityAccept(purchase.get(), presentation);
  return { purchase, presentation };
}
/** The context leg. */
const plan = async (world, { purchase, presentation }) => {
  await world.protocol().sessionContextAccept(purchase.get());
  return world.protocol().planRequest(purchase.get(), presentation);
};
/** The first proposals call of a purchase, with the buyer's Agreement signature. */
const submit = async (world, { purchase }) => {
  const request = await world.protocol().signRequest(purchase.get());
  return world.protocol().submitAgreement(purchase.get(), { agreementSignature: walletSign(request.agreementMessage) });
};
/** A recheck with the purchase's saved handoff coordinates. */
const recheck = (world, { purchase }) => world.protocol().recheck(purchase.get(), world.coordinates().get(purchase.id) ?? {});
/** The payment leg: approval, the one-time wallet guard, the buyer's transfer and its report. */
async function pay(world, { purchase }) {
  const request = { operationId: purchase.id, token: purchase.token() };
  const challenge = await world.service().issueApprovalChallenge({ ...request, address: world.buyer.address });
  const signature = `0x${world.buyer.signBytes(Buffer.from(challenge.message, 'utf8')).toString('hex')}`;
  const handoff = await world.service().approve({ ...request, challengeId: challenge.challengeId, signature });
  assert.ok(handoff.payload, `the approval handed off a payment: ${JSON.stringify(handoff).slice(0, 300)}`);
  await world.service().nativePaymentLane({ ...request, key: world.buyerWallet.lane });
  const txHash = await world.buyerWallet.payTransfer(purchase.id);
  await world.service().reportWalletResult({ ...request, txHash });
  assert.equal(purchase.get().status, 'settled_verified');
}
const delivered = (row) => row.status === 'settled_verified' && ['delivery-ready', 'delivered'].includes(row.state.protocol.stage);
/** The delivery leg: rechecks until the purchased report and its receipt verify. */
async function deliver(world, { purchase }) {
  for (let i = 0; i < DELIVERY_RECHECKS && !delivered(purchase.get()); i++) await recheck(world, { purchase });
  assert.ok(delivered(purchase.get()), `verified delivery: ${JSON.stringify(purchase.get().state.protocol.attempts?.slice(-3))}`);
}
const stage = ({ purchase }) => purchase.get().state.protocol.stage;
const answerOf = (request) => { const body = JSON.parse(request.text); return body.result?.answer ?? body; };
/** Restarts the client, then the seller, as both processes would after a crash between routes. */
async function restartBoth(world) {
  world.restart();
  await world.restartSeller();
}
/** The continuation kinds minted on `path`, in order. */
const kindsOn = (world, path) => world.kinds.filter((entry) => entry.path === path).map((entry) => entry.kind);
/** The requests sent since `mark` (a length of `world.requests`). */
const since = (world, mark) => world.requests.slice(mark);
/** Asserts the first proposals POST after `mark` precedes the first Agreement-state POST after it. */
function assertReplayFirst(world, mark, label) {
  const paths = since(world, mark).map((request) => request.path);
  const proposal = paths.indexOf(PATHS.proposals), state = paths.indexOf(PATHS.state);
  assert.ok(proposal >= 0, `${label}: a proposals POST was sent`);
  assert.ok(state === -1 || proposal < state, `${label}: the proposals POST comes before the first Agreement-state POST (${paths.join(', ')})`);
}
/** Asserts the proposal result was saved before the Agreement's wallet anchor intent, so before its CREATE could reach the chain. */
function assertResultBeforeAnchor(world, { purchase }) {
  const events = world.ops().history(purchase.id).map((event) => event.type);
  const saved = events.lastIndexOf('protocol_proposal_result_saved'), anchored = events.indexOf('protocol_wallet_anchor_intent');
  assert.ok(saved >= 0 && anchored > saved, `the proposal result is saved before the Agreement anchor (${events.join(', ')})`);
}
/** Every complete proposals answer the client received carries the same seller contribution bytes. */
function assertOneContribution(world) {
  const contributions = world.sent(PATHS.proposals).filter((request) => !request.lost && request.status === 200)
    .map(answerOf).filter((answer) => answer.disposition === 'complete').map((answer) => JSON.stringify(answer.contribution));
  assert.ok(contributions.length >= 1, 'a complete proposals answer was received');
  assert.equal(new Set(contributions).size, 1, 'every complete proposals answer carries the byte-identical seller contribution');
}
/** The live allocation of `jobId` in a capacity read. */
const allocationOf = (capacity, jobId) => capacity.report.allocations.find((allocation) => allocation.jobId === jobId);
/** The published attempt files in the host's wire journal. */
const attemptFiles = (world) => world.journalFiles().filter((name) => name.startsWith('o-')).length;
/** The decoded signed header of a request the client sent: `{ payload, signature, delegation? }`. */
const envelopeOf = (request) => request.envelope ?? JSON.parse(Buffer.from(request.init.headers[DACS_SELLER_HTTP_HEADER], 'base64url').toString('utf8'));
/** Asserts each Agreement-state read carries only its signed payload and delegation: no capability and no commitment evidence. */
function assertPlainStateReads(world, requests, label) {
  for (const request of requests.filter((entry) => entry.path === PATHS.state)) {
    assert.deepEqual(Object.keys(envelopeOf(request)).sort(), ['delegation', 'payload', 'signature'], `${label}: a state read carries no evidence`);
  }
  assert.deepEqual(kindsOn(world, PATHS.state), [], `${label}: no capability is minted for a state read`);
}

/**
 * Builds Agreement-state commands for A from its retained capability and wallet delegation, and posts them to the host. `read(changes)` changes one input: the job, the Listing pin, the Agreement hash or the
 * delegation (`delegate(wallet, payloadChanges)` signs one).
 */
async function stateReads(world, { purchase }) {
  const row = purchase.get(), p = row.state.protocol, plan = p.planned.plan, binding = world.admission.binding, local = { ...TEST_CONNECTION };
  const pin = { listingId: row.terms.listing.listingId, version: row.terms.listing.version, contentHash: row.terms.listing.contentHash };
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: world.buyer.claim, algorithm: 'ed25519', sign: world.buyer.signBytes });
  const proposalHash = sha256Hex(canonicalize({ proposalVersion: '1', plan, buyerContribution }));
  const delegate = (wallet, changes) => signSellerSessionDelegation({ ...p.sessionDelegation.payload, ...changes }, { claim: wallet.claim, sign: wallet.signBytes }, binding, local);
  const read = async ({ jobId = row.terms.protocol.jobId, listingPin = pin, agreementHash = null, delegation = p.sessionDelegation } = {}) => {
    const payload = { transportIdentity: { jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: delegation.payload.buyer, seller: world.seller.claim, proposalHash } };
    const state = { ...p, sessionDelegation: delegation, sessionBegin: { ...p.sessionBegin, scope: { ...p.sessionBegin.scope, jobId, listingPin, buyer: delegation.payload.buyer } } };
    const body = delegatedCommandBody(state, randomUUID(), PATHS.state, payload, agreementHash);
    return world.post(DACS_SELLER_SESSION_PATHS.commands, { text: canonicalize(body) });
  };
  return { read, delegate, pin, deadline: p.planned.draft.terms.deadline };
}

/**
 * Asserts `send()`'s read is refused by wire admission with `status` and `error`, before the state handler, with no reservation row, no
 * wire journal file and A's purchase row unchanged. `rows` is the reservation count before it; returns the count after.
 */
async function assertRefusedBeforeHandler(world, { purchase }, label, send, { status, error }, rows) {
  const handled = world.stateHandlerCalls.length, files = world.journalFiles().join(), row = JSON.stringify(purchase.get());
  const answer = await send();
  assert.deepEqual([answer.status, answer.body.error], [status, error], label);
  assert.equal(world.stateHandlerCalls.length, handled, `${label}: the read handler saw no call`);
  assert.equal(world.journalFiles().join(), files, `${label}: no wire journal file`);
  assert.equal(JSON.stringify(purchase.get()), row, `${label}: A's purchase row is unchanged`);
  const after = (await world.sellerCapacity()).reservations.length;
  assert.equal(after, rows, `${label}: no reservation row`);
  return after;
}

/**
 * Runs A's start leg, then sets the host's limit to exactly the units A's allocation takes and runs A's context: the seller was
 * ready before it and drains after it. `beforePlan()` runs just before the context request. Returns the purchase.
 */
async function purchaseAtTheLimit(world, { beforePlan = () => {} } = {}) {
  const a = await start(world, 'TEST-a');
  const { report } = await world.sellerCapacity();
  await world.setUnits(report.used + allotmentUnits(world.commitOnSignature) + CONTEXT_REQUEST_UNIT);
  assert.deepEqual(await world.ready(), { ready: true, causes: [] }, 'the seller is ready before A allocates');
  beforePlan();
  await plan(world, a).catch(() => {});
  assert.deepEqual(await world.ready(), DRAINING, 'A\'s context allocation leaves the seller below one purchase\'s allotment');
  return a;
}

const purchaseStatus = (world, purchase) => world.service().status(purchase.get().accountId, purchase.id);
const proposalEntries = ({ purchase }) => Object.values(purchase.get().state.protocol.delegatedCommandHandoffs)
  .filter((entry) => entry.route === PATHS.proposals);

function assertPendingProposals(a, count) {
  const entries = proposalEntries(a);
  assert.equal(entries.length, count);
  for (const entry of entries) assert.deepEqual([entry.stage, entry.answer, entry.refusal], ['pending', undefined, undefined]);
  assert.equal(a.purchase.get().status, 'agreement_pending');
  assert.equal(stage(a), 'agreement-signing');
}

function assertUndecided(request) {
  assert.deepEqual([request.status, answerOf(request).error, request.envelope], [503, 'operation_uncertain', undefined]);
}

function assertWaiting({ operation, protocol, next }, { closed = false } = {}) {
  assert.equal(operation.status, 'agreement_pending');
  const { sessionBegin, planned, sessionCommandCapability } = operation.state.protocol;
  const { originalDeadline, currentDeadline } = sessionBegin.approvalSnapshot;
  const end = Math.min(Date.parse(operation.expiresAt), originalDeadline, currentDeadline,
    sessionBegin.scope.expiresAt, planned.draft.terms.deadline, sessionCommandCapability.expiresAt);
  const until = new Date(end).toISOString();
  for (const text of [next, protocol.next]) {
    assert.match(text, /\bwait(?:ing)?\b/i);
    assert.ok(text.includes(until), 'the wait names the earliest proposal deadline');
    if (closed) {
      assert.match(text, /can no longer ask the seller for this order/i);
      assert.match(text, /cancel the order.*end automatically/i);
      assert.ok(text.includes(`when approval expires at ${operation.expiresAt}`), 'the order ends at the approval deadline');
      assert.doesNotMatch(text, /ask again|ended unpaid/i);
    } else {
      assert.ok(text.includes(`ask again until ${until}`));
    }
    assert.match(text, /no payment was signed or sent/i);
    assert.match(text, /\b(?:nothing|no|not|neither)\b.*\bsigned\b/i);
    assert.match(text, /\b(?:nothing|no|not|nor)\b.*\bpaid\b/i);
    assert.doesNotMatch(text, /refus/i);
  }
}

const agreementSignatures = (world, purchase) => world.ops().history(purchase.id).filter(({ type }) => type === 'protocol_agreement_signed').length;

function assertUnpaid(world, a, writes) {
  assert.equal(agreementSignatures(world, a.purchase), 1);
  assert.equal(world.counts.sellerContributionSignatures.size, 0);
  assert.equal(world.counts.challengesIssued, 0);
  assert.equal(world.counts.sellerEvidenceSignatures, 0);
  assert.equal(world.chain.creates().length, writes);
  assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 0);
  assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'FinalityCommitmentRecord' }).length, 0);
  assert.equal(world.chain.transfers(world.buyer.address, world.payee).length, 0);
  assert.equal(world.counts.buyerTransferSignatures, 0);
  assert.equal(a.purchase.get().state.protocol.proposalResult, undefined);
  assert.equal(a.purchase.get().state.protocol.agreementBinding, undefined);
}

// Read the seller after startup cleanup at each boundary, without sending another buyer request.
async function sellerAtHour(world, { purchase }, held) {
  const { jobId } = purchase, sent = world.requests.length;
  const { admittedAt } = held.admissions.find((row) => row.jobId === jobId);
  assert.equal(Date.parse(purchase.get().expiresAt), admittedAt + APPROVAL_MS);
  assert.equal(allocationOf(held, jobId).state, 'live');
  assert.ok(held.report.allotted > 0);
  assert.equal(held.retirements.find((row) => row.job === jobId), undefined);
  for (const time of [admittedAt + APPROVAL_MS, admittedAt + HOUR_MS - 1]) {
    world.advance(time - world.clock());
    await world.restartSeller();
    const ended = purchaseStatus(world, purchase);
    assert.equal(ended.operation.status, 'expired');
    assert.equal(ended.approvalUrl, null);
    assert.equal(purchase.get().status, 'agreement_pending', 'a status read leaves the stored row alone');
    assert.deepEqual(await world.sellerCapacity(), held, 'the seller keeps the allocation and the place');
    assert.deepEqual(await world.ready(), DRAINING);
    assert.equal(world.requests.length, sent, 'expiry needs no buyer request');
  }
  world.advance(1);
  await world.restartSeller();
  const end = await world.sellerCapacity();
  assert.equal(world.requests.length, sent);
  return end;
}

function assertReleased({ report, reservations, results, retirements }, jobId, allocationId, cutLabel) {
  const allocation = report.allocations.find((row) => row.jobId === jobId);
  assert.equal(allocation.allocationId, allocationId);
  const retired = retirements.find((row) => row.job === jobId);
  assert.deepEqual(results, cutLabel === undefined ? [] : [{ jobId, route: PATHS.proposals, label: cutLabel }]);
  assert.deepEqual({
    allocation: allocation.state,
    open: Object.values(allocation.slots).filter((slot) => slot.state === 'open').length,
    reserving: reservations.filter((row) => row.jobId === jobId && row.state === 'reserving').length,
    job: retired?.job_retired, context: retired?.context_retired,
  }, { allocation: 'released', open: 0, reserving: cutLabel === undefined ? 0 : 1, job: 1, context: 1 });
}

test('the continuation module is refused at load when it stops importing the wire or DEM delivery context name a stand-in serves', async () => {
  const url = 'file:///packages/dacs-client/src/dacs/retained-seller-continuation.mjs';
  const wire = "import { retainedPurchaseContinuation } from '@kynesyslabs/dacs/wire';";
  const context = "import { DEM_DELIVERY_CONTEXT_SOURCE, readBackDemDeliveryContext } from './dem-delivery-context-consumer.mjs';";
  const served = (source) => load(url, {}, async () => ({ format: 'module', source }));
  await assert.rejects(served(wire), /no longer imports readBackDemDeliveryContext/);
  await assert.rejects(served(context), /no longer imports retainedPurchaseContinuation/);
  await assert.rejects(served(`${wire}\nimport { readBackDemDeliveryContext } from './elsewhere.mjs';`), /no longer imports readBackDemDeliveryContext/);
  assert.equal((await served(`${wire}\n${context}`)).source, `${wire}\n${context}`);
});

test('the buyer\'s test wallet signs a CREATE only within the fee limit it is given', async (t) => {
  const world = await composedWorld(t, { commitOnSignature: false }), a = await start(world, 'TEST-a');
  await plan(world, a);
  const own = world.buyerWallet.factory, answers = [], limits = [];
  // The same request is offered without a limit and one OS below its cost first, then as the purchase sent it.
  world.buyerWallet.factory = (options) => {
    const wallet = own(options);
    return { ...wallet, async request(request, limit) {
      for (const tried of [undefined, { feeCeilingOs: '1999999999' }]) {
        answers.push((await wallet.request(request, tried)).error?.code);
        assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 0, 'a refused CREATE is not sent');
        assert.equal(await options.anchorJournal.get(world.buyerWallet.lane), undefined, 'a refused CREATE is not kept');
      }
      limits.push(limit.feeCeilingOs);
      return wallet.request(request, { feeCeilingOs: '2000000000' });
    } };
  };
  world.restart();
  await submit(world, a);
  assert.deepEqual(answers, ['write-fee-cap', 'write-fee-cap']);
  assert.deepEqual(limits, ['13000000000'], '18 DEM less the 3 DEM storage reserve and the 2 DEM a payment costs in this world, gas included');
  assert.equal(stage(a), 'seller-committed');
  assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 1);
});

test('only the delegated purchase begun on the bounded deployment continues through delivery on the packaged deployment', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const world = await onWindowDeployment(composedWorld, t, { commitOnSignature: false });
  const purchase = await begin(world, 'TEST-a');
  // Prepare a second authentic request before the restart, without sending it to the seller.
  const other = await world.purchase('TEST-b');
  const { message } = await world.protocol().sessionBeginRequest(other.get(), world.buyer.address);
  const { requestId, scope, challengeScope, proofPayload } = other.get().state.protocol.sessionBegin;
  const text = canonicalize({ requestId, scope, challengeScope, buyerProof: { payload: proofPayload, signature: walletSign(message) } });
  assert.notEqual(scope.jobId, purchase.jobId);

  world.restart();
  await onPackagedDeployment(world.restartSeller);
  const held = { ready: false, causes: ['execution_window_unproven'] };
  assert.deepEqual(await world.ready(), held);
  const effects = () => [world.counts.sellerSignatures, world.counts.buyerTransferSignatures, world.chain.executions()];
  const before = effects();
  const fresh = await world.post(DACS_SELLER_SESSION_PATHS.begin, { text });
  assert.deepEqual([fresh.status, fresh.body.error], [503, 'seller_not_ready']);
  assert.match(fresh.body.message, /no proven execution window/);
  assert.deepEqual(effects(), before, 'zero new signatures or transaction sends');
  assert.equal((await world.discoveryDocument()).payload.ready, false);

  const mark = world.requests.length;
  const a = await identify(world, purchase);
  const { challenge, contextChallenge } = purchase.get().state.protocol;
  assert.equal(contextChallenge.answer.sessionNonce, challenge.sessionNonce, 'identity saved the challenge for the bootstrapped session');
  const [asked] = world.sent(PATHS.contextChallenge);
  assert.deepEqual(JSON.parse(asked.body).body, { route: PATHS.contextChallenge, jobId: purchase.jobId, payload: {} });
  await plan(world, a);
  const steps = [DACS_SELLER_SESSION_PATHS.bootstrap, DACS_SELLER_SESSION_PATHS.identity, PATHS.contextChallenge, PATHS.context];
  assert.deepEqual(since(world, mark).map(request => request.path).filter(path => steps.includes(path)), steps);
  for (const path of steps) {
    assert.deepEqual(world.sent(path).map(request => request.status), [200], path);
  }
  await submit(world, a);
  assert.equal(stage(a), 'seller-committed');
  await pay(world, a);
  await deliver(world, a);
  assert.equal(world.counts.buyerTransferSignatures, 1);
  assert.equal(world.chain.transfers(world.buyer.address, world.payee).length, 1);
  assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'Deliverable' }).length, 1);
  assert.deepEqual(await world.ready(), held);
  assert.equal((await world.discoveryDocument()).payload.ready, false);
});

test('a purchase from a seller whose wallet journals have no room is refused before the buyer signs anything, and completes once there is room', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-seller-journals-')), journals = [];
  const close = () => { for (const journal of journals.splice(0)) journal.close(); };
  const open = (mode, maxRecords) => { for (const name of ['transport', 'artifacts']) journals.push(openDurableWalletJournal({ path: join(directory, `${name}.sqlite`), mode, maxRecords })); };
  open('create', ORDER_HISTORY_ROWS);
  await journals[0].put('eb/TEST-other/1', 'TEST');
  const world = await composedWorld(t, { commitOnSignature: false,
    journalRoom: () => createWalletJournalRoom({ transportJournal: journals[0], artifactJournal: journals[1], dataDirectory: directory, artifactKinds: SELLER_ARTIFACT_KINDS }) });
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  assert.deepEqual(await world.ready(), DRAINING);
  const purchase = await begin(world, 'TEST-a');
  await assert.rejects(world.protocol().identityRequest(purchase.get(), world.buyer.address), { ...NOT_READY, message: /the seller is not ready; nothing was signed/ });
  assert.equal(purchase.get().state.protocol.delegationMessage, undefined, 'the purchase holds no wallet message');
  assert.deepEqual([world.sent(PATHS.contextChallenge).length, (await world.sellerCapacity()).report.allocations.length], [0, 0], 'the seller got no request and holds nothing');

  close();
  open('open', ORDER_HISTORY_ROWS + 1);
  await world.restartSeller();
  const a = await identify(world, purchase);
  await plan(world, a);
  assert.deepEqual(await world.ready(), DRAINING, 'the order keeps its room');
  await submit(world, a);
  assert.equal(stage(a), 'seller-committed');
  await pay(world, a);
  await deliver(world, a);
});

for (const commitOnSignature of MODES) {
  test(`a wallet that keeps no fee limit is refused before a CREATE and still reads back one already sent (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const world = await composedWorld(t, { commitOnSignature }), a = await start(world, 'TEST-a');
    const own = world.buyerWallet.factory, creates = () => world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length;
    let asked = 0;
    const limitless = (options) => ({ ...own(options), enforcesFeeCeiling: undefined, request: async () => { asked++; throw new Error('TEST the wallet was asked'); } });
    const useWallet = (factory) => { world.buyerWallet.factory = factory; world.restart(); };

    // The plan is refused before the Agreement message exists, so the buyer signs nothing and the seller gets no proposal.
    useWallet(limitless);
    const refusedPlan = async (message) => {
      await assert.rejects(plan(world, a), { code: 'paid-write-limit-unsupported', message });
      assert.deepEqual([a.purchase.get().state.protocol.planned, world.sent(PATHS.proposals).length], [undefined, 0]);
    };
    await refusedPlan(/enforcesFeeCeiling: true/);

    // A host's own bridge that cannot answer counts as a no, and the refusal names the missing member.
    const askedBridge = async () => { asked++; throw new Error('TEST the bridge was asked'); };
    world.buyerWallet.bridgeFor = () => ({ anchor: askedBridge, resume: askedBridge, verifyReceipt: askedBridge });
    world.restart();
    await refusedPlan(/has no keepsFeeLimit\(\)/);
    world.buyerWallet.bridgeFor = null;

    // A purchase planned with another wallet is still refused before its CREATE.
    useWallet(own);
    await plan(world, a);
    useWallet(limitless);
    await submit(world, a);
    const pending = a.purchase.get(), { protocol } = pending.state;
    assert.deepEqual([pending.status, protocol.stage, protocol.walletAnchor ?? null, asked, creates()], ['agreement_pending', 'agreement-signing', null, 0, 0]);
    assert.match(protocol.attempts.at(-1).reason, /paid-write-limit-unsupported: .*nothing was issued/);

    // The refusal used nothing up: a wallet that keeps the limit sends the one CREATE. The seller's commitment answers are lost.
    if (commitOnSignature) world.lose(PATHS.commitmentSignature, { times: 1 });
    world.lose(PATHS.commitments, { times: 1 });
    useWallet(own);
    await recheck(world, a);
    assert.deepEqual([stage(a), creates()], ['agreement-anchored', 1]);

    // The CREATE is on the chain, so the wallet that keeps no limit is not asked: the purchase goes on by reading.
    useWallet(limitless);
    await recheck(world, a);
    assert.equal(stage(a), 'seller-committed', JSON.stringify(a.purchase.get().state.protocol.attempts?.slice(-3)));
    await pay(world, a);
    await deliver(world, a);
    assert.deepEqual([asked, creates(), world.chain.transfers(world.buyer.address, world.payee).length], [0, 1, 1]);
  });

  test(`an undisturbed purchase through the composed client and seller kit reaches verified delivery in both commitment modes (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const world = await composedWorld(t, { commitOnSignature });
    const a = await start(world, 'TEST-a');
    await plan(world, a);
    assert.equal(stage(a), 'agreement-signing');
    await submit(world, a);
    assert.equal(stage(a), 'seller-committed', JSON.stringify(a.purchase.get().state.protocol.attempts?.slice(-3)));
    await pay(world, a);
    await deliver(world, a);
    assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 1, 'one Agreement CREATE by the buyer');
    assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'FinalityCommitmentRecord' }).length, 1, 'one commitment CREATE by the seller');
    assert.equal(world.chain.transfers(world.buyer.address, world.payee).length, 1, 'one native transfer to the payee');
    assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'Deliverable' }).length, 1, 'the seller wrote the Deliverable');
    assert.deepEqual(world.kinds, [], 'a ready seller needs no continuation capability');
  });

  test(`a capacity-boundary purchase with lost answers and route restarts completes through verified delivery in both commitment modes (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const world = await composedWorld(t, { commitOnSignature });
    // The context answer is lost at the limit; after both restarts the cached signed answer is recovered unchanged.
    const a = await purchaseAtTheLimit(world, { beforePlan: () => world.lose(PATHS.context, { times: 1 }) });
    assert.notEqual(stage(a), 'agreement-signing', 'a lost context answer plans nothing');
    let reads = world.proofReads.length;
    await restartBoth(world);
    await plan(world, a);
    assert.equal(world.proofReads.length, reads, 'the saved context answer needs no new discovery proof');
    assert.equal(stage(a), 'agreement-signing');
    const contexts = world.sent(PATHS.context);
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1].body, contexts[0].body, 'the context retry carries the stored bytes');
    assert.deepEqual(contexts[1].envelope, contexts[0].envelope, 'the cached context keeps its authenticated request');
    assert.deepEqual(kindsOn(world, PATHS.context), [], 'replaying the cached context mints no continuation');

    // A new purchase at the limit is refused before its wallet delegation message.
    const b = await begin(world, 'TEST-b');
    await assert.rejects(world.protocol().identityRequest(b.get(), world.buyer.address), NOT_READY);
    assert.equal(b.get().state.protocol.delegationMessage, undefined, 'B holds no wallet message');
    await restartBoth(world);

    // The proposals answer is lost; after both restarts the recheck sends the stored proposal again before any state read.
    world.lose(PATHS.proposals, { times: 1 });
    await submit(world, a);
    assert.equal(stage(a), 'agreement-signing', 'the call ends pending');
    assert.deepEqual(kindsOn(world, PATHS.proposals), ['next-stage']);
    assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 0, 'no Agreement CREATE yet');
    // The recovery call also anchors and commits, so the commitment answers it gets are lost too.
    if (commitOnSignature) world.lose(PATHS.commitmentSignature, { times: 1 });
    world.lose(PATHS.commitments, { times: 1 });
    reads = world.proofReads.length;
    await restartBoth(world);
    const mark = world.requests.length;
    await recheck(world, a);
    assert.ok(world.proofReads.length > reads, 'the restarted seller read a fresh discovery proof');
    const proposals = world.sent(PATHS.proposals);
    assert.equal(proposals.length, 3, 'the refused saved-ID resend is followed by one fresh proposal command');
    assert.deepEqual(proposals.slice(1).map((request) => request.status), [403, 200]);
    assert.notEqual(JSON.parse(proposals[2].body).requestId, JSON.parse(proposals[0].body).requestId);
    assert.equal(allocationOf(await world.sellerCapacity(), a.purchase.jobId).slots[PATHS.proposals].spent, 1, 'a recovered proposal spends one reservation slot');
    assert.equal(proposals[1].body, proposals[0].body, 'the proposal replay carries the stored bytes');
    assert.deepEqual(kindsOn(world, PATHS.proposals), ['next-stage', 'next-stage']);
    assertReplayFirst(world, mark, 'proposal replay');
    assertResultBeforeAnchor(world, a);
    assert.equal(stage(a), 'agreement-anchored', 'the lost commit answer leaves the Agreement anchored');
    assert.equal(world.sent(PATHS.commitments).at(-1).lost, true);

    // The commitment: after both restarts the recheck sends the stored commit request again.
    await restartBoth(world);
    await recheck(world, a);
    assert.equal(stage(a), 'seller-committed');
    const commits = world.sent(PATHS.commitments);
    assert.equal(commits.length, 2);
    assert.equal(commits[1].body, commits[0].body, 'the commit retry carries the stored bytes');
    assert.deepEqual(commits[1].envelope, commits[0].envelope, 'the cached commitment keeps its authenticated request');
    assert.deepEqual(kindsOn(world, PATHS.commitments), ['next-stage']);
    if (commitOnSignature) {
      assert.equal(world.sent(PATHS.commitmentSignature).length, 1, 'commitments/signature is sent once');
      assert.deepEqual(kindsOn(world, PATHS.commitmentSignature), ['next-stage']);
    }

    // Payment and delivery, with both processes restarted between the steps.
    await restartBoth(world);
    await pay(world, a);
    await restartBoth(world);
    await deliver(world, a);

    // The slot frees once A is delivered and its rows are old enough to retire.
    world.finished.add(a.purchase.jobId);
    const released = (await world.sellerCapacity()).report.allocations.filter((allocation) => allocation.jobId === a.purchase.jobId && allocation.state === 'live');
    assert.ok(released.every((allocation) => Object.values(allocation.slots).every((slot) => slot.state !== 'open')), 'A\'s allocation holds no open slot');
    world.advance(PAST_RETIREMENT_WINDOW_MS);
    assert.deepEqual(await world.ready(), { ready: true, causes: [] }, 'the seller is ready again once A retires');
    const { retirements } = await world.sellerCapacity();
    assert.equal(retirements.find((row) => row.job === a.purchase.jobId)?.job_retired, 1);
    world.restart();
    const { purchase: b2 } = await start(world, 'TEST-b2');
    assert.equal(b2.get().status, 'agreement_pending');
    assert.ok(Date.parse(b2.get().expiresAt) > world.clock(), 'B2 is still inside its approval window');
    assert.ok(b2.get().state.protocol.identity, 'B2\'s delegation was accepted and its presentation asked for');

    // Nothing is charged twice.
    const jobId = a.purchase.jobId, binding = a.purchase.get().state.protocol.agreement.artifact.terms.payoutBindings[0];
    assert.equal(world.chain.transfers(world.buyer.address, world.payee).length, 1, 'one transfer to the payee');
    assert.equal(world.counts.buyerTransferSignatures, 1, 'the wallet signed one transfer');
    assert.equal(world.counts.sellerEvidenceSignatures, 2, 'one SettlementEvidence signature per phase');
    const evidence = (logicalAddress) => world.chain.creates({ writer: world.seller, artifactKind: 'SettlementEvidence', logicalAddress });
    assert.equal(evidence().length, 2);
    assert.equal(evidence(paymentEvidenceAddress(jobId, binding.railId, binding.phaseIndex)).length, 1, 'one payment evidence CREATE');
    assert.equal(evidence(deliveryEvidenceAddress(jobId)).length, 1, 'one delivery evidence CREATE');
    assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 1, 'one Agreement CREATE');
    assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'FinalityCommitmentRecord' }).length, 1, 'one commitment CREATE');
    assertOneContribution(world);
  });

  test(`seventeen alternating reservation cuts wait without another charge and expire at the approval deadline (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    for (let i = 1; i <= CUTS; i++) {
      const kind = i % 2 === 1 ? 'accounting' : 'nonce';
      await t.test(`cut ${i}: ${kind}`, async (t) => {
        const world = await composedWorld(t, { commitOnSignature });
        const a = await purchaseAtTheLimit(world), jobId = a.purchase.jobId;
        const b = await begin(world, 'TEST-b');
        await assert.rejects(world.protocol().identityRequest(b.get(), world.buyer.address), NOT_READY);
        const base = await world.sellerCapacity(), allocationId = allocationOf(base, jobId).allocationId, baseFiles = attemptFiles(world);
        const writes = world.chain.creates().length;
        world.cut(kind);
        world.lose(PATHS.proposals, { times: 1 });
        await submit(world, a);
        assert.equal(stage(a), 'agreement-signing', 'the lost answer leaves the purchase pending');
        assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 0);
        await restartBoth(world);
        await recheck(world, a);
        const proposals = world.sent(PATHS.proposals);
        const first = JSON.parse(proposals[0].body);
        const saved = canonicalize(proposalEntries(a)[0]);
        const waiting = purchaseStatus(world, a.purchase);
        await restartBoth(world);
        await t.test('the first wait keeps the saved request and the second permits one new ID', async () => {
          assert.equal(proposals.length, 2);
          assert.equal(proposals[1].body, proposals[0].body, 'recovery sends the saved command bytes');
          assertUndecided(proposals[1]);
          assertPendingProposals(a, 1);
          await recheck(world, a);
          assert.equal(world.sent(PATHS.proposals).length, 2, 'restart preserves the wait');
          world.advance(REASK_GAP_MS - 1);
          await recheck(world, a);
          assert.equal(world.sent(PATHS.proposals).length, 2);
          assert.equal(canonicalize(proposalEntries(a)[0]), saved);
          world.advance(1);
          await recheck(world, a);
          const repeat = world.sent(PATHS.proposals);
          assert.equal(repeat.length, 3);
          assert.equal(repeat[2].body, proposals[0].body, 'the same ID and bytes after the first wait');
          assertUndecided(repeat[2]);
          assertPendingProposals(a, 1);
          world.advance(REASK_GAP_MS - 1);
          await recheck(world, a);
          assert.equal(world.sent(PATHS.proposals).length, 3);
          world.advance(1);
          await recheck(world, a);
          const asks = world.sent(PATHS.proposals);
          assert.equal(asks.length, 4);
          const fresh = JSON.parse(asks[3].body);
          assert.notEqual(fresh.requestId, first.requestId);
          assert.deepEqual(fresh.body, first.body);
          assert.equal(first.scope.agreementHash, null);
          assert.equal(fresh.scope.agreementHash, a.purchase.get().state.protocol.planned.plan.agreementHash);
          assert.deepEqual([asks[3].status, answerOf(asks[3]).error], [403, 'session_scope_refused']);
          assertPendingProposals(a, 2);
          assert.equal(canonicalize(a.purchase.get().state.protocol.delegatedCommandHandoffs[first.requestId]), saved);
        });
        const capacity = await world.sellerCapacity(), allocation = allocationOf(capacity, jobId);
        assert.equal(allocation.slots[PATHS.proposals].spent, 1, 'a recovered proposal spends one reservation slot');
        assert.equal(allocation.allocationId, allocationId);
        const labels = capacity.results.filter((row) => row.jobId === jobId && row.route === PATHS.proposals).map((row) => row.label);
        const cutLabel = kind === 'accounting' ? 'not-published' : 'no-attempt';
        assert.deepEqual(labels, [cutLabel]);
        assert.equal(attemptFiles(world), baseFiles, 'no attempt is published');
        assert.deepEqual({ used: capacity.report.used, allotted: capacity.report.allotted, free: capacity.report.free },
          { used: base.report.used + 1, allotted: base.report.allotted - 1, free: base.report.free });
        assertUnpaid(world, a, writes);

        const deadline = Date.parse(a.purchase.get().expiresAt), sent = world.requests.length;
        world.advance(deadline - world.clock() - 1);
        const last = purchaseStatus(world, a.purchase);
        assert.deepEqual([last.operation.status, purchaseStatus(world, b).operation.status], ['agreement_pending', 'agreement_pending']);
        assert.deepEqual(await world.ready(), DRAINING);
        await t.test('the buyer sees the wait and its deadline', () => {
          assertWaiting(waiting);
          assertWaiting(last, { closed: true });
        });
        world.advance(1);
        assert.deepEqual([purchaseStatus(world, a.purchase).operation.status, purchaseStatus(world, b).operation.status], ['expired', 'expired']);
        assert.equal(world.requests.length, sent, 'expiry needs no buyer request');
        assertUnpaid(world, a, writes);
        assert.deepEqual([capacity.report.used, capacity.releasedJobs, capacity.contextRecords], [2, [], 1]);
        const end = await sellerAtHour(world, a, capacity);
        assertUnpaid(world, a, writes);
        // The journal confirms the proposal never started. Its reservation stays recorded after the unpaid job retires.
        assertReleased(end, jobId, allocationId, cutLabel);
        assert.deepEqual(end.reservations, capacity.reservations);
        assert.deepEqual([end.releasedJobs, end.contextRecords], [[jobId], 0]);
        assert.deepEqual([end.report.used, end.report.allotted, end.report.free], [0, 0, end.report.maxRecords]);
        assert.deepEqual(await world.ready(), { ready: true, causes: [] });
      });
    }

    // With only the completed context, the same limit admits another order at the hour.
    const world = await composedWorld(t, { commitOnSignature });
    const a = await purchaseAtTheLimit(world), jobId = a.purchase.jobId;
    assert.equal(stage(a), 'agreement-signing');
    const held = await world.sellerCapacity();
    const end = await sellerAtHour(world, a, held);
    assertReleased(end, jobId, allocationOf(held, jobId).allocationId);
    assert.deepEqual([end.report.used, end.report.allotted, end.report.free], [0, 0, end.report.maxRecords]);
    assert.deepEqual(await world.ready(), { ready: true, causes: [] });

    world.restart();
    const next = await start(world, 'TEST-next'), first = a.purchase.get(), second = next.purchase.get();
    assert.notEqual(second.id, first.id);
    assert.notEqual(next.purchase.jobId, jobId);
    assert.equal(second.terms.buyer.wallet, first.terms.buyer.wallet);
    assert.equal(second.terms.listing.contentHash, first.terms.listing.contentHash);
    assert.equal(second.terms.seller.payee, first.terms.seller.payee);
    assert.equal(second.terms.price.amountOs, first.terms.price.amountOs);
    await plan(world, next);
    await submit(world, next);
    assert.equal(stage(next), 'seller-committed');
    await pay(world, next);
    await deliver(world, next);

    const { agreement, delivery } = next.purchase.get().state.protocol;
    assert.deepEqual([delivery.report.jobId, delivery.report.agreementHash], [next.purchase.jobId, agreement.hash]);
    assert.match(delivery.report.content.text, /^A report bought through the composed client and seller kit\.+$/);
    assert.equal(purchaseStatus(world, a.purchase).operation.status, 'expired');
    assert.deepEqual([agreementSignatures(world, a.purchase), agreementSignatures(world, next.purchase)], [0, 1]);
    assert.deepEqual([...world.counts.sellerContributionSignatures], [[agreement.hash, 1]]);
    assert.equal(world.counts.challengesIssued, 1);
    assert.equal(world.counts.buyerTransferSignatures, 1);
    const transfers = world.chain.transfers(world.buyer.address, world.payee);
    assert.deepEqual(transfers.map(({ content }) => content.amount), [second.terms.price.amountOs]);
    const agreements = world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' });
    assert.deepEqual(agreements.map((tx) => tx.content.data[1].metadata.logicalAddress), [fixedPriceAgreementLogicalAddress(next.purchase.jobId)]);
    assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'Deliverable' }).length, 1);
  });

  test(`cancelling a waiting purchase leaves one payment for a new purchase of the same offer (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    for (const kind of ['accounting', 'nonce']) {
      await t.test(kind, async (t) => {
        const world = await composedWorld(t, { commitOnSignature });
        const a = await start(world, 'TEST-first');
        await plan(world, a);
        const writes = world.chain.creates().length;
        world.cut(kind);
        await submit(world, a);
        await restartBoth(world);
        assert.equal(world.sent(PATHS.proposals).length, 1);
        assertUndecided(world.sent(PATHS.proposals)[0]);
        assertPendingProposals(a, 1);
        const first = a.purchase.get(), jobId = a.purchase.jobId;
        const held = allocationOf(await world.sellerCapacity(), jobId);
        assert.equal(held.state, 'live');
        assert.equal(held.slots[PATHS.proposals].spent, 1);
        const sent = world.requests.length;
        const result = await world.service().cancel({ accountId: first.accountId, operationId: first.id });
        assert.equal(result.cancelled, true);
        assert.equal(a.purchase.get().status, 'cancelled');
        assert.equal(world.requests.length, sent, 'cancellation is local');
        assertUnpaid(world, a, writes);
        assert.deepEqual(allocationOf(await world.sellerCapacity(), jobId), held, 'a local cancel gives the seller no new proof');

        const b = await start(world, 'TEST-second');
        const second = b.purchase.get();
        assert.notEqual(second.id, first.id);
        assert.notEqual(b.purchase.jobId, jobId);
        assert.equal(second.terms.listing.contentHash, first.terms.listing.contentHash);
        assert.equal(second.terms.buyer.wallet, first.terms.buyer.wallet);
        assert.equal(second.terms.seller.payee, first.terms.seller.payee);
        assert.equal(second.terms.price.amountOs, first.terms.price.amountOs);
        await plan(world, b);
        await submit(world, b);
        assert.equal(stage(b), 'seller-committed');
        await pay(world, b);
        await deliver(world, b);
        await restartBoth(world);

        assert.equal(a.purchase.get().status, 'cancelled');
        assert.equal(a.purchase.get().state.protocol.proposalResult, undefined);
        assert.equal(b.purchase.get().status, 'settled_verified');
        assert.equal(world.sent(PATHS.proposals).length, 2);
        assert.deepEqual([agreementSignatures(world, a.purchase), agreementSignatures(world, b.purchase)], [1, 1]);
        const { agreement } = b.purchase.get().state.protocol;
        assert.deepEqual([...world.counts.sellerContributionSignatures], [[agreement.hash, 1]]);
        assertOneContribution(world);
        assert.equal(world.counts.challengesIssued, 1);
        assert.equal(world.counts.buyerTransferSignatures, 1);
        const transfers = world.chain.transfers(world.buyer.address, world.payee);
        assert.deepEqual(transfers.map(({ content }) => content.amount), [second.terms.price.amountOs]);
        assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 1);
        assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'FinalityCommitmentRecord' }).length, 1);
        assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'Deliverable' }).length, 1);
        assert.equal(world.counts.sellerEvidenceSignatures, 2);
        assert.equal(world.chain.creates({ writer: world.seller, artifactKind: 'SettlementEvidence' }).length, 2);

        const end = await world.sellerCapacity();
        assert.equal(end.report.allocations.length, 2);
        assert.deepEqual(allocationOf(end, jobId), held);
        const paid = allocationOf(end, b.purchase.jobId);
        assert.notEqual(paid.allocationId, held.allocationId);
        assert.equal(paid.slots[PATHS.proposals].spent, 1);
        assert.equal(paid.slots[PATHS.commitments].spent, 1);
        assert.equal(paid.state, 'released');
        assert.equal(end.report.allocations.filter((row) => row.state === 'live').length, 1);
        assert.deepEqual(end.reservations.filter((row) => row.route === PATHS.proposals).map((row) => row.jobId), [jobId, b.purchase.jobId]);
        assert.deepEqual(end.reservations.filter((row) => row.route === PATHS.payments).map((row) => [row.jobId, row.class]), [[b.purchase.jobId, 'general']]);
      });
    }
  });

  test(`after lost-answer restart replay precedes coordinator state reads, which use no capability or evidence; the kit admits the first pre-proposal read without a fabricated Agreement (${modeName(commitOnSignature)})`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const world = await composedWorld(t, { commitOnSignature });
    const a = await purchaseAtTheLimit(world);
    world.restart();
    const jobId = a.purchase.jobId;

    // Hostile reads, before A has a proposal session: each is refused by wire admission before the read handler.
    let rows = (await world.sellerCapacity()).reservations;
    assert.ok(!rows.some((row) => row.jobId === jobId && row.route === PATHS.proposals), 'A has no proposal session yet');
    rows = rows.length;
    const { read, delegate, pin, deadline } = await stateReads(world, a);
    const otherPin = { ...pin, contentHash: sha256Hex('TEST another Listing') };
    const cases = [
      ['wrong buyer', async () => read({ delegation: await delegate(world.otherBuyer, { buyer: world.otherBuyer.claim }) }), { status: 409, error: 'seller_session_request_conflict' }],
      ['wrong job', async () => read({ jobId: JOB2, delegation: await delegate(world.buyer, { jobId: JOB2 }) }), { status: 409, error: 'seller_session_request_conflict' }],
      ['wrong pin', async () => read({ listingPin: otherPin, delegation: await delegate(world.buyer, { listingPin: otherPin }) }), { status: 409, error: 'seller_session_request_conflict' }],
      ['wrong Agreement hash', () => read({ agreementHash: sha256Hex('TEST another plan') }), { status: 403, error: 'session_scope_refused' }],
      ['wrong deadline', async () => read({ delegation: await delegate(world.buyer, { expiresAt: deadline + 1000 }) }), { status: 409, error: 'seller_session_request_conflict' }],
    ];
    for (const [label, send, expected] of cases) rows = await assertRefusedBeforeHandler(world, a, label, send, expected, rows);
    // The delegated read refuses when its retained context cannot be recovered or no longer matches.
    const recoveries = { count: 0 };
    const counting = (answer) => async (body) => { if (body?.scope?.jobId === jobId) recoveries.count++; return answer(body); };
    const changed = (body) => ({ disposition: 'present', value: { scope: structuredClone(body.scope), input: { jobId } } });
    for (const [label, recoverBuyer] of [['context revalidation missing', counting(() => null)], ['context revalidation failed', counting(changed)]]) {
      await world.restartSeller({ context: { recoverBuyer } });
      const asked = recoveries.count;
      rows = await assertRefusedBeforeHandler(world, a, label, () => read(), { status: 503, error: 'seller_source_unavailable' }, rows);
      assert.ok(recoveries.count > asked, `${label}: the read reached the context revalidation`);
    }
    await world.restartSeller({ context: {} });

    // The first admitted state read precedes the first proposals POST and answers no proposal and no contribution.
    const handled = world.stateHandlerCalls.length;
    let mark = world.requests.length;
    world.lose(PATHS.proposals, { times: 1 });
    await submit(world, a);
    const first = since(world, mark), paths = first.map((request) => request.path);
    assert.ok(paths.indexOf(PATHS.state) >= 0 && paths.indexOf(PATHS.state) < paths.indexOf(PATHS.proposals), `the first state read precedes the first proposals POST (${paths.join(', ')})`);
    const admitted = first[paths.indexOf(PATHS.state)];
    assert.deepEqual([admitted.status, admitted.lost], [200, false]);
    const state = answerOf(admitted);
    assert.deepEqual([state.proposal ?? null, state.contribution ?? null], [null, null], 'the first read holds no proposal and no contribution');
    assert.ok(world.stateHandlerCalls.slice(handled).includes(jobId), 'the host\'s read handler answered it');
    assertPlainStateReads(world, first, 'the first call');
    assert.equal(world.chain.creates({ writer: world.buyer, artifactKind: 'Agreement' }).length, 0, 'no Agreement CREATE exists');
    assert.equal(stage(a), 'agreement-signing', 'the lost proposals answer ends the call pending');

    // After both restarts the stored proposal is sent again before the coordinator's state reads.
    await restartBoth(world);
    mark = world.requests.length;
    await recheck(world, a);
    const proposals = world.sent(PATHS.proposals);
    assert.equal(proposals[1].body, proposals[0].body, 'the saved-ID replay carries the stored bytes');
    assert.deepEqual(JSON.parse(proposals.at(-1).body).body.payload, JSON.parse(proposals[0].body).body.payload, 'the fresh-ID proposal keeps the same payload');
    assert.deepEqual(kindsOn(world, PATHS.proposals), ['next-stage', 'next-stage']);
    assertReplayFirst(world, mark, 'the replay');
    assertPlainStateReads(world, since(world, mark), 'the recovery call');
    assertResultBeforeAnchor(world, a);
    const agreementHash = a.purchase.get().state.protocol.agreement.hash;
    assert.equal(world.counts.sellerContributionSignatures.get(agreementHash), 1, 'the seller signed one contribution across the cut, restart and replay');
  });
}
