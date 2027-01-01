// Public TP-1 records payment before delivery. A terminal DACS-5 session does not finish a paid order that still owes its records.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { startSellerHost } from '../src/host.mjs';
import { transportPath, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { killAndReopen } from './helpers/payment-restart-process.mjs';

const TERMINAL = 'settle-failed';

// A native world whose session-state port names TERMINAL for each job in `terminal` and answers unknown for every other job.
async function terminalWorld(t) {
  const terminal = new Set(), signed = [], recorded = [];
  const w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => (terminal.has(jobId) ? TERMINAL : null),
    onEvent(name, detail) {
      if (name === 'walletSigned') signed.push(detail.bytesHash);
      if (name === 'write' && detail.address.startsWith('dacs4:payment:')) recorded.push(detail.bytesHash);
    } });
  t.after(() => assert.deepEqual(recorded, signed, 'the node received the exact payment record bytes the wallet signed'));
  return { w, terminal };
}
// The payment evidence CREATEs, Deliverables and delivery evidence records the node holds for the job.
const delivered = (w, p) => [w.evidenceCreates(p), w.deliverableWrites(p), w.deliveryEvidenceWrites(p)];
const walletSteps = (w) => [w.counts.walletSignatures, w.counts.walletBroadcasts];

function assertPaidOnce(w, evidenceSignatures = 2) {
  assert.equal(w.node.accountNonce(w.buyerKey.address), 1, 'one buyer transfer');
  assert.equal(w.grantedReceipts(), 1, 'one grant');
  assert.equal(w.counts.evidenceSignatures, evidenceSignatures, 'one signature for each evidence record reached');
  assert.equal(w.counts.resends, 0, 'no accepted CREATE is sent again');
}

function assertOpen(w, p, allocation = 'live') {
  assert.equal(w.wireState(p).state, 'ended', 'the attempt ends with no outcome');
  assert.deepEqual(w.snapshot(p).allocations.map(({ state }) => state), [allocation],
    allocation === 'live' ? 'the paid order keeps its place' : 'an ordinary order releases its place at terminal closure');
  assert.deepEqual(delivered(w, p), [0, 0, 0], 'no delivery before payment readback');
  assertPaidOnce(w, 1);
}

async function cutAtRecord(w, p, txHash, fault) {
  w.faults[fault] = 1;
  const cut = await p.send(txHash);
  assert.notEqual(cut.body.status, 'payment-evidenced');
  assert.deepEqual([cut.status, cut.body.status], [200, 'held']);
  assert.equal(cut.body.deliveredEvidencePending, undefined);
  const saved = withDatabase(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), db =>
    JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(p.jobId).value).payload.body.session);
  assert.equal(saved.nativeEvidenceWork.txHash, txHash);
  assert.equal(saved.nativeEvidenceWork.intake.disposition, 'verified');
  assert.equal(saved.nativeEvidenceWork.deliveryFirst, false);
  assert.equal(saved.nativeEvidenceWork.nativeReceipt, undefined);
  assert.equal(saved.deliveryReady, undefined);
  assertOpen(w, p);
  assert.deepEqual(walletSteps(w), fault === 'walletBroadcast' ? [1, 1] : [0, 0]);
}

async function retryDeliversOnce(w, p, txHash) {
  const retry = await p.send(txHash);
  assert.deepEqual([retry.status, retry.body.status], [200, 'payment-evidenced'], JSON.stringify(retry.body));
  assert.deepEqual(delivered(w, p), [1, 1, 1], 'one evidence CREATE, one Deliverable and one delivery evidence');
  return retry;
}

async function retryRecordsOnce(w, p, txHash) {
  assert.deepEqual(w.snapshot(p).sources, [[], [], []]);
  const retry = await retryDeliversOnce(w, p, txHash);
  assert.deepEqual([retry.status, retry.body.status, retry.body.delivery?.status], [200, 'payment-evidenced', 'delivered'], JSON.stringify(retry.body));
  assert.equal(w.wireState(p).state, 'completed');
  assertPaidOnce(w);
  const [payment, delivery, evidence] = w.snapshot(p).sources.map(([hash]) => w.node.applied.findIndex(row => row.hash === hash));
  assert.ok(payment >= 0 && payment < delivery && delivery < evidence);
  withDatabase(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), db => {
    const { value } = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(p.jobId);
    const { session } = JSON.parse(value).payload.body;
    assert.equal(session.nativeEvidenceWork.deliveryFirst, false);
    assert.deepEqual(retry.body.anchorReceipt, session.nativeEvidenceWork.nativeReceipt);
    assert.deepEqual(retry.body.delivery.anchorReceipt, session.deliveryReady.anchorReceipt);
    assert.equal(retry.body.delivery.contentHash, session.deliveryReady.contentHash);
  });
  return retry;
}

test('a verified payment keeps its place across a stop before the payment record and delivery', async t => {
  const run = await killAndReopen(t, { world: 'native', killAt: 'recordHeld' });
  assert.equal(run.killed.signal, 'SIGKILL');
  const intake = run.before.find(event => event.name === 'intake');
  assert.equal(intake?.verified, 'verified');
  assert.equal(intake.deliveryFirst, false);
  assert.equal(intake.txHash, run.before.find(event => event.name === 'job').txHash);
  assert.deepEqual(run.before.filter(event => event.role).map(event => event.role), []);
  assert.deepEqual(run.before.at(-2), { name: 'recordHeld', status: 'held', attempt: 'ended' });
  assert.equal(run.signedBeforeKill, 0);
  const { before, delivered, answer, replay, after } = run.reopened;
  assert.deepEqual(before.sources.map(rows => rows.length), [0, 0, 0]);
  assert.deepEqual(before.allocations.map(row => row.state), ['live']);
  assert.equal(before.releases, 0);
  assert.equal(answer.status, 'payment-evidenced');
  assert.equal(answer.delivery.status, 'delivered');
  assert.deepEqual(replay, answer);
  assert.deepEqual(delivered.map(rows => rows.length), [1, 1, 1]);
  assert.deepEqual(after.sources, delivered);
  assert.deepEqual(run.writes, { evidenceCreates: 1, deliverableWrites: 1, deliveryEvidenceWrites: 1 });
  assert.equal(run.signedCreates.length, 1);
  assert.deepEqual(run.broadcastCreates, run.signedCreates);
  assert.equal(Object.keys(run.grants.atKill).length, 1);
  assert.equal(Object.values(run.grants.atKill)[0].settlementId, answer.settlementId);
  assert.deepEqual(run.grants.final, run.grants.atKill);
  assert.equal(after.releases, 1);
});

test('a retry under a terminal session sends the kept payment evidence CREATE once before delivery', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  terminal.add(p.jobId);
  await retryRecordsOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 2], 'the kept bytes are sent again; nothing new is signed');
  assert.equal(w.closure(p), null, 'the retry writes no closure');
});

test('a payment retry after a restart finishes the open order under a saved terminal session closure', async (t) => {
  const { w } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  assert.deepEqual(await w.closeJob(p, TERMINAL), { terminal: true, state: TERMINAL });
  assert.equal(w.closure(p), TERMINAL, 'the closure is kept across the restart');
  assertOpen(w, p, 'released');
  await retryRecordsOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 2], 'the kept bytes are sent again; nothing new is signed');
});

test('a payment retry after the session reads terminal signs and sends the saved payment work once', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletSignature');
  terminal.add(p.jobId);
  await retryRecordsOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 1], 'the evidence CREATE is signed and sent once');
});

test('a second payment retry under a terminal session answers the delivered payment again with no new effect', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  terminal.add(p.jobId);
  const first = await retryRecordsOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 2]);
  const settled = { wallet: walletSteps(w), evidenceSignatures: w.counts.evidenceSignatures, sources: w.snapshot(p).sources, outcome: w.wireState(p) };
  assert.equal(settled.outcome.state, 'completed');
  const again = await p.send(txHash);
  assert.deepEqual([again.status, again.body], [200, first.body], 'the stored answer is given again');
  assertPaidOnce(w);
  assert.deepEqual({ wallet: walletSteps(w), evidenceSignatures: w.counts.evidenceSignatures, sources: w.snapshot(p).sources, outcome: w.wireState(p) }, settled,
    'no second evidence CREATE, Deliverable or delivery evidence, and nothing is signed or sent');
});

for (const early of [false, true]) {
  test(`a direct report after closure and restart delivers once ${early ? 'after an inconclusive transfer read' : 'on the first report'}`, async (t) => {
    const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
    if (early) {
      w.node.script.transferRead = (hash, record) => (hash === txHash ? null : record);
      assert.equal((await p.claim(txHash)).status, 'indeterminate');
      w.node.script.transferRead = null;
    }
    terminal.add(p.jobId);
    w.advance(2 * 3_600_000);
    await w.restart();
    assert.equal(w.closure(p), TERMINAL);
    assert.equal(w.wireState(p).state, early ? 'ended' : 'none');
    terminal.clear();
    const first = await retryDeliversOnce(w, p, txHash);
    const before = [...walletSteps(w), w.counts.evidenceSignatures, w.snapshot(p).sources];
    const again = await p.send(txHash);
    assert.deepEqual([again.status, again.body], [200, first.body]);
    assert.deepEqual([...walletSteps(w), w.counts.evidenceSignatures, w.snapshot(p).sources], before);
    assert.deepEqual(delivered(w, p), [1, 1, 1]);
  });
}

test('a direct report for a terminal job without a commitment is refused before reservation', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase({ commit: false });
  terminal.add(p.jobId);
  await w.restart();
  // Build the envelope directly because the buyer's client requires a commitment before it makes a report.
  const text = JSON.stringify({ jobId: p.jobId, txHash: sha256Hex('uncommitted'), payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const payload = { version: '1', kind: 'request', method: 'POST', path: DACS_SELLER_HTTP_PATHS.payments, bodyHash: sha256Hex(text),
    jobId: p.jobId, buyer: w.buyerKey.claim, seller: w.sellerKey.claim, listingPin: listingPin(w.listing), agreementHash: p.agreementHash,
    nonce: Buffer.alloc(24, 7).toString('base64url'), expiresAt: w.clock() + 30000, profile: PUBLIC_PROFILE };
  const signature = w.buyerKey.sign(Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(payload))).toString('base64url');
  const response = await p.post({ text, header: Buffer.from(canonicalize({ payload, signature })).toString('base64url') });
  assert.deepEqual([response.status, response.body.error], [409, 'peer_agreement_uncommitted']);
  assert.equal(w.wireState(p).state, 'none');
  assert.deepEqual(delivered(w, p), [0, 0, 0]);
});

for (const state of ['none', 'ended', 'pending']) {
  test(`a delegated report on a closed order delivers once with payment operation ${state}`, async (t) => {
    const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
    const report = () => p.send(txHash, { delegated: true });
    if (state !== 'none') {
      w.node.script.transferRead = (hash, record) => {
        if (hash !== txHash) return record;
        if (state === 'pending') w.advance(w.leaseMs + 1);
        return null;
      };
      await report();
      w.node.script.transferRead = null;
    }
    assert.equal(w.wireState(p).state, state);
    assert.deepEqual(delivered(w, p), [0, 0, 0]);
    terminal.add(p.jobId);
    const first = await report();
    assert.equal(w.closure(p), TERMINAL);
    assert.deepEqual([first.status, first.body.status], [200, 'payment-evidenced']);
    const again = await report();
    assert.deepEqual([again.status, again.body], [200, first.body]);
    assert.deepEqual([...walletSteps(w), ...delivered(w, p)], [1, 1, 1, 1, 1]);
  });
}

// A retired order keeps its owner, purchase profile and agent records, and counts as a job until it is finalised or proven unpaid. The
// other job place goes to another order.
async function retireOrder(w, p, ended) {
  ended.add(p.jobId);
  const path = transportPath(w.dataDirectory);
  withDatabase(path, (db) => {
    db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(p.jobId);
    assert.equal(db.prepare('UPDATE kit_job_owners SET closed = 1 WHERE job = ?').run(p.jobId).changes, 1);
    assert.equal(db.prepare('DELETE FROM peer_jobs WHERE job = ?').run(p.jobId).changes, 1);
  });
  await w.restart();
  return (other) => withDatabase(path, (db) => {
    assert.deepEqual(db.prepare('SELECT job FROM peer_jobs').all().map(row => row.job), [other.jobId]);
    assert.equal(db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').get(p.jobId).job_retired, 1);
    assert.equal(db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(p.jobId).closed, 1);
  });
}

test('a direct report recovers the retired order’s payment after restart at the job limit', async (t) => {
  const ended = new Set();
  const w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null),
    startHost: ({ dataDirectory, buildCapabilities }) => startSellerHost({ dataDirectory, buildCapabilities: async (lease) => ({ ...await buildCapabilities(lease), maxJobs: 2 }) }) });
  const p = await w.purchase(), txHash = p.pay();
  w.node.script.transferRead = (hash, record) => (hash === txHash ? null : record);
  assert.equal((await p.claim(txHash)).status, 'indeterminate');
  w.node.script.transferRead = null;
  assert.equal(w.wireState(p).state, 'ended');
  const checkSlots = await retireOrder(w, p, ended), other = await w.purchase();
  checkSlots(other);
  const paid = await retryDeliversOnce(w, p, txHash);
  assert.deepEqual((await p.send(txHash)).body, paid.body);
  const rival = await p.send(sha256Hex('other transfer'));
  assert.deepEqual([rival.status, rival.body.error], [409, 'payment_already_recorded']);
  assert.deepEqual([...walletSteps(w), ...delivered(w, p)], [1, 1, 1, 1, 1]);
  checkSlots(other);
});

test('a delegated report delivers a retired order after restart at the job limit and replays its payment', async (t) => {
  const ended = new Set();
  const w = await paidDelegatedHostWorld(t, { capabilities: built => ({ ...built, maxJobs: 2, maxStartsPerHour: 12, contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null) }) });
  const send = async (s, route, id) => {
    const answer = await w.command(s, { route, requestId: `TEST-${id}-${s.jobId}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
    return answer.json.result.answer;
  };
  const s = await w.session();
  await send(s, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  await send(s, DACS_SELLER_HTTP_PATHS.commitments, 'commit');
  w.paymentTransfer(s);
  const checkSlots = await retireOrder(w.native, s, ended), other = await w.session();
  await send(other, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  checkSlots(other);
  // Without a delivery-first notification the public command returns the finished payment.
  const early = await send(s, DACS_SELLER_HTTP_PATHS.payments, 'report');
  assert.deepEqual([early.status, early.deliveredEvidencePending, early.delivery?.status], ['payment-evidenced', undefined, 'delivered']);
  for (let waited = 0; w.native.wireState(s).state === 'pending' && waited < 400; waited++) await new Promise((resolve) => { setTimeout(resolve, 25); });
  assert.equal(w.native.wireState(s).state, 'completed', 'the seller finishes its payment evidence on its own');
  const paid = await send(s, DACS_SELLER_HTTP_PATHS.payments, 'final');
  assert.equal(paid.delivery?.status, 'delivered', paid.reason);
  assert.equal(paid.delivery.contentHash, early.delivery.contentHash);
  assert.deepEqual(paid, early);
  assert.deepEqual(await send(s, DACS_SELLER_HTTP_PATHS.payments, 'replay'), paid);
  const payout = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  assert.deepEqual([w.counts.buyerTransfers, ...walletSteps(w.native), ...delivered(w.native, { ...s, payout })], [1, 1, 1, 1, 1, 1]);
  checkSlots(other);
});

test('a direct report recovers the retired order’s payment after restart with one job place (Phase 0)', async (t) => {
  const ended = new Set();
  const w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null),
    startHost: ({ dataDirectory, buildCapabilities }) => startSellerHost({ dataDirectory, buildCapabilities: async (lease) => ({ ...await buildCapabilities(lease), maxJobs: 1 }) }) });
  const p = await w.purchase(), txHash = p.pay();
  w.node.script.transferRead = (hash, record) => (hash === txHash ? null : record);
  assert.equal((await p.claim(txHash)).status, 'indeterminate');
  w.node.script.transferRead = null;
  assert.equal(w.wireState(p).state, 'ended');
  const checkSlots = await retireOrder(w, p, ended), other = await w.purchase();
  checkSlots(other);
  const paid = await retryDeliversOnce(w, p, txHash);
  assert.deepEqual((await p.send(txHash)).body, paid.body);
  const rival = await p.send(sha256Hex('other transfer'));
  assert.deepEqual([rival.status, rival.body.error], [409, 'payment_already_recorded']);
  assert.deepEqual([...walletSteps(w), ...delivered(w, p)], [1, 1, 1, 1, 1]);
  checkSlots(other);
});

test('a delegated report delivers a retired order after restart with one job place and replays its payment (Phase 0)', async (t) => {
  const ended = new Set();
  const w = await paidDelegatedHostWorld(t, { capabilities: built => ({ ...built, maxJobs: 1, contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null) }) });
  const send = async (s, route, id) => {
    const answer = await w.command(s, { route, requestId: `TEST-${id}-${s.jobId}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
    return answer.json.result.answer;
  };
  const s = await w.session();
  await send(s, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  await send(s, DACS_SELLER_HTTP_PATHS.commitments, 'commit');
  w.paymentTransfer(s);
  const checkSlots = await retireOrder(w.native, s, ended), other = await w.session();
  await send(other, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  checkSlots(other);
  const paid = await send(s, DACS_SELLER_HTTP_PATHS.payments, 'report');
  assert.equal(paid.delivery.status, 'delivered');
  assert.deepEqual(await send(s, DACS_SELLER_HTTP_PATHS.payments, 'replay'), paid);
  const payout = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  assert.deepEqual([w.counts.buyerTransfers, ...walletSteps(w.native), ...delivered(w.native, { ...s, payout })], [1, 1, 1, 1, 1, 1]);
  checkSlots(other);
});

describe('Payment evidence interruption and a single job place', () => {

// The challenge and its refusal are protocol traffic. Neither may start a purchase,
// reserve payment work or sign an Agreement, a delivery or a payment record.
async function refuseNewOrder(w, attempt) {
  const saved = () => ({
    seller: withDatabase(join(w.dataDirectory, 'seller/seller-state.sqlite'), db => ({
      jobs: db.prepare('SELECT * FROM seller_jobs ORDER BY job').all(),
      signatures: db.prepare("SELECT * FROM seller_effects WHERE id NOT LIKE 'session-challenge:%' ORDER BY id").all(),
      settlements: db.prepare('SELECT * FROM seller_settlements ORDER BY id').all(),
      anchors: db.prepare('SELECT * FROM seller_anchors ORDER BY address').all(),
    })),
    rows: withDatabase(transportPath(w.dataDirectory), db => Object.fromEntries([
      'peer_jobs', 'peer_effect_jobs', 'kit_job_owners', 'kit_job_holds', 'kit_purchase_profiles',
      'kit_context_admissions', 'kit_allocations', 'kit_reservations', 'kit_payment_transactions',
    ].map(table => [table, db.prepare('SELECT * FROM ' + table).all()]))),
    effects: [...walletSteps(w), w.counts.evidenceSignatures, w.node.applied.length, w.grantedReceipts()],
  });
  const before = saved();
  await attempt();
  assert.deepEqual(saved(), before, 'the refused order wrote and signed nothing');
}
test('a payment retry after the session reads terminal sends the kept evidence CREATE once and delivers', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  terminal.add(p.jobId);
  await retryDeliversOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 2], 'the kept bytes are sent again; nothing new is signed');
  assert.equal(w.closure(p), null, 'the retry writes no closure');
});

test('a payment retry after a restart finishes the recorded payment when the job is already closed as terminal', async (t) => {
  const { w } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  assert.deepEqual(await w.closeJob(p, TERMINAL), { terminal: true, state: TERMINAL });
  assert.equal(w.closure(p), TERMINAL, 'the closure is kept across the restart');
  await retryDeliversOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 2], 'the kept bytes are sent again; nothing new is signed');
});

test('a payment retry after the session reads terminal signs and sends the saved payment work once', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletSignature');
  terminal.add(p.jobId);
  await retryDeliversOnce(w, p, txHash);
  assert.deepEqual(walletSteps(w), [1, 1], 'the evidence CREATE is signed and sent once');
});

test('a second payment retry under a terminal session answers the delivered payment again with no new effect', async (t) => {
  const { w, terminal } = await terminalWorld(t), p = await w.purchase(), txHash = p.pay();
  await cutAtRecord(w, p, txHash, 'walletBroadcast');
  terminal.add(p.jobId);
  const first = await retryDeliversOnce(w, p, txHash);
  const settled = { wallet: walletSteps(w), evidenceSignatures: w.counts.evidenceSignatures, sources: w.snapshot(p).sources, outcome: w.wireState(p) };
  assert.equal(settled.outcome.state, 'completed');
  const again = await p.send(txHash);
  assert.deepEqual([again.status, again.body], [200, first.body], 'the stored answer is given again');
  assert.deepEqual({ wallet: walletSteps(w), evidenceSignatures: w.counts.evidenceSignatures, sources: w.snapshot(p).sources, outcome: w.wireState(p) }, settled,
    'no second evidence CREATE, Deliverable or delivery evidence, and nothing is signed or sent');
});

test('a direct report recovers the retired order’s payment after restart at the job limit', async (t) => {
  const ended = new Set();
  let maxJobs = 2;
  const w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null),
    startHost: ({ dataDirectory, buildCapabilities }) => startSellerHost({ dataDirectory, buildCapabilities: async (lease) => ({ ...await buildCapabilities(lease), maxJobs }) }) });
  const p = await w.purchase(), txHash = p.pay();
  w.node.script.transferRead = (hash, record) => (hash === txHash ? null : record);
  assert.equal((await p.claim(txHash)).status, 'indeterminate');
  w.node.script.transferRead = null;
  assert.equal(w.wireState(p).state, 'ended');
  const checkSlots = await retireOrder(w, p, ended), other = await w.purchase();
  checkSlots(other);
  maxJobs = 1;
  await w.restart();
  await refuseNewOrder(w, () => assert.rejects(w.purchase({ commit: false }), { code: 'peer_job_capacity', status: 503 }));
  checkSlots(other);
  const paid = await retryDeliversOnce(w, p, txHash);
  assert.notEqual(paid.body.error, 'peer_job_capacity');
  assert.deepEqual((await p.send(txHash)).body, paid.body);
  const rival = await p.send(sha256Hex('other transfer'));
  assert.deepEqual([rival.status, rival.body.error], [409, 'payment_already_recorded']);
  assert.deepEqual([...walletSteps(w), ...delivered(w, p)], [1, 1, 1, 1, 1]);
  checkSlots(other);
  maxJobs = 2;
  await w.restart();
  checkSlots(other);
  assert.ok((await w.purchase({ commit: false })).jobId);
});

test('a delegated report delivers a retired order after restart at the job limit and replays its payment', async (t) => {
  const ended = new Set();
  let maxJobs = 2;
  // Four session starts at the same clock reading use a quarter of the hourly allowance.
  const w = await paidDelegatedHostWorld(t, { capabilities: built => ({ ...built, maxJobs, maxStartsPerHour: 16, contextSessionState: ({ jobId }) => (ended.has(jobId) ? TERMINAL : null) }) });
  const send = async (s, route, id) => {
    const answer = await w.command(s, { route, requestId: `TEST-${id}-${s.jobId}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
    return answer.json.result.answer;
  };
  const s = await w.session();
  await send(s, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  await send(s, DACS_SELLER_HTTP_PATHS.commitments, 'commit');
  w.paymentTransfer(s);
  const checkSlots = await retireOrder(w.native, s, ended), other = await w.session();
  await send(other, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  checkSlots(other);
  maxJobs = 1;
  await w.restart();
  // Only a session command reaches admission on this host. The ordinary route
  // would stop at the identity check before the seller could count jobs.
  const third = await w.session();
  await refuseNewOrder(w.native, async () => {
    const challenge = await w.command(third, { route: DACS_SELLER_HTTP_PATHS.contextChallenge, requestId: `TEST-challenge-${third.jobId}`, payload: {} });
    assert.equal(challenge.status, 200, challenge.text);
    const refused = await w.command(third, { route: DACS_SELLER_HTTP_PATHS.context, requestId: `TEST-context-${third.jobId}`, payload: {} });
    assert.deepEqual([refused.status, refused.json.error, refused.peerHeader, refused.derivedHeader], [503, 'operation_uncertain', null, null], refused.text);
  });
  checkSlots(other);
  const early = await send(s, DACS_SELLER_HTTP_PATHS.payments, 'initial');
  assert.notEqual(early.error, 'peer_job_capacity');
  assert.deepEqual([early.status, early.deliveredEvidencePending, early.delivery?.status], ['payment-evidenced', undefined, 'delivered']);
  for (let waited = 0; w.native.wireState(s).state === 'pending' && waited < 400; waited++) await new Promise(resolve => { setTimeout(resolve, 25); });
  assert.equal(w.native.wireState(s).state, 'completed');
  const paid = await send(s, DACS_SELLER_HTTP_PATHS.payments, 'report');
  assert.equal(paid.delivery.contentHash, early.delivery.contentHash);
  assert.deepEqual(paid, early);
  assert.equal(paid.delivery.status, 'delivered');
  assert.deepEqual(await send(s, DACS_SELLER_HTTP_PATHS.payments, 'replay'), paid);
  const payout = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  assert.deepEqual([w.counts.buyerTransfers, ...walletSteps(w.native), ...delivered(w.native, { ...s, payout })], [1, 1, 1, 1, 1, 1]);
  checkSlots(other);
  maxJobs = 2;
  await w.restart();
  checkSlots(other);
  const next = await w.session();
  await send(next, DACS_SELLER_HTTP_PATHS.proposals, 'proposal');
  assert.ok(next.agreementHash);
});
});
