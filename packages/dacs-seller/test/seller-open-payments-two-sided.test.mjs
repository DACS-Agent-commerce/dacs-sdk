import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { workEnded } from './helpers/payment-expiry-world.mjs';
import { refusalOf } from './helpers/payment-expiry-world.mjs';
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
  PAYMENT_ANSWER_WAIT_MS, POINTS, SESSION_MS } from './helpers/payment-expiry-world.mjs';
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
async function sweepsDone(w) { await w.sweep(); await pause(300); }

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

// The points at which the seller dies before its wallet was asked to sign the open step.
const CUTS = {
  'payment evidence': (w) => () => w.native.counts.walletSignatures === 0 && w.agent().durableSessionOf(w.s.jobId)?.nativeEvidenceWork !== undefined,
  'Deliverable': (w) => POINTS['between the evidence and the delivery'](w),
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

function reportMessages(t) {
  const lines = [], { write } = fs;
  t.mock.method(fs, 'write', (fd, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, ...rest);
    if (String(rest[0]).startsWith('seller-deliverable:')) lines.push(String(rest[0]));
    if (typeof rest[1] === 'function') setImmediate(rest[1]);
  });
  return lines;
}

const EVIDENCED = Object.freeze({ ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 });
const SENT = Object.freeze({ ...EVIDENCED, evidence: 0 });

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


function inTransport(w, sql) {
  const db = new Database(transportPath(w.native.dataDirectory), { readonly: true });
  try { return db.prepare(sql).get(w.s.jobId)?.state; }
  finally { db.close(); }
}
const allocationOf = (w) => inTransport(w, 'SELECT state FROM kit_allocations WHERE jobId = ?');
const closureOf = (w) => inTransport(w, 'SELECT state FROM kit_terminal_closures WHERE jobId = ?');
// The refusal of this seller's bundle route, the same for an order that is closed and for one that is not.
const NO_BUNDLE = 'not_delivered';
const askBundle = async (w) => refusalOf(await w.command(w.s, { route: PATHS.bundleRequest, requestId: 'TEST-bundle', payload: await w.payload(w.s, PATHS.bundleRequest) }));
// The host gives a finished order's place back with its next sweep.
const sweepsUntilReleased = (w) => until('a sweep gives the place back', () => { void w.sweep(); return allocationOf(w) === 'released'; }, 20_000);


test('a payment whose delivery was asked for and never signed is delivered once by the restarted seller, with nobody asking', LONG, async (t) => {
  const { seen, onAgent } = watched(), world = await expiryWorld(t, { onAgent }), w = { ...world, seen };
  const held = HOLDS['before the delivery is submitted'](w), first = w.pay('first');
  await held.reached;
  assert.equal(w.counts.evidenceSignatures, 1, 'payment evidence was signed locally before delivery');
  const back = crashHere(w);
  held.release();
  await first.catch(() => {});
  back();
  assertStillOpen(w, { ...DELIVERED_ONLY, deliverable: 0 });
  assert.equal(w.agent().durableSessionOf(w.s.jobId).deliverySubmitted.length, 1, 'the session holds the submission');
  w.advance(PAST_LEASE_MS);
  await w.restart();
  w.advance(60_000);
  await sweepFinishes(w);
  assertFinishedOnce(w);
  await assertReceipt(w, await lookUp(w, 'first'));
  assertFinishedOnce(w);
});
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

test('the seller returns a kept payment allocation after both records read back without delivery evidence', LONG, async t => {
  const w = await expiryWorld(t, { capabilities: built => ({ ...built, deliveryEvidenceEnabled: false }) });
  const allocation = () => allocationOf(w);
  w.native.faults.walletSignature++;
  const first = await w.pay('first');
  assert.equal(first.json.result.answer.reason, 'payment_evidence_pending');
  await workEnded(w);
  assert.deepEqual(w.effects(), DELIVERED_ONLY);
  assert.equal(allocation(), 'live');
  w.advance(PAST_LEASE_MS);
  await sweepFinishes(w);
  await sweepsUntilReleased(w);
  assert.equal(allocation(), 'released');
  assert.equal(closureOf(w), 'finalised');
  assert.equal((await lookUp(w, 'first')).json.result.answer.delivery.status, 'delivery-ready');
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliveryEvidence: 0 });
  assert.equal(w.native.counts.resends, 0);
});

test('a finished order keeps its place while the operator\'s own session reader names no end', LONG, async (t) => {
  const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, contextSessionState: () => null }) });
  await w.pay('first');
  await workEnded(w);
  await assertReceipt(w, await lookUp(w, 'first'));
  for (let sweep = 0; sweep < 3; sweep++) { await w.sweep(); await pause(300); }
  await w.restart();
  assertFinishedOnce(w);
  assert.deepEqual([allocationOf(w), closureOf(w)], ['live', undefined]);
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
  assert.equal(closureOf(w), 'finalised');
  assertFinishedOnce(w);
  await assertReceipt(w, await lookUp(w, 'first'));
  const closed = await read('closed');
  assert.deepEqual([closed.status, closed.json.result.answer], [200, open.json.result.answer], 'its buyer still reads the order');
  assert.equal(await askBundle(w), NO_BUNDLE);
  await assertReceipt(w, await w.pay('again'), 'a new payment command reads the stored answer');
  assertFinishedOnce(w);
});
