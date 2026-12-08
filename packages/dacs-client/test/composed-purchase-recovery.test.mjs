// The client's protocol factory and purchase service buy from the kit's composed seller host through verified delivery, in both
// commitment modes, while the seller drains at its capacity limit, answers are lost and either process restarts between routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PATHS, allotmentUnits, composedWorld, deliveryEvidenceAddress, walletSign } from './helpers/composed-recovery-world.mjs';
import { paymentEvidenceAddress } from '@kynesyslabs/dacs';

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

/** The start leg: a prepared purchase whose delegation the seller accepted. Returns the purchase and the presentation signature. */
async function start(world, key) {
  const purchase = await world.purchase(key);
  const { delegation } = await world.protocol().identityRequest(purchase.get(), world.buyer.address);
  const { message } = await world.protocol().agreementDelegation(purchase.get(), walletSign(delegation.message));
  return { purchase, presentation: walletSign(message) };
}
/** The context leg. */
const plan = (world, { purchase, presentation }) => world.protocol().planRequest(purchase.get(), presentation);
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
    .map((request) => JSON.parse(request.text)).filter((answer) => answer.disposition === 'complete').map((answer) => JSON.stringify(answer.contribution));
  assert.ok(contributions.length >= 1, 'a complete proposals answer was received');
  assert.equal(new Set(contributions).size, 1, 'every complete proposals answer carries the byte-identical seller contribution');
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

for (const commitOnSignature of MODES) {
  test(`an undisturbed purchase through the composed client and seller kit reaches verified delivery in both commitment modes (${modeName(commitOnSignature)})`, { timeout: 150_000 }, async (t) => {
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
    // The context: its answer is lost at the limit; after both restarts the retry carries the same bytes under a fresh not-ready proof.
    const a = await purchaseAtTheLimit(world, { beforePlan: () => world.lose(PATHS.context, { times: 1 }) });
    assert.notEqual(stage(a), 'agreement-signing', 'a lost context answer plans nothing');
    let reads = world.discovery.reads.length;
    await restartBoth(world);
    await plan(world, a);
    assert.ok(world.discovery.reads.length > reads, 'the restarted client read a fresh discovery proof');
    assert.equal(stage(a), 'agreement-signing');
    const contexts = world.sent(PATHS.context);
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1].body, contexts[0].body, 'the context retry carries the stored bytes');
    assert.deepEqual(kindsOn(world, PATHS.context), ['retry']);

    // A new purchase at the limit is refused before any wallet message.
    const b = await world.purchase('TEST-b');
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
    reads = world.discovery.reads.length;
    await restartBoth(world);
    const mark = world.requests.length;
    await recheck(world, a);
    assert.ok(world.discovery.reads.length > reads, 'the restarted client read a fresh discovery proof');
    const proposals = world.sent(PATHS.proposals);
    assert.equal(proposals[1].body, proposals[0].body, 'the proposal replay carries the stored bytes');
    assert.deepEqual(kindsOn(world, PATHS.proposals), ['next-stage', 'retry']);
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
    assert.deepEqual(kindsOn(world, PATHS.commitments), ['next-stage', 'retry']);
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
}
