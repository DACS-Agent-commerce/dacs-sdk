// A payment the seller accepted whose work stopped before its last record was stored, and that no buyer asks about: the seller finishes
// it on its own, at its start and with its sweeps. It pays, delivers and resends nothing, signs the delivery evidence at most once and
// only when none was ever signed, and leaves everything that is not clear open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ARTIFACT_SEPARATORS } from '@kynesyslabs/dacs';
import { assertInProgress, assertReceipt, atRead, attempts, crashHere, expiryWorld, fencedWorld, HOLDS, lookUp, ONE_OF_EACH, PAST_LEASE_MS,
  PAYMENT_ANSWER_WAIT_MS, POINTS, SESSION_MS } from './helpers/payment-expiry-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';

const { KitOperationGuardError, setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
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
// attempt, and so does the recovery of a buyer's question, which `asked` counts.
function watched() {
  const seen = { problems: [], runs: 0, ended: 0, asked: 0, hold: null };
  return { seen, onAgent: (agent) => {
    const { openDeliveryProblem, reconcileTransport } = agent;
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
function holdNext(t, w) {
  let release;
  w.seen.hold = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  return () => { w.seen.hold = null; release(); };
}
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
const finished = (w) => until('the seller finishes the payment', () => attempts(w).at(-1)?.status === 200);
// Sweeps until the payment is finished, as the host does every minute: a sweep that comes while an earlier one still looks starts nothing.
// The clock stands still, so a run that did not finish the payment is not started again.
async function sweepFinishes(w) {
  await until('a sweep finishes the payment', () => {
    void w.sweep();
    return attempts(w).at(-1)?.status === 200;
  });
}
// Sweeps once and waits until the seller has looked at its open payment again and any run it started has ended.
async function sweepLooks(w) {
  const { length } = w.seen.problems;
  await until('a sweep looks at the payment', () => { void w.sweep(); return w.seen.problems.length > length; });
  await pause(100);
  await until('its run ends', () => w.seen.ended === w.seen.runs);
}
const assertFinishedOnce = (w) => {
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.equal(w.counts.evidenceSignatures, BOTH_SIGNED, 'each evidence was signed once');
  assert.equal(w.native.counts.resends, 0, 'nothing was sent again');
};
const assertStillOpen = (w, effects = DELIVERED_ONLY, signatures = 1) => {
  assert.deepEqual([w.effects(), w.counts.evidenceSignatures], [effects, signatures]);
  assert.equal(attempts(w).some((end) => end?.status === 200), false, 'the payment stays open');
};

test('a delivery cut by a clock jump is finished by the next sweep after its lease, with nobody asking', LONG, async (t) => {
  const w = await stoppedWorld(t);
  await w.sweep();
  await pause(300);
  assert.deepEqual([w.seen.problems, attempts(w)], [[], [null]], 'nothing is touched while the attempt\'s lease runs');
  w.advance(PAST_LEASE_MS);
  await sweepFinishes(w);
  assertFinishedOnce(w);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }]);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a restarted seller finishes it at its start', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  assertFinishedOnce(w);
  await assertReceipt(w, await w.pay('later'));
});

test('a buyer whose session has ended reads the receipt of a payment the seller finished afterwards', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(SESSION_MS);
  await sweepFinishes(w);
  assertFinishedOnce(w);
  const signed = w.counts.delegatedSignatures;
  await assertReceipt(w, await lookUp(w, 'first'));
  assert.equal(w.counts.delegatedSignatures, signed, 'the lookup signed no request');
  assertFinishedOnce(w);
});

test('two sweeps at once sign once', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  await Promise.all([w.sweep(), w.sweep()]);
  await finished(w);
  await sweepsDone(w);
  assert.equal(w.seen.runs, 1);
  assertFinishedOnce(w);
});
async function sweepsDone(w) { await w.sweep(); await pause(300); }

test('a question while a sweep finishes the payment is answered that it is in progress, and one signature is made', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  const release = holdNext(t, w);
  await until('the sweep has its attempt', () => { void w.sweep(); return w.seen.runs === 1; });
  assert.deepEqual(attempts(w), [{ status: null }, null]);
  await assertInProgress(w, await w.pay('asked'));
  release();
  await finished(w);
  assertFinishedOnce(w);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }]);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a sweep while a question finishes the payment starts nothing, and one signature is made', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  const release = holdNext(t, w), { asked: before } = w.seen, asked = w.pay('asked');
  await until('the question has its attempt', () => w.seen.asked === before + 1);
  await sweepsDone(w);
  assert.deepEqual([attempts(w), w.seen.problems], [[{ status: null }, null], []], 'the sweep leaves the running question alone');
  release();
  const answer = await asked;
  assert.equal(answer.status, 200, answer.text);
  await finished(w);
  await sweepsDone(w);
  assert.equal(w.seen.runs, 0);
  assertFinishedOnce(w);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }]);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a payment whose delivery is not on chain stays open, and the seller delivers nothing on its own', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  const held = HOLDS['between the evidence and the delivery'](w), first = w.pay('first');
  await held.reached;
  const back = crashHere(w);
  held.release();
  await first.catch(() => {});
  back();
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await sweepLooks(w);
  assertStillOpen(w, { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
  assert.deepEqual([w.seen.runs, attempts(w)], [0, [null]], 'the buyer lost no attempt');
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

// Stops the seller in its own finish at the first chain read after `when()` holds, by `act`.
const inOwnRun = (w, when, act) => atRead(w, () => w.seen.runs > w.seen.ended && when(), act);

test('a seller that dies right after it signed the delivery evidence signs no other one', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  let back = null;
  w.signing.afterSignature = () => { back = crashHere(w); };
  await w.sweep();
  await until('the seller dies', () => back !== null && w.seen.ended === 1);
  back();
  assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await sweepLooks(w);
  assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
  assert.equal(w.seen.runs, 1, 'it only reads');
});

test('delivery evidence that was sent before the stop is only read back', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  let back = null;
  atRead(w, POINTS['after the delivery and before the answer'](w), () => { back = crashHere(w); });
  await w.pay('first').catch(() => {});
  back();
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  assertFinishedOnce(w);
});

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
for (const [stop, act] of Object.entries(STOPS)) {
  test(`${stop} before the signature of the delivery evidence stops the seller's own finish, and a later sweep signs once`, LONG, async (t) => {
    const w = await stoppedWorld(t);
    await stopOwnRun(w, act, 1);
    w.advance(PAST_LEASE_MS);
    await sweepFinishes(w);
    assertFinishedOnce(w);
  });
  test(`${stop} right before the send of the delivery evidence stops the seller's own finish, and no later sweep sends it`, LONG, async (t) => {
    const w = await stoppedWorld(t);
    await stopOwnRun(w, act, BOTH_SIGNED);
    w.advance(PAST_LEASE_MS);
    await sweepLooks(w);
    assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
    assert.equal(w.seen.runs, 1, 'it only reads');
  });
}

test('delivery evidence that the seller signed on its own and could not send is sent once by the buyer\'s next question', LONG, async (t) => {
  const w = await stoppedWorld(t);
  await stopOwnRun(w, STOPS['a KILL file'], BOTH_SIGNED);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a KILL file that is there before the sweep keeps the seller from starting', LONG, async (t) => {
  const w = await stoppedWorld(t), kill = join(w.native.dataDirectory, 'KILL');
  w.advance(PAST_LEASE_MS);
  writeFileSync(kill, '');
  try { await sweepsDone(w); } finally { rmSync(kill); }
  assert.deepEqual([w.seen.problems, w.seen.runs, attempts(w)], [[], 0, [null]]);
  assertStillOpen(w);
});

// The entries the guard refuses from here on, in order, read as each refusal is built.
function refusedEntries(t) {
  const entries = [];
  Object.defineProperty(KitOperationGuardError.prototype, 'entry', { configurable: true, set(value) {
    entries.push(value);
    Object.defineProperty(this, 'entry', { value, writable: true, enumerable: true, configurable: true });
  } });
  t.after(() => { delete KitOperationGuardError.prototype.entry; });
  return entries;
}
function reservations(w) {
  const db = new Database(transportPath(w.native.dataDirectory), { readonly: true });
  try { return db.prepare('SELECT * FROM kit_reservations ORDER BY rowid').all(); } finally { db.close(); }
}

test('while the kit operation guard refuses, the seller\'s own finish stores, signs and sends nothing', LONG, async (t) => {
  const w = await stoppedWorld(t), refused = refusedEntries(t);
  w.advance(PAST_LEASE_MS);
  const kept = () => [w.effects(), attempts(w), w.counts.evidenceSignatures, w.counts.responseSignatures, w.counts.journalRows, reservations(w), w.agent().durableSessionOf(w.s.jobId)],
    before = structuredClone(kept());
  setGuard('off');
  try {
    await sweepLooks(w);
    await until('the guard refuses the first run', () => refused.length === 1);
    // A sweep looks again only when the run before it has ended.
    w.advance(PAST_LEASE_MS);
    await sweepLooks(w);
    await until('the guard refuses the second run', () => refused.length === 2);
    await pause(100);
  } finally { setGuard('testnet-tp1'); }
  assert.deepEqual(w.seen.problems.slice(0, 2), [null, null], 'only the guard is in the way');
  assert.deepEqual(refused, ['reserveCoordinated', 'reserveCoordinated'], 'each run reached the guard, and it refused the reservation');
  assert.deepEqual([w.seen.runs, kept()], [0, before]);
  w.advance(PAST_LEASE_MS);
  await sweepFinishes(w);
  assertFinishedOnce(w);
});

test('a clock set back keeps the payment open until its lease has run out', LONG, async (t) => {
  const w = await stoppedWorld(t), at = w.native.clock();
  w.native.setClock(at - 3_600_000);
  await sweepsDone(w);
  assert.deepEqual([w.seen.problems, attempts(w)], [[], [null]]);
  w.native.setClock(at + PAST_LEASE_MS);
  await sweepFinishes(w);
  assertFinishedOnce(w);
});

test('an order kept by an earlier version, which recorded no evidence signature, stays open for the buyer\'s question', LONG, async (t) => {
  const w = await stoppedWorld(t);
  w.advance(PAST_LEASE_MS);
  await w.native.workWithout(w.s, 'deliveryEvidenceRecord');
  await sweepLooks(w);
  assertStillOpen(w);
  assert.deepEqual([w.seen.runs, attempts(w)], [0, [null]], 'the buyer lost no attempt');
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

// What the wallet journal answers about the delivery evidence, when it cannot show that none was ever approved, signed or sent.
for (const [label, answer] of Object.entries({
  'a missing': async () => ({ status: 'absent', reason: 'TEST no row, and nothing shows that there never was one' }),
  'an unreadable': async () => { throw new Error('TEST the wallet journal cannot be read'); },
  'a damaged': async () => ({ status: 'rejected', reason: 'TEST the wallet journal row is damaged' }),
})) {
  test(`${label} record of the delivery evidence proves nothing: the payment stays open`, LONG, async (t) => {
    let failing = true;
    const w = await stoppedWorld(t, { capabilities: (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor,
      readRetained: async (query, ...rest) => (failing && query.artifactKind === 'SettlementEvidence' && query.logicalAddress.startsWith('dacs4:evidence:') ? answer() : built.artifactAnchor.readRetained(query, ...rest)) } }) });
    w.advance(PAST_LEASE_MS);
    await sweepLooks(w);
    assertStillOpen(w);
    assert.deepEqual([w.seen.runs, attempts(w)], [0, [null]], 'nothing was reserved');
    failing = false;
    await sweepFinishes(w);
    assertFinishedOnce(w);
  });
}
