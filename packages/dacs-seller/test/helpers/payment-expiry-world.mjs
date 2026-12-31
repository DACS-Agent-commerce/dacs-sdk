// One paid delegated host whose payment a test can hold, cut or outlast, and what such a payment left behind: its effects where they
// happen, its attempts in the wire journal and its stored command rows.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { lateSellerCreatePass } from '../../src/devnet-demo/create-pass.mjs';
import { testRunCreate } from './agent-signing.mjs';
import { commandOf, commandRows } from './delegated-command-world.mjs';
import { transportPath } from './delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './delegated-host.mjs';
import { assertUndecided } from './undecided-answer.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// Just past a signed request's life, the host's lease of an open wire attempt, and the world's session.
export const PAST_REQUEST_MS = 30_001;
// How long the seller keeps a payment command waiting before it answers that the payment is in progress.
export const PAYMENT_ANSWER_WAIT_MS = 10_000;
export const PAST_LEASE_MS = 300_001;
export const SESSION_MS = 10 * 60_000;
// How long before the session's end the last accepted payment is sent.
export const LAST_MOMENT_MS = 20_000;
export const SWEEP_INTERVAL_MS = 60_000;
export const IN_PROGRESS = Object.freeze({ status: 'held', reason: 'payment_in_progress' });
export const ONE_OF_EACH = Object.freeze({ transfers: 1, evidenceSigned: 1, evidenceSent: 1, evidence: 1, deliverable: 1, deliveryEvidence: 1 });

// Every effect of the job's payment so far: the buyer's transfers, the wallet's signatures and sends of the payment evidence, and the
// CREATEs the node holds at the job's three addresses.
export const effectsOf = (w, s) => {
  const { railId, phaseIndex } = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  return { transfers: w.counts.buyerTransfers, evidenceSigned: w.native.counts.walletSignatures, evidenceSent: w.native.counts.walletBroadcasts,
    evidence: w.createsAt(paymentEvidenceAddress(s.jobId, railId, phaseIndex)), deliverable: w.createsAt(`dacs4:deliverable:${s.jobId}`), deliveryEvidence: w.createsAt(`dacs4:evidence:${s.jobId}`) };
};
// A paid host world whose payment observation, the wait before the payment evidence is signed, a test may hold. `beforeTransfer(world)`
// runs after the commitment and before the buyer's transfer; `capabilities(built)` returns the capabilities each host start takes.
export async function expiryWorld(t, { onAgent, hostSource, beforePurchase, beforeTransfer, nativeOptions, capabilities = (built) => built } = {}) {
  const sweeps = [], { setInterval } = globalThis;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { if (ms === SWEEP_INTERVAL_MS) sweeps.push(callback); return setInterval(callback, ms, ...rest); });
  let observing = null;
  // Registered before the world, so a failed test lets the held payment finish before the world closes its host.
  const holds = [];
  t.after(() => { for (const held of holds) held.release(); });
  const w = await paidDelegatedHostWorld(t, { onAgent, hostSource, nativeOptions: { walletTimeoutMs: HELD.timeout, ...nativeOptions }, capabilities: (built) => ({ ...capabilities(built), afterPaymentObservation: async () => {
    const held = observing;
    observing = null;
    held?.reach();
    await held?.released;
  } }) });
  // Holds the next payment right after its transfer was observed: nothing of its evidence is signed yet.
  const holdObservation = () => {
    const held = {};
    held.reached = new Promise((resolve) => { held.reach = resolve; });
    held.released = new Promise((resolve) => { held.release = resolve; });
    observing = held;
    holds.push(held);
    return { reached: held.reached, release: held.release };
  };
  // Holds the next payment right after its evidence CREATE was sent and is in a block.
  const holdSend = () => { const held = w.native.hold('walletBroadcast'); holds.push(held); return held; };
  // One periodic sweep of the running host, which ends sessions past their life and returns what ended purchases hold.
  const sweep = async () => { sweeps.at(-1)(); for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate); };
  if (beforePurchase) await beforePurchase(w);
  const s = await w.session();
  for (const route of [PROPOSALS, COMMITMENTS]) {
    const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}-${s.jobId}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
  }
  beforeTransfer?.(w);
  w.paymentTransfer(s);
  const body = await w.payload(s, PAYMENTS);
  const pay = (name, payload = body) => w.command(s, { route: PAYMENTS, requestId: `TEST-payment-${name}`, payload });
  // Whether the node fails every transaction read from now on.
  const unreachable = (failing) => { w.native.node.script.transferRead = failing ? () => { throw new Error('TEST the node cannot be reached'); } : null; };
  return { ...w, s, body, pay, holdObservation, holdSend, sweep, unreachable, effects: () => effectsOf(w, s), rowOf: (name) => commandRows({ path: transportPath(w.native.dataDirectory) }).find((row) => row.requestId === `TEST-payment-${name}`) };
}
// A paid host world that uses the host's own boundary for the fixture anchor, just as a wallet session does, with the next Deliverable
// held in its block: `held` is `{ reached, release }`. `beforeCreate(act)` runs `act()` once, after the next CREATE's approval and right
// before its pass opens, whose last checks come before the signature and the send.
export async function fencedWorld(t, { onAgent, nativeOptions, ...options } = {}) {
  let runCreate, before = null;
  const opening = () => { const act = before; before = null; act?.(); return runCreate; };
  const w = await expiryWorld(t, {
    onAgent: (agent, effectBoundary, handlerOptions) => {
      ({ runCreate } = testRunCreate({ effectBoundary }));
      onAgent?.(agent, effectBoundary, handlerOptions);
    },
    nativeOptions: { ...nativeOptions, runCreate: lateSellerCreatePass(opening) }, ...options,
  });
  return { ...w, held: w.native.hold('deliverableBlock'), beforeCreate: (act) => { before = act; } };
}
// Runs `act()` once, at the seller's first transaction read for which `when(read)` holds: the payment work is then in the middle of a step.
export function atRead(w, when, act) {
  const { script } = w.native.node, prior = script.onRead;
  script.onRead = (read) => { prior?.(read); if (when(read)) { script.onRead = prior; act(); } };
}
// The points of an ordinary order's payment work a test cuts at: the payment evidence is recorded first, then the delivery is made.
export const POINTS = Object.freeze({
  'before the evidence is signed': (w) => ({ hash }) => hash === w.s.txHash && w.counts.evidenceSignatures === 0,
  'between the evidence and the delivery': (w) => () => w.effects().evidence === 1 && w.effects().deliverable === 0,
  'after the delivery and before the answer': (w) => () => w.effects().deliveryEvidence === 1,
});
// The same for a two-sided order, which delivers before it records the payment evidence.
export const TWO_SIDED_POINTS = Object.freeze({
  'before the evidence is signed': POINTS['before the evidence is signed'],
  'before the delivery is submitted': (w) => () => w.counts.evidenceSignatures === 1 && w.effects().deliverable === 0,
  'after the delivery and before the answer': (w) => () => w.effects().deliverable === 1,
});
// The two asynchronous holds of the unfinished work of an ordinary order: each returns `{ reached, release }`.
export const HOLDS = Object.freeze({
  'before the evidence is signed': (w) => w.holdObservation(),
  'between the evidence and the delivery': (w) => w.holdSend(),
});
// The same for a two-sided order.
export const TWO_SIDED_HOLDS = Object.freeze({
  'before the evidence is signed': HOLDS['before the evidence is signed'],
  'before the delivery is submitted': (w) => w.native.hold('deliverableApproval'),
});
// The limit of each test that holds a payment: a command that waits for the held payment fails the test instead of hanging it.
export const HELD = Object.freeze({ timeout: 300_000 });
// The header that asks for a lookup of what the seller stored for a command, with the command's own ID and bytes.
export const LOOKUP = Object.freeze({ 'x-dacs-replay-only': '1' });
export const lookUp = (w, name, payload = w.body) => w.command(w.s, { route: PAYMENTS, requestId: `TEST-payment-${name}`, payload, headers: LOOKUP });
// What a lookup must leave as it was: the payment's effects, the seller's signatures with the session key, its wire journal, its
// command rows and its payment runs.
export const lookupState = (w) => ({ effects: w.effects(), delegated: w.counts.delegatedSignatures, journal: w.counts.journalRows, runs: w.counts.baseCalls.submitDelegatedPayment,
  rows: canonicalize(commandRows({ path: transportPath(w.native.dataDirectory) }).map((row) => ({ ...row }))) });
export const refusalOf = (answer) => answer.json.result?.answer?.error ?? answer.json.error;
export const assertUnsigned = (answer, status, code, label) => assert.deepEqual([answer.status, answer.json.error, answer.peerHeader, answer.derivedHeader], [status, code, null, null], label);
// Asserts the signed final answer of a payment command: delivered, with the pointers of both delivery records.
export const assertReceipt = async (w, answer, label = '') => {
  assert.equal(answer.status, 200, `${label} ${answer.text}`);
  assert.equal(answer.json.result.answer.delivery?.status, 'delivered', `${label} ${answer.text}`);
  assert.deepEqual(Object.keys(answer.json.result.answer.publicSignedCreates), [`dacs4:deliverable:${w.s.jobId}`, `dacs4:evidence:${w.s.jobId}`], label);
  await w.verifyPeer(answer.text, answer.peerHeader);
};
export const assertInProgress = async (w, answer, label) => {
  assert.deepEqual([answer.status, answer.json.result?.answer], [200, IN_PROGRESS], `${label ?? ''} ${answer.text}`);
  await w.verifyPeer(answer.text, answer.peerHeader);
};
// The payment command named `name` with `payload`, as the world sends it.
export const paymentCommand = (w, name, payload = w.body) => commandOf(w.s, { requestId: `TEST-payment-${name}`, route: PAYMENTS, payload, scope: { agreementHash: w.s.agreementHash } });
// Pays as `name` with `payload`, another claim than the job's own, which the Base refuses with 409 `code`. That refusal decides nothing about
// the order, so it is an undecided answer, which is not signed (assertUndecided). `first` is 'completed' for another transaction once the
// job's payment has its result, whose request the seller admits before it refuses it; otherwise it admits none. Resolves with the
// milliseconds the answer took.
export async function assertClaimUndecided(w, name, payload, code, first = false) {
  const before = w.order(w.s.jobId), asked = performance.now(), answer = await w.pay(name, payload), took = performance.now() - asked;
  await assertUndecided(w, { body: paymentCommand(w, name, payload), answer, base: [409, code], before, first }, name);
  return took;
}
// The attempts of the job's payment operation in the host's wire journal: null for an open one, else its end's outcome.
export function attempts(w) {
  const directory = join(w.native.dataDirectory, 'wire-journal'), names = readdirSync(directory), found = [];
  const operationId = sha256Hex(canonicalize({ seller: w.native.listing.seller.identity.presentedBy, jobId: w.s.jobId, path: PAYMENTS }));
  for (let n = 0; names.includes(`o-${operationId}-${n}`); n++) {
    const end = names.includes(`o-${operationId}-${n}.end`) ? JSON.parse(readFileSync(join(directory, `o-${operationId}-${n}.end`), 'utf8')) : null;
    found.push(end === null ? null : { status: end.outcome?.status ?? null });
  }
  return found;
}
// Waits until the payment work that outlived its command has ended its attempt.
export async function workEnded(w, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  while (attempts(w).at(-1) === null) {
    if (Date.now() > until) throw new Error('TEST the running payment did not end');
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}
// A command answered at delivery can read the final receipt under the same request ID.
export async function receiptAnswer(w, name, response = w.pay(name)) {
  const first = await response;
  if (first.json.result?.answer?.reason !== 'payment_evidence_pending') return first;
  assert.equal(first.status, 200);
  assert.equal(first.json.result.answer.deliveredEvidencePending.delivery.status, 'delivery-ready');
  await w.verifyPeer(first.text, first.peerHeader);
  await workEnded(w);
  return w.pay(name);
}
// A process that dies here writes nothing more: the transport store and the wire journal refuse every later write until the returned
// function makes them writable for the restarted host.
export function crashHere(w) {
  const resume = w.native.stopWrites?.();
  const directories = [join(w.native.dataDirectory, 'transport'), join(w.native.dataDirectory, 'wire-journal'), join(w.native.dataDirectory, 'seller')];
  const modes = (mode, fileMode) => { for (const directory of directories) { for (const { name, ...entry } of readdirSync(directory, { withFileTypes: true }).map((e) => ({ name: e.name, file: e.isFile() }))) if (entry.file) chmodSync(join(directory, name), fileMode); chmodSync(directory, mode); } };
  modes(0o500, 0o400);
  return () => { modes(0o700, 0o600); resume?.(); };
}
