// A paid purchase of the delegated buyer world with the limits a real host sets: a 30-minute approval, a session and a delegation that
// end with it, and an Agreement deadline of one hour. "Minute" counts from the purchase's preparation, on the one clock both sides share.
import '../../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import { DEPLOYMENT_OBSERVED_AT } from '../../../dacs-seller/test/helpers/recorded-testnet-node.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
const { acknowledgeOpenOrder, effectsOf, observationHold, ONE_OF_EACH, plannedPaidPurchase, protocolOf } = await import('./paid-receipt-steps.mjs');

const { REASK_GAP_MS } = await import('../../src/dacs/delegated-commands.mjs');
const { protocolView } = await import('../../src/dacs/protocol-purchases.mjs');
const { transportPath } = await import('../../../dacs-seller/test/helpers/delegated-custody-fixture.mjs');

export const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
export const COMMANDS = DACS_SELLER_SESSION_PATHS.commands;
export const MINUTE = 60_000, APPROVAL_MINUTES = 30, APPROVAL_MS = APPROVAL_MINUTES * MINUTE;
/** The one answer of a late report the seller does not take, whatever the reason: the status and the exact bytes. */
export const REFUSED = Object.freeze({ status: 408, text: '{"error":"seller_session_capability_expired","message":"seller_session_capability_expired"}', proof: null, peer: null });
// The host's own timer, whose callback ends what is over.
const CLEAN_UP_MS = 60_000;

/** What `act` did: 'answered', or the code it was refused with. */
export const outcomeOf = async (act) => { try { await act(); return 'answered'; } catch (error) { return error?.code ?? error?.message; } };

/**
 * One world with a purchase the seller committed at minute 0. Options: `world`, more options of `delegatedBuyerWorld`; `ownReader`, true for
 * a seller host with its own `contextSessionState`, which names each job in `ended`; `maxJobs`, that host's job limit; `hold`, true for a
 * hold of the payment work right after its chain read. Returns `{ b, p, start, minute(at), cleanUp(), ended, hold(), purchaseAgain() }`: `minute`
 * moves both clocks to that minute, `cleanUp` runs the host's own timer once to its end, and `purchaseAgain` commits one more purchase,
 * after the buyer acknowledged its open order `earlier` if there is one.
 */
export async function committedPurchase(t, { world = {}, agreementContext, ownReader = false, maxJobs, hold = false, beginAfterMs = 0 } = {}) {
  const ended = new Set(), observation = observationHold(), cleanUps = [], { setInterval } = globalThis;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === CLEAN_UP_MS) cleanUps.push(callback); return setInterval(callback, ms, ...rest); });
  // Two purchases can start together. The initial allowance is a quarter of the hourly limit.
  const paidHost = { deadlineSecAfterCommit: 3600, capabilities: (built) => ({ ...(hold ? observation.capabilities(built) : built),
    maxStartsPerHour: 8, ...(ownReader ? { contextSessionState: ({ jobId }) => (ended.has(jobId) ? 'finalised' : null) } : {}), ...(maxJobs === undefined ? {} : { maxJobs }) }) };
  const b = await delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: APPROVAL_MS, ...world, paidHost: { ...paidHost, ...world.paidHost } });
  // Issue the TLS certificate on real time, then align purchase expiry and the two order clocks.
  t.mock.method(Date, 'now', () => DEPLOYMENT_OBSERVED_AT);
  b.advanceBoth(Math.ceil((Date.now() + MINUTE) / 1000) * 1000 - b.now());
  const start = b.now();
  // The world approves for four hours; the row gets the 30 minutes that `prepare` writes.
  const limited = Object.create(b, { purchase: { value: (options) => {
    const p = b.purchase(agreementContext ? { ...options, agreementContext } : options), approvalExpiresAt = new Date(b.now() + APPROVAL_MS).toISOString(), terms = { ...b.stored(p.id).terms, approvalExpiresAt };
    b.writeStore('UPDATE operations SET terms = ?, terms_hash = ?, expires_at = ? WHERE id = ?', JSON.stringify(terms), contentHash(terms), approvalExpiresAt, p.id);
    if (beginAfterMs) b.advanceBoth(beginAfterMs);
    return p;
  } } });
  const purchaseAgain = async ({ earlier } = {}) => {
    const { p, signature } = await plannedPaidPurchase(limited, { earlier });
    await p.call('agreementSubmit', signature);
    // A step can outlast its real-time limit on a loaded machine; the buyer then checks again.
    for (let turn = 0; turn < 10 && b.stored(p.id).status === 'agreement_pending'; turn++) { await pause(); await p.call('protocolRecheck'); }
    const { stage, attempts } = protocolOf(b, p);
    assert.deepEqual([b.stored(p.id).status, stage], ['awaiting_approval', 'seller-committed'],
      `the seller committed (last result was ${attempts.at(-1)?.reason ?? stage})`);
    return p;
  };
  const p = await purchaseAgain();
  const minute = (at) => { const ms = start + Math.round(at * MINUTE) - b.now(); assert.ok(ms >= 0, `minute ${at} is not in the past`); b.advanceBoth(ms); };
  const cleanUp = async () => { cleanUps.at(-1)(); for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate); };
  return { b, p, start, minute, cleanUp, ended, hold: observation.hold, purchaseAgain };
}

/** Approved at minute `approved` and paid on the chain at minute `paid`; the buyer's report never reaches the seller. */
export async function paidReportLost(t, { approved = 20, paid = 21, ...options } = {}) {
  const world = await committedPurchase(t, options);
  return { ...world, txHash: await loseReport(world, world.p, { approved, paid }) };
}
/** The same for one purchase `p` of a world; an order `earlier` that opened since `p` was committed is acknowledged first. */
export async function loseReport({ b, minute }, p, { approved, paid, earlier }) {
  minute(approved);
  if (earlier) await acknowledgeOpenOrder(p, earlier);
  await b.handOff(p);
  minute(paid);
  const txHash = b.buyerPays(p);
  b.gate(PAYMENTS, 'lose-request');
  await outcomeOf(() => p.call('reportWalletResult', { txHash }));
  assert.deepEqual([b.stored(p.id).status, effectsOf(b, p).evidenceSigned], ['settled_verified', 0], 'paid on the chain and unknown to the seller');
  return txHash;
}

/**
 * Paid and reported at minute `at`, while the node hides the payment evidence. The seller of a two-sided order delivers before it; the
 * seller of an ordinary order recorded the payment and answered without a delivery. `nodeAnswers()` lets the node show the evidence again.
 */
export const paidAndRecorded = async (t, { at, ...options } = {}) => recordPayment(await committedPurchase(t, options), at);
export async function recordPayment(world, at = 3) {
  const { b, p, minute } = world, { script } = b.native.node;
  minute(at);
  await b.handOff(p);
  script.programRead = (record) => { if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST the node does not answer'); return record; };
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  await paymentEnded(b, p);
  const twoSided = b.stored(p.id).terms.protocol?.partyCheck === 'two-sided';
  assert.deepEqual([b.stored(p.id).status, b.host.agent().retainsPaymentClaim(p.jobId, { txHash, payerPayingKey: payloadOf(savedReport(b)).payerPayingKey }), effectsOf(b, p).deliverable], ['settled_verified', true, twoSided ? 1 : 0],
    twoSided ? 'delivered before payment evidence' : 'recorded and not delivered');
  return { ...world, txHash, nodeAnswers: () => { script.programRead = null; } };
}

/** The exact bytes of the newest payment command the buyer sent, `nth` from the end. */
export const savedReport = (b, nth = 1) => b.sent(COMMANDS).filter(({ body }) => JSON.parse(body.toString('utf8')).body.route === PAYMENTS).at(-nth).body.toString('utf8');
export const payloadOf = (text) => JSON.parse(text).body.payload;
/** `text`, a saved command, after `change(command)`, as the canonical bytes a buyer would send for it. */
export function altered(text, change) {
  const command = JSON.parse(text);
  change(command);
  delete command.bodyHash;
  return canonicalize({ ...command, bodyHash: sha256Hex(canonicalize(command)) });
}
/** The seller's answer to the exact command `text`: its status, bytes, session proof and in-time signature. */
export async function ask(b, text) {
  const response = await b.post(COMMANDS, text);
  return { status: response.status, text: await response.text(), proof: response.headers.get('x-dacs-session-answer'), peer: response.headers.get('x-dacs-seller-peer') };
}
export const answerOf = ({ text }) => JSON.parse(text).result?.answer;
export const IN_PROGRESS = Object.freeze({ status: 'held', reason: 'payment_in_progress' });
const isInProgress = (answer) => isDeepStrictEqual(answer, IN_PROGRESS);
// A second, so that a buyer asking again on a slow machine stays under the seller's request limit.
const pause = () => new Promise((resolve) => { setTimeout(resolve, 1000); });
// Delivery before evidence leaves the wire attempt open for recovery. The job lock
// still tells us when the seller has finished working on this report.
export async function paymentEnded(b, p) {
  if (b.stored(p.id).terms.protocol.partyCheck === 'two-sided') return waitForJob(b, p);
  return workEnded({ native: b.native, s: { jobId: p.jobId } });
}
async function waitForJob(b, p) {
  // A late report runs under the job lock without opening a wire attempt.
  for (let turn = 0; b.native.lockedJobs().includes(p.jobId); turn++) {
    assert.ok(turn < 120, 'the seller finished the late report');
    await pause();
  }
}

export function assertLatePending(answer, jobId) {
  assert.deepEqual([answer.status, answer.peer, typeof answer.proof], [200, null, 'string']);
  const paid = answerOf(answer), delivery = paid.deliveredEvidencePending?.delivery;
  assert.deepEqual([paid.status, paid.reason, delivery?.status, delivery?.logicalAddress],
    ['held', 'payment_evidence_pending', 'delivery-ready', `dacs4:deliverable:${jobId}`]);
  assert.deepEqual(Object.keys(paid.publicSignedCreates), [delivery.logicalAddress]);
}

/** `ask`, again while the work is in progress: the work can outlast the one wait of a command, which is real time. */
export async function askToEnd(b, text) {
  for (;;) {
    const answer = await ask(b, text);
    if (answer.status !== 200) return answer;
    const paid = answerOf(answer);
    if (paid?.reason === 'payment_evidence_pending') assertLatePending(answer, payloadOf(text).jobId);
    else if (!isInProgress(paid)) return answer;
    await pause();
  }
}
/**
 * The buyer's own recheck of `p`, again while the seller answers that the payment is in progress, and again after the gap when the lookup
 * of a late payment left its report to the next recheck.
 */
export async function recheck(b, p) {
  for (let turn = 0; turn < 20; turn++) {
    await p.call('protocolRecheck');
    const protocol = protocolOf(b, p), reason = protocol.attempts.at(-1).reason;
    if (protocol.paymentProgress?.lateAfterLookup) { b.advanceBoth(REASK_GAP_MS); continue; }
    if (reason === IN_PROGRESS.reason) { await pause(); continue; }
    if (protocol.stage === 'delivered-evidence-pending' || reason === 'payment_evidence_pending') {
      if (b.stored(p.id).terms.protocol.partyCheck === 'two-sided') await waitForJob(b, p);
      else await paymentEnded(b, p).catch(() => {});
      const retryAt = protocol.deliveredPending?.retryAt;
      if (retryAt && retryAt > b.now()) b.advanceBoth(retryAt - b.now());
      const until = performance.now() + 15_000;
      while (performance.now() < until && effectsOf(b, p).deliveryEvidence === 0) await new Promise((resolve) => { setTimeout(resolve, 25); });
      if (effectsOf(b, p).deliveryEvidence === 0) await pause();
      continue;
    }
    return;
  }
}
/** A buyer that received the delivery first asks for the receipt at the saved time. */
export async function recheckForReceipt(b, p) {
  await recheck(b, p);
  const { stage, deliveredPending } = protocolOf(b, p);
  if (stage !== 'delivered-evidence-pending') return;
  assert.equal(deliveredPending.evidenceDiffers, false);
  if (b.stored(p.id).terms.protocol.partyCheck !== 'two-sided') await paymentEnded(b, p);
  await waitForJob(b, p);
  b.advanceBoth(Math.max(0, deliveredPending.retryAt - b.now()));
  await recheck(b, p);
}
/** Asserts that `answer` is the finished payment with its delivery, under the seller's session proof and no in-time signature. */
export function assertLateDelivery(answer, label = '') {
  assert.deepEqual([answer.status, answer.peer], [200, null], `${label} ${answer.text}`);
  assert.equal(typeof answer.proof, 'string', label);
  assert.equal(answerOf(answer).delivery?.status, 'delivered', `${label} ${answer.text}`);
}

/** What the buyer's own tools show of purchase `p` now. */
export const viewOf = (b, p) => protocolView(b.stored(p.id), { now: b.now });
/** The order's units, its place and its purchase details as the seller keeps them. */
export function placeOf(b, jobId) {
  const db = new DatabaseSync(transportPath(b.host.native.dataDirectory), { readOnly: true });
  try {
    return { units: db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(jobId)?.state ?? null,
      retired: db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').get(jobId)?.job_retired ?? 0,
      details: Boolean(db.prepare('SELECT 1 FROM kit_purchase_profiles WHERE job = ?').get(jobId)) };
  } finally { db.close(); }
}

// Every file below the seller's directory: each table's rows of a database, and the hash of any other file. A job's row counts as the
// session it holds: the readback of the commitment saves the same session again under a new save number.
function filesBelow(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name), name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return filesBelow(path, `${name}/`);
    if (/-(wal|shm|journal)$/.test(entry.name)) return [];
    if (!entry.name.endsWith('.sqlite')) return [[name, sha256Hex(readFileSync(path))]];
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
        .map((table) => [`${name}:${table.name}`, JSON.stringify(db.prepare(`SELECT * FROM "${table.name}"`).all().map((row) => (table.name === 'seller_jobs' ? { job: row.job, session: JSON.parse(row.value).payload.body.session } : row)), (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value))]);
    } finally { db.close(); }
  });
}
// A seller that has started looks at its open payments once, and holds the lock of its receipt store for a moment while it reads.
const RECEIPT_LOCK = /\/seller-receipts\.(lock|reclaim)/;
async function filesAtRest(directory) {
  for (;;) {
    try {
      const files = Object.fromEntries(filesBelow(directory));
      if (!Object.keys(files).some((name) => RECEIPT_LOCK.test(name))) return files;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}
/** Everything a refused report must leave as it was: the seller's files and databases while nobody reads its receipts, what it signed and sent, and the chain. */
export const traceOf = async (b, p) => ({ files: await filesAtRest(b.host.native.dataDirectory), effects: effectsOf(b, p),
  signed: [b.host.counts.delegatedSignatures, b.host.counts.responseSignatures, b.host.counts.evidenceSignatures], runs: b.host.counts.baseCalls.submitDelegatedPayment });
/** Asserts that `after` differs from `before` in no file but exactly those of `changed`, and in nothing signed, sent or done. */
export function assertNoTrace(before, after, label, changed = []) {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  assert.deepEqual([...names].filter((name) => before.files[name] !== after.files[name]).sort(), [...changed].sort(), `${label}: the seller's files`);
  assert.deepEqual([after.effects, after.signed, after.runs], [before.effects, before.signed, before.runs], label);
}
/** What the buyer reads, word for word, of a payment whose block came at or after the end of the approval. */
const HELD_TEXT = 'paid. This program verified the payment on the chain. Its block came at or after the end of this approval. A person at the seller must release the delivery. Send no second payment. Keep the transaction hash and ask the seller.';
/** Asserts that purchase `p` shows that text and no other, in `next` and in its last attempt. */
export function assertHeldText(b, p, label) {
  const { next, lastAttempt, layers } = viewOf(b, p);
  assert.deepEqual([next, lastAttempt.reason, layers.service], [HELD_TEXT, HELD_TEXT, 'not-confirmed'], label);
  assert.doesNotMatch(next, /fail|pay again|refund|minute|hour|soon/i, label);
}
export { effectsOf, ONE_OF_EACH, protocolOf };
