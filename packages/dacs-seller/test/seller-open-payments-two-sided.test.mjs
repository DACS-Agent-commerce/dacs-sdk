// The session and its wallet must agree on delivery before payment evidence.
import '../../../test/wire/privateProfile.mjs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { workEnded } from './helpers/payment-expiry-world.mjs';
import { refusalOf } from './helpers/payment-expiry-world.mjs';
// A payment the seller accepted whose work stopped before its last record was stored, and that no buyer asks about: the seller finishes
// it at its start and with its sweeps. Each new write needs proof that the step is still unsigned. Unclear outcomes stay open.
import test from 'node:test';
import assert from 'node:assert/strict';
import  { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import './helpers/delegated-payment-evidence-cases.mjs';

import Database from 'better-sqlite3';

import { ARTIFACT_SEPARATORS } from '@kynesyslabs/dacs';
import { assertInProgress, assertReceipt, atRead, attempts, expiryWorld, fencedWorld, lookUp, ONE_OF_EACH, PAST_LEASE_MS,
  PAYMENT_ANSWER_WAIT_MS } from './helpers/payment-expiry-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';

const LONG = Object.freeze({ timeout: 600_000 });
// Longer than the lease the delivery is recorded under.
const PAST_DELIVERY_LEASE_MS = 60_001;
const DELIVERED_ONLY = Object.freeze({ ...ONE_OF_EACH, deliveryEvidence: 0 });
// The seller's signatures over evidence once a purchase is finished: the payment's and the delivery's.
const BOTH_SIGNED = 2;

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(what, holds, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`TEST timed out: ${what}`);
    await pause(100);
  }
}
// Records what the seller's own finish did on every start of the host: the problem it read for each open payment (null for none), how many
// runs it started and how many ended. A run waits for `seen.hold` once it has its
// attempt, and so does the recovery of a buyer's question, which `asked` counts. `looking` is how many reads of an unsigned step are under way.
function watched() {
  const seen = { problems: [], looking: 0, runs: 0, ended: 0, asked: 0, hold: null };
  return { seen, onAgent: (agent) => {
    const { openDeliveryProblem, openPaymentProblem, reconcileTransport } = agent;
    agent.openPaymentProblem = async (jobId) => { seen.looking++; try { return await openPaymentProblem(jobId); } finally { seen.looking--; } };
    agent.openDeliveryProblem = async (jobId) => {
      try { const problem = await openDeliveryProblem(jobId); seen.problems.push(problem); return problem; }
      catch (error) { seen.problems.push(error); throw error; }
    };
    agent.reconcileTransport = async (input) => {
      if (input.ownRun !== true) { seen.asked++; await seen.hold; return reconcileTransport(input); }
      seen.runs++;
      await seen.hold;
      try { return await reconcileTransport(input); } finally { seen.ended++; }
    };
  } };
}
// Holds the next run or question once it has its attempt; returns its release.

// A paid order whose Deliverable is on chain, while the seller's clock jumped over the lease that its result is recorded under: the work
// stopped with the payment open, and the buyer's only command was answered that it is in progress.
async function stoppedWorld(t, options = {}) {
  const { seen, onAgent } = watched(), { capabilities = (built) => built, ...rest } = options;
  // Runs `afterSignature()` once, when the seller's key has signed the delivery evidence and nothing has recorded that signature yet.
  const signing = { afterSignature: null };
  const withSigner = (built) => capabilities({ ...built, signer: { ...built.signer, sign: (bytes) => {
    const signature = built.signer.sign(bytes);
    if (signing.afterSignature && Buffer.from(bytes).toString('utf8').startsWith(ARTIFACT_SEPARATORS.SettlementEvidence)) { const act = signing.afterSignature; signing.afterSignature = null; act(); }
    return signature;
  } } });
  const w = await fencedWorld(t, { onAgent, ...rest, capabilities: withSigner }), sent = w.pay('first');
  await w.held.reached;
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  await assertInProgress(w, await sent);
  w.advance(PAST_DELIVERY_LEASE_MS);
  w.held.release();
  await until('the delivery stops', () => w.agent().durableSessionOf(w.s.jobId)?.deliveryHold !== undefined);
  await pause(200);
  assert.deepEqual([w.effects(), attempts(w), w.counts.evidenceSignatures], [DELIVERED_ONLY, [null], 1], 'delivered, with no evidence signed for it');
  return { ...w, seen, signing };
}

// Sweeps until the payment is finished, as the host does every minute: a sweep that comes while an earlier one still looks starts nothing.
// The clock stands still, so a run that did not finish the payment is not started again.
async function sweepFinishes(w) {
  await until('a sweep finishes the payment', () => {
    void w.sweep();
    return attempts(w).at(-1)?.status === 200;
  });
}
// Sweeps once and waits until the seller has looked at its open payment again and any run it started has ended.

const assertFinishedOnce = (w) => {
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.equal(w.counts.evidenceSignatures, BOTH_SIGNED, 'each evidence was signed once');
  assert.equal(w.native.counts.resends, 0, 'nothing was sent again');
};
const assertStillOpen = (w, effects = DELIVERED_ONLY, signatures = 1) => {
  assert.deepEqual([w.effects(), w.counts.evidenceSignatures], [effects, signatures]);
  assert.equal(attempts(w).some((end) => end?.status === 200), false, 'the payment stays open');
};

// Stops the seller in its own finish at the first chain read after `when()` holds, by `act`.
const inOwnRun = (w, when, act) => atRead(w, () => w.seen.runs > w.seen.ended && when(), act);

const STOPS = {
  'a KILL file': (w) => { const kill = join(w.native.dataDirectory, 'KILL'); writeFileSync(kill, ''); return () => rmSync(kill); },
  'a lost lease': (w) => { w.advance(PAST_LEASE_MS); return () => {}; },
  'the host\'s close': (w) => { const closed = w.native.host().close(); return async () => { await closed; await w.restart(); }; },
};
// Runs the seller's own finish until `act` stops it, before the delivery evidence is signed or right before its CREATE is, and undoes the stop.
async function stopOwnRun(w, act, signatures) {
  w.advance(PAST_LEASE_MS);
  let undo = null;
  const stop = () => { undo = act(w); };
  if (signatures === BOTH_SIGNED) w.beforeCreate(stop); else inOwnRun(w, () => true, stop);
  await w.sweep();
  await until('the run stops', () => undo !== null && w.seen.ended === 1);
  assertStillOpen(w, DELIVERED_ONLY, signatures);
  await undo();
}

// The entries the guard refuses from here on, in order, read as each refusal is built.

// The points at which the seller dies before its wallet was asked to sign the open step.

// What is there of a paid order before each of those steps.

// The operator's lines about payments the seller holds, in order, as `{ jobId, reason }`.

// A paid order whose seller died before the step `open` was signed, once the buyer's session has ended.

// Sweeps until the operator has read why the payment is held, then twice more: the seller runs nothing and says it once.

// What a faulty report module answers at its call `n`, given the report of a correct one, whose size the Listing declares.

// Longer than an open order's report check waits before it starts.

// Reopen an evidenced payment from a seller that kept no first text.
// No Deliverable was signed or sent before these legacy diagnostic checks.

// Exercise the approval hook while the wallet's signing call is still ahead.

// Interrupt the session write itself. By default keep subsequent session writes unavailable until restart.

// The journal keeps the exact projection the node reader uses, including the fulfilment binding.

function inTransport(w, sql) {
  const db = new Database(transportPath(w.native.dataDirectory), { readonly: true });
  try { return db.prepare(sql).get(w.s.jobId)?.state; }
  finally { db.close(); }
}
const allocationOf = (w) => inTransport(w, 'SELECT state FROM kit_allocations WHERE jobId = ?');
const closureOf = (w) => inTransport(w, 'SELECT state FROM kit_terminal_closures WHERE jobId = ?');
// This seller signs no completed bundle. For a delivered ordinary order that answer is a 503, the same before and after its place is returned.
const NO_BUNDLE = 'operation_uncertain';
const askBundle = async (w) => refusalOf(await w.command(w.s, { route: PATHS.bundleRequest, requestId: 'TEST-bundle', payload: await w.payload(w.s, PATHS.bundleRequest) }));
// The host gives a finished order's place back with its next sweep.
const sweepsUntilReleased = (w) => until('a sweep gives the place back', () => { void w.sweep(); return allocationOf(w) === 'released'; }, 20_000);

for (const [stop, act] of Object.entries(STOPS)) {
  test(`${stop} before the signature of the delivery evidence stops the seller's own finish, and a later sweep signs once`, LONG, async (t) => {
    const w = await stoppedWorld(t);
    await stopOwnRun(w, act, 1);
    w.advance(PAST_LEASE_MS);
    await sweepFinishes(w);
    assertFinishedOnce(w);
  });
  test(`${stop} right before the send of the delivery evidence stops the seller's own finish, and a later sweep sends it once`, LONG, async (t) => {
    const w = await stoppedWorld(t);
    await stopOwnRun(w, act, BOTH_SIGNED);
    w.advance(PAST_LEASE_MS);
    await sweepFinishes(w);
    assertFinishedOnce(w);
    assert.equal(w.seen.runs, 2, 'one run stopped, one finished');
  });
}

test('the seller returns the allocation of a kept ordinary payment after both records read back without delivery evidence', LONG, async t => {
  const w = await expiryWorld(t, { capabilities: built => ({ ...built, deliveryEvidenceEnabled: false }) });
  const allocation = () => allocationOf(w);
  w.native.faults.walletSignature++;
  const first = await w.pay('first');
  assert.equal(first.json.result.answer.reason, 'name-index visibility does not establish authenticated absence');
  await workEnded(w);
  assert.deepEqual(w.effects(), { ...DELIVERED_ONLY, deliverable: 0, evidence: 0, evidenceSent: 0, evidenceSigned: 0 }, 'an ordinary order writes its payment evidence first');
  assert.equal(allocation(), 'live');
  // The wallet was asked and gave no answer, so the seller waits until its buyer asks again.
  w.advance(PAST_LEASE_MS);
  await w.pay('second');
  await workEnded(w);
  await sweepsUntilReleased(w);
  assert.equal(allocation(), 'released');
  assert.equal(closureOf(w), undefined, 'only a two-sided order is closed by the seller itself');
  assert.equal((await lookUp(w, 'second')).json.result.answer.delivery.status, 'delivery-ready');
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliveryEvidence: 0 });
  assert.equal(w.native.counts.resends, 0);
});

test('a finished ordinary order gives its place back while the operator\'s own session reader names no end', LONG, async (t) => {
  const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, contextSessionState: () => null }) });
  await w.pay('first');
  await workEnded(w);
  await assertReceipt(w, await lookUp(w, 'first'));
  for (let sweep = 0; sweep < 3; sweep++) { await w.sweep(); await pause(300); }
  await w.restart();
  assertFinishedOnce(w);
  assert.deepEqual([allocationOf(w), closureOf(w)], ['released', undefined]);
  assert.equal(await askBundle(w), NO_BUNDLE);
});

test('the seller keeps a payment allocation until its own run has written the delivery evidence, and the buyer still reads the finished order', LONG, async (t) => {
  let failing = true;
  const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor, publish: async (input, ...rest) => {
    if (failing && input.logicalAddress.startsWith('dacs4:evidence:')) throw new Error('TEST the delivery evidence cannot be written yet');
    return built.artifactAnchor.publish(input, ...rest);
  } } }) });
  const transportIdentity = { ...(await w.payload(w.s, PATHS.proposals)).transportIdentity };
  const read = (name) => w.command(w.s, { route: PATHS.state, requestId: `TEST-state-${name}`, payload: { transportIdentity } });
  const open = await read('open');
  assert.equal(open.status, 200, open.text);
  for (let sweep = 0; sweep < 2; sweep++) { await w.sweep(); await pause(300); }
  assert.deepEqual([allocationOf(w), closureOf(w)], ['live', undefined], 'an order that is not paid yet keeps its place');
  await w.pay('first');
  await workEnded(w);
  const missing = { ...ONE_OF_EACH, deliveryEvidence: 0 };
  assert.deepEqual([w.effects(), allocationOf(w), closureOf(w)], [missing, 'live', undefined]);
  w.advance(PAST_LEASE_MS);
  for (let sweep = 0; sweep < 3; sweep++) { await w.sweep(); await pause(300); }
  assert.deepEqual([w.effects(), allocationOf(w), closureOf(w)], [missing, 'live', undefined], 'the place is kept while the record is missing');
  failing = false;
  w.advance(2 * 60_000);
  await until('the seller writes the delivery evidence', () => {
    const { deliveryEvidence } = w.effects(), before = allocationOf(w);
    if (deliveryEvidence === 0) assert.equal(before, 'live', 'the place is not given back before the record is there');
    void w.sweep();
    return attempts(w).at(-1)?.status === 200;
  });
  await sweepsUntilReleased(w);
  assert.equal(closureOf(w), undefined, 'only a two-sided order is closed by the seller itself');
  assertFinishedOnce(w);
  await assertReceipt(w, await lookUp(w, 'first'));
  const closed = await read('closed');
  assert.deepEqual([closed.status, closed.json.result.answer], [200, open.json.result.answer], 'its buyer still reads the order');
  assert.equal(await askBundle(w), NO_BUNDLE);
  await assertReceipt(w, await w.pay('again'), 'a new payment command reads the stored answer');
  assertFinishedOnce(w);
});
