import { receiptAnswer } from './helpers/payment-expiry-world.mjs';
import { SWEEP_INTERVAL_MS } from './helpers/payment-expiry-world.mjs';
// A delegated payment that outlasts the signed request that brought it, on a real delegated host over native payments: the request's
// age and the session's end decide only whether the payment is accepted, the accepted work finishes once, and every effect is counted
// where it happens (the buyer's transfer, the wallet's evidence CREATE, the Deliverable and its evidence).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commandOf } from './helpers/delegated-command-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { assertClaimUndecided, assertInProgress, assertReceipt, assertUnsigned, atRead, attempts, crashHere, expiryWorld, fencedWorld, HELD, HOLDS, IN_PROGRESS,
  LAST_MOMENT_MS, LOOKUP, lookUp, lookupState, ONE_OF_EACH, PAST_LEASE_MS, PAST_REQUEST_MS, PAYMENT_ANSWER_WAIT_MS, paymentCommand, POINTS, refusalOf, SESSION_MS,
  workEnded } from './helpers/payment-expiry-world.mjs';
import { assertClientAsksAgain, assertUndecided } from './helpers/undecided-answer.mjs';
import { effectBoundaryBinding } from '../src/dacs/effect-boundary.mjs';
import { createNodeChainReaders } from '../src/devnet-demo/node-chain-readers.mjs';
import { DELEGATED_COMMANDS_PATH } from '../src/dacs/seller-delegated-commands.mjs';

const { proposals: PROPOSALS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// Sends the named payment commands while the payment runs, and resolves with their pending answers once each has reached its dispatch.
async function askWhileRunning(w, names, payload = w.body) {
  const sent = names.map((name) => w.pay(name, payload));
  await until('the commands reach their dispatch', () => names.every((name) => ['pending', 'completed'].includes(w.rowOf(name)?.state)));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  return sent;
}
// Stops the real time that a command's wait is measured by, until the returned function runs: only the payment's end ends the wait then.
function stopRealTime(t) {
  const at = performance.now(), stopped = t.mock.method(performance, 'now', () => at);
  return () => stopped.mock.restore();
}
async function until(what, holds, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`TEST timed out: ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}
const isSettled = async (promise) => (await Promise.race([promise.then(() => true, () => true), new Promise((resolve) => { setTimeout(resolve, 50, false); })]));

for (const [point, when] of Object.entries(POINTS)) {
  test(`a payment whose request expires ${point} finishes once and the next command gets its receipt`, async (t) => {
    const w = await expiryWorld(t);
    atRead(w, when(w), () => w.advance(PAST_REQUEST_MS));
    const signatures = w.counts.responseSignatures, first = await w.pay('first');
    // The next command is a new short request for the same payment: it reads the finished payment's stored answer.
    await assertReceipt(w, await w.pay('second'), 'the next command:');
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    assertUnsigned(first, 408, 'peer_expired', 'no answer is signed for the expired request');
    assert.equal(w.counts.responseSignatures - signatures, 1, 'only the second command\'s answer was signed');
    assert.deepEqual(attempts(w), [{ status: 200 }], 'one attempt did all the work');
    assert.equal(w.rowOf('first').state, 'pending', 'the first command has no saved answer');
    // The first request again starts nothing.
    assertUnsigned(await w.pay('first'), 408, 'peer_expired', 'the expired request again');
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    w.agent().assertSettlementCredit(w.s.jobId);
  });
}

test('a payment that is still running is answered in progress inside its request\'s life, and only its own claim is', HELD, async (t) => {
  // This hold lasts longer than the three waits of the test; the hold of a send ends by itself before the last one.
  const w = await fencedWorld(t), { held } = w;
  const issued = w.native.clock(), sent = w.pay('first');
  await held.reached;
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  const first = await sent;
  await assertInProgress(w, first, 'the first command:');
  assert.ok(w.native.clock() < first.json.request.expiresAt && first.json.request.expiresAt <= issued + PAST_REQUEST_MS, 'answered while its request is live');
  const running = w.effects(), calls = w.counts.baseCalls.submitDelegatedPayment;
  assert.deepEqual([running.evidence, running.deliveryEvidence], [1, 0], 'the evidence is written and the delivery not finished');

  // The same command again gets its stored answer, byte for byte.
  const repeated = async (when) => {
    const again = await w.pay('first');
    assert.deepEqual([again.status, again.text, again.peerHeader], [200, first.text, first.peerHeader], `the first command again, ${when}`);
  };
  await repeated('while the payment runs');

  // While the attempt's own request is fresh and after it expired, a second command owns none of the work.
  for (const label of ['fresh', 'expired']) {
    // The two waits before took 20 of the first request's 30 seconds.
    if (label === 'expired') w.advance(PAST_REQUEST_MS - 2 * PAYMENT_ANSWER_WAIT_MS);
    assert.equal(w.native.clock() > first.json.request.expiresAt, label === 'expired', `${label}: the first request's age`);
    // It waits for the running payment, but no longer than the first command did.
    const [second] = await askWhileRunning(w, [`second-${label}`]);
    assert.equal(await isSettled(second), false, `${label}: the second command waits`);
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    await assertInProgress(w, await second, label);
    // Another transaction or payer is refused by name, never answered in progress; that refusal is undecided and not signed.
    for (const [what, body, code] of [['transaction', { ...w.body, txHash: '1'.repeat(64) }, 'payment_already_recorded'],
      ['payer', { ...w.body, payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }, 'peer_payment_mismatch']]) await assertClaimUndecided(w, `${what}-${label}`, body, code);
    assert.deepEqual([w.effects(), w.counts.baseCalls.submitDelegatedPayment, attempts(w)], [running, calls, [null]], `${label}: nothing was signed, sent or started`);
  }
  held.release();
  await workEnded(w, 45_000);
  await assertReceipt(w, await w.pay('last'));
  await repeated('after it ended');
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.deepEqual(attempts(w), [{ status: 200 }]);
});

// The seller reads a finished payment's sources again before it answers. A buyer keeps the signed refusal of a failed read for good.
for (const [when, stored] of [['before its first answer', false], ['before a repeated answer', true]]) {
  test(`a paid and delivered payment whose sources cannot be read ${when} is answered in progress, and then its receipt`, HELD, async (t) => {
    let w = null, armed = false;
    // Once armed, the node fails from the moment the seller reads the finished payment's sources again.
    w = await expiryWorld(t, { onAgent: (agent) => {
      const { revalidateCompletedAnswer } = agent;
      agent.revalidateCompletedAnswer = (input) => {
        if (armed && input.path === PAYMENTS) { armed = false; w.unreachable(true); }
        return revalidateCompletedAnswer(input);
      };
    } });
    if (stored) await assertReceipt(w, await w.pay('stored'));
    armed = true;
    await assertInProgress(w, await w.pay('unread'));
    assert.equal(armed, false, 'the sources were read again');
    assert.deepEqual([w.effects(), attempts(w)], [ONE_OF_EACH, [stored ? { status: 200 } : null]], 'the payment is delivered; only its answer is missing');
    // Another transaction is still refused by name; that refusal is undecided and not signed.
    await assertClaimUndecided(w, 'other', { ...w.body, txHash: '1'.repeat(64) }, 'payment_already_recorded', stored && 'completed');
    w.unreachable(false);
    // An attempt whose final answer was not confirmed stays open for its lease; the first command after that ends it.
    if (!stored) { await assertInProgress(w, await w.pay('early')); w.advance(PAST_LEASE_MS); }
    await assertReceipt(w, await w.pay('read'));
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    w.agent().assertSettlementCredit(w.s.jobId);
  });
}

for (const [point, hold] of Object.entries(HOLDS)) {
  test(`a session that ends ${point} does not stop the accepted payment`, HELD, async (t) => {
    const w = await expiryWorld(t);
    // The payment is accepted shortly before the session's end, well inside its attempt's lease, and the session ends while it runs.
    w.advance(w.s.scope.expiresAt - w.native.clock() - LAST_MOMENT_MS);
    const held = hold(w), first = w.pay('first');
    await held.reached;
    w.advance(LAST_MOMENT_MS + 1);
    assert.ok(w.native.clock() > w.s.scope.expiresAt, 'the session has ended');
    await w.sweep();
    assert.deepEqual(attempts(w), [null], 'the accepted payment is still unfinished');
    held.release();
    assertUnsigned(await first, 408, 'peer_expired', 'the command itself is too old to answer');
    await workEnded(w);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    assert.deepEqual(attempts(w), [{ status: 200 }], 'its receipt is stored');
    w.agent().assertSettlementCredit(w.s.jobId);
    await w.sweep();
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('a payment made after the session ended is refused and starts nothing', async (t) => {
  // The session and the buyer's approval end together here, and the buyer pays only then.
  const w = await expiryWorld(t, { beforeTransfer: (world) => world.advance(SESSION_MS) }), before = [w.effects(), w.counts.journalRows, w.counts.delegatedSignatures];
  const answer = await w.pay('late');
  assert.deepEqual([answer.status, answer.peerHeader], [408, null], answer.text);
  assert.deepEqual([w.effects(), w.counts.journalRows, w.counts.delegatedSignatures], before);
  assert.equal(w.counts.baseCalls.submitDelegatedPayment, 0);
});

test('a payment request already expired on arrival starts nothing', async (t) => {
  let world = null, late = true;
  const w = world = await expiryWorld(t, { onAgent: (agent) => {
    const run = agent.withPaymentResume;
    // The signed request waits here past its life before it reaches the payment route.
    agent.withPaymentResume = (options, work) => run(options, () => { if (late) { late = false; world.advance(PAST_REQUEST_MS); } return work(); });
  } });
  const before = [w.effects(), w.counts.journalRows], refused = await w.pay('first');
  assert.deepEqual([refused.status, refusalOf(refused)], [408, 'peer_expired'], refused.text);
  assert.deepEqual([w.effects(), w.counts.journalRows], before, 'nothing was reserved, signed or sent');
  assert.equal(w.counts.baseCalls.submitDelegatedPayment, 0);
  await assertReceipt(w, await w.pay('second'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('KILL still stops the delivery of a payment whose request has expired', async (t) => {
  const w = await expiryWorld(t), kill = join(w.native.dataDirectory, 'KILL');
  atRead(w, POINTS['between the evidence and the delivery'](w), () => { writeFileSync(kill, ''); w.advance(PAST_REQUEST_MS); });
  const stopped = await w.pay('first');
  assert.notEqual(stopped.status, 200, stopped.text);
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 }, 'nothing is sent under KILL');
  rmSync(kill);
  w.advance(PAST_LEASE_MS);
  await assertReceipt(w, await w.pay('second'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('an attempt that lost its lease signs and sends nothing more, and its successor finishes the payment once', async (t) => {
  const w = await expiryWorld(t);
  atRead(w, POINTS['before the evidence is signed'](w), () => w.advance(PAST_LEASE_MS));
  const lost = await w.pay('first');
  assert.notEqual(lost.status, 200, lost.text);
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 'the lapsed attempt wrote nothing');
  await assertReceipt(w, await w.pay('second'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }], 'the successor owns the outcome');
});

test('a lease ending after the payment checkpoint leaves one evidence write and one delivery to the successor', async (t) => {
  const w = await expiryWorld(t);
  const saved = () => w.agent().durableSessionOf(w.s.jobId)?.nativeEvidenceWork;
  let checkpoint;
  atRead(w, ({ hash }) => hash === w.s.txHash && w.counts.evidenceSignatures === 1, () => {
    checkpoint = saved();
    w.advance(PAST_LEASE_MS);
  });
  const first = await w.pay('first');
  assert.notEqual(first.status, 200, first.text);
  assert.deepEqual([checkpoint.txHash, checkpoint.anchorAttempts], [w.s.txHash, 0]);
  assert.equal(w.counts.evidenceSignatures, 1, 'the payment evidence is signed');
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
  await assertReceipt(w, await w.pay('second'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  await assertReceipt(w, await w.pay('third'));
  assert.deepEqual(saved().evidence, checkpoint.evidence);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }]);
});

for (const [point, hold] of Object.entries(HOLDS)) {
  test(`a seller that dies ${point} finishes the accepted payment once after its restart`, async (t) => {
    const w = await expiryWorld(t), held = hold(w), first = w.pay('first');
    await held.reached;
    const back = crashHere(w);
    held.release();
    await first.catch(() => {});
    back();
    await w.restart();
    // The dead process still holds the attempt's lease: a paid buyer is told to ask again, never refused.
    await assertInProgress(w, await w.pay('second'), 'before the lease ends:');
    w.advance(PAST_LEASE_MS);
    await assertReceipt(w, await w.pay('third'));
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('after the session ended the buyer reads its stored receipt back, also from a restarted seller, and the lookup changes nothing', async (t) => {
  const w = await expiryWorld(t);
  await assertReceipt(w, await w.pay('first'));
  w.advance(SESSION_MS);
  const late = await w.pay('first');
  assert.deepEqual([late.status, late.peerHeader, late.derivedHeader, late.json.result.answer.delivery?.status], [200, null, null, 'delivered'], 'the command itself gets the finished payment, without the session key');
  const before = lookupState(w);
  await assertReceipt(w, await lookUp(w, 'first'), 'after the session:');
  await w.restart();
  await assertReceipt(w, await lookUp(w, 'first'), 'after the restart:');
  assert.deepEqual(lookupState(w), before);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

for (const [point, hold] of Object.entries(HOLDS)) {
  test(`a payment that finishes after its session ended, held ${point}, is looked up as in progress and then as its receipt`, HELD, async (t) => {
    const w = await expiryWorld(t);
    w.advance(w.s.scope.expiresAt - w.native.clock() - LAST_MOMENT_MS);
    const held = hold(w), first = w.pay('first');
    await held.reached;
    // One more command than may wait is answered in progress at once while the session lives; the others never get an answer.
    const waiting = await askWhileRunning(w, ['wait-1', 'wait-2', 'wait-3', 'wait-4']);
    await assertInProgress(w, await w.pay('second'));
    for (const answer of waiting) assert.equal(await isSettled(answer), false, 'four commands wait');
    w.advance(LAST_MOMENT_MS + 1);
    for (const answer of waiting) assertUnsigned(await answer, 408, 'peer_expired', 'a command that waited past its request');
    const running = lookupState(w);
    for (const name of ['first', 'second']) await assertInProgress(w, await lookUp(w, name), `${name}, while the payment runs:`);
    assert.deepEqual(lookupState(w), running, 'the lookups started nothing');
    held.release();
    assertUnsigned(await first, 408, 'peer_expired');
    await workEnded(w);
    await w.restart();
    const finished = lookupState(w);
    for (const name of ['first', 'second']) await assertReceipt(w, await lookUp(w, name), `${name}, after the payment:`);
    assert.deepEqual(lookupState(w), finished);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('a lookup is refused with another header value, on another route, beside a resume pointer and for a command that was never sent, and starts nothing', async (t) => {
  const w = await expiryWorld(t), payment = { route: PAYMENTS, requestId: 'TEST-payment-first', payload: w.body };
  const proposal = { route: PROPOSALS, requestId: `TEST-proposals-${w.s.jobId}`, payload: await w.payload(w.s, PROPOSALS) };
  const pointer = Buffer.from(canonicalize({ operationId: 'TEST-operation', lane: 'TEST-lane', hash: '1'.repeat(64) })).toString('base64url');
  const before = lookupState(w);
  for (const [label, command, headers, status, code] of [
    ['another value', payment, { 'x-dacs-replay-only': 'true' }, 400, 'bad_request'],
    ['the value twice', payment, { 'x-dacs-replay-only': '1, 1' }, 400, 'bad_request'],
    ['another route', proposal, LOOKUP, 403, 'session_scope_refused'],
    ['a resume pointer', payment, { ...LOOKUP, 'x-dacs-explicit-resume-scope': pointer }, 403, 'session_scope_refused'],
    ['a command that was never sent', payment, LOOKUP, 503, 'operation_uncertain'],
  ]) assertUnsigned(await w.command(w.s, { ...command, headers }), status, code, label);
  assert.deepEqual(lookupState(w), before);
  await assertReceipt(w, await w.pay('first'), 'the same command without the header:');
});

test('a lookup of a command that reported another transaction, answered while the node was unreachable, is refused the job\'s receipt', async (t) => {
  const w = await expiryWorld(t), otherTransaction = { ...w.body, txHash: '1'.repeat(64) };
  w.unreachable(true);
  const unread = await w.pay('other', otherTransaction);
  assert.deepEqual([unread.status, unread.json.result.answer.status], [200, 'indeterminate'], unread.text);
  w.unreachable(false);
  await assertReceipt(w, await w.pay('first'));
  const before = lookupState(w);
  assertUnsigned(await lookUp(w, 'other', otherTransaction), 409, 'payment_already_recorded');
  assert.deepEqual(lookupState(w), before);
});

test('after the session ended another buyer, job, transaction or request is refused the receipt', async (t) => {
  const w = await expiryWorld(t), { s } = w, other = await w.session(), otherTransaction = { ...w.body, txHash: '1'.repeat(64) };
  await assertReceipt(w, await w.pay('first'));
  await assertClaimUndecided(w, 'other', otherTransaction, 'payment_already_recorded', 'completed');
  w.advance(SESSION_MS);
  const fetch = fetchAsHost({ authority: new URL(w.native.listing.seller.publicEndpoint).host });
  const send = async (session, { requestId = 'TEST-payment-first', payload = w.body, scope = {}, body = {} } = {}) => {
    const command = commandOf(session, { requestId, route: PAYMENTS, payload, body, scope: { agreementHash: s.agreementHash, ...scope } });
    const reply = await fetch(`${w.native.host().url}${DELEGATED_COMMANDS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', ...LOOKUP }, body: canonicalize(command) });
    return { status: reply.status, text: await reply.text(), peerHeader: reply.headers.get('x-dacs-seller-peer') };
  };
  const before = lookupState(w), stranger = `did:demos:agent:${'2'.repeat(64)}`;
  assert.equal((await send(s)).status, 200, 'the buyer itself is answered');
  for (const [label, session, sent, expected] of [
    ['another session\'s capability', { ...s, capability: other.capability }, {}, 409],
    ['another session\'s capability and delegation', { ...s, capability: other.capability, delegation: other.delegation }, {}, 403],
    ['a guessed capability', { ...s, capability: Buffer.alloc(32, 7).toString('base64url') }, {}, 409],
    ['another buyer in the delegation', { ...s, delegation: { ...s.delegation, payload: { ...s.delegation.payload, buyer: stranger } } }, {}, 409],
    ['another buyer in the scope', s, { scope: { buyer: stranger } }, 403],
    ['another job in the scope', s, { scope: { jobId: other.jobId } }, 403],
    ['another end in the scope', s, { scope: { expiresAt: s.scope.expiresAt + 1 } }, 403],
    ['another job in the body', s, { body: { jobId: other.jobId } }, 403],
    ['another transaction under the same request ID', s, { payload: otherTransaction }, 409],
    ['another transaction under a new request ID', s, { requestId: 'TEST-payment-new', payload: otherTransaction }, 408],
    ['the same transaction under a new request ID', s, { requestId: 'TEST-payment-new' }, 408],
  ]) {
    const answer = await send(session, sent);
    assert.deepEqual([answer.status, answer.peerHeader, answer.text.includes('delivery')], [expected, null, false], `${label}: ${answer.text}`);
  }
  // The other transaction's own command, whose refusal was undecided and not signed, is refused again and gets no receipt.
  const repeated = await lookUp(w, 'other', otherTransaction);
  assertUnsigned(repeated, 409, 'payment_already_recorded');
  await assertClientAsksAgain({ seller: w.seller, body: paymentCommand(w, 'other', otherTransaction), answer: repeated }, 'the lookup');
  assert.deepEqual(lookupState(w), before, 'no lookup signed, sent, reserved or wrote anything');
});

test('a Deliverable waiting for a block holds the fence while payment commands get signed progress', HELD, async (t) => {
  const w = await fencedWorld(t), { held } = w;
  const sent = w.pay('first');
  try {
    await Promise.race([held.reached, sent.then((answer) => assert.fail(`no Deliverable pass: ${answer.status} ${refusalOf(answer)}`))]);
    const start = performance.now();
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    const first = await sent;
    assert.deepEqual({ status: first.status, error: refusalOf(first), signed: first.peerHeader !== null },
      { status: 200, error: undefined, signed: true });
    await assertInProgress(w, first);
    assert.ok(w.native.clock() < first.json.request.expiresAt);
    const signatures = w.counts.delegatedSignatures;
    const again = await askWhileRunning(w, Array.from({ length: 5 }, (_, i) => `again-${i}`));
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    for (const [i, next] of (await Promise.all(again)).entries()) {
      await assertInProgress(w, next);
      assert.equal(w.rowOf(`again-${i}`).state, 'completed');
    }
    assert.equal(w.counts.delegatedSignatures - signatures, 5);
    for (const [name, change] of [['transaction', { txHash: '1'.repeat(64) }], ['payer', { payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }]]) {
      await assertClaimUndecided(w, name, { ...w.body, ...change }, name === 'payer' ? 'peer_payment_mismatch' : 'payment_already_recorded');
    }
    assert.deepEqual(attempts(w), [null]);
    const remaining = 20_100 - (performance.now() - start);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  } finally { held.release(); }
  await workEnded(w, 45_000);
  await assertReceipt(w, await w.pay('finished'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

// The shipped commitment reader, over an anchor whose fenced check waits while the delivery holds the connection and then stays open,
// as the seller's source does. Its passive check does not wait (node-chain-readers.test.mjs shows both on the real anchor).
test('a question that starts while the Deliverable waits for its block is answered signed progress, never 503', HELD, async (t) => {
  let delivering = false;
  const checks = [];
  const w = await fencedWorld(t, { capabilities: (built) => {
    const anchor = { verifyReceipt: async ({ artifact, receipt, passive = false }) => {
      if (delivering) checks.push(passive);
      if (delivering && !passive) { await new Promise((resolve) => { setTimeout(resolve, 200); }); return 'indeterminate'; }
      return built.readCommitmentReceipt({ record: artifact, anchorReceipt: receipt });
    } };
    const { readCommitmentReceipt } = createNodeChainReaders({ claim: () => w.native.listing.seller.identity.presentedBy, chain: () => ({ anchor }) });
    return { ...built, readCommitmentReceipt: Object.assign(async (anchored) => readCommitmentReceipt(anchored), { chainIdentity: built.readCommitmentReceipt.chainIdentity }) };
  } }), { held } = w;
  const sent = w.pay('first');
  try {
    await Promise.race([held.reached, sent.then((answer) => assert.fail(`no Deliverable pass: ${answer.status} ${refusalOf(answer)}`))]);
    delivering = true;
    for (let question = 0; question < 3; question++) await assertInProgress(w, await w.pay(`during-${question}`), `question ${question}:`);
    assert.ok(checks.length > 0 && checks.every(Boolean), 'each check of the commitment was passive');
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    await assertInProgress(w, await sent, 'the first question:');
  } finally { delivering = false; held.release(); }
  await workEnded(w, 45_000);
  await assertReceipt(w, await w.pay('finished'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

for (const barrier of ['KILL', 'expired', 'credit']) {
  test(`an early payment answer still checks ${barrier}`, HELD, async (t) => {
    const w = await expiryWorld(t), held = w.holdObservation(), sent = w.pay(barrier);
    await held.reached;
    const kill = join(w.native.dataDirectory, 'KILL');
    if (barrier === 'KILL') writeFileSync(kill, '');
    const restore = barrier === 'credit' ? t.mock.method(w.agent(), 'assertSettlementCredit', () => { throw new Error('TEST credit'); }) : null;
    try {
      w.advance(barrier === 'expired' ? PAST_REQUEST_MS : PAYMENT_ANSWER_WAIT_MS);
      const answer = await sent;
      if (barrier === 'expired') assertUnsigned(answer, 408, 'peer_expired');
      if (barrier === 'KILL') assertUnsigned(answer, 503, 'seller_stopped');
      if (barrier === 'credit') assert.deepEqual([answer.status, refusalOf(answer)], [503, 'operation_uncertain']);
    } finally {
      if (barrier === 'KILL') rmSync(kill);
      restore?.mock.restore();
      held.release();
    }
    await workEnded(w, 45_000);
  });
}

test('a payment command whose request expires while another job holds the fence is refused unsigned, and the next command and a lookup get the stored receipt', HELD, async (t) => {
  let boundary, release;
  const w = await expiryWorld(t, { onAgent: (agent, effectBoundary) => { boundary = effectBoundary; } }), signatures = w.counts.responseSignatures;
  const op = { operationId: 'TEST-another-job', lane: 'job-TEST-another-job', kind: 'wire-request', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null, pinVersion: effectBoundaryBinding(boundary).profile.pinVersion };
  const released = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  // The other job takes the fence once this payment is delivered; the payment's own CREATEs need it before that.
  const taken = new Promise((held, failed) => {
    atRead(w, POINTS['after the delivery and before the answer'](w), () => { boundary.withFence(op, () => { held(); return released; }).catch(failed); });
  });
  const sent = w.pay('first');
  await taken;
  await workEnded(w);
  // The payment has ended with its outcome, and its command is on its way to the fence. Only the wall clock moves: the wait for the fence has a deadline of its own.
  await new Promise((resolve) => { setTimeout(resolve, 250); });
  w.native.setClock(w.native.clock() + PAST_REQUEST_MS);
  release();
  assertUnsigned(await sent, 408, 'peer_expired');
  assert.deepEqual([w.counts.responseSignatures - signatures, w.rowOf('first').state, attempts(w)], [0, 'pending', [{ status: 200 }]], 'nothing was signed, and the outcome is stored');
  await assertReceipt(w, await w.pay('second'), 'the next command:');
  await assertReceipt(w, await lookUp(w, 'first'), 'the lookup:');
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

for (const [what, purpose, next] of [['an early payment answer', 'payment-progress', 'is answered'], ['a payment refusal', 'refusal', 'meets the same refusal, an undecided answer that is not signed']]) {
  test(`${what} whose request expires while the read-only role's check waits is refused unsigned, and the next command ${next}`, HELD, async (t) => {
    const check = { waits: false };
    check.reached = new Promise((resolve) => { check.reach = resolve; });
    check.released = new Promise((resolve) => { check.release = resolve; });
    t.after(() => check.release());
    const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, signer: { ...built.signer, readOnlyAnswerSigner: async (scope) => {
      const role = await built.signer.readOnlyAnswerSigner(scope);
      return { claim: role.claim, sign: async (bytes) => { if (check.waits && scope.purpose === purpose) { check.waits = false; check.reach(); await check.released; } return role.sign(bytes); } };
    } } }) });
    const refused = purpose === 'refusal', body = refused ? { ...w.body, txHash: '1'.repeat(64) } : w.body;
    if (refused) await assertReceipt(w, await w.pay('paid'));
    const held = refused ? null : w.holdObservation(), signatures = w.counts.responseSignatures, before = w.order(w.s.jobId);
    check.waits = true;
    const sent = w.pay('first', body);
    if (!refused) { await held.reached; w.advance(PAYMENT_ANSWER_WAIT_MS); }
    await check.reached;
    w.advance(PAST_REQUEST_MS);
    check.release();
    // The refusal of another claim is undecided and not signed, whatever the age of its request.
    if (refused) await assertUndecided(w, { body: paymentCommand(w, 'first', body), answer: await sent, base: [409, 'payment_already_recorded'], before, first: 'completed' }, 'first');
    else assertUnsigned(await sent, 408, 'peer_expired');
    assert.deepEqual([w.counts.responseSignatures - signatures, w.rowOf('first').state], [0, 'pending']);
    held?.release();
    await workEnded(w, 45_000);
    if (refused) await assertClaimUndecided(w, 'second', body, 'payment_already_recorded', 'completed');
    else await assertReceipt(w, await w.pay('second', body));
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('a settlement credit lost between the check of an early payment answer and its signature leaves the answer unsigned', HELD, async (t) => {
  const w = await expiryWorld(t), held = w.holdObservation(), sent = w.pay('credit-lost');
  await held.reached;
  let checks = 0;
  const lost = t.mock.method(w.agent(), 'assertSettlementCredit', () => { checks += 1; if (checks > 1) throw new Error('TEST credit'); });
  try {
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    const answer = await sent;
    assert.deepEqual([checks, answer.status, answer.json.error, answer.peerHeader], [2, 503, 'operation_uncertain', null], answer.text);
  } finally {
    lost.mock.restore();
    held.release();
  }
  await workEnded(w, 45_000);
  await assertReceipt(w, await w.pay('after'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

// A payment whose first command was answered in progress and that still runs, held before its evidence or its delivery.
async function runningWorld(t, hold = HOLDS['between the evidence and the delivery']) {
  const w = await expiryWorld(t), held = hold(w), sent = w.pay('first');
  await held.reached;
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  await assertInProgress(w, await sent, 'the first command:');
  return { w, held, calls: w.counts.baseCalls.submitDelegatedPayment };
}

test('commands that come while the payment runs get its receipt as soon as it is done, and it runs once', HELD, async (t) => {
  const { w, held, calls } = await runningWorld(t);
  // As many commands as may wait have waited to their limit: each has given its place back.
  const early = await askWhileRunning(w, ['e', 'f', 'g', 'h']);
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  for (const answer of early) await assertInProgress(w, await answer);
  const resume = stopRealTime(t), names = ['a', 'b', 'c', 'd'], asked = await askWhileRunning(w, names);
  for (const answer of asked) assert.equal(await isSettled(answer), false, 'no command is answered before the payment ends');
  held.release();
  for (const [index, answer] of (await Promise.all(asked)).entries()) {
    await assertReceipt(w, answer);
    assert.equal(answer.json.request.requestId, `TEST-payment-${names[index]}`, 'each command gets its own answer');
  }
  resume();
  assert.deepEqual([w.effects(), attempts(w), w.counts.baseCalls.submitDelegatedPayment], [ONE_OF_EACH, [{ status: 200 }], calls], 'one attempt did all the work');
});

test('a command waits only for its own transaction and payer', HELD, async (t) => {
  const { w, held } = await runningWorld(t);
  for (const [refusal, claim] of Object.entries({ payment_already_recorded: { txHash: '1'.repeat(64) }, peer_payment_mismatch: { payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` } })) {
    // The refusal of another claim is undecided and not signed.
    assert.ok(await assertClaimUndecided(w, refusal, { ...w.body, ...claim }, refusal) < PAYMENT_ANSWER_WAIT_MS / 2, 'answered without a wait');
  }
  held.release();
  await workEnded(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('a command that waited for a payment that then fails is answered in progress and repeats nothing', HELD, async (t) => {
  const { w, held, calls } = await runningWorld(t, HOLDS['before the evidence is signed']);
  const [asked] = await askWhileRunning(w, ['waited']);
  w.unreachable(true);
  held.release();
  await assertInProgress(w, await asked);
  assert.deepEqual([w.counts.baseCalls.submitDelegatedPayment, attempts(w)], [calls, [{ status: null }]], 'the waiting command started nothing');
  assert.equal(w.effects().deliverable, 0);
  w.unreachable(false);
  w.advance(PAST_LEASE_MS);
  await assertReceipt(w, await w.pay('later'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('a caller that disconnects while it waits changes nothing', HELD, async (t) => {
  const { w, held, calls } = await runningWorld(t);
  const resume = stopRealTime(t), requestId = 'TEST-payment-gone', url = new URL(DELEGATED_COMMANDS_PATH, w.native.host().url);
  const text = canonicalize(commandOf(w.s, { requestId, route: PAYMENTS, payload: w.body, scope: { agreementHash: w.s.agreementHash } }));
  const sent = httpRequest(url, { method: 'POST', headers: { host: new URL(w.native.listing.seller.publicEndpoint).host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } });
  sent.on('error', () => {});
  sent.end(text);
  await until('the command reaches its dispatch', () => w.rowOf('gone')?.state === 'pending');
  sent.destroy();
  held.release();
  await workEnded(w);
  await until('the waiting command reads the receipt', () => w.rowOf('gone').state === 'completed');
  resume();
  await assertReceipt(w, await w.pay('next'));
  await assertReceipt(w, await w.pay('gone'), 'the same command sent again:');
  assert.deepEqual([w.effects(), attempts(w), w.counts.baseCalls.submitDelegatedPayment], [ONE_OF_EACH, [{ status: 200 }], calls]);
});

test('KILL ends the wait of a command, which is refused as any other under KILL', HELD, async (t) => {
  const { w, held } = await runningWorld(t), kill = join(w.native.dataDirectory, 'KILL');
  const [asked] = await askWhileRunning(w, ['waited']);
  writeFileSync(kill, '');
  const stopped = performance.now();
  try {
    assertUnsigned(await asked, 503, 'seller_stopped');
    assert.ok(performance.now() - stopped < PAYMENT_ANSWER_WAIT_MS / 2, 'the stop ended the wait');
  } finally { rmSync(kill); held.release(); }
  await workEnded(w);
  await assertReceipt(w, await w.pay('later'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

test('a host that closes ends the wait of a command, finishes the payment once and answers after its restart', HELD, async (t) => {
  const { w, held } = await runningWorld(t);
  const [asked] = await askWhileRunning(w, ['waited']);
  const closing = performance.now(), restarted = w.restart();
  assertUnsigned(await asked, 503, 'seller_stopped');
  assert.ok(performance.now() - closing < PAYMENT_ANSWER_WAIT_MS / 2, 'the close ended the wait');
  assert.equal(await isSettled(restarted), false, 'the host waits for the running payment');
  held.release();
  await restarted;
  let last = await w.pay('later');
  // A payment the closing host could not finish keeps its attempt's lease: a paid buyer is told to ask again.
  if (last.json.result?.answer?.reason === IN_PROGRESS.reason) { w.advance(PAST_LEASE_MS); last = await w.pay('last'); }
  await assertReceipt(w, last);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});



// The second command of a payment whose first attempt never asked for the delivery: it records the payment and answers that the delivery is
// pending. After it either nobody asks and the seller's own sweeps finish the order, or a third command does.
async function assertDeliveryPending(w) {
  const second = await w.pay('second');
  assert.deepEqual([second.status, second.json.result?.answer?.status, second.json.result?.answer?.delivery], [200, 'payment-evidenced', { status: 'held', reason: 'delivery_pending' }], second.text);
  await w.verifyPeer(second.text, second.peerHeader);
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliverable: 0, deliveryEvidence: 0 }, 'only the payment is recorded');
}
const LAST_STEPS = Object.entries({
  'and nobody asks again': async (w) => {
    w.advance(SWEEP_INTERVAL_MS);
    await until('the seller\'s own sweep finishes the order', () => { void w.sweep(); return w.agent().durableSessionOf(w.s.jobId).stage === 'delivered'; });
    await workEnded(w);
    const effects = w.effects();
    await assertReceipt(w, await w.pay('later'));
    assert.deepEqual([w.effects(), w.counts.evidenceSignatures, w.native.counts.resends], [effects, 2, 0], 'the later command only reads');
  },
  'and a third command asks': async (w) => { await assertReceipt(w, await receiptAnswer(w, 'third')); },
});


for (const [then, finish] of LAST_STEPS) test(`KILL still stops the delivery of a payment whose request has expired, ${then}`, async (t) => {
  const w = await expiryWorld(t), kill = join(w.native.dataDirectory, 'KILL');
  atRead(w, POINTS['before the delivery is submitted'](w), () => { writeFileSync(kill, ''); w.advance(PAST_REQUEST_MS); });
  const stopped = await w.pay('first');
  assert.notEqual(stopped.status, 200, stopped.text);
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 'nothing is sent under KILL');
  rmSync(kill);
  w.advance(PAST_LEASE_MS);
  await assertDeliveryPending(w);
  await finish(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

for (const [then, finish] of LAST_STEPS) test(`an attempt that lost its lease signs and sends nothing more, and its successor finishes the payment once, ${then}`, async (t) => {
  const w = await expiryWorld(t);
  atRead(w, POINTS['before the evidence is signed'](w), () => w.advance(PAST_LEASE_MS));
  const lost = await w.pay('first');
  assert.notEqual(lost.status, 200, lost.text);
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 'the lapsed attempt wrote nothing');
  await assertDeliveryPending(w);
  await finish(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.deepEqual(attempts(w), [{ status: null }, { status: null }, { status: 200 }], 'the last attempt owns the outcome');
});

for (const [what, purpose] of [['an early payment answer', 'payment-progress'], ['a payment refusal', 'refusal']]) {
  test(`${what} whose request expires while the read-only role's check waits is refused unsigned, and the next command is answered`, HELD, async (t) => {
    const check = { waits: false };
    check.reached = new Promise((resolve) => { check.reach = resolve; });
    check.released = new Promise((resolve) => { check.release = resolve; });
    t.after(() => check.release());
    const w = await expiryWorld(t, { capabilities: (built) => ({ ...built, signer: { ...built.signer, readOnlyAnswerSigner: async (scope) => {
      const role = await built.signer.readOnlyAnswerSigner(scope);
      return { claim: role.claim, sign: async (bytes) => { if (check.waits && scope.purpose === purpose) { check.waits = false; check.reach(); await check.released; } return role.sign(bytes); } };
    } } }) });
    const refused = purpose === 'refusal', body = refused ? { ...w.body, txHash: '1'.repeat(64) } : w.body;
    if (refused) await assertReceipt(w, await receiptAnswer(w, 'paid'));
    const held = refused ? null : w.holdObservation(), signatures = w.counts.responseSignatures;
    check.waits = true;
    const sent = w.pay('first', body);
    if (!refused) { await held.reached; w.advance(PAYMENT_ANSWER_WAIT_MS); }
    await check.reached;
    w.advance(PAST_REQUEST_MS);
    check.release();
    assertUnsigned(await sent, 408, 'peer_expired');
    assert.deepEqual([w.counts.responseSignatures - signatures, w.rowOf('first').state], [0, 'pending']);
    held?.release();
    await workEnded(w, 45_000);
    const next = await w.pay('second', body);
    if (refused) assert.deepEqual([next.status, refusalOf(next), next.peerHeader === null], [409, 'payment_already_recorded', false]);
    else await assertReceipt(w, next);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('a command and its lookup name the saved delivery before the evidence receipt', HELD, async (t) => {
  const w = await expiryWorld(t), held = w.holdSend(), first = w.pay('early');
  await held.reached;
  const early = await first, answer = early.json.result.answer;
  assert.equal(early.status, 200);
  assert.equal(answer.reason, 'payment_evidence_pending');
  assert.equal(answer.delivery, undefined);
  assert.equal(answer.deliveredEvidencePending.delivery.status, 'delivery-ready');
  assert.deepEqual(Object.keys(answer.publicSignedCreates), ['dacs4:deliverable:' + w.s.jobId]);
  await w.verifyPeer(early.text, early.peerHeader);
  const again = await w.pay('early');
  assert.deepEqual(again.json.result, early.json.result);
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliveryEvidence: 0 });
  held.release();
  await workEnded(w);
  w.advance(SESSION_MS);
  await assertReceipt(w, await lookUp(w, 'early'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});
