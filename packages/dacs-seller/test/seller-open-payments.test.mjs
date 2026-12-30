// A payment the seller accepted whose work stopped before its last record was stored, and that no buyer asks about: the seller finishes
// it at its start and with its sweeps. Each new write needs proof that the step is still unsigned. Unclear outcomes stay open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './helpers/delegated-payment-evidence-cases.mjs';
import { adapterWorld, assertNothingSent, evidenceInput } from '../../dacs-client/test/helpers/payment-evidence-adapter-world.mjs';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { readUnsignedStep } from '../src/dacs/seller-unsigned-step.mjs';
import { createNativeDemDeliveryCapability, provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createDevnetPurchasedReportProducer } from '../src/devnet-demo/deliverable.mjs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../src/dacs/seller-durable-state.mjs';
import { ARTIFACT_SEPARATORS, canonicalize, createFsSellerReceiptStore, sha256Hex } from '@kynesyslabs/dacs';
import { assertInProgress, assertReceipt, atRead, attempts, crashHere, expiryWorld, fencedWorld, HOLDS, lookUp, ONE_OF_EACH, PAST_LEASE_MS,
  PAYMENT_ANSWER_WAIT_MS, SESSION_MS } from './helpers/payment-expiry-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';

const { KitOperationGuardError, setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
const { operatorClosingError } = await import('../src/devnet-demo/operator-approval.mjs');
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
  await until('its look ends', () => w.seen.looking === 0);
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

test('a sweep delivers once when the seller stops between payment evidence and delivery', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  // This ordinary seller writes payment evidence first. Stop the next wallet send.
  const held = w.holdSend(), first = w.pay('first');
  await held.reached;
  const back = crashHere(w);
  held.release();
  await first.catch(() => {});
  back();
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  assertFinishedOnce(w);
  assert.deepEqual([w.seen.runs, attempts(w)], [1, [{ status: null }, { status: 200 }]], 'one recovery completes the payment');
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
  atRead(w, () => w.effects().deliveryEvidence === 1, () => { back = crashHere(w); });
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
  test(`${stop} before the delivery evidence CREATE lets a later sweep publish it once on unsigned proof`, LONG, async (t) => {
    const w = await stoppedWorld(t);
    await stopOwnRun(w, act, BOTH_SIGNED);
    w.advance(PAST_LEASE_MS);
    await sweepFinishes(w);
    assertFinishedOnce(w);
    assert.equal(w.seen.runs, 2, 'one more run publishes the unsigned CREATE');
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
      unsignedProof: async (query) => (failing && query.logicalAddress.startsWith('dacs4:evidence:') ? answer() : built.artifactAnchor.unsignedProof(query)),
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

// The points at which the seller dies before its wallet was asked to sign the open step.
const CUTS = {
  'payment evidence': (w) => () => w.native.counts.walletSignatures === 0 && w.agent().durableSessionOf(w.s.jobId)?.nativeEvidenceWork !== undefined,
  'Deliverable': (w) => () => w.effects().evidence === 1 && w.effects().deliverable === 0,
};
// What is there of a paid order before each of those steps.
const BEFORE = {
  'payment evidence': { ...ONE_OF_EACH, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 },
  'Deliverable': { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 },
};
// The operator's lines about payments the seller holds, in order, as `{ jobId, reason }`.
function heldLines(t) {
  const lines = [], start = 'seller-payment: an accepted payment stays held: ', { write } = fs;
  t.mock.method(fs, 'write', (fd, text, ...rest) => {
    if (fd === 2 && String(text).startsWith(start)) lines.push(JSON.parse(String(text).slice(start.length)));
    return write.call(fs, fd, text, ...rest);
  });
  return lines;
}
async function watchedWorld(t, options = {}) {
  const lines = heldLines(t), { seen, onAgent } = watched();
  return { ...await expiryWorld(t, { onAgent, ...options }), seen, lines };
}
// A paid order whose seller died before the step `open` was signed, once the buyer's session has ended.
async function unsignedWorld(t, open, options) {
  const w = await watchedWorld(t, options);
  let back = null;
  atRead(w, CUTS[open](w), () => { back = crashHere(w); });
  await w.pay('first').catch(() => {});
  assert.notEqual(back, null, 'the seller died');
  back();
  assertStillOpen(w, BEFORE[open]);
  w.advance(SESSION_MS);
  return w;
}
// Sweeps until the operator has read why the payment is held, then twice more: the seller runs nothing and says it once.
async function assertHeldWithOneLine(w, effects, reason) {
  await until('the operator reads why', () => { void w.sweep(); return w.lines.length > 0; }, 60_000);
  for (let sweeps = 0; sweeps < 2; sweeps++) await sweepLooks(w);
  assertStillOpen(w, effects);
  assert.deepEqual([w.seen.runs, w.lines], [0, [{ jobId: w.s.jobId, reason }]]);
}

for (const open of Object.keys(CUTS)) {
  test(`once the session has ended, a payment whose ${open} was never signed is run by the seller, and everything is signed and sent once`, LONG, async (t) => {
    const w = await unsignedWorld(t, open);
    await w.restart();
    await finished(w);
    assertFinishedOnce(w);
    await assertReceipt(w, await lookUp(w, 'first'));
    await w.restart();
    await sweepsDone(w);
    assertFinishedOnce(w);
    assert.deepEqual([w.seen.runs, w.lines], [1, []]);
  });
}

test('payment evidence whose approval nobody gave during the session is asked for again by the seller after it, and signed and sent once', LONG, async (t) => {
  const operator = { asked: 0, approves: false }, hold = { approval: { release: async () => {} } };
  const approveAhead = async () => {
    operator.asked++;
    if (!operator.approves) throw operatorClosingError('approval_ask_expired');
    return hold;
  };
  const w = await watchedWorld(t, { nativeOptions: { walletApprovals: { approveAhead, approveSendAhead: async () => hold } } });
  for (const name of ['first', 'second']) await w.pay(name);
  assertStillOpen(w, BEFORE['payment evidence']);
  await sweepLooks(w);
  assert.deepEqual([operator.asked, w.seen.runs], [2, 0], 'the buyer\'s commands run the payment while its session lives');
  w.advance(SESSION_MS);
  operator.approves = true;
  await sweepFinishes(w);
  assertFinishedOnce(w);
  assert.deepEqual([operator.asked, w.seen.runs, w.lines], [3, 1, []]);
  await assertReceipt(w, await lookUp(w, 'first'));
});

for (const [label, fault, effects] of [
  ['did not answer', 'walletSignature', BEFORE['payment evidence']],
  ['signed, with its send refused', 'walletBroadcast', { ...BEFORE['payment evidence'], evidenceSigned: 1, evidenceSent: 1 }],
]) {
  test(`payment evidence that the wallet was asked for and ${label} stays held after the session, and the operator reads why once`, LONG, async (t) => {
    const w = await watchedWorld(t);
    w.native.faults[fault] = 1;
    await w.pay('first');
    w.advance(SESSION_MS);
    await assertHeldWithOneLine(w, effects, 'the wallet was asked to sign the payment evidence');
  });
}

test('an order that keeps no record of its payment evidence\'s signature stays held after the session, and the operator reads why once', LONG, async (t) => {
  const w = await unsignedWorld(t, 'payment evidence');
  await w.native.workWithout(w.s, 'evidenceSignRecord');
  await assertHeldWithOneLine(w, BEFORE['payment evidence'], 'the order keeps no record of whether its payment evidence was signed');
});

for (const [label, answer, reason] of [
  ['a missing', async () => ({ status: 'absent', reason: 'TEST no row, and nothing shows that there never was one' }), 'the Deliverable may have been signed before'],
  ['an unreadable', async () => { throw new Error('TEST the wallet journal cannot be read'); }, 'the record of the Deliverable cannot be read'],
]) {
  test(`${label} record of the Deliverable proves nothing: the payment stays held after the session until the record is read`, LONG, async (t) => {
    let failing = true;
    const w = await unsignedWorld(t, 'Deliverable', { capabilities: (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor,
      readRetained: async (query, ...rest) => (failing && query.artifactKind === 'Deliverable' ? answer() : built.artifactAnchor.readRetained(query, ...rest)) } }) });
    await assertHeldWithOneLine(w, BEFORE.Deliverable, reason);
    failing = false;
    await sweepFinishes(w);
    assertFinishedOnce(w);
    assert.equal(w.lines.length, 1);
  });
}

test('a read of the open step that the host\'s close cuts tells the operator nothing, and the seller runs the payment after its restart', LONG, async (t) => {
  let cut = null, undo = null;
  const w = await unsignedWorld(t, 'Deliverable', { capabilities: (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor, readRetained: async (query, options) => {
    if (cut !== null && query.artifactKind === 'Deliverable') { const close = cut; cut = null; close(); await until('the host cuts the read', () => options.signal.aborted, 30_000); }
    return built.artifactAnchor.readRetained(query, options);
  } } }) });
  cut = () => { undo = STOPS['the host\'s close'](w); };
  await until('a sweep reads the open step', () => { void w.sweep(); return undo !== null; });
  await undo();
  await finished(w);
  assertFinishedOnce(w);
  assert.deepEqual([w.seen.runs, w.lines], [1, []]);
});

// What a faulty report module answers at its call `n`, given the report of a correct one, whose size the Listing declares.
const MODULE_FAULTS = {
  'a report that is no JSON': (report) => ({ ...report, content: { ...report.content, text: Number.NaN } }),
  'other text at each call': (report, n) => ({ ...report, content: { ...report.content, text: String(n).padStart(report.content.text.length, 'x') } }),
  'a failure at every second call': (report, n) => { if (n % 2 === 0) throw new Error('TEST module text'); return report; },
};
// Longer than an open order's report check waits before it starts.
const AFTER_OPEN_CHECK_MS = 2_500;

// Reopen an evidenced payment from a seller that kept no first text.
// No Deliverable was signed or sent before these legacy diagnostic checks.
async function withoutFirstReport(w) {
  const include = w.native.node.nextBlock();
  await w.pay('legacy');
  assertStillOpen(w, SENT);
  include();
  assertStillOpen(w, EVIDENCED);
  await w.native.workWithout(w.s, 'reportDraft');
  w.advance(PAST_LEASE_MS);
}

test('the sweep saves its first paid report before the buyer returns and never asks for new text', LONG, async (t) => {
  const answers = [];
  const w = await beforeDelivery(t, { capabilities: (built) => ({ ...built, deliverableProducer: (input) => {
    const report = built.deliverableProducer(input);
    if (input.settlementId === 'demos:' + '0'.repeat(64)) return report;
    const value = MODULE_FAULTS['other text at each call'](report, answers.length + 1);
    answers.push(canonicalize(value));
    return value;
  } }) });
  assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), null);
  assert.equal(answers.length, 1);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.reportDraft, answers[0]);
  assertStillOpen(w, EVIDENCED);
  await w.restart();
  await assertReceipt(w, await w.pay('second'));
  assertFinishedOnce(w);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).deliverySentReport.canonical, answers[0]);
  assert.equal(answers.length, 1);
});

test('a paid delivery held by a report module that changes its answer between two calls tells the operator once for each state, and delivers once after the correction', LONG, async (t) => {
  let fault = null, calls = 0;
  const told = [], { write } = fs, setFault = (label) => { fault = MODULE_FAULTS[label] ?? null; calls = 0; };
  t.mock.method(fs, 'write', (fd, text, ...rest) => {
    if (fd === 2 && String(text).startsWith('seller-deliverable:')) told.push(String(text));
    return write.call(fs, fd, text, ...rest);
  });
  const details = () => told.map((line) => JSON.parse(line.slice(line.indexOf('{'))).detail);
  setFault('other text at each call');
  const w = await watchedWorld(t, { capabilities: (built) => ({ ...built, deliverableProducer: (input) => {
    const report = built.deliverableProducer(input);
    return fault === null ? report : fault(report, ++calls);
  } }) });
  // The check of a repeated commitment request asks the module once, which does not show that it answers the same text again. A restarted
  // seller has no earlier check to wait for. It comes before any payment, whose own checks at a restart would ask the module too.
  await w.restart();
  const commitments = DACS_SELLER_HTTP_PATHS.commitments, before = calls;
  const repeated = await w.command(w.s, { route: commitments, requestId: 'TEST-commitment-again', payload: await w.payload(w.s, commitments) });
  assert.equal(repeated.status, 200, repeated.text);
  await until('the module is checked', () => calls > before);
  await pause(AFTER_OPEN_CHECK_MS);
  assert.equal(calls, before + 1, 'the module is checked once');
  assert.deepEqual(details(), [], 'one answer does not show that the report varies');
  await withoutFirstReport(w);
  for (const name of ['first', 'second']) await w.pay(name);
  assertStillOpen(w, BEFORE.Deliverable);
  assert.deepEqual(details(), ['report-varies'], 'the first held delivery tells the operator, and the second one adds nothing');
  assert.match(told[0], new RegExp(`open order deliverable check failed.*"jobId":"${w.s.jobId}"`));

  await w.pay('third');
  assert.deepEqual(details(), ['report-varies']);

  setFault('a report that is no JSON');
  for (const name of ['fourth', 'fifth']) await w.pay(name);
  assert.deepEqual(details(), ['report-varies', 'report-invalid']);

  setFault('a failure at every second call');
  for (const name of ['sixth', 'seventh']) await w.pay(name);
  w.advance(SESSION_MS);
  await sweepLooks(w);
  assert.equal(w.seen.runs, 1, 'after the session the seller runs the payment itself');
  assertStillOpen(w, BEFORE.Deliverable);
  assert.deepEqual(details(), ['report-varies', 'report-invalid', 'producer-failed'], 'a new state is told once, whoever asks');
  assert.equal(told.some((line) => line.includes('TEST module text')), false, 'the module\'s own text is not logged');

  setFault('none');
  w.advance(SESSION_MS);
  await sweepFinishes(w);
  assertFinishedOnce(w);
  assert.deepEqual([details().length, w.lines], [3, []]);
  await assertReceipt(w, await lookUp(w, 'first'));
});

// Exercise the approval hook while the wallet's signing call is still ahead.
function approvalEvents(onEvent) {
  const hold = { approval: { release: async () => {} } };
  return {
    onEvent: (step, detail) => { if (step !== 'workSaved') return onEvent(step, detail); },
    walletApprovals: {
      approveAhead: async () => { await onEvent('approval'); return hold; },
      approveSendAhead: async () => hold,
    },
  };
}

test('a buyer command and a sweep share one payment evidence attempt', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.nativeEvidenceWork?.anchorAttempts === 1);
  const w = await watchedWorld(t, { capabilities: stop.capabilities });
  await w.pay('first').catch(() => {});
  stop.restore();
  w.advance(PAST_LEASE_MS);
  const release = holdNext(t, w);
  const pass = w.agent().newPaymentPass()();
  await until('the sweep has the payment claim', () => w.seen.runs === 1);
  await assertInProgress(w, await w.pay('during'));
  assertStillOpen(w, BEFORE['payment evidence']);
  release();
  await pass;
  await finished(w);
  await w.restart();
  await assertReceipt(w, await lookUp(w, 'first'));
  assertFinishedOnce(w);
});

test('a wallet call in a sweep waits for evidence readback across a restart and a buyer command', LONG, async (t) => {
  let approvals = 0, discarded;
  const w = await watchedWorld(t, { nativeOptions: approvalEvents((step, detail) => {
    if (step === 'approval' && ++approvals === 1) throw Object.assign(new Error('TEST waiting'), { code: 'approval_required' });
    if (step === 'walletSigned' && !discarded) {
      discarded = detail.bytesHash;
      throw new Error('TEST signing answer unavailable');
    }
  }) });
  await w.pay('first');
  w.advance(PAST_LEASE_MS);
  await w.agent().newPaymentPass()();
  const held = { ...BEFORE['payment evidence'], evidenceSigned: 1 };
  assertStillOpen(w, held);
  await w.restart();
  await w.agent().newPaymentPass()();
  assertStillOpen(w, held);
  const { receive } = w.native.node, sent = [];
  w.native.node.receive = bytes => { sent.push(sha256Hex(bytes)); return receive(bytes); };
  await assertReceipt(w, await w.pay('later'));
  assert.equal(approvals, 3, 'the buyer asks the original wallet');
  assert.ok(discarded && sent.length === 1 && sent[0] !== discarded);
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, evidenceSigned: 2 });
  assert.equal(w.counts.evidenceSignatures, BOTH_SIGNED);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.evidenceSigning, true);
  assert.equal(w.seen.runs, 1);
});

test('the first payment evidence signature waits for a successful checkpoint save', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.nativeEvidenceWork?.evidenceSigning === true);
  const w = await watchedWorld(t, { capabilities: stop.capabilities });
  await w.pay('first').catch(() => {});
  stop.restore();
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.equal(work.anchorAttempts, 1);
  assert.equal(work.evidenceSigning, undefined);
  assertStillOpen(w, BEFORE['payment evidence']);
  w.advance(PAST_LEASE_MS);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a buyer command completes payment when the error save keeps the signing checkpoint', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.nativeEvidenceWork?.evidenceSigning === true, true);
  const w = await watchedWorld(t, { capabilities: stop.capabilities });
  await w.pay('first');
  stop.restore();
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.deepEqual([work.anchorAttempts, work.evidenceSigning, work.anchorOutcome], [1, true, 'not-sent']);
  assertStillOpen(w, BEFORE['payment evidence']);
  await w.restart();
  w.advance(PAST_LEASE_MS);
  await w.agent().newPaymentPass()();
  assertStillOpen(w, BEFORE['payment evidence']);
  assert.equal(w.seen.runs, 0);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

test('a buyer command recovers the retained wallet answer after the signing call ends without an answer', LONG, async (t) => {
  let retained;
  const w = await watchedWorld(t, { nativeOptions: {
    walletApprovals: {
      approveAhead: async () => retained ? { answer: retained } : { approval: { release: async () => {} } },
      approveSendAhead: async () => ({ approval: { release: async () => {} } }),
    },
    onEvent(step) { if (step === 'walletSigned') throw new Error('TEST awaiting wallet readback'); },
  } });
  const { create } = w.native.node;
  w.native.node.create = (...args) => {
    const signed = create(...args);
    retained = { signedTransaction: JSON.stringify(signed), nonce: signed.content.nonce, txHash: signed.hash };
    return signed;
  };
  await w.pay('first');
  assertStillOpen(w, { ...BEFORE['payment evidence'], evidenceSigned: 1 });
  await w.restart();
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

for (const field of ['evidenceSignRecord', 'journalVersion']) {
  test(`a buyer command finishes a checkpoint saved before its first wallet attempt without ${field}`, LONG, async (t) => {
    const stop = stopSessionSave((s) => s.nativeEvidenceWork?.anchorAttempts === 1);
    const w = await watchedWorld(t, { capabilities: stop.capabilities });
    await w.pay('first').catch(() => {});
    stop.restore();
    await w.native.workWithout(w.s, field);
    assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorAttempts, 0);
    w.advance(PAST_LEASE_MS);
    await w.agent().newPaymentPass()();
    assert.equal(w.seen.runs, 0);
    assertStillOpen(w, BEFORE['payment evidence']);
    await assertReceipt(w, await w.pay('later'));
    assertFinishedOnce(w);
  });
}

async function waitingApproval(t, { onEvent, capabilities, walletTimeoutMs } = {}) {
  const { seen, onAgent } = watched();
  let waiting = true;
  const w = await expiryWorld(t, { onAgent, capabilities, nativeOptions: { ...(walletTimeoutMs ? { walletTimeoutMs } : {}), ...approvalEvents((step) => {
    if (!waiting) onEvent?.(step);
    if (waiting && step === 'approval') throw Object.assign(new Error('approval ended before signing'), { code: 'operator_closing' });
  }) } });
  await w.pay('first');
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorError.code, 'operator_closing');
  assert.equal(w.effects().evidenceSigned, 0);
  waiting = false;
  w.advance(3_600_001);
  return { ...w, seen };
}

test('the seller completes an unsigned payment approval in a later hour after the session ends', LONG, async (t) => {
  const w = await waitingApproval(t);
  await w.restart();
  await finished(w);
  assertFinishedOnce(w);
  await sweepsDone(w);
  assertFinishedOnce(w);
  assert.equal(w.seen.runs, 1);
});

test('an open sign line keeps payment evidence unsigned until a sweep can deliver once', LONG, async (t) => {
  const { seen, onAgent } = watched();
  const wallet = await adapterWorld(t), input = evidenceInput(wallet);
  let open = true, asks = 0;
  const world = await expiryWorld(t, { onAgent, nativeOptions: approvalEvents((step) => {
    if (step !== 'approval') return;
    asks++;
    if (open) {
      wallet.approval.script.push(() => { throw Object.assign(new Error('TEST busy'), { code: 'approval_refused', reason: 'sign-authorization-open' }); });
      return wallet.adapter.approveAhead(input);
    }
  }) });
  const w = { ...world, seen };
  await w.pay('first');
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorError.code, 'approval_required');
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  assert.deepEqual([asks, w.effects().evidenceSigned, w.effects().evidenceSent, w.effects().deliverable], [2, 0, 0, 0]);
  assert.equal(wallet.approval.prepared.length, 2);
  assert.equal(wallet.innerSigns.length, 0);
  assertNothingSent(wallet);
  open = false;
  w.advance(PAST_LEASE_MS);
  await sweepFinishes(w);
  await sweepsDone(w);
  assert.equal(asks, 3);
  assertFinishedOnce(w);
});

test('the first wallet attempt after a payment checkpoint uses the saved evidence once', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.nativeEvidenceWork?.anchorAttempts === 1);
  const { seen, onAgent } = watched();
  const world = await expiryWorld(t, { onAgent, capabilities: stop.capabilities }), w = { ...world, seen };
  await w.pay('first').catch(() => {});
  stop.restore();
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.deepEqual([work.anchorAttempts, work.anchorOutcome, work.anchorAnswer], [0, 'not-sent', undefined]);
  assert.deepEqual([w.counts.evidenceSignatures, w.effects().evidenceSigned, w.effects().evidenceSent], [1, 0, 0]);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  await sweepsDone(w);
  assert.equal(seen.runs, 1);
  assert.deepEqual(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.evidence, work.evidence);
  assertFinishedOnce(w);
});

test('a sweep finishes a payment stopped during its first approval without an anchorError', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.nativeEvidenceWork?.anchorAttempts === 1 && s.nativeEvidenceWork.anchorError);
  const { seen, onAgent } = watched();
  let asked = false;
  const world = await expiryWorld(t, { onAgent, capabilities: stop.capabilities, nativeOptions: approvalEvents((step) => {
    if (step !== 'approval' || asked) return;
    asked = true;
    throw Object.assign(new Error('TEST approval interrupted'), { code: 'operator_closing' });
  }) });
  const w = { ...world, seen };
  await w.pay('first').catch(() => {});
  stop.restore();
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.deepEqual([asked, work.anchorAttempts, work.anchorOutcome, work.anchorError], [true, 1, 'not-sent', undefined]);
  assert.deepEqual([w.effects().evidenceSigned, w.effects().evidenceSent], [0, 0]);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  assert.equal(seen.runs, 1);
  assertFinishedOnce(w);
  await sweepsDone(w);
  await assertReceipt(w, await w.pay('later'));
  assertFinishedOnce(w);
});

for (const field of ['walletJournal', 'journalVersion']) {
  test(`an approval without its ${field} stays open`, LONG, async (t) => {
    const w = await waitingApproval(t);
    await w.native.workWithout(w.s, field);
    await sweepLooks(w);
    assert.equal(w.seen.runs, 0);
    assert.equal(w.effects().evidenceSigned, 0);
  });
}

test('a proven unsigned Deliverable is submitted once in a later hour', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  const { controls } = w.native.anchors, { request } = controls;
  let waits = 0;
  controls.request = async (input) => {
    if (input.transaction.content.data[1].metadata.artifactKind !== 'Deliverable') return request(input);
    waits++;
    return { success: false, error: { code: 'operator_closing', message: 'approval deferred' } };
  };
  await w.pay('first');
  assert.equal(waits, 1);
  assertStillOpen(w, { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
  controls.request = request;
  w.advance(3_600_001);
  await sweepLooks(w);
  assertFinishedOnce(w);
  await sweepsDone(w);
  assertFinishedOnce(w);
});

test('a custom delivery without a recorded journal stays held after submission', LONG, async (t) => {
  let submissions = 0;
  const { seen, onAgent } = watched();
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-open-delivery',
    submitAuthorized: async () => { submissions++; return { status: 'indeterminate', reason: 'TEST awaiting approval' }; },
    reconcile: async () => ({ status: 'absent', reason: 'TEST no delivery recorded' }),
    read: async () => provenUnsignedAbsence('TEST unsigned'),
    verifyReceipt: async () => 'invalid',
  });
  const world = await expiryWorld(t, { onAgent, capabilities: (built) => ({ ...built, nativeDemDelivery }) });
  const w = { ...world, seen };
  await w.pay('first');
  assert.equal(submissions, 1);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).deliveryWalletJournal, undefined);
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  assert.match(seen.problems.at(-1), /wallet_journal_changed/);
  assert.deepEqual([seen.runs, submissions], [0, 1]);
  assertStillOpen(w, EVIDENCED);
});

test('a sweep finishes a completed evidence signature before the delivery-ready save', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.deliveryReady !== undefined);
  const { seen, onAgent } = watched();
  const world = await expiryWorld(t, { onAgent, capabilities: stop.capabilities }), w = { ...world, seen };
  await w.pay('first').catch(() => {});
  stop.restore();
  const session = w.agent().durableSessionOf(w.s.jobId);
  assert.ok(session.deliveryEvidenceSigning.bytesHash);
  assert.equal(session.deliveryReady, undefined);
  assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
  w.advance(PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  await sweepsDone(w);
  assert.equal(seen.runs, 1);
  assertFinishedOnce(w);
});

test('a saved delivery evidence signature with proof of no CREATE is published once after restart', LONG, async (t) => {
  let stop = true, stopped = false;
  const w = await expiryWorld(t, { capabilities: (built) => {
    const { signer } = built;
    return { ...built, signer: { ...signer, integritySigner: { ...signer.integritySigner, sign(bytes) {
      if (stop && Buffer.from(bytes).includes('"deliveryEvidenceWork"')) {
        stopped = true;
        throw new Error('stop before the evidence publication checkpoint');
      }
      return signer.integritySigner.sign(bytes);
    } } } };
  } });
  await w.pay('first').catch(() => {});
  assert.equal(stopped, true);
  assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
  stop = false;
  w.advance(SESSION_MS + PAST_LEASE_MS);
  await w.restart();
  await finished(w);
  await sweepsDone(w);
  assertFinishedOnce(w);
});

function reportMessages(t) {
  const lines = [], { write } = fs;
  t.mock.method(fs, 'write', (fd, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, ...rest);
    if (String(rest[0]).startsWith('seller-deliverable:')) lines.push(String(rest[0]));
    if (typeof rest[1] === 'function') setImmediate(rest[1]);
  });
  return lines;
}

test('a native seller requires the report producer that checks open deliveries', async (t) => {
  const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
  const f = await commitmentFixture(t);
  await assert.rejects(f.open({ deliverableProducer: null }), /native demo artifacts and the genuine deliverable producer/);
});

test('the first sweep after a report repair finishes the verified order past its deadline', LONG, async (t) => {
  const lines = reportMessages(t), { seen, onAgent } = watched();
  let extra = false;
  const world = await expiryWorld(t, { onAgent, nativeOptions: { deadlineSecAfterCommit: 3600 },
    capabilities: (built) => ({ ...built, deliverableProducer: (input) => {
      const report = built.deliverableProducer(input);
      return extra ? { ...report, extra: true } : report;
    } }) });
  const w = { ...world, seen };
  extra = true;
  await w.pay('first');
  w.advance(3_600_001);
  const before = attempts(w);
  await sweepLooks(w);
  await sweepLooks(w);
  assertStillOpen(w, { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
  assert.equal(w.seen.runs, 0);
  assert.deepEqual(attempts(w), before);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /correct the service module/);
  assert.match(lines[0], /"declaredBytes":\d+/);
  assert.match(lines[0], /"measuredBytes":\d+/);
  extra = false;
  await sweepLooks(w);
  assertFinishedOnce(w);
  await sweepsDone(w);
  assertFinishedOnce(w);
});

const EVIDENCED = Object.freeze({ ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
const SENT = Object.freeze({ ...EVIDENCED, evidence: 0 });

test('an accepted payment evidence CREATE can enter a block between two sweeps', LONG, async (t) => {
  const w = await waitingApproval(t), include = w.native.node.nextBlock();
  await sweepLooks(w);
  assertStillOpen(w, SENT);
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorOutcome, 'sent');
  include();
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  assert.equal(w.seen.runs, 2);
  assertFinishedOnce(w);
  await sweepsDone(w);
  assertFinishedOnce(w);
});

async function beforeDelivery(t, options = {}) {
  const { seen, onAgent } = watched(), w = await expiryWorld(t, { onAgent, ...options });
  const include = w.native.node.nextBlock();
  await w.pay('first');
  assertStillOpen(w, SENT);
  include();
  assert.deepEqual(w.effects(), EVIDENCED);
  w.advance(PAST_LEASE_MS);
  return { ...w, seen };
}

test('two independent passes over the same paid command claim a single delivery', LONG, async (t) => {
  const w = await beforeDelivery(t), agent = w.agent(), { openDeliveryProblem } = agent;
  let arrive;
  const both = new Promise((resolve) => { arrive = resolve; });
  agent.openDeliveryProblem = async (jobId) => {
    const problem = await openDeliveryProblem(jobId);
    if (w.seen.problems.length === 2) arrive();
    await both;
    return problem;
  };
  await Promise.all([agent.newPaymentPass()(), agent.newPaymentPass()()]);
  assert.deepEqual(w.seen.problems, [null, null]);
  assert.equal(w.seen.runs, 1);
  assertFinishedOnce(w);
  await assertReceipt(w, await lookUp(w, 'first'));
});

// Interrupt the session write itself. By default keep subsequent session writes unavailable until restart.
function stopSessionSave(matches, once = false) {
  let stopped = false, armed = true;
  return {
    capabilities: (built) => {
      const { integritySigner } = built.signer;
      const sign = (bytes) => {
        const text = Buffer.from(bytes).toString();
        if (armed && text.startsWith(SELLER_STATE_SIGNING_DOMAIN)) {
          const record = JSON.parse(text.slice(SELLER_STATE_SIGNING_DOMAIN.length));
          if (record.kind === 'session' && (stopped || matches(record.body.session))) {
            stopped = true;
            if (once) armed = false;
            throw new Error('TEST session save interrupted');
          }
        }
        return integritySigner.sign(bytes);
      };
      return { ...built, signer: { ...built.signer, integritySigner: { ...integritySigner, sign } } };
    },
    restore() { assert.equal(stopped, true); armed = false; },
  };
}

for (const [label, matches] of [
  ['the wallet answer', (s) => s.nativeEvidenceWork?.anchorOutcome === 'sent'],
  ['the authenticated receipt', (s) => s.nativeEvidenceWork?.nativeReceipt],
]) {
  test(`a stop while saving ${label} leaves one delivery for the sweep`, LONG, async (t) => {
    const stop = stopSessionSave(matches), { seen, onAgent } = watched();
    const world = await expiryWorld(t, { onAgent, capabilities: stop.capabilities }), w = { ...world, seen };
    await w.pay('first').catch(() => {});
    stop.restore();
    assertStillOpen(w, EVIDENCED);
    w.advance(PAST_LEASE_MS);
    await w.restart();
    await finished(w);
    assertFinishedOnce(w);
    assert.equal(seen.runs, 1);
  });
}

for (const [label, produce] of [
  ['a report over 16,384 canonical bytes', () => 'x'.repeat(16_384)],
  ['a module that throws', () => { throw new Error('TEST report unavailable'); }],
]) {
  test(`the sweep waits for correction of ${label} and delivers once`, LONG, async (t) => {
    let broken = false;
    const { seen, onAgent } = watched();
    const world = await expiryWorld(t, { onAgent, capabilities: (built) => {
      const failing = createDevnetPurchasedReportProducer({ producer: built.signer.claim, produce });
      return { ...built, deliverableProducer: (input) => (broken ? failing : built.deliverableProducer)(input) };
    } });
    const w = { ...world, seen };
    broken = true;
    await w.pay('first');
    w.advance(3_600_001);
    const before = attempts(w);
    await sweepLooks(w);
    assertStillOpen(w, EVIDENCED);
    assert.deepEqual(attempts(w), before);
    assert.equal(seen.runs, 0);
    assert.equal(seen.problems.at(-1), 'the report is not ready for delivery');
    broken = false;
    await sweepLooks(w);
    assertFinishedOnce(w);
    await sweepsDone(w);
    assertFinishedOnce(w);
  });
}

for (const record of ['a key call', 'a lane reservation', 'an unreadable approval']) {
  test(`a Deliverable with ${record} stays held before a new submission`, LONG, async (t) => {
    const w = await beforeDelivery(t), { controls, source, sourceJournal, seller } = w.native.anchors;
    const logicalAddress = `dacs4:deliverable:${w.s.jobId}`;
    if (record === 'a lane reservation') {
      const { network, chainIdentity } = source.pins;
      const operationId = 'demo/artifact/' + sha256Hex(canonicalize([network, chainIdentity, seller, logicalAddress]));
      await sourceJournal.put('TEST pending number', { operationId, nonce: 1 });
    } else {
      controls.approvals.push({ request: { content: record === 'a key call' ? { logicalAddress } : {} } });
    }
    const before = attempts(w);
    await sweepLooks(w);
    assert.match(w.seen.problems.at(-1), /Deliverable CREATE may have been signed/);
    assert.deepEqual(attempts(w), before);
    assert.equal(w.seen.runs, 0);
    assertStillOpen(w, EVIDENCED);
  });
}

for (const record of ['an approval', 'a lane reservation']) {
  test(`delivery evidence with ${record} stays held across sweeps`, LONG, async (t) => {
    const submitted = record === 'a lane reservation';
    const w = submitted ? await stoppedWorld(t) : await beforeDelivery(t);
    const { controls, source, sourceJournal, seller } = w.native.anchors;
    const logicalAddress = `dacs4:evidence:${w.s.jobId}`;
    if (submitted) {
      const { network, chainIdentity } = source.pins;
      const operationId = 'demo/artifact/' + sha256Hex(canonicalize([network, chainIdentity, seller, logicalAddress]));
      await sourceJournal.put('TEST pending evidence', { operationId, nonce: 1 });
      w.advance(PAST_LEASE_MS);
    } else controls.approvals.push({ request: { content: { logicalAddress } } });
    const before = attempts(w);
    await sweepLooks(w);
    assert.match(w.seen.problems.at(-1), /delivery evidence may have been signed/);
    assert.deepEqual(attempts(w), before);
    assert.equal(w.seen.runs, 0);
    assertStillOpen(w, submitted ? DELIVERED_ONLY : EVIDENCED);
  });
}

test('a Deliverable signed for a broadcast with no readback stays held across sweeps', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  const { node, anchors } = w.native;
  const apply = node.apply;
  let signed = 0;
  node.apply = (tx, ...rest) => {
    if (tx.content.data[1].metadata.artifactKind !== 'Deliverable') return apply(tx, ...rest);
    signed++;
    throw new Error('TEST broadcast outcome unavailable');
  };
  await w.pay('first');
  assert.equal(signed, 1);
  const asks = anchors.captured.length;
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  await sweepLooks(w);
  assert.equal(signed, 1);
  assert.equal(anchors.captured.length, asks);
  assert.equal(seen.runs, 0);
  assertStillOpen(w, EVIDENCED);
});

test('a buyer retry keeps a refusal during approval and through a ledger failure', LONG, async (t) => {
  const { seen, onAgent } = watched();
  const saved = () => w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  let atRetry, asks = 0;
  const world = await expiryWorld(t, { onAgent, nativeOptions: approvalEvents((step) => {
    if (step !== 'approval') return;
    asks++;
    if (asks === 1) throw Object.assign(new Error('TEST approval declined'), { code: 'user_rejected' });
    if (asks === 2) {
      atRetry = saved().anchorError;
      throw Object.assign(new Error('TEST ledger unavailable'), { code: 'approval_required' });
    }
  }) });
  const w = { ...world, seen };
  await w.pay('first');
  const refusal = saved().anchorError;
  assert.equal(refusal.code, 'user_rejected');
  w.advance(PAST_LEASE_MS);
  const retry = await w.pay('second');
  assert.equal(saved().anchorAttempts, 2);
  assert.deepEqual(atRetry, refusal);
  assert.deepEqual(retry.json.result.answer.anchorRefusal, refusal);
  assert.equal(retry.json.result.answer.anchorError.code, 'approval_required');
  assert.equal(retry.json.result.answer.anchorError.message, 'TEST ledger unavailable');
  assert.deepEqual(saved().anchorError, refusal);
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  assert.deepEqual([asks, seen.runs, w.effects().evidenceSigned, w.effects().evidenceSent], [2, 0, 0, 0]);
});

test('a buyer retry clears a prior anchorRetryError before persisting while keeping user_rejected', LONG, async (t) => {
  const { seen, onAgent } = watched();
  const saved = () => w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  let retryErrorAtThird, asks = 0;
  const world = await expiryWorld(t, { onAgent, nativeOptions: approvalEvents((step) => {
    if (step !== 'approval') return;
    asks++;
    if (asks === 1) throw Object.assign(new Error('TEST approval declined'), { code: 'user_rejected' });
    if (asks === 2) throw Object.assign(new Error('TEST ledger unavailable'), { code: 'approval_required' });
    if (asks === 3) {
      retryErrorAtThird = saved().anchorRetryError;
      throw Object.assign(new Error('TEST ledger still unavailable'), { code: 'approval_required' });
    }
  }) });
  const w = { ...world, seen };
  await w.pay('first');
  const refusal = saved().anchorError;
  assert.equal(refusal.code, 'user_rejected');
  w.advance(PAST_LEASE_MS);
  await w.pay('second');
  assert.equal(saved().anchorRetryError.code, 'approval_required');
  w.advance(PAST_LEASE_MS);
  await w.pay('third');
  assert.equal(saved().anchorAttempts, 3);
  assert.equal(retryErrorAtThird, undefined);
  assert.deepEqual(saved().anchorError, refusal);
});

for (const fault of ['wallet_signature_domain_unreadable', 'wallet_journal_busy', 'interrupted save', 'user_rejected']) {
  test(`an approval sweep after ${fault} follows the original journal and the operator decision`, LONG, async (t) => {
    let failing = true;
    const stop = stopSessionSave((s) => s.nativeEvidenceWork?.anchorAttempts === 2 && s.nativeEvidenceWork.anchorError);
    const w = await waitingApproval(t, {
      ...(fault === 'interrupted save' ? { capabilities: stop.capabilities } : {}),
      ...(fault === 'wallet_journal_busy' ? { walletTimeoutMs: 2_000 } : {}),
      onEvent(step) {
        if (!failing) return;
        if (fault === 'wallet_signature_domain_unreadable' && step === 'walletNetworkInfo') throw new Error('TEST node unavailable');
        if (step === 'approval' && ['interrupted save', 'user_rejected'].includes(fault)) throw Object.assign(new Error('TEST approval ended'), { code: fault });
      },
    });
    const locker = fault === 'wallet_journal_busy' ? new Database(w.native.walletFile) : null;
    try {
      locker?.exec('BEGIN IMMEDIATE');
      await sweepLooks(w);
    } finally { locker?.close(); }
    assert.equal(w.seen.runs, 1);
    const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
    assert.equal(work.anchorAttempts, 2);
    assert.equal(work.anchorOutcome, 'not-sent');
    assert.equal(work.anchorError?.code, fault === 'interrupted save' ? undefined : fault);
    assert.equal(w.effects().evidenceSigned, 0);
    assert.equal(w.effects().evidenceSent, 0);
    failing = false;
    w.advance(PAST_LEASE_MS);
    if (fault === 'user_rejected') {
      await sweepLooks(w);
      assert.equal(w.seen.runs, 1);
      assert.equal(w.effects().evidenceSigned, 0);
      assert.equal(w.effects().evidenceSent, 0);
      return;
    }
    if (fault === 'interrupted save') {
      stop.restore();
      await w.restart();
      await finished(w);
    } else await sweepLooks(w);
    assert.equal(w.seen.runs, 2);
    assertFinishedOnce(w);
    await sweepsDone(w);
    assertFinishedOnce(w);
  });
}

for (const [fault, expectedCode] of [
  ['a KILL file', 'seller_stopped'],
  ['the host\'s close', 'seller_stopped'],
  ['a lost lease', 'peer_reconciliation_conflict'],
  ['an unanswered payment read', 'payment_readback_required'],
]) {
  test(`payment evidence interrupted by ${fault} stays unsigned and a later sweep delivers once`, LONG, async (t) => {
    let w, failing = true, undo = () => {};
    w = await waitingApproval(t, { onEvent(step) {
      if (!failing) return;
      if (fault === 'an unanswered payment read' && step === 'approval') {
        failing = false;
        throw Object.assign(new Error('TEST payment read unanswered'), { code: expectedCode });
      }
      if (fault !== 'an unanswered payment read' && step === 'walletNetworkInfo') {
        failing = false;
        undo = STOPS[fault](w);
      }
    } });
    // Read the saved answer while the closing host still owns its agent.
    const agent = w.agent(), { reconcileTransport } = agent;
    let work;
    agent.reconcileTransport = async (input) => {
      try { return await reconcileTransport(input); }
      finally { if (input.ownRun) work = agent.durableSessionOf(w.s.jobId).nativeEvidenceWork; }
    };
    await sweepLooks(w);
    assert.equal(w.seen.runs, 1);
    assert.equal(work.anchorAttempts, 2);
    assert.equal(work.anchorOutcome, 'not-sent');
    assert.equal(work.anchorError?.code, expectedCode);
    assert.equal(w.effects().evidenceSigned, 0);
    assert.equal(w.effects().evidenceSent, 0);
    if (fault === 'a KILL file') {
      await sweepsDone(w);
      assert.equal(w.seen.runs, 1, 'nothing is asked, signed or sent while stopped');
      assert.equal(w.effects().evidenceSigned, 0);
    }
    await undo();
    if (fault === 'the host\'s close') await finished(w);
    else {
      w.advance(PAST_LEASE_MS);
      await sweepLooks(w);
      assert.equal(w.seen.runs, 2);
    }
    assertFinishedOnce(w);
    await sweepsDone(w);
    assertFinishedOnce(w);
  });
}

// The journal keeps the exact projection the node reader uses, including the fulfilment binding.
function journalDelivery(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'TEST-open-delivery-')));
  const effects = { signatures: 0, broadcasts: 0 };
  let native;
  const journal = createDeliverableWalletJournal({
    path: join(dir, 'delivery.sqlite'), readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: native.node.accountNonce(native.sellerKey.address), blockHeight: native.node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: native.node.transactionState(txHash), checkedThroughBlock: native.node.blockHeight() }),
    signCreate: async (input) => {
      effects.signatures++;
      const signed = native.node.create(native.sellerKey, input);
      return { signedTransaction: JSON.stringify(signed), txHash: signed.hash, nonce: signed.content.nonce };
    },
    broadcast: async ({ signedTransaction }) => { effects.broadcasts++; native.node.receive(signedTransaction); },
  });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const read = async ({ logicalAddress, deliveryBinding }) => {
    const signedProjection = await journal.readSignedProjection({ logicalAddress });
    if (!signedProjection) return { status: 'absent', reason: 'no journalled projection' };
    const result = await native.node.reader.read(logicalAddress, { expectedWriter: native.sellerKey.claim, expectedArtifactKind: 'Deliverable',
      expectedDeliveryBinding: deliveryBinding, signedProjection });
    return { ...result, signedProjection };
  };
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-open-delivery', submitAuthorized: journal.submitAuthorized, read,
    reconcile: async (input) => {
      const result = await read(input);
      return result.status === 'present' ? { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.observedAt } : result;
    },
    verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
      native.node.reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding, artifactKind: 'Deliverable',
        expectedWriter: native.sellerKey.claim, signedProjection: signedProjection ?? await journal.readSignedProjection({ logicalAddress }) }),
  });
  return { effects, attach: (world) => { native = world.native; }, capabilities: (built) => ({
    ...built, nativeDemDelivery, resumeDeliverableCreate: journal.resume,
    artifactAnchor: { ...built.artifactAnchor, retainedSignedCreate: (query) => query.artifactKind === 'Deliverable'
      ? journal.readSignedProjection(query) : built.artifactAnchor.retainedSignedCreate(query) },
  }) };
}

for (const cut of [false, true]) {
  test(`a sweep delivers through the exported journal after ${cut ? 'an interrupted journal binding save' : 'payment inclusion'}`, LONG, async (t) => {
    const delivery = journalDelivery(t), stop = stopSessionSave((s) => cut && s.deliveryWalletJournal !== undefined);
    const { seen, onAgent } = watched();
    const world = await expiryWorld(t, { onAgent, capabilities: (built) => stop.capabilities(delivery.capabilities(built)) });
    delivery.attach(world);
    const w = { ...world, seen }, include = cut ? null : w.native.node.nextBlock();
    await w.pay('first').catch(() => {});
    if (cut) stop.restore();
    else include();
    assertStillOpen(w, EVIDENCED);
    assert.deepEqual(delivery.effects, { signatures: 0, broadcasts: 0 });
    w.advance(PAST_LEASE_MS);
    await sweepLooks(w);
    await assertReceipt(w, await lookUp(w, 'first'));
    await sweepsDone(w);
    assertFinishedOnce(w);
    assert.deepEqual(delivery.effects, { signatures: 1, broadcasts: 1 });
  });
}

test('a sweep waits for the recorded Deliverable journal before the first submission', LONG, async (t) => {
  const recorded = journalDelivery(t), replacement = journalDelivery(t);
  const stop = stopSessionSave((session) => session.deliverySubmitted !== undefined);
  let current = recorded;
  const w = await watchedWorld(t, { capabilities: (built) => stop.capabilities(current.capabilities(built)) });
  recorded.attach(w);
  replacement.attach(w);
  await w.pay('first').catch(() => {});
  stop.restore();
  const session = w.agent().durableSessionOf(w.s.jobId);
  assert.equal(typeof session.deliveryWalletJournal, 'string');
  assert.equal(session.deliverySubmitted, undefined);
  current = replacement;
  w.advance(SESSION_MS);
  await w.restart();
  await assertHeldWithOneLine(w, EVIDENCED, 'wallet_journal_changed: restore the recorded Deliverable journal');
  assert.equal(w.agent().durableSessionOf(w.s.jobId).deliveryWalletJournal, session.deliveryWalletJournal);
  for (const delivery of [recorded, replacement]) assert.deepEqual(delivery.effects, { signatures: 0, broadcasts: 0 });
});

test('a sweep uses a consumed permit for its paid job once on proof of an unsigned Deliverable', LONG, async (t) => {
  const stop = stopSessionSave((s) => s.deliverySubmitted !== undefined), { seen, onAgent } = watched();
  const world = await expiryWorld(t, { onAgent, capabilities: stop.capabilities }), w = { ...world, seen };
  await w.pay('first').catch(() => {});
  stop.restore();
  const session = w.agent().durableSessionOf(w.s.jobId);
  assert.equal(session.deliverySubmitted, undefined);
  const store = await createFsSellerReceiptStore({ dir: join(w.native.dataDirectory, 'seller', 'sdk-receipts') });
  assert.equal((await store.inspectPermit(session.nativeEvidenceWork.intake.permitId)).status, 'already-consumed');
  assertStillOpen(w, EVIDENCED);
  w.advance(PAST_LEASE_MS);
  await sweepLooks(w);
  assert.deepEqual([seen.problems.at(-1), seen.runs], [null, 1]);
  await finished(w);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }]);
  assertFinishedOnce(w);
});

test('two reasons to wait for the Deliverable each reach the operator once across restarts', LONG, async (t) => {
  let readable = true;
  const w = await unsignedWorld(t, 'Deliverable', { capabilities: (built) => ({ ...built, artifactAnchor: {
    ...built.artifactAnchor,
    readRetained: async (query, ...rest) => {
      if (query.artifactKind !== 'Deliverable') return built.artifactAnchor.readRetained(query, ...rest);
      if (!readable) throw new Error('TEST read unavailable');
      return { status: 'absent' };
    },
  } }) });
  await sweepLooks(w);
  readable = false;
  await sweepLooks(w);
  readable = true;
  await sweepLooks(w);
  await w.restart();
  await sweepLooks(w);
  readable = false;
  await sweepLooks(w);
  assertStillOpen(w, BEFORE.Deliverable);
  assert.equal(w.seen.runs, 0);
  assert.deepEqual(w.lines, [
    { jobId: w.s.jobId, reason: 'the Deliverable may have been signed before' },
    { jobId: w.s.jobId, reason: 'the record of the Deliverable cannot be read' },
  ]);
});

test('a present Deliverable leaves the operator the reason for holding its delivery evidence', LONG, async (t) => {
  const lines = heldLines(t), w = await stoppedWorld(t);
  await w.native.workWithout(w.s, 'deliveryEvidenceRecord');
  w.advance(SESSION_MS);
  await assertHeldWithOneLine({ ...w, lines }, DELIVERED_ONLY, 'the delivery evidence may have been signed before');
});

test('a non-JSON report at the binding check gives one report-invalid notice', LONG, async (t) => {
  const lines = reportMessages(t);
  let calls = null;
  const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, deliverableProducer: (input) => {
    const report = built.deliverableProducer(input);
    return calls !== null && ++calls % 2 === 0 ? MODULE_FAULTS['a report that is no JSON'](report) : report;
  } }) });
  await withoutFirstReport(w);
  for (const name of ['first', 'second']) {
    calls = 0;
    await w.pay(name);
    assert.ok(calls >= 2);
    assertStillOpen(w, EVIDENCED);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"detail":"report-invalid"/);
});

test('a report that varies keeps one notice when the seller reopens the order', LONG, async (t) => {
  const lines = reportMessages(t);
  let calls = 0;
  const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, deliverableProducer: (input) =>
    MODULE_FAULTS['other text at each call'](built.deliverableProducer(input), ++calls) }) });
  await withoutFirstReport(w);
  await w.pay('first');
  assertStillOpen(w, BEFORE.Deliverable);
  await w.restart();
  await w.pay('second');
  await sweepsDone(w);
  assertStillOpen(w, BEFORE.Deliverable);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"detail":"report-varies"/);
});

test('the first Deliverable requires an unsigned proof before any delivery work', async () => {
  const deliverableAddress = 'TEST-deliverable';
  const proof = provenUnsignedAbsence('TEST unsigned', deliverableAddress);
  const input = { paid: { disposition: 'present' }, session: {}, deliverableAddress, deliverableJournal: null };
  let reads = 0;
  const readUnasked = () => { reads++; return proof; };
  for (const session of [
    { deliverySubmitted: ['TEST-id'], deliveryAdapter: { fulfilmentId: 'TEST-id' } },
    { deliverySentReport: {} }, { deliveryEvidenceSigning: {} }, { deliveryEvidenceWork: {} }, { deliveryReady: {} },
  ]) {
    const result = await readUnsignedStep({ ...input, session, readUnasked });
    assert.ok(result.problem);
    assert.equal(result.step, undefined);
  }
  assert.equal(reads, 0);
  assert.ok((await readUnsignedStep({ ...input, readUnasked: () => structuredClone(proof) })).problem);
  assert.deepEqual(await readUnsignedStep({ ...input, readUnasked }), { step: 'deliverable' });
  assert.equal(reads, 1);
});

for (const uncertain of [false, true]) {
  test(`late recovery rechecks a buyer's intervening ${uncertain ? 'uncertain' : 'saved'} delivery signature`, LONG, async t => {
    const first = stopSessionSave(s => s.nativeEvidenceWork?.anchorAttempts === 1);
    const second = stopSessionSave(s => s.deliveryReady !== undefined);
    let interrupt = false, running = 0;
    // The command can be answered while its work continues. Wait for that work before looking at what it saved.
    const onAgent = (agent) => {
      const { submitLatePayment } = agent;
      agent.submitLatePayment = async (input) => { running++; try { return await submitLatePayment(input); } finally { running--; } };
    };
    const pay = async (name) => { await w.pay(name).catch(() => {}); await until('the late report ends', () => running === 0); };
    const w = await expiryWorld(t, { onAgent, capabilities(built) {
      const protectedSaves = first.capabilities(second.capabilities(built));
      return { ...protectedSaves, signer: { ...protectedSaves.signer, sign(bytes) {
        const signature = built.signer.sign(bytes);
        if (interrupt && Buffer.from(bytes).toString().startsWith(ARTIFACT_SEPARATORS.SettlementEvidence)) {
          interrupt = false;
          throw new Error('TEST lost signature answer');
        }
        return signature;
      } } };
    } });
    w.advance(SESSION_MS);
    await pay('first');
    first.restore();
    const agent = w.agent(), { jobId } = w.s;
    const report = agent.durableSessionOf(jobId).latePaymentReport;
    assert.equal(report.jobId, jobId);
    assert.equal(await agent.openPaymentProblem(jobId), null);
    interrupt = uncertain;
    await pay('buyer');
    if (!uncertain) second.restore();
    assert.ok(agent.durableSessionOf(jobId).deliveryEvidenceSigning.bytesHash);
    assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
    w.advance(PAST_LEASE_MS);
    const answer = await agent.submitLatePayment({ ...report, recoverOnly: true, claimable: () => true });
    if (uncertain) {
      assert.equal(answer.status, 'held');
      assert.match(answer.reason, /delivery evidence may have been signed/);
      assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
      const signing = structuredClone(agent.durableSessionOf(jobId).deliveryEvidenceSigning);
      w.advance(PAST_LEASE_MS);
      const retry = await agent.submitLatePayment({ ...report, recoverOnly: true, claimable: () => true });
      assert.equal(retry.status, 'held');
      assert.deepEqual(agent.durableSessionOf(jobId).deliveryEvidenceSigning, signing);
      assertStillOpen(w, DELIVERED_ONLY, BOTH_SIGNED);
      assert.equal(w.native.counts.resends, 0);
    } else {
      assert.equal(answer.delivery.status, 'delivered');
      assertFinishedOnce(w);
    }
  });
}
