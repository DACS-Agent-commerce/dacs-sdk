// A paid buyer whose seller could not finish the first claim asks again until it has its receipt. The answers here are the running
// seller's own: the front only relays them, and only the scripted node stops answering. An answer without a result is undecided and not signed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, assertUndecidedAnswer, entriesOn, paymentHeaders, plannedPaidPurchase, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { REASK_GAP_MS, assertResumeRoom, delegatedCommandBody, pendingHandoffEntry, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { paymentCommandRoom } = await import('../src/dacs/payment-command-room.mjs');

const { commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
/** Longer than the seller's work lease: work that a failed claim left open is free again. */
const PAST_THE_LEASE_MS = 301_000;
/** One call of the buyer looks a running payment up for at most this long, in real time. A single answer may take longer on a busy machine. */
const SHORT_CALLS = { configure: (settings) => ({ ...settings, sellerRequestTimeoutMs: 20_000 }), connectionWaitFactor: 8 };

/** The seller's own answers on `route` so far, each its status and its code or result; an undecided one is not signed and has only a code. */
const sellerAnswers = (b, route) => b.relayed(route).map(({ host }) => {
  const { error, result } = JSON.parse(host.body.toString('utf8'));
  return `${host.status} ${error ?? result.answer.error ?? result.answer.status}`;
});
/** While the seller works on its first command on `route`, the first node read that `matches(address, earlier)` accepts is not answered. */
function failOneRead(b, route, matches) {
  const { script } = b.native.node, earlier = [];
  let failed = false;
  script.programRead = (record) => {
    if (failed || b.commandSends(route).length === 0 || b.relayed(route).length > 0) return record;
    const address = record?.metadata.logicalAddress ?? '';
    failed = matches(address, earlier);
    earlier.push(address);
    if (failed) throw new Error('TEST the node does not answer');
    return record;
  };
  return () => { script.programRead = null; return failed; };
}
/** Checks once per gap, then once the seller's lease is over, until purchase `p` reaches `stage`. */
async function checkUntil(b, p, stage) {
  for (const wait of [REASK_GAP_MS, REASK_GAP_MS, PAST_THE_LEASE_MS]) {
    b.advanceBoth(wait);
    await p.call('protocolRecheck');
    if (protocolOf(b, p).stage === stage) return;
  }
}
/**
 * One check that is still asking when the seller's lease ends. The shared clock stands still while a call runs, so it is moved past the lease
 * once the buyer has recorded two answers that the payment is in progress, in the pause before it looks again. A lookup starts no work
 * of the seller, so the call ends with the order open, and the first check after one full re-ask gap must bring the order.
 */
async function checkPastTheLease(b, p) {
  b.advanceBoth(REASK_GAP_MS);
  const saved = () => b.events(p.id).filter(({ type }) => type === 'protocol_payment_progress').length;
  const before = b.relayed(PAYMENTS).length, savedBefore = saved(), asked = () => sellerAnswers(b, PAYMENTS).slice(before);
  let over = false;
  const check = p.call('protocolRecheck').finally(() => { over = true; });
  check.catch(() => {});
  for (let tries = 0; !over && saved() < savedBefore + 2 && tries < 2_400; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
  assert.deepEqual(asked().slice(0, 2), ['200 held', '200 held'], 'two answers within a minute that the payment is in progress, while the seller holds its lease');
  assert.deepEqual([over, protocolOf(b, p).stage], [false, 'payment-observed'], 'the call is still asking and nothing is delivered before the lease ends');
  assert.deepEqual([entriesOn(b, p, PAYMENTS).length, withoutLookups(b).length], [2, 2], 'two payment entries and two unmarked sends before the lease ends');
  b.advanceBoth(PAST_THE_LEASE_MS);
  await check;
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'native-payment-evidence-held'], 'the payment stands and its order is open');
  assert.deepEqual([entriesOn(b, p, PAYMENTS).length, withoutLookups(b).length], [2, 2], 'no third payment entry or unmarked send before the gap after the lease');
  b.advanceBoth(REASK_GAP_MS);
  await p.call('protocolRecheck');
  assert.equal(protocolOf(b, p).stage, 'delivered');
  assert.deepEqual([entriesOn(b, p, PAYMENTS).length, withoutLookups(b).length], [3, 3], 'the third payment entry and unmarked send run after the lease and gap');
}
/**
 * The payment commands the front received that are no lookups, in order. Asserts that there are lookups, and that each is marked as one and
 * repeats the command right before it byte for byte, which the seller had answered that the payment is in progress.
 */
function withoutLookups(b) {
  const sent = sentOn(b, PAYMENTS), marks = paymentHeaders(b).map((header) => header['x-dacs-replay-only']);
  const reasons = b.relayed(PAYMENTS).map(({ host }) => JSON.parse(host.body.toString('utf8')).result?.answer.reason);
  const commands = sent.filter((text, at) => {
    if (marks[at] === undefined) return true;
    assert.deepEqual([marks[at], text, reasons[at - 1]], ['1', sent[at - 1], 'payment_in_progress'], 'a lookup repeats the command of the running payment');
    return false;
  });
  assert.ok(commands.length < sent.length, 'the running payment was looked up');
  return commands;
}
/**
 * Asserts that every later command on `route` is a new request that names the first and carries its payload byte for byte. With `resent`
 * the first command itself went out once more, byte for byte, before any new one; no command is sent twice otherwise. With `lookedUp` the
 * buyer also looked its running payment up in between, which `withoutLookups` checks.
 */
function assertAskedAgain(b, p, route, { resent = false, lookedUp = false } = {}) {
  const [[firstId, first], ...later] = entriesOn(b, p, route), payload = canonicalize(savedCommandBody(first).body.payload);
  assert.ok(later.length > 0, 'the seller was asked again');
  for (const [requestId, entry] of later) {
    assert.deepEqual([requestId === firstId, entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)], [false, firstId, payload]);
  }
  const [firstSent, ...laterSent] = lookedUp ? withoutLookups(b) : sentOn(b, route);
  if (resent) assert.equal(laterSent.shift(), firstSent, 'the first command goes out once more, byte for byte, before any new one');
  if (route === PAYMENTS && !lookedUp) {
    const headers = paymentHeaders(b).map((header) => header['x-dacs-replay-only']);
    assert.deepEqual(headers, [undefined, ...(resent ? ['1'] : []), ...laterSent.map(() => undefined)]);
  }
  const ids = [firstSent, ...laterSent].map((text) => JSON.parse(text).requestId);
  assert.deepEqual(ids, [firstId, ...later.map(([requestId]) => requestId)], 'each unmarked command matches one saved entry');
  assert.equal(new Set(ids).size, ids.length, 'no command was sent twice');
}

/** From now on the seller's answers carry the signed Deliverable CREATE of `p` that its send wallet keeps, so the buyer can read it back. */
function publishDeliverable(b, p) {
  b.host.lookupWith(async ({ artifactKind }) => (artifactKind === 'Deliverable' ? b.keptDeliverable(p.jobId) : null));
}

const DELIVERABLE_READ = (address) => address.startsWith('dacs4:deliverable:');
const FAILED_READS = [
  ['its Deliverable cannot be read back', DELIVERABLE_READ, () => {}],
  ['its Deliverable cannot be read back, and the buyer restarts', DELIVERABLE_READ, (b) => b.restart()],
  ['its Deliverable cannot be read back, and the seller restarts', DELIVERABLE_READ, (b) => b.host.restart()],
];
for (const [name, matches, between] of FAILED_READS) {
  test(`a paid buyer receives its order after the seller answered the first claim with no result: ${name}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true, ...SHORT_CALLS }), p = await approvedPaidPurchase(b), restoreNode = failOneRead(b, PAYMENTS, matches);
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
    assert.equal(restoreNode(), true, 'the chosen read failed');
    assertUndecidedAnswer(b, p, PAYMENTS, /^503 [a-z_]+$/, {}, name);
    assert.equal(b.relayed(PAYMENTS).length, 1, 'the seller gave one answer without a result');
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed'], 'the payment stands and its order is open');
    const signatures = b.signatures();
    await between(b);
    await checkPastTheLease(b, p);
    assertReceiptHeld(b, p, name);
    assertAskedAgain(b, p, PAYMENTS, { lookedUp: true });
    assert.equal(b.signatures(), signatures, 'no wallet signature was asked for');
  });
}

test('a paid buyer whose seller cannot read the finished order\'s commitment again for its answer is told that the payment is in progress, and receives its order in the same call', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const restoreNode = failOneRead(b, PAYMENTS, (address, earlier) => address.startsWith('dacs3:commit:') && earlier.some((read) => read.startsWith('dacs4:evidence:')));
  const report = p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  while (b.relayed(PAYMENTS).length === 0) await new Promise((resolve) => { setTimeout(resolve, 25); });
  assert.equal(restoreNode(), true, 'the chosen read failed');
  assert.deepEqual(sellerAnswers(b, PAYMENTS), ['200 held'], 'the seller signed that the payment is in progress');
  // The lease ends on the clock both sides read, while the call's own time to wait for its answer has not run out.
  b.native.setClock(b.now() + PAST_THE_LEASE_MS);
  await report;
  assertReceiptHeld(b, p);
  assertAskedAgain(b, p, PAYMENTS, { resent: true });
});

test('a buyer whose seller answered the commitment with no result asks again and may then pay', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const restoreNode = failOneRead(b, COMMITMENTS, (address) => address.startsWith('dacs3:commit:') || address === '');
  await p.call('agreementSubmit', signature);
  assert.equal(restoreNode(), true, 'the chosen read failed');
  assert.match(sellerAnswers(b, COMMITMENTS).join(), /^503 [a-z_]+$/, 'the seller gave one answer without a result');
  assertUndecidedAnswer(b, p, COMMITMENTS, /^503 [a-z_]+$/);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', 'agreement-anchored'], 'nothing can be paid yet');
  await p.call('protocolRecheck');
  assert.equal(b.commandSends(COMMITMENTS).length, 1, 'a check inside the gap sends nothing');
  b.restart();
  await checkUntil(b, p, 'seller-committed');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the seller committed');
  assertAskedAgain(b, p, COMMITMENTS, { resent: true });
  assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 1, 'one commitment was written');
});

test('a paid buyer can explicitly resume one pending payment from signed Agreement state', async (t) => {
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), p = await approvedPaidPurchase(b);
  b.approval.script.push('refuse');
  publishDeliverable(b, p);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const [[requestId, report]] = entriesOn(b, p), scope = await b.withheldScope(p.jobId), signatures = b.signatures();
  assert.deepEqual([sellerAnswers(b, PAYMENTS), report.stage, protocolOf(b, p).sellerSuspension], [['503 operation_uncertain'], 'pending', undefined]);
  const view = () => protocolView(b.stored(p.id), { now: b.now });
  assert.equal(view().resumeSuspensionId, requestId);
  const state = DACS_SELLER_HTTP_PATHS.state, reads = b.commandSends(state).length;
  const act = (resumeSuspensionId) => p.call('protocolRecheck', { resumeSuspensionId });
  await act('unrelated');
  assert.deepEqual([b.commandSends(state).length, paymentHeaders(b).length], [reads, 1]);
  b.gate(state, 'unsigned-refusal');
  await assert.rejects(act(requestId), { code: 'seller_command_answer_invalid' });
  assert.deepEqual([view().resumeSuspensionId, paymentHeaders(b).length], [requestId, 1]);
  await act(requestId);
  const [, [resumeId, resumed]] = entriesOn(b, p);
  assert.notEqual(resumeId, requestId);
  assert.deepEqual([resumed.resumeOf, resumed.explicitResumeScope, savedCommandBody(resumed).body], [requestId, scope, savedCommandBody(report).body]);
  assert.equal(b.commandSends(state).length, reads + 2);
  assert.equal(view().resumeSuspensionId, undefined);
  await b.restart();
  await act(requestId);
  assert.equal(paymentHeaders(b).length, 2);
  assert.equal(paymentHeaders(b).filter((h) => h['x-dacs-explicit-resume-scope']).length, 1);
  await checkDelivery({ b, p, scope, signatures });
});

const { protocolView: paidView } = await import('../src/dacs/protocol-purchases.mjs');

function earlierProgress(protocol, requestId, report) {
  const payload = savedCommandBody(report).body.payload;
  const sellerRequests = { ...protocol.sellerRequests }, delegatedCommandHandoffs = { ...protocol.delegatedCommandHandoffs };
  // An earlier buyer kept a separate command for each answered progress check.
  const earlier = (id, revision, fields = {}) => {
    const body = delegatedCommandBody(protocol, id, PAYMENTS, payload), entry = pendingHandoffEntry(protocol, body);
    const request = { requestId: id, bodyHash: body.bodyHash, route: PAYMENTS };
    const answer = { request, result: { answer: { status: 'held', reason: 'payment_in_progress' } } };
    delegatedCommandHandoffs[id] = { ...entry, request, answer, stage: 'answered', revision, ...fields };
    sellerRequests[`session:${id}`] = { path: DACS_SELLER_SESSION_PATHS.commands, bodyB64: entry.bodyB64, bodyHash: sha256Hex(canonicalize(body)) };
  };
  earlier('first', report.revision - 4);
  earlier('again', report.revision - 3, { reaskOf: 'first' });
  earlier('later', report.revision - 2, { reaskOf: 'first' });
  earlier('waiting', report.revision - 1, { reaskOf: 'first', stage: 'pending', answer: undefined });
  delegatedCommandHandoffs[requestId] = { ...report, reaskOf: 'first' };
  const count = Object.keys(sellerRequests).filter((key) => key.startsWith('session:')).length;
  for (let i = count; i < 1024; i++) sellerRequests[`session:filler-${i}`] = { bodyB64: 'e30' };
  return { sellerRequests, delegatedCommandHandoffs };
}

test('a delivery request shares space only with answered progress checks for its own payment', () => {
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, payload = { txHash: 'ab'.repeat(32) };
  const p = { sessionBegin: { scope }, sessionCommandCapability: { token: 'test' }, sessionDelegation: { payload: {}, signature: 'test' } };
  const report = { ...pendingHandoffEntry(p, delegatedCommandBody(p, 'latest', PAYMENTS, payload)), revision: 5 };
  const full = { ...p, ...earlierProgress({ ...p, sellerRequests: { 'session:latest': { bodyB64: report.bodyB64 } } }, 'latest', report) };
  const state = delegatedCommandBody(p, 'state', DACS_SELLER_HTTP_PATHS.state, {}), payment = delegatedCommandBody(p, 'resume', PAYMENTS, payload);
  const limit = { code: 'seller_request_limit' };
  assert.throws(() => assertResumeRoom(full, state, payment), limit);
  assert.throws(() => paymentCommandRoom(full, delegatedCommandBody(p, 'other', PAYMENTS, { txHash: 'cd'.repeat(32) }), state), limit);
  assert.throws(() => paymentCommandRoom({ ...full, paymentProgress: { requestId: 'again' } }, payment, state), limit);
  for (const partial of [{ sessionBegin: undefined }, { sessionDelegation: undefined }, { sessionDelegation: { payload: {} } }, { sessionCommandCapability: undefined }]) {
    assert.throws(() => paymentCommandRoom({ ...full, ...partial }, payment, state), limit);
  }
  const suspension = { id: 'stop', path: 'session:again' };
  assert.throws(() => paymentCommandRoom({ ...full, sellerSuspension: suspension }, payment, state), limit);
  const resumed = { ...full.delegatedCommandHandoffs.latest, resumeSuspension: suspension };
  assert.throws(() => paymentCommandRoom({ ...full, delegatedCommandHandoffs: { ...full.delegatedCommandHandoffs, latest: resumed } }, payment, state), limit);
  for (const mark of [{ lastClass: 'suspended' }, { undecided: true }]) {
    const sellerRequests = { ...full.sellerRequests, 'session:again': { ...full.sellerRequests['session:again'], ...mark } };
    assert.throws(() => paymentCommandRoom({ ...full, sellerRequests }, payment, state), limit);
  }
  const handoffs = full.delegatedCommandHandoffs, again = handoffs.again;
  const keep = (id, fields) => {
    const delegatedCommandHandoffs = { ...handoffs, [id]: { ...handoffs[id], ...fields } };
    assert.throws(() => paymentCommandRoom({ ...full, delegatedCommandHandoffs }, payment, state), limit);
  };
  for (const link of ['resumeOf', 'retryOf', 'reaskOf']) keep('waiting', { [link]: 'again' });
  for (const fields of [
    { revision: report.revision + 1 }, { refusal: { status: 429 } }, { inFlight: { act: 'act' } }, { resumeOf: 'first' }, { retryOf: 'first' },
    { answer: { result: { answer: { status: 'delivered' } } } }, { request: { ...again.request, requestId: 'other' } },
    { request: { ...again.request, bodyHash: report.bodyHash } }, { bodyHash: report.bodyHash },
  ]) keep('again', fields);
  for (const fields of [{ path: PAYMENTS }, { bodyB64: report.bodyB64 }, { bodyHash: report.bodyHash }]) {
    const sellerRequests = { ...full.sellerRequests, 'session:again': { ...full.sellerRequests['session:again'], ...fields } };
    assert.throws(() => paymentCommandRoom({ ...full, sellerRequests }, payment, state), limit);
  }
  const patch = paymentCommandRoom(full, payment, state);
  assert.deepEqual(Object.keys(patch.delegatedCommandHandoffs).sort(), ['first', 'latest', 'waiting']);
  assert.deepEqual([Object.keys(full.sellerRequests).length, Object.keys(patch.sellerRequests).length], [1024, 1022]);
  assertResumeRoom({ ...full, ...patch }, state, payment);
  assert.equal(paymentCommandRoom({ ...full, ...patch }, payment, state), undefined);
  assert.equal(Object.keys(paymentCommandRoom(full, payment, null).sellerRequests).length, 1022);
  assert.equal(Object.keys(paymentCommandRoom(full, payment).sellerRequests).length, 1022);
});

test('combining progress leaves room for both resume commands at the request and handoff byte limits', () => {
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, payload = { txHash: 'ab'.repeat(32) };
  const p = { sessionBegin: { scope }, sessionCommandCapability: { token: 'test' }, sessionDelegation: { payload: {}, signature: 'test' } };
  const report = { ...pendingHandoffEntry(p, delegatedCommandBody(p, 'latest', PAYMENTS, payload)), revision: 5 };
  const full = earlierProgress({ ...p, sellerRequests: { 'session:latest': { bodyB64: report.bodyB64 } } }, 'latest', report);
  const state = delegatedCommandBody(p, 'state', DACS_SELLER_HTTP_PATHS.state, {}), payment = delegatedCommandBody(p, 'resume', PAYMENTS, payload);
  const reserve = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
  const bodies = [state, payment].map((body) => Buffer.from(canonicalize(body)).toString('base64url').length);
  const kept = ['first', 'waiting', 'latest'].map((id) => full.delegatedCommandHandoffs[id]);
  const requestSpace = 16 * 1024 * 1024 - bodies[0] - bodies[1] - kept.reduce((sum, entry) => sum + entry.bodyB64.length, 0);
  const handoffSpace = 64 * 1024 * 1024 - 4096 - bodies[0] - bodies[1] - 2 * reserve - canonicalize({}).length
    - kept.reduce((sum, entry) => sum + entry.bodyB64.length + (entry.answer ? canonicalize(entry.answer).length : reserve), 0);
  const check = (requests, handoffs) => {
    const sellerRequests = { 'session:filler': { bodyB64: 'A'.repeat(requests) } };
    for (const id of Object.keys(full.delegatedCommandHandoffs)) sellerRequests['session:' + id] = full.sellerRequests['session:' + id];
    const delegatedCommandHandoffs = { ...full.delegatedCommandHandoffs, filler: { route: COMMITMENTS, answer: {}, bodyB64: 'A'.repeat(handoffs) } };
    return paymentCommandRoom({ ...p, sellerRequests, delegatedCommandHandoffs }, payment, state);
  };
  const limit = { code: 'seller_request_limit' };
  assert.throws(() => check(requestSpace + 1, 0), limit);
  assert.throws(() => check(0, handoffSpace + 1), limit);
  assert.equal(Object.keys(check(requestSpace, 0).sellerRequests).length, 4);
  assert.equal(Object.keys(check(0, handoffSpace).delegatedCommandHandoffs).length, 4);
});

test('a paid order with earlier progress answers keeps room for its state read and explicit delivery', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), p = await approvedPaidPurchase(b);
  b.approval.script.push('refuse');
  publishDeliverable(b, p);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const [[requestId, report]] = entriesOn(b, p), scope = await b.withheldScope(p.jobId), signatures = b.signatures();
  const { sellerRequests, delegatedCommandHandoffs } = earlierProgress(protocolOf(b, p), requestId, report);
  b.seedProtocol(p.id, { sellerRequests, delegatedCommandHandoffs });
  b.restart();
  assert.equal(b.records(p.id).length, 1024);
  assert.equal(paidView(b.stored(p.id), { now: b.now }).resumeSuspensionId, requestId);
  await p.call('protocolRecheck', { resumeSuspensionId: requestId });
  const saved = protocolOf(b, p);
  assert.equal(b.records(p.id).length, 1024);
  assert.deepEqual(entriesOn(b, p).map(([id]) => id).slice(0, -1), ['first', 'waiting', requestId]);
  assert.equal(entriesOn(b, p).at(-1)[1].resumeOf, requestId);
  for (const id of ['first', 'waiting', requestId]) assert.deepEqual(saved.sellerRequests[`session:${id}`], sellerRequests[`session:${id}`]);
  for (const id of ['again', 'later']) assert.equal(saved.sellerRequests[`session:${id}`], undefined);
  assert.equal(paymentHeaders(b).filter((h) => h['x-dacs-explicit-resume-scope']).length, 1);
  // The next report takes the slot of the state read, but only once its resume is finished.
  const [resumeId, resume] = entriesOn(b, p).at(-1), stateReads = entriesOn(b, p, DACS_SELLER_HTTP_PATHS.state);
  const [readId] = stateReads.find(([, entry]) => entry.resumeOf === resume.resumeSuspension.id);
  const next = delegatedCommandBody(saved, 'next', PAYMENTS, savedCommandBody(report).body.payload);
  const without = (record, key) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
  assert.deepEqual(paymentCommandRoom(saved, next), { sellerRequests: without(saved.sellerRequests, `session:${readId}`), delegatedCommandHandoffs: without(saved.delegatedCommandHandoffs, readId) });
  for (const fields of [{ stage: 'pending', answer: undefined }, { refusal: { status: 503 } }, { refusedUnsent: true }, { inFlight: { act: 'act' } }, { resumeSuspension: { id: 'other' } }]) {
    const delegatedCommandHandoffs = { ...saved.delegatedCommandHandoffs, [resumeId]: { ...resume, ...fields } };
    assert.throws(() => paymentCommandRoom({ ...saved, delegatedCommandHandoffs }, next), { code: 'seller_request_limit' });
  }
  assert.throws(() => paymentCommandRoom({ ...saved, sellerSuspension: { id: 'stop', path: PAYMENTS } }, next), { code: 'seller_request_limit' });
  await checkDelivery({ b, p, scope, signatures });
});
const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
const scopeHeader = 'x-dacs-explicit-resume-scope';
const lookups = (b) => paymentHeaders(b).map((headers) => headers['x-dacs-replay-only'] === '1');
const writes = (b) => b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Deliverable').map(({ hash }) => hash);

async function pendingReport(t) {
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true, ownClocks: true }), p = await approvedPaidPurchase(b);
  publishDeliverable(b, p);
  b.approval.script.push('refuse');
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const view = () => paidView(b.stored(p.id), { now: b.now }), report = view().resumeSuspensionId;
  assert.equal(report, entriesOn(b, p)[0][0]);
  const act = (resumeSuspensionId) => p.call('protocolRecheck', { resumeSuspensionId });
  return { b, p, view, report, act, signatures: b.signatures(), scope: await b.withheldScope(p.jobId) };
}

async function declinedResume(t) {
  const order = await pendingReport(t), { b, p, act, report } = order;
  b.approval.script.push('refuse');
  await act(report);
  const [, [first, entry]] = entriesOn(b, p);
  assert.deepEqual([sellerAnswers(b, PAYMENTS), entry.unresolved, entry.answer, writes(b)], [['503 operation_uncertain', '503 operation_uncertain'], true, undefined, []]);
  return { ...order, first, id: entry.resumeSuspension.id };
}

// Stop the write that admits the replacement, then inspect the two original progress records.
async function stopAdmission(b, p, report, match, act) {
  const prior = protocolOf(b, p), full = earlierProgress(prior, report, prior.delegatedCommandHandoffs[report]);
  b.seedProtocol(p.id, full);
  let stopped = false;
  b.failWrites((write) => {
    if (match(write)) stopped = true;
    return stopped;
  });
  try { await act().catch(() => {}); } finally { b.failWrites(null); }
  assert.equal(stopped, true);
  b.restart();
  const saved = protocolOf(b, p);
  for (const id of ['again', 'later']) {
    assert.deepEqual(saved.delegatedCommandHandoffs[id], full.delegatedCommandHandoffs[id]);
    assert.deepEqual(saved.sellerRequests['session:' + id], full.sellerRequests['session:' + id]);
  }
  assert.equal(b.records(p.id).length, 1024);
}

test('a linked payment report shares one write with the progress entries it replaces', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, ...SHORT_CALLS }), p = await approvedPaidPurchase(b);
  const restore = failOneRead(b, PAYMENTS, DELIVERABLE_READ);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assert.equal(restore(), true);
  const [[id, report]] = entriesOn(b, p), signatures = b.signatures();
  b.advanceBoth(PAST_THE_LEASE_MS);
  await stopAdmission(b, p, id, ({ event, data }) => event === 'protocol_seller_command_saved' && data.route === PAYMENTS,
    () => p.call('protocolRecheck'));
  assert.equal(b.commandSends(PAYMENTS).length, 1);
  await p.call('protocolRecheck');
  const [, next] = entriesOn(b, p).at(-1);
  assert.deepEqual([next.reaskOf, savedCommandBody(next).body, b.signatures()], ['first', savedCommandBody(report).body, signatures]);
  assert.equal(b.records(p.id).length, 1023);
  assertReceiptHeld(b, p);
});

test('a resume state read keeps earlier progress until its command is saved', async (t) => {
  const { b, p, report, act } = await pendingReport(t);
  await stopAdmission(b, p, report, ({ event, data }) => event === 'protocol_seller_command_saved' && data.route === DACS_SELLER_HTTP_PATHS.state,
    () => act(report));
  assert.equal(paidView(b.stored(p.id), { now: b.now }).resumeSuspensionId, report);
  assert.equal(paymentHeaders(b).length, 1);
});

test('a linked resume keeps earlier progress until the new resume is saved', async (t) => {
  const { b, p, first, report, id, act, view } = await declinedResume(t);
  b.advanceBoth(30_001);
  await stopAdmission(b, p, report, ({ event, state, data }) => event === 'seller_resumed'
    && state.protocol.delegatedCommandHandoffs[data.requestId]?.retryOf === first, () => act(id));
  assert.deepEqual([view().sellerSuspension.id, writes(b)], [id, []]);
  assert.equal(entriesOn(b, p).at(-1)[0], first);
});

async function checkDelivery({ b, p, scope, signatures }) {
  await p.call('protocolRecheck');
  const { delivery, nativeEvidence, sellerSuspension } = protocolOf(b, p);
  assert.deepEqual([nativeEvidence.nativeReadback, delivery.status, sellerSuspension], ['present', 'delivery-ready', undefined]);
  assert.deepEqual([writes(b), b.host.counts.buyerTransfers, b.signatures()], [[scope.hash], 1, signatures]);
}

for (const restart of ['buyer', 'seller']) {
  test(`an explicit act links one resume to the expired request after the ${restart} restarts`, async (t) => {
    const order = await declinedResume(t), { b, p, act, first, report, scope, id, view } = order;
    b.advanceBoth(30_001);
    if (restart === 'buyer') b.restart();
    else await b.host.restart();
    await p.call('protocolRecheck');
    assert.deepEqual([paymentHeaders(b).length, writes(b), view().sellerSuspension.id], [2, [], id]);
    await act(id);
    const [, [, prior], [next, entry]] = entriesOn(b, p);
    assert.notEqual(next, first);
    assert.deepEqual([entry.retryOf, entry.resumeOf, entry.explicitResumeScope, savedCommandBody(entry).body], [first, report, scope, savedCommandBody(prior).body]);
    assert.deepEqual(lookups(b), [false, false, true, false, false]);
    assert.equal(sellerAnswers(b, PAYMENTS)[3], '408 peer_expired');
    assert.deepEqual([prior.unresolved, prior.refusedUnsent, view().sellerSuspension], [true, undefined, undefined]);
    await checkDelivery(order);
  });
}

test('the seller decides expiry while the buyer clock runs ahead and only a matching expiry permits a linked resume', async (t) => {
  const order = await declinedResume(t), { b, p, id, act, first } = order;
  b.advanceBoth(31_000);
  b.setSellerBehind(25_000);
  await act(id);
  assert.deepEqual([entriesOn(b, p).length, lookups(b)[2], writes(b)], [2, true, []]);
  b.setSellerBehind(0);
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, (lookup) => {
    b.changeNext(PAYMENTS, (answer) => ({ ...answer, body: Buffer.from('{"error":"seller_session_expired","message":"seller_session_expired"}') }));
    return lookup;
  });
  await act(id);
  assert.deepEqual([entriesOn(b, p).length, writes(b)], [2, []]);
  b.advanceBoth(REASK_GAP_MS);
  await act(id);
  assert.equal(entriesOn(b, p)[2][1].retryOf, first);
  await checkDelivery(order);
});

test('a delayed answer belongs only to its own act and concurrent acts admit one successor', async (t) => {
  const order = await pendingReport(t), { b, p, act, report, view } = order;
  assert.match(view().next, /resumeSuspensionId/);
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  b.approval.script.push('refuse');
  b.changeNext(PAYMENTS, async (answer) => { arrived.resolve(); await release.promise; return answer; });
  const old = act(report);
  try {
    await arrived.promise;
    b.advanceBoth(40_001);
    await p.call('protocolRecheck');
    const { id } = view().sellerSuspension, second = b.secondService();
    assert.match(view().next, /sellerSuspension.id/);
    const rival = second.service.protocolRecheck({ operationId: p.id, token: p.token, resumeSuspensionId: id });
    await Promise.all([rival, act(id)]);
    assert.equal(entriesOn(b, p).length, 3);
  } finally { release.resolve(); await old; }
  const [, [first], [, head]] = entriesOn(b, p);
  assert.deepEqual([head.retryOf, head.stage, view().sellerSuspension], [first, 'answered', undefined]);
  await checkDelivery(order);
});

test('the seller admits one delivery across overlapping resumes and a late report', async (t) => {
  const order = await pendingReport(t), { b, p, act, report, scope } = order;
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  b.approval.script.push(async () => { reached.resolve(); await release.promise; });
  const first = act(report);
  try {
    await reached.promise;
    const state = protocolOf(b, p), payload = savedCommandBody(entriesOn(b, p)[1][1]).body.payload;
    const body = delegatedCommandBody(state, 'TEST-competing-resume', PAYMENTS, payload);
    const send = fetchAsHost({ authority: new URL(b.native.listing.seller.publicEndpoint).host });
    const answer = await send(b.native.host().url + DACS_SELLER_SESSION_PATHS.commands, { method: 'POST', body: canonicalize(body),
      headers: { 'content-type': 'application/json', [scopeHeader]: Buffer.from(canonicalize(scope)).toString('base64url') } });
    assert.deepEqual([answer.status, (await answer.json()).error, writes(b)], [503, 'operation_uncertain', []]);
    b.advanceBoth(state.sessionCommandCapability.expiresAt - b.now() + 1);
    await p.call('protocolRecheck');
    assert.ok(lookups(b).includes(true));
    assert.equal(paymentHeaders(b).at(-1)[scopeHeader], undefined);
  } finally { release.resolve(); await first; }
  assert.ok(writes(b).length <= 1);
  assert.equal(b.host.counts.buyerTransfers, 1);
});

// An unanswered parent held by the resume has no suspension answer to replay.
// Its undecided lookup saves a wait before the ordinary recheck can report late.
async function recheckAfterLookup({ b, p, signatures }) {
  const count = lookups(b).length;
  await p.call('protocolRecheck');
  const progress = protocolOf(b, p).paymentProgress;
  assert.deepEqual([progress.lateAfterLookup, progress.pause, lookups(b).at(-1)], [true, REASK_GAP_MS, true]);
  assert.deepEqual([writes(b), b.host.counts.buyerTransfers, b.signatures()], [[], 1, signatures]);
  b.advanceBoth(REASK_GAP_MS);
  await p.call('protocolRecheck');
  assert.equal(lookups(b).slice(count).filter(lookup => !lookup).length, 1);
}

test('an unanswered resume from a pending report permits a late report for the prepared delivery', async (t) => {
  const order = await declinedResume(t), { b, p, view } = order;
  b.markKilledBeforeSend(p.jobId);
  b.advanceBoth(protocolOf(b, p).sessionCommandCapability.expiresAt - b.now() + 1);
  b.restart();
  assert.match(view().next, /late report/);
  await recheckAfterLookup(order);
  assert.ok(lookups(b).includes(true));
  assert.deepEqual([lookups(b).at(-1), paymentHeaders(b).filter((h) => h[scopeHeader]).length], [false, 1]);
  await checkDelivery(order);
});

test('a saved scope refusal on a resume permits late reporting of its pending payment after restart', async (t) => {
  const order = await declinedResume(t), { b, p, first } = order;
  const state = protocolOf(b, p), entries = state.delegatedCommandHandoffs;
  const refusal = { status: 403, error: 'session_scope_refused', message: 'scope refused' };
  const entry = { ...entries[first], stage: 'answered', refusal, answer: { result: { answer: { error: refusal.error, message: refusal.message } } } };
  b.seedProtocol(p.id, { sellerSuspension: undefined, delegatedCommandHandoffs: { ...entries, [first]: entry } });
  b.markKilledBeforeSend(p.jobId);
  b.advanceBoth(state.sessionCommandCapability.expiresAt - b.now() + 1);
  b.restart();
  await recheckAfterLookup(order);
  assert.deepEqual(lookups(b).slice(-2), [true, false]);
  assert.equal(paymentHeaders(b).filter(h => h[scopeHeader]).length, 1);
  await checkDelivery(order);
});

test('a prepared delivery keeps its suspension id across lookup and restart until the buyer resumes', async (t) => {
  const order = await declinedResume(t), { b, p, id, first, act, view } = order;
  b.markKilledBeforeSend(p.jobId);
  b.advanceBoth(REASK_GAP_MS);
  await act(id);
  b.restart();
  assert.deepEqual([lookups(b)[2], view().sellerSuspension?.id, entriesOn(b, p)[1][1].answer, writes(b)], [true, id, undefined, []]);
  b.advanceBoth(30_001);
  await act(id);
  assert.equal(entriesOn(b, p)[2][1].retryOf, first);
  await checkDelivery(order);
});

test('after approval ends a withheld delivery directs the paid buyer to the seller', async (t) => {
  const { b, p, view } = await declinedResume(t);
  b.advanceBoth(protocolOf(b, p).sessionCommandCapability.expiresAt - b.now() + 1);
  assert.match(view().next, /withheld.*contact the seller/i);
  assert.match(view().next, /do not pay again/i);
  assert.deepEqual(writes(b), []);
});

test('a signed 403 scope refusal on a resume of an unanswered report is saved and ends the request', async () => {
  const { sendPaymentResume } = await import('../src/dacs/payment-resume-retry.mjs');
  const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
  const payload = { jobId: 'TEST-job', txHash: 'ab'.repeat(32) };
  const scope = { jobId: 'TEST-job', buyer: 'TEST-buyer', seller: 'TEST-seller', expiresAt: 999_999 };
  const mk = (requestId) => Buffer.from(canonicalize({ requestId, scope, delegation: { payload: {}, signature: 's' }, body: { route: PAYMENTS, jobId: 'TEST-job', payload } })).toString('base64url');
  const resume = { ...scope, route: PAYMENTS, bodyB64: mk('r1'), stage: 'pending', revision: 2, resumeOf: 'p1',
    resumeSuspension: { id: 'p1' }, explicitResumeScope: { operationId: 'j', lane: 'l', hash: 'h' }, inFlight: { act: 'a', until: 200_000 } };
  const protocol = {
    sessionBegin: { scope },
    sessionCommandCapability: { generation: 1 },
    sessionDelegation: { payload: {}, signature: 's' },
    delegatedCommandHandoffs: { p1: { ...scope, route: PAYMENTS, bodyB64: mk('p1'), stage: 'pending', revision: 1 }, r1: resume },
    sellerRequests: { [sessionRequestKey('r1')]: { attempts: 1, clearAttempts: 0 } },
  };
  const saved = [];
  let finished = 0;
  const pipe = {
    holder: { get: () => ({ state: { protocol } }) },
    requestRecords: {},
    failures: { send: (fn) => fn() },
    client: {
      command: async () => {
        const resp = { request: { listingPin: {} }, result: { answer: { error: 'session_scope_refused', message: 'refused' } } };
        return { request: { listingPin: {}, wireBodyHash: '0'.repeat(64) }, bodyBytes: Buffer.from(canonicalize(resp)), status: 403 };
      },
    },
  };
  await assert.rejects(sendPaymentResume(pipe, 'r1', resume, {
    saveEntry: (id, change, restore) => { saved.push({ id, stage: change.stage, restore, refusal: change.refusal?.error }); return change; },
    finishAnswer: (_sent, _records, entry) => {
      finished++;
      throw Object.assign(new Error(entry.refusal.message), { code: entry.refusal.error, details: { status: entry.refusal.status } });
    },
    timeout: 10_000, minimum: 1_000, closed: () => null,
  }), { code: 'session_scope_refused', details: { status: 403 } });
  assert.deepEqual(saved, [{ id: 'r1', stage: 'answered', restore: false, refusal: 'session_scope_refused' }]);
  assert.equal(finished, 1);
});
