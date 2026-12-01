// The seller's CREATE lanes over the registered production port, driven by a buyer over loopback HTTP: two jobs paid by one
// transfer, a payment claim held after the production consumer's observation, a real caller's CREATE parked at its final
// authority read, the unchanged job lanes, and each Vet artifact CREATE run without its publish check in a child process.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { compositeVerificationAddress, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { ENDPOINT, T0, privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './helpers/shipped-build-evidence.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { createPaymentBarrier, createSellerSessionHostWorld, listingAdmissionOver, recordCreateCheckRefusals } from './helpers/seller-session-host-world.mjs';

const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { isSellerWalletSession } = await import('../src/devnet-demo/seller-wallet-session.mjs');

// Each test runs several host worlds and full jobs; a hold that never ends fails the test here instead of hanging the run.
const LANE_TEST = Object.freeze({ timeout: 300_000 });
const JOB_B = '01J8N4YV7YVYQ4DB7M8TBBBBBB';
const JOB_C = '01J8N4YV7YVYQ4DB7M8TCCCCCC';
const JOB_PARKED = '01J8N4YV7YVYQ4DB7M8TPPPPPP';
const ROW_WAIT_MS = 3000;
const ROW_POLL_MS = 20;
const EFFECTS = new Set(['sign', 'approve', 'settle', 'node:confirmTx', 'node:broadcastTx']);
const UNKNOWN_TRANSACTION = 'f'.repeat(64);
const NO_WINDOW = /has no completed unheld window in this world; pass a calibration measured on that lane's unchanged control in another fresh world/;

const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
const hostWorld = (t, options = {}) => createSellerSessionHostWorld(t, { readDeploymentEvidence, ...options });
const addressOf = (transaction) => transaction.content.data[1].metadata.logicalAddress;
// The CREATE transactions the node was asked to confirm and to broadcast at `logicalAddress`.
const sentAt = (world, logicalAddress) => ({ confirmed: world.node.confirms.filter((tx) => addressOf(tx) === logicalAddress),
  broadcast: world.node.broadcasts.filter((tx) => addressOf(tx) === logicalAddress) });
const effectsIn = (events) => events.filter((event) => EFFECTS.has(event));
// The transaction signatures of the CREATE whose confirmTx is the node's `ordinal`-th: those after the CREATE before it was sent.
function signaturesOfConfirm(world, ordinal) {
  const events = world.trace.events(), confirmAt = events.flatMap((event, at) => (event === 'node:confirmTx' ? [at] : []))[ordinal];
  return events.slice(events.lastIndexOf('node:broadcastTx', confirmAt) + 1, confirmAt).filter((event) => event === 'sign').length;
}
const refusedWithoutWindow = (logicalAddress) => (error) => error instanceof TypeError && error.message.includes(logicalAddress) && NO_WINDOW.test(error.message);
// The first value of `read()` that `done` accepts, read every ROW_POLL_MS for at most ROW_WAIT_MS: far inside the 10 s bound on a
// parked authority read, so the wait ends while the hold still holds. Rejects when the time runs out.
async function rowWithin(read, done) {
  for (let waited = 0; waited <= ROW_WAIT_MS; waited += ROW_POLL_MS) {
    const value = read();
    if (done(value)) return value;
    await new Promise((resolve) => { setTimeout(resolve, ROW_POLL_MS); });
  }
  throw new Error(`TEST no seller-state row matched within ${ROW_WAIT_MS} ms`);
}
// Sends one kept node request, a getTxByHash of a transaction the node does not hold, while the first getBlockByNumber after the
// confirmTx of the CREATE at `logicalAddress` is answered: it lands among that CREATE's qualification reads.
function sendKeptRequestAmongQualification({ node }, logicalAddress) {
  const answered = node.reply;
  let confirmed = false, sent = false;
  node.reply = async (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'confirmTx' && addressOf(call.data) === logicalAddress) confirmed = true;
    else if (confirmed && !sent && call?.message === 'getBlockByNumber') {
      sent = true;
      await null; // after the watchers have logged this request, so the request sent here is logged after it
      await node.fetch(row.url, { method: 'POST', headers: row.headers, body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: UNKNOWN_TRANSACTION } }] }) });
    }
    return answered?.(row);
  };
}
// Settles to true once `promise` settles; a test reads it to see whether a request has been answered.
const settledFlag = (promise) => { const flag = { settled: false }; promise.then(() => { flag.settled = true; }, () => { flag.settled = true; }); return flag; };

const JOB_ONCE = '01J8N4YV7YVYQ4DB7M8TQQQQQQ';
const JOB_UNKNOWN = '01J8N4YV7YVYQ4DB7M8TUUUUUU';
const VET_CHECK_FIXTURE = new URL('./helpers/seller-vet-check-fixture.mjs', import.meta.url);
const SIGNER_CLASSES = Object.freeze(['agent-sign', 'rpc-sign', 'listing-sign', 'vet-sign', 'presentation-sign', 'signer-other']);
const SIGNER_STACK_FRAMES = 64;
// The address of each lane a held CREATE can be measured on.
const LANE_ADDRESS = Object.freeze({ commitment: finalityCommitmentAddress, deliverable: deliverableAddress, evidence: deliveryEvidenceAddress });
// The five CREATE lanes one job makes through its real callers, in order, with each lane's address and artifact kind.
const jobLanes = (jobId, seller) => [
  { lane: 'the seller-role Vet', logicalAddress: compositeVerificationAddress(jobId, seller), artifactKind: 'CompositeVerificationRecord' },
  { lane: 'the buyer-role Vet', logicalAddress: compositeVerificationAddress(jobId, buyer.claim), artifactKind: 'CompositeVerificationRecord' },
  { lane: 'the commitment', logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord' },
  { lane: 'the Deliverable', logicalAddress: deliverableAddress(jobId), artifactKind: 'Deliverable' },
  { lane: 'the delivery SettlementEvidence', logicalAddress: deliveryEvidenceAddress(jobId), artifactKind: 'SettlementEvidence' },
];

// Each signer call `trace` logs, from now on: its class, its operation id and the source files on its stack.
function recordSignerStacks(trace) {
  const calls = [];
  for (const event of SIGNER_CLASSES) {
    trace.onEvent({ event }, ({ index }) => {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = SIGNER_STACK_FRAMES;
      try { calls.push({ event, operationId: trace.eventDetails()[index].operationId, stack: new Error().stack }); } finally { Error.stackTraceLimit = limit; }
    }, { once: false });
  }
  return calls;
}

// The CREATE whose confirmTx went to `logicalAddress`: its transaction signature's operation id, the operation id its approval
// was asked under, and its window, the log from that approval to its broadcastTx.
function createAt(world, logicalAddress, approvals) {
  const events = world.trace.events(), details = world.trace.eventDetails();
  const ordinal = world.node.confirms.findIndex((transaction) => addressOf(transaction) === logicalAddress);
  const confirmAt = events.flatMap((event, at) => (event === 'node:confirmTx' ? [at] : []))[ordinal];
  const signAt = events.lastIndexOf('sign', confirmAt), approveAt = events.lastIndexOf('approve', signAt);
  return { operationId: details[signAt].operationId, approvedUnder: approvals[countOf(events.slice(0, approveAt), 'approve')],
    window: events.slice(approveAt, events.indexOf('node:broadcastTx', confirmAt) + 1) };
}
const countOf = (events, name) => events.filter((event) => event === name).length;

// One job of a fresh world driven unheld through all five lanes by its real callers, with the operation id each approval was
// asked under and each signer call's stack recorded from before the job starts.
async function unchangedJob(t) {
  const world = await hostWorld(t);
  const approvals = [], signerCalls = recordSignerStacks(world.trace);
  world.trace.onEvent({ event: 'approve' }, ({ operationId }) => { approvals.push(operationId); }, { once: false });
  const { job, outcome: committed } = await world.job.runTo('commitment');
  await world.payShared([job]);
  const paid = await job.runTo('evidence');
  return { world, job, committed, paid, approvals, signerCalls, lanes: jobLanes(job.jobId, world.signer.claim) };
}

// The calibration of `lane`'s CREATE window, measured on one unchanged job in a fresh world run as a subtest of `t`.
async function unchangedCalibration(t, lane) {
  let calibration;
  await t.test(`an unchanged job in another fresh world measures the ${lane} window`, async (control) => {
    const world = await hostWorld(control);
    const { job } = await world.job.runTo('commitment');
    if (lane !== 'commitment') {
      await world.payShared([job]);
      await job.runTo('evidence');
    }
    calibration = world.authorityCalibration(LANE_ADDRESS[lane](job.jobId));
  });
  return calibration;
}

// Two committed jobs A and B paid by one transfer. B's payment request observes the transfer through the production consumer
// and waits at its barrier before it binds; then A pays through the same port and is parked at the final authority read of its
// CREATE at `LANE_ADDRESS[lane](A)`, measured by `calibration`. Resolves the world, the jobs, the shared payment, the barrier,
// the hold and its `reached`, both pending payment requests with their answered flags, and the log length while A is parked.
async function parkedBehindHeldClaim(t, lane, calibration) {
  const barrier = createPaymentBarrier(t);
  const world = await hostWorld(t, { afterPaymentObservation: barrier.afterPaymentObservation });
  const { job: a, outcome: committedA } = await world.job.runTo('commitment');
  assert.equal(committedA.body.status, 'committed', `A commits: ${JSON.stringify(committedA.body)}`);
  const { job: b } = await world.secondJob();
  const shared = await world.payShared([a, b]);
  barrier.arm(b.jobId);
  const payingB = b.runTo('evidence'), answeredB = settledFlag(payingB);
  assert.deepEqual(await barrier.entered, { jobId: b.jobId, txHash: shared.txHash }, 'B observed the shared transfer');
  assert.equal(world.settlementRow(shared.settlementId), null, 'B observed the transfer and has not bound it');
  const hold = world.holdAuthority({ logicalAddress: LANE_ADDRESS[lane](a.jobId), calibration });
  const payingA = a.runTo('evidence'), answeredA = settledFlag(payingA);
  const reached = await Promise.race([hold.reached,
    payingA.then((answer) => assert.fail(`A's payment ended without reaching its held ${lane} CREATE: ${JSON.stringify(answer.body)}`))]);
  const claimA = { job: a.jobId, contested: false, claims: [{ jobId: a.jobId, phaseIndex: 2, hasClaimBody: true }] };
  assert.deepEqual(world.settlementRow(shared.settlementId), claimA, 'A is parked with its own claim, and B has none');
  assert.equal(answeredB.settled, false, 'B\'s payment request is still waiting at its barrier');
  return { world, a, b, shared, barrier, hold, reached, payingA, payingB, answeredA, answeredB, claimA, whileParked: world.trace.events().length };
}

// Asserts that `job` started no Deliverable or delivery evidence CREATE: the anchor stores a CREATE's intent before it asks for
// approval or signs, and the node was asked to confirm or send nothing at either address.
async function assertNoCreateOf(world, job) {
  for (const address of [deliverableAddress(job.jobId), deliveryEvidenceAddress(job.jobId)]) {
    assert.equal(await world.port.artifactAnchor.hasIntent(address), false, `no CREATE intent at ${address}`);
    assert.deepEqual(Object.values(sentAt(world, address)).map((sent) => sent.length), [0, 0], `nothing confirmed or sent at ${address}`);
  }
}

// Spawns the Vet missing-check child for `role` with its own TMPDIR and resolves its one result; fails on a missing or
// repeated result, or an exit other than 0. A child still running when the test ends is killed and awaited.
async function vetCheckRun(t, role) {
  const child = fork(VET_CHECK_FIXTURE, [role], { env: { ...process.env, TMPDIR: privateDataDirectory(t) }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed; } });
  const results = [];
  let stderr = '';
  child.on('message', (message) => { results.push(message); });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code, signal] = await closed;
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, `the Vet check child exited: ${stderr}`);
  assert.equal(results.length, 1, `the Vet check child sent one result, not ${results.length}`);
  const [result] = results;
  assert.deepEqual(Object.keys(result ?? {}).sort(), ['addresses', 'effects', 'readBack', 'refusal', 'role', 'sent', 'steps'], 'the result is well formed');
  assert.equal(result.role, role);
  return result;
}

test('over the registered production seller port, a second payment claim reaches the same settlement while the first job\'s CREATE is parked, and a repeated commitment request starts no second CREATE', LANE_TEST, async (t) => {
  let calibration;
  await t.test('an unchanged job in another fresh world measures the commitment and delivery evidence windows', async (control) => {
    const world = await hostWorld(control);
    const recording = recordCreateCheckRefusals(control);
    const { job } = await world.job.runTo('commitment');
    await world.payShared([job]);
    const paid = await job.runTo('evidence');
    assert.equal(paid.body.delivery?.evidencePublication, 'native-read-back', `the unchanged delivery evidence is published: ${JSON.stringify(paid.body)}`);
    assert.deepEqual(recording.stop(), [], 'no CREATE check of the unchanged job refuses');
    calibration = { commitment: world.authorityCalibration(finalityCommitmentAddress(job.jobId)), evidence: world.authorityCalibration(deliveryEvidenceAddress(job.jobId)) };
  });

  const barrier = createPaymentBarrier(t);
  const world = await hostWorld(t, { afterPaymentObservation: barrier.afterPaymentObservation });
  assert.equal(isSellerWalletSession(world.port), true, 'the host runs over the registered production port');
  const { job: a, outcome: committedA } = await world.job.runTo('commitment');
  assert.equal(committedA.body.status, 'committed');
  const { job: b } = await world.secondJob();
  const shared = await world.payShared([a, b]);
  assert.equal(world.settlementRow(shared.settlementId), null, 'no claim exists before either payment request');

  // B's claim observes the transfer through the production consumer, then waits at its barrier before it binds.
  barrier.arm(b.jobId);
  const payingB = b.runTo('deliverable'), answeredB = settledFlag(payingB);
  assert.deepEqual(await barrier.entered, { jobId: b.jobId, txHash: shared.txHash });
  assert.ok(world.trace.events().includes('pay:getTxByHash'), 'B\'s transfer read on the port\'s replay node completed');
  assert.equal(world.settlementRow(shared.settlementId), null, 'B observed the transfer and has not bound it');

  // A pays through the same port and is parked at its delivery evidence CREATE's final authority read.
  const evidenceA = deliveryEvidenceAddress(a.jobId);
  const hold = world.holdAuthority({ logicalAddress: evidenceA, calibration: calibration.evidence });
  assert.equal(hold.controlRan, false, 'the hold uses the calibration measured in the other world');
  const payingA = a.runTo('deliverable'), answeredA = settledFlag(payingA);
  const parkedWithBUnbound = 'parked with B unbound: A reached its held CREATE while B waits at its barrier with no claim';
  const reached = await Promise.race([hold.reached,
    payingA.then((answer) => assert.fail(`${parkedWithBUnbound}; A's payment ended unparked instead: ${JSON.stringify(answer.body)}`))]);
  assert.deepEqual(world.settlementRow(shared.settlementId), { job: a.jobId, contested: false, claims: [{ jobId: a.jobId, phaseIndex: 2, hasClaimBody: true }] }, parkedWithBUnbound);
  assert.equal(answeredB.settled, false, 'B\'s payment request is still waiting at its barrier');

  // B binds the shared settlement while A stays parked. B's answer waits for A's CREATE pass, so it is read after A's release.
  const whileParked = world.trace.events().length;
  barrier.release();
  const contested = { job: a.jobId, contested: true, claims: [{ jobId: a.jobId, phaseIndex: 2, hasClaimBody: true }, { jobId: b.jobId, phaseIndex: 2, hasClaimBody: true }] };
  assert.deepEqual(await rowWithin(() => world.settlementRow(shared.settlementId), (row) => row?.claims.length === 2), contested, 'B\'s claim bound the settlement');
  assert.equal(answeredA.settled, false, 'A was still parked when B bound');

  // A's final check refuses the collided settlement: one signature and one confirmTx, no broadcastTx, no evidence.
  const recording = recordCreateCheckRefusals(t);
  assert.deepEqual(await hold.release({ ending: 'refusal' }), { ending: 'refusal', index: calibration.evidence.index, length: calibration.evidence.length });
  const [answerA, answerB] = await Promise.all([payingA, payingB]);
  // The route and the journal answer A's refused CREATE as uncertain whatever refused it, so its cause is read from the refusals of
  // the CREATE pass's own check: one, and settlement_collision. A CREATE that ended another way, at its read deadline for one,
  // never reaches that refusal, and the answer builder's own settlement_collision is not recorded.
  const refusals = recording.stop();
  assert.deepEqual(refusals.map(({ code }) => code), ['settlement_collision'], `A's CREATE check refused for settlement_collision: ${JSON.stringify(refusals)}`);
  const sentA = sentAt(world, evidenceA);
  assert.deepEqual({ confirmed: sentA.confirmed.length, broadcast: sentA.broadcast.length }, { confirmed: 1, broadcast: 0 }, 'A\'s evidence CREATE was confirmed and not sent');
  assert.deepEqual(effectsIn(world.trace.events().slice(whileParked)), [], 'neither B nor A\'s refused CREATE approved, signed or sent anything more');
  // A CREATE refused after its confirmTx leaves its outcome open to the route, which answers it as uncertain.
  assert.deepEqual([answerA.status, answerA.body.error], [503, 'operation_uncertain'], `A's payment answer: ${JSON.stringify(answerA.body)}`);
  assert.equal(answerB.body.reason, 'settlement-collision', `B's claim is answered settlement-collision: ${JSON.stringify(answerB.body)}`);
  assert.equal(signaturesOfConfirm(world, world.node.confirms.indexOf(sentA.confirmed[0])), 1, 'A\'s evidence CREATE was signed once');
  assert.equal([...world.node.applied.values()].some((tx) => addressOf(tx) === evidenceA), false, 'A\'s delivery evidence is not on the node');
  assert.deepEqual(reached, { logicalAddress: evidenceA, txHash: sentA.confirmed[0].hash, index: calibration.evidence.index }, 'the held read is that CREATE\'s, by its own confirmTx');

  // Each commitment is one CREATE at its own address: one confirmTx and one broadcastTx of the same transaction, A's and B's apart.
  const [commitA, commitB] = [a, b].map((job) => sentAt(world, finalityCommitmentAddress(job.jobId)));
  for (const sent of [commitA, commitB]) {
    assert.deepEqual({ confirmed: sent.confirmed.length, broadcast: sent.broadcast.length }, { confirmed: 1, broadcast: 1 });
    assert.equal(sent.confirmed[0].hash, sent.broadcast[0].hash);
  }
  assert.notEqual(commitA.confirmed[0].hash, commitB.confirmed[0].hash);

  await t.test('in a fresh world, a commitment parked at its final authority read gets a repeated request refused seller_effect_pending and is then sent once', async (fresh) => {
    const parkedWorld = await hostWorld(fresh);
    const address = finalityCommitmentAddress(JOB_PARKED);
    const parked = parkedWorld.holdAuthority({ logicalAddress: address, calibration: calibration.commitment });
    const first = parkedWorld.job.runTo('commitment', { jobId: JOB_PARKED });
    await parked.reached;
    const before = parkedWorld.trace.events().length;
    const repeated = await parkedWorld.job.runTo('commitment', { jobId: JOB_PARKED });
    assert.deepEqual([repeated.outcome.status, repeated.outcome.body.error], [503, 'seller_effect_pending'], 'the repeated request has its named refusal');
    assert.deepEqual(effectsIn(parkedWorld.trace.events().slice(before)), [], 'the repeated request started no CREATE effect');
    assert.deepEqual(await parked.release(), { ending: 'broadcast', index: calibration.commitment.index, length: calibration.commitment.length });
    assert.equal((await first).outcome.body.status, 'committed');
    assert.deepEqual(Object.values(sentAt(parkedWorld, address)).map((sent) => sent.length), [1, 1], 'the commitment was confirmed and sent once');
  });
});

test('the unchanged authorized control transmits once on the seller-role Vet, the buyer-role Vet, the commitment, the Deliverable and the delivery SettlementEvidence', LANE_TEST, async (t) => {
  const { world, committed, paid, approvals, signerCalls, lanes } = await unchangedJob(t);
  assert.equal(committed.body.status, 'committed', JSON.stringify(committed.body));
  assert.deepEqual([paid.body.status, paid.body.delivery?.status, paid.body.delivery?.evidencePublication], ['payment-evidenced', 'delivered', 'native-read-back'],
    `the payment answer: ${JSON.stringify(paid.body).slice(0, 400)}`);
  const vetSignatures = signerCalls.filter(({ event }) => event === 'vet-sign');
  assert.equal(vetSignatures.length, 2, 'one Vet component signature per role');
  for (const [at, { lane, logicalAddress, artifactKind }] of lanes.entries()) {
    const sent = sentAt(world, logicalAddress);
    assert.deepEqual({ confirmed: sent.confirmed.length, broadcast: sent.broadcast.length }, { confirmed: 1, broadcast: 1 }, `${lane} was confirmed and sent once`);
    assert.equal(sent.confirmed[0].hash, sent.broadcast[0].hash, `${lane} sent the transaction it confirmed`);
    const create = createAt(world, logicalAddress, approvals);
    assert.match(create.operationId, /^demo\/artifact\//, `${lane}'s transaction signature ran in its CREATE's pass`);
    assert.equal(create.approvedUnder, null, `${lane}'s approval was asked before its CREATE's pass, under no operation id`);
    assert.deepEqual(create.window.filter((event) => EFFECTS.has(event) || SIGNER_CLASSES.includes(event)), ['approve', 'sign', 'node:confirmTx', 'node:broadcastTx'],
      `${lane}'s CREATE window holds one approval, one signature and one transmission, and no agent or Vet signature`);
    if (at < 2) {
      assert.match(vetSignatures[at].operationId, /^vet-signature-[0-9a-f]{64}$/, `${lane}'s component signature ran in its own pass`);
      assert.notEqual(vetSignatures[at].operationId, create.operationId, `${lane}'s component signature pass is not its artifact CREATE`);
    }
    const readBack = await world.port.artifactAnchor.readRetained({ logicalAddress, artifactKind });
    assert.equal(readBack.status, 'present', `${lane} reads back present`);
  }
  // Every signature the agent's effect signer makes is classed agent-sign, also when the kit's effect boundary is on its stack.
  const agentSignatures = signerCalls.filter(({ stack }) => stack.includes('/src/dacs/agent-effect-signer.mjs'));
  assert.ok(agentSignatures.length > 0, 'the job made agent signatures');
  assert.deepEqual([...new Set(agentSignatures.map(({ event }) => event))], ['agent-sign'], 'each agent signature is classed agent-sign');
  assert.ok(agentSignatures.some(({ stack }) => stack.includes('/src/dacs/effect-boundary.mjs')), 'an agent signature made inside the kit\'s effect boundary is still agent-sign');
});

test('the approved record signs and transmits once on each CREATE lane', LANE_TEST, async (t) => {
  const { world, lanes } = await unchangedJob(t);
  const approved = { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion };
  for (const { lane, logicalAddress } of lanes) {
    const { confirmed, broadcast } = sentAt(world, logicalAddress);
    assert.deepEqual({ confirmed: confirmed.length, broadcast: broadcast.length }, { confirmed: 1, broadcast: 1 }, `${lane} transmitted once`);
    assert.equal(signaturesOfConfirm(world, world.node.confirms.indexOf(confirmed[0])), 1, `${lane} was signed once`);
    const { network, chainIdentity, pinVersion } = broadcast[0].content.data[1].metadata.networkBinding;
    assert.deepEqual({ network, chainIdentity, pinVersion }, approved, `${lane}'s signed CREATE carries the approved record's network binding`);
  }
});

describe('each ordinary Vet artifact CREATE refuses before its signature and transmission if its publish check is absent', () => {
  test('the seller-role Vet CREATE without its publish check refuses invalid after its component signature, and the buyer-role Vet never starts', LANE_TEST, async (t) => {
    const run = await vetCheckRun(t, 'seller');
    assert.match(run.refusal ?? '', /the context request was refused/, 'the job run ends at the Vet CREATE');
    assert.deepEqual(run.effects.map(({ event }) => event), ['vet-sign'], 'one component signature, then no approval, signature or transmission');
    assert.match(run.effects[0].operationId, /^vet-signature-[0-9a-f]{64}$/);
    assert.deepEqual(run.sent, { confirmed: [], broadcast: [] }, 'nothing was confirmed or sent');
    assert.deepEqual(run.steps, { seller: [{ state: 'complete', publishCauses: [] }, { state: 'failed', publishCauses: ['invalid'] }], buyer: [] },
      'the seller-role component step completed, its CREATE step failed with the publish refusal invalid, and the buyer role never started');
    assert.notEqual(run.readBack.seller, 'present', 'the seller-role Vet is not on the chain');
  });

  test('the buyer-role Vet CREATE without its publish check refuses invalid after its component signature, once the unchanged seller-role Vet CREATE completed', LANE_TEST, async (t) => {
    const run = await vetCheckRun(t, 'buyer');
    assert.match(run.refusal ?? '', /the context request was refused/, 'the job run ends at the Vet CREATE');
    assert.deepEqual(run.effects.map(({ event }) => event), ['vet-sign', 'approve', 'sign', 'node:confirmTx', 'node:broadcastTx', 'vet-sign'],
      'the seller-role signature and CREATE, then the buyer-role signature, then no approval, signature or transmission');
    assert.notEqual(run.effects[5].operationId, run.effects[0].operationId, 'each role has its own component signature pass');
    assert.deepEqual(run.sent, { confirmed: [run.addresses.seller], broadcast: [run.addresses.seller] }, 'only the seller-role Vet was confirmed and sent');
    assert.equal(run.readBack.seller, 'present', 'the seller-role Vet kept its publish check and completed');
    assert.notEqual(run.readBack.buyer, 'present', 'the buyer-role Vet is not on the chain');
    assert.deepEqual(run.steps, { seller: [{ state: 'complete', publishCauses: [] }, { state: 'complete', publishCauses: [] }],
      buyer: [{ state: 'complete', publishCauses: [] }, { state: 'failed', publishCauses: ['invalid'] }] }, 'the buyer-role CREATE step failed with the publish refusal invalid');
  });
});

test('on the delivery SettlementEvidence CREATE, a second admissible claim for the same settlement whose binding lands during the final authority await refuses settlement_collision with zero broadcasts and no new evidence, and the second claim is answered settlement-collision and never settles', LANE_TEST, async (t) => {
  const calibration = await unchangedCalibration(t, 'evidence');
  const run = await parkedBehindHeldClaim(t, 'evidence', calibration);
  const { world, a, b, shared, hold, answeredA } = run;
  // B binds the shared settlement while A stays parked.
  run.barrier.release();
  const contested = { job: a.jobId, contested: true, claims: [...run.claimA.claims, { jobId: b.jobId, phaseIndex: 2, hasClaimBody: true }] };
  assert.deepEqual(await rowWithin(() => world.settlementRow(shared.settlementId), (row) => row?.claims.length === 2), contested, 'B\'s claim bound the settlement');
  assert.equal(answeredA.settled, false, 'A was still parked when B bound');
  // A's final check refuses the collided settlement: its CREATE was confirmed and never sent.
  assert.deepEqual(await hold.release({ ending: 'refusal' }), { ending: 'refusal', index: calibration.index, length: calibration.length });
  const [answerA, answerB] = await Promise.all([run.payingA, run.payingB]);
  const evidenceA = deliveryEvidenceAddress(a.jobId), sentA = sentAt(world, evidenceA);
  assert.deepEqual({ confirmed: sentA.confirmed.length, broadcast: sentA.broadcast.length }, { confirmed: 1, broadcast: 0 }, 'A\'s evidence CREATE was confirmed and not sent');
  assert.deepEqual(run.reached, { logicalAddress: evidenceA, txHash: sentA.confirmed[0].hash, index: calibration.index }, 'the held read is A\'s evidence CREATE\'s');
  assert.equal([...world.node.applied.values()].some((transaction) => addressOf(transaction) === evidenceA), false, 'A\'s delivery evidence is not on the node');
  assert.deepEqual([answerA.status, answerA.body.error], [503, 'operation_uncertain'], `A's refused CREATE leaves its payment answer uncertain: ${JSON.stringify(answerA.body)}`);
  // B never settles: its claim is answered settlement-collision, and nothing was approved, signed or sent after A was parked.
  assert.equal(answerB.body.reason, 'settlement-collision', `B's answer: ${JSON.stringify(answerB.body)}`);
  assert.deepEqual(effectsIn(world.trace.events().slice(run.whileParked)), [], 'neither B nor A\'s refused CREATE approved, signed or sent anything more');
  await assertNoCreateOf(world, b);
});

test('on the Deliverable CREATE, a second admissible claim for the same settlement waits through the final authority cut, the Deliverable is sent once, and only then is the second claim refused settlement-collision with no Deliverable or evidence of its own', LANE_TEST, async (t) => {
  const calibration = await unchangedCalibration(t, 'deliverable');
  const run = await parkedBehindHeldClaim(t, 'deliverable', calibration);
  const { world, a, b, shared, hold } = run;
  // Released from its barrier, B waits at A's signing gate: for the whole bound (ROW_WAIT_MS, polled every ROW_POLL_MS) its claim
  // stays unbound and its request unanswered. A stays parked for about that bound, which leaves more than 6 s of the CREATE
  // pass's 10 s deadline.
  run.barrier.release();
  await assert.rejects(rowWithin(() => world.settlementRow(shared.settlementId), (row) => row?.claims.length !== 1 || run.answeredB.settled),
    /no seller-state row matched/, 'B neither bound nor was answered while A was parked');
  assert.deepEqual(world.settlementRow(shared.settlementId), run.claimA, 'only A\'s claim is bound while A is parked');
  const deliverableA = deliverableAddress(a.jobId);
  const answeredAtBroadcast = [];
  world.trace.onEvent({ event: 'node:broadcastTx' }, () => { answeredAtBroadcast.push(run.answeredB.settled); });
  assert.deepEqual(await hold.release({ ending: 'broadcast' }), { ending: 'broadcast', index: calibration.index, length: calibration.length });
  const [, answerB] = await Promise.all([run.payingA, run.payingB]);
  const sentA = sentAt(world, deliverableA);
  assert.deepEqual({ confirmed: sentA.confirmed.length, broadcast: sentA.broadcast.length }, { confirmed: 1, broadcast: 1 }, 'A\'s Deliverable was confirmed and sent once');
  assert.equal(sentA.confirmed[0].hash, sentA.broadcast[0].hash);
  assert.equal(signaturesOfConfirm(world, world.node.confirms.indexOf(sentA.confirmed[0])), 1, 'A\'s Deliverable was signed once');
  assert.deepEqual(answeredAtBroadcast, [false], 'B was unanswered when A\'s Deliverable was sent');
  assert.equal((await world.port.artifactAnchor.readRetained({ logicalAddress: deliverableA, artifactKind: 'Deliverable' })).status, 'present', 'A\'s Deliverable reads back');
  assert.equal(answerB.body.reason, 'settlement-collision', `B's answer: ${JSON.stringify(answerB.body)}`);
  await assertNoCreateOf(world, b);
  const afterPark = world.node.confirms.slice(world.node.confirms.indexOf(sentA.confirmed[0])).map(addressOf);
  assert.ok(afterPark.every((address) => [deliverableA, deliveryEvidenceAddress(a.jobId)].includes(address)), `only A's CREATEs were confirmed after the park: ${afterPark.join(', ')}`);
});

test('on the commitment CREATE, a repeated request for the same job and settlement obligation refuses seller_effect_pending, sends no second CREATE, and the first commitment is sent once', LANE_TEST, async (t) => {
  const calibration = await unchangedCalibration(t, 'commitment');
  const world = await hostWorld(t);
  const address = finalityCommitmentAddress(JOB_ONCE);
  // The hold is armed before the commit request, so the first CREATE parks at its final authority read.
  const hold = world.holdAuthority({ logicalAddress: address, calibration });
  const first = world.job.runTo('commitment', { jobId: JOB_ONCE });
  await Promise.race([hold.reached, first.then(({ outcome }) => assert.fail(`the first commitment ended without being parked: ${JSON.stringify(outcome.body)}`))]);
  const parked = world.trace.events().length, charged = world.reservationCount(JOB_ONCE);
  const repeat = await world.job.repeatCommit(JOB_ONCE);
  assert.deepEqual([repeat.status, repeat.body.error], [503, 'seller_effect_pending'], `the repeated request's named refusal: ${JSON.stringify(repeat.body)}`);
  // The live attempt's gate refuses before the accounting charges the request; the wire journal's own refusal comes after it.
  assert.equal(world.reservationCount(JOB_ONCE), charged, 'the repeated request was refused before any reservation');
  assert.deepEqual(effectsIn(world.trace.events().slice(parked)), [], 'the repeated request approved, signed and sent nothing');
  assert.deepEqual(await hold.release({ ending: 'broadcast' }), { ending: 'broadcast', index: calibration.index, length: calibration.length });
  assert.equal((await first).outcome.body.status, 'committed');
  const { confirmed, broadcast } = sentAt(world, address);
  assert.deepEqual({ confirmed: confirmed.length, broadcast: broadcast.length }, { confirmed: 1, broadcast: 1 }, 'the commitment was confirmed and sent once');
  assert.equal(confirmed[0].hash, broadcast[0].hash);
});

test('a hold armed with only an address is refused when that address has no completed unheld window, and no hold is left so the CREATE completes', LANE_TEST, async (t) => {
  const world = await hostWorld(t);
  const address = finalityCommitmentAddress(JOB_B);
  for (const logicalAddress of [address, 'unknown:address']) {
    let returned;
    assert.throws(() => { returned = world.holdAuthority({ logicalAddress }); }, refusedWithoutWindow(logicalAddress));
    assert.equal(returned, undefined, `no hold and no reached promise for ${logicalAddress}`);
  }
  const { outcome } = await world.job.runTo('commitment', { jobId: JOB_B });
  assert.equal(outcome.body.status, 'committed', `the commitment completes with nothing parked: ${JSON.stringify(outcome.body)}`);
  assert.equal(sentAt(world, address).broadcast.length, 1, 'B\'s commitment was sent');
});

test('a hold armed with only an address does not borrow another job\'s window of the same lane, and a held window is not an unchanged control', LANE_TEST, async (t) => {
  const world = await hostWorld(t);
  const { job: a } = await world.job.runTo('commitment');
  const calibration = world.authorityCalibration(finalityCommitmentAddress(a.jobId));
  assert.ok(Number.isSafeInteger(calibration.index) && calibration.index > 1 && Number.isSafeInteger(calibration.length) && calibration.length > 0, JSON.stringify(calibration));
  const addressB = finalityCommitmentAddress(JOB_B);
  assert.throws(() => world.holdAuthority({ logicalAddress: addressB }), refusedWithoutWindow(addressB), 'A\'s window of the same lane is not borrowed');
  const { outcome } = await world.job.runTo('commitment', { jobId: JOB_B });
  assert.equal(outcome.body.status, 'committed', 'B\'s commitment completes with nothing parked');
  assert.equal(sentAt(world, addressB).broadcast.length, 1);

  await t.test('a window held in a second fresh world cannot calibrate', async (second) => {
    const heldWorld = await hostWorld(second);
    const addressC = finalityCommitmentAddress(JOB_C);
    const hold = heldWorld.holdAuthority({ logicalAddress: addressC, calibration });
    const run = heldWorld.job.runTo('commitment', { jobId: JOB_C });
    await hold.reached;
    await hold.release();
    assert.equal((await run).outcome.body.status, 'committed');
    assert.throws(() => heldWorld.authorityCalibration(addressC), TypeError);
  });
});

test('a repeated commit request is refused with a TypeError for an unknown job and for one whose commit request is not sent yet, and during a parked commit it resolves the answer instead of throwing', LANE_TEST, async (t) => {
  const world = await hostWorld(t);
  const reads = world.node.reads.length;
  await assert.rejects(world.job.repeatCommit(JOB_UNKNOWN), TypeError, 'an unknown job');
  assert.equal(world.node.reads.length, reads, 'the refused repeat reached nothing');
  // The job's state exists as soon as runTo is called, and its commit request is sent only after its challenge and context.
  const first = world.job.runTo('commitment', { jobId: JOB_B });
  await assert.rejects(world.job.repeatCommit(JOB_B), TypeError, 'a job whose commit request is not sent yet');
  assert.equal((await first).outcome.body.status, 'committed');
  const calibration = world.authorityCalibration(finalityCommitmentAddress(JOB_B));

  await t.test('in a second fresh world the repeat during a parked commit resolves its HTTP answer', async (fresh) => {
    const parkedWorld = await hostWorld(fresh);
    const hold = parkedWorld.holdAuthority({ logicalAddress: finalityCommitmentAddress(JOB_C), calibration });
    const parked = parkedWorld.job.runTo('commitment', { jobId: JOB_C });
    await hold.reached;
    const repeat = await parkedWorld.job.repeatCommit(JOB_C);
    assert.deepEqual(Object.keys(repeat).sort(), ['body', 'status']);
    assert.equal(typeof repeat.status, 'number');
    await hold.release();
    assert.equal((await parked).outcome.body.status, 'committed', 'the parked commit still completes');
  });
});

test('a hold counts every kept node request after the confirmTx, so a kept request among the qualification reads moves the index and the hold parks the read the calibration names', LANE_TEST, async (t) => {
  const address = finalityCommitmentAddress(JOB_PARKED);
  const calibrate = async (control, { kept }) => {
    const world = await hostWorld(control);
    if (kept) sendKeptRequestAmongQualification(world, address);
    const { outcome } = await world.job.runTo('commitment', { jobId: JOB_PARKED });
    assert.equal(outcome.body.status, 'committed', JSON.stringify(outcome.body));
    return world.authorityCalibration(address);
  };
  let plain, shifted;
  await t.test('an unchanged commitment measures its window', async (control) => { plain = await calibrate(control, { kept: false }); });
  await t.test('the same commitment with a kept request among its qualification reads measures one index further', async (control) => {
    shifted = await calibrate(control, { kept: true });
    assert.deepEqual(shifted, { index: plain.index + 1, length: plain.length });
  });
  await t.test('a hold calibrated there parks that read and the commitment is then sent once', async (fresh) => {
    const world = await hostWorld(fresh);
    sendKeptRequestAmongQualification(world, address);
    const hold = world.holdAuthority({ logicalAddress: address, calibration: shifted });
    const first = world.job.runTo('commitment', { jobId: JOB_PARKED });
    assert.equal((await hold.reached).index, shifted.index);
    assert.deepEqual(await hold.release(), { ending: 'broadcast', ...shifted });
    assert.equal((await first).outcome.body.status, 'committed');
    assert.deepEqual(Object.values(sentAt(world, address)).map((sent) => sent.length), [1, 1]);
  });
});

test('the host world runs the port\'s own revocation check and lifts only its answer for a missing marker', async () => {
  const surface = (status, readStatus, readFailureReason) => ({ kind: 'catalog', status, readStatus, ...(readFailureReason === undefined ? { catalogObservedAt: T0 } : { readFailureReason }) });
  const query = { jobId: JOB_B, listingPin: { listingId: 'seller-session-host-world', version: 1 } };
  let seen, answer;
  const port = { sessionAdmission: { kept: 'unchanged', readRevocationSurfaces: async (...inputs) => { seen = inputs; return structuredClone(answer); } } };
  const admission = listingAdmissionOver(port, () => T0);
  assert.equal(admission.kept, 'unchanged', 'the port\'s other admission reads are its own');
  answer = [surface('active', 'unavailable', 'name-index-miss')];
  assert.deepEqual(await admission.readRevocationSurfaces(query), [surface('active', 'ok')], 'a missing marker reads as an active Listing');
  assert.deepEqual(seen, [query], 'the check ran on the query it was given');
  for (const unchanged of [[surface('revoked', 'ok')], [surface('active', 'unavailable', 'marker-read-failed')]]) {
    answer = unchanged;
    assert.deepEqual(await admission.readRevocationSurfaces(query), unchanged);
  }
});
