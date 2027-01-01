// The wait for the payment record a two-sided order sent. The clock is moved by the injected sleep; no test waits in real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { RECORD_LOOKS, watchPaymentRecord } from '../src/dacs/payment-record-wait.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore, keepPurchaseProfileIfMissing } from './helpers/bound-transport-store.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';
import { createHostPhases } from '../src/host-phases.mjs';
import { createHostEffectGate } from '../src/host-effect-gate.mjs';
import { createOwnedWork } from '../src/host-owned-work.mjs';
import { createHostOwnership } from '../src/dacs/host-ownership.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { agentSigning } from './helpers/agent-signing.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { demToOs } from './helpers/party-identity.mjs';
import { proposalAdmissionFixture, proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { JOB, NOW, buyer } from './helpers/protocol-fixture.mjs';

const LEASE_MS = 300_000;
const absent = { disposition: 'absent' }, unclear = { disposition: 'indeterminate' }, present = { disposition: 'present' };

// Answers `reads` one after the other, then its last one again.
function looks(reads, { held = () => true, signal } = {}) {
  const sleeps = [];
  let count = 0;
  return { sleeps, count: () => count, run: () => watchPaymentRecord({ first: absent, held, signal,
    readBack: async () => reads[Math.min(count++, reads.length - 1)], sleep: async (ms) => { sleeps.push(ms); return true; } }) };
}

test('the looks follow the blocks first, then slow down, and end before the lease', async () => {
  const never = looks([absent, unclear]);
  assert.equal(await never.run(), unclear);
  assert.deepEqual(never.sleeps, [10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 30_000, 30_000, 30_000, 30_000]);
  assert.equal(never.count(), RECORD_LOOKS.length);
  assert.ok(RECORD_LOOKS.reduce((sum, ms) => sum + ms, 0) <= LEASE_MS - 60_000);
});

test('a present or rejected readback ends the looks', async () => {
  for (const last of [present, { disposition: 'rejected' }]) {
    const w = looks([absent, last]);
    assert.equal(await w.run(), last);
    assert.equal(w.count(), 2);
  }
  assert.equal(await watchPaymentRecord({ first: present, held: assert.fail, readBack: assert.fail, sleep: assert.fail }), present);
});

test('a lost claim ends the looks before the next read, also when it is lost during the pause', async () => {
  for (const lost of [() => { throw new Error('TEST lease lost'); }, () => false, () => undefined]) {
    const atOnce = looks([present], { held: lost });
    assert.equal(await atOnce.run(), absent);
    assert.deepEqual([atOnce.sleeps.length, atOnce.count()], [0, 0]);
    let asked = 0;
    const inPause = looks([present], { held: () => (asked++ === 0 ? true : lost()) });
    assert.equal(await inPause.run(), absent);
    assert.deepEqual([inPause.sleeps.length, inPause.count()], [1, 0]);
  }
});

test('a host stop ends the pause at once and nothing is read after it', async () => {
  const stop = new AbortController(), began = performance.now();
  const waiting = watchPaymentRecord({ first: absent, held: () => true, signal: stop.signal, readBack: assert.fail });
  setImmediate(() => stop.abort());
  assert.equal(await waiting, absent);
  assert.ok(performance.now() - began < 5000);
  assert.equal(await watchPaymentRecord({ first: absent, held: () => true, signal: stop.signal, readBack: assert.fail }), absent);
});

test('a close ends the wait of a payment in progress at once, though it waits for that payment; a drain alone does not', async (t) => {
  for (const options of [undefined, { deadlineMs: 60_000 }]) {
    const directory = privateDataDirectory(t), phases = createHostPhases({ dataDirectory: directory, gate: createHostEffectGate(() => false), writers: createOwnedWork() });
    const ownership = createHostOwnership(await acquireSellerStateLock(directory)), lease = phases.own(ownership);
    const host = phases.serve({ markDraining: async () => {}, endApprovalWaits: () => {}, endUnstarted: () => {}, endIdle: () => {}, servingWindow: async () => {},
      setClosingGate: () => {}, stopSweep: () => {}, stopAccepting: async () => {}, backgroundWork: async () => {} });
    // The real pause of 10 s, inside a request that the host tracks.
    let ended = false;
    const payment = ownership.track(watchPaymentRecord({ first: absent, held: () => true, signal: lease.closeSignal, readBack: assert.fail }).finally(() => { ended = true; }));
    await host.drain();
    await new Promise(setImmediate);
    assert.deepEqual([ended, lease.closeSignal.aborted], [false, false], 'committed work runs on during a drain');
    const began = performance.now(), closing = host.close(options);
    assert.deepEqual([lease.closeSignal.aborted, lease.signal.aborted], [true, false], 'the wait was told to stop inside the call');
    assert.equal(await payment, absent);
    await closing;
    assert.ok(performance.now() - began < 5000, 'the close did not wait for the pause');
    // A payment that comes later does not wait either.
    assert.equal(await watchPaymentRecord({ first: unclear, held: () => true, signal: lease.closeSignal, readBack: assert.fail, sleep: assert.fail }), unclear);
  }
});

// A seller's agent over the scripted node, whose payment record is accepted and enters a block with the `blockAt`-th pause.
async function sellerWorld(t, vetMode, blockAt) {
  const state = { sleeps: [], reads: [], supply: null, blockAt, atFirstLook: null, ledger: null };
  const sleep = async (ms) => {
    state.sleeps.push(ms);
    state.reads.push(world.node.counts.transactionReads);
    state.atFirstLook ??= { ...world.counts };
    world.advance(ms);
    if (state.sleeps.length === state.blockAt) { state.supply(); state.supply = null; }
    return true;
  };
  const startHost = async ({ dataDirectory, buildCapabilities }) => {
    const built = await buildCapabilities();
    mkdirSync(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
    const store = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite'), now: built.now });
    state.ledger = store.challenges;
    const agent = await createSellerAgent({ ...built, ...agentSigning(built.signer, { historyDirectory: dataDirectory }), durableDirectory: join(dataDirectory, 'seller'),
      nativeArtifactAnchor: built.artifactAnchor, vetMode, challengeLedger: store.challenges, closedBootstrapGate: () => null, recordWait: { sleep },
      ...(vetMode === 'counterparty' ? { twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }) } : {}) });
    sellerStoreInternals(store.boundStore).transaction(() => keepPurchaseProfileIfMissing(store.boundStore, JOB, vetMode === 'counterparty' ? FIXTURE_PROFILE : PUBLIC_PROFILE, built.now()));
    return { agent, close: () => { agent.close(); store.close(); } };
  };
  // Only the payment record's CREATE waits for a block; the Deliverable is in one by then.
  const onEvent = (name) => { if (name === 'walletSigned') state.supply = world.node.nextBlock(); };
  const world = await nativePaymentWorld(t, { startHost, onEvent, vetMode });
  const { agent } = world.host();
  const cleanup = [], fixture = await proposalAdmissionFixture({ after: (fn) => cleanup.push(fn) }, { ledger: () => state.ledger });
  fixture.advance(world.clock() - NOW);
  const { buyerIdentityBundle } = await fixture.input(agent, JOB);
  for (const fn of cleanup.reverse()) await fn();
  world.takeBuyerBundle(JOB, buyerIdentityBundle);
  const request = await proposalForInput(await world.inputOf(JOB));
  const { contribution } = await agent.receiveProposal(request);
  const agreement = await world.takeAgreement(JOB, request.proposal.plan, [request.proposal.buyerContribution, contribution]);
  await agent.commit({ jobId: JOB });
  const txHash = world.node.pay({ from: buyer.address, to: agreement.terms.payoutBindings[0].payeeAddress, amountOs: demToOs(agreement.terms.price.amount) });
  const ask = () => agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  // The payment record is signed, its CREATE signed and that CREATE sent once each; a delivered order also signed its delivery evidence.
  const once = (delivered) => assert.deepEqual([world.counts.evidenceSignatures, world.counts.walletSignatures, world.counts.walletBroadcasts], [delivered ? 2 : 1, 1, 1]);
  return { world, agent, state, ask, once };
}

test('one ask of a two-sided order delivers three blocks after its payment record was sent', async (t) => {
  const { world, state, ask, once } = await sellerWorld(t, 'counterparty', 3);
  const answer = await ask();
  assert.equal(answer.delivery?.status, 'delivered', answer.reason);
  assert.deepEqual(state.sleeps, [10_000, 10_000, 10_000]);
  once(true);
  assert.equal(world.deliverableWrites({ jobId: JOB }), 1);
  assert.equal(world.deliveryEvidenceWrites({ jobId: JOB }), 1);
  const again = await ask();
  for (const field of ['status', 'fulfilmentId', 'contentHash', 'evidenceHash']) assert.equal(again.delivery[field], answer.delivery[field]);
  assert.equal(state.sleeps.length, 3);
  once(true);
});

test('a record no block takes is held as before after the looks, and a later ask signs and sends nothing again', async (t) => {
  const { world, agent, state, ask, once } = await sellerWorld(t, 'counterparty', Infinity);
  const held = await ask();
  assert.equal(held.status, 'held');
  assert.deepEqual(state.sleeps, [...RECORD_LOOKS]);
  assert.equal(agent.durableSessionOf(JOB).nativeEvidenceWork.nativeReceipt, undefined);
  // The delivery came first, so its evidence was signed before the looks; the looks themselves signed and sent nothing.
  assert.deepEqual(world.counts, state.atFirstLook);
  once(true);
  t.diagnostic(`transaction reads before each pause: ${state.reads.join(' ')}`);
  state.supply();
  const answer = await ask();
  assert.equal(answer.delivery?.status, 'delivered', answer.reason);
  assert.equal(state.sleeps.length, RECORD_LOOKS.length);
  once(true);
  assert.equal(world.deliverableWrites({ jobId: JOB }), 1);
});

test('an ordinary order reads its sent record back once and does not wait', async (t) => {
  const { state, ask, once } = await sellerWorld(t, KIT_TP1_VET_MODE, Infinity);
  assert.equal((await ask()).status, 'held');
  assert.deepEqual(state.sleeps, []);
  once();
  state.supply();
  const answer = await ask();
  assert.equal(answer.delivery?.status, 'delivered', answer.reason);
  assert.deepEqual(state.sleeps, []);
  once(true);
});
