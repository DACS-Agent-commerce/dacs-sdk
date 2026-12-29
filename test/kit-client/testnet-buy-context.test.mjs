// The client has finished its context call. Only its saved, unanswered command can be asked again by the driver.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { REASK_GAP_MS } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { OFFLINE_AGREEMENT_MODE, SELLER_DELEGATION_SAFETY_MARGIN_MS } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { computeTokenWindowEnd } from '../../scripts/testnet-buy/resume.mjs';
import { createRunRecord, resumePurchase, runPurchase, TOKEN_WINDOW_MS } from '../../scripts/testnet-buy/steps.mjs';

const start = Date.parse('2026-01-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const selection = { accountId: 'local:TEST', walletAddress: 'TEST', listingId: 'TEST-listing', version: 1, seller: 'TEST-seller',
  publicEndpoint: 'https://seller.example.com', idempotencyKey: 'TEST-buy', protocol: OFFLINE_AGREEMENT_MODE };
const auth = { operationId: 'TEST-purchase', token: 'TEST-retained' };
const route = DACS_SELLER_HTTP_PATHS.context;
const identitySigns = ['begin', 'delegation', 'identity'];
const stopCode = 'seller_command_answer_invalid';

// The scripted service keeps the operation between drivers. Each send reads the command from the retained handoff.
function purchase(t, answers, { session = 60_000, approval = 900_000, order = 900_000, delegation = 840_000 } = {}) {
  let elapsed = 0, created = true, operation;
  const timers = new Map(), printed = [], requests = [], signed = [], writes = [], plans = [], calls = [];
  const clock = {
    now: () => elapsed,
    setTimer(fn, ms) { timers.set(fn, elapsed + ms); return fn; },
    clearTimer(fn) { timers.delete(fn); },
  };
  t.mock.method(Date, 'now', () => start + elapsed);
  t.mock.method(process.stderr, 'write', (text) => { printed.push(text); return true; });
  async function advance(ms) {
    elapsed += ms;
    for (const [fn, at] of timers) if (at <= elapsed) { timers.delete(fn); fn(); }
    await setImmediate();
  }
  const protocol = () => operation.state.protocol;
  const read = () => ({ operation: structuredClone(operation) });
  const step = (status, stage) => { operation.status = status; protocol().stage = stage; return read(); };
  const wallet = {
    request({ method, params }) {
      if (method === 'sign') {
        signed.push(params[0]);
        return { success: true, data: { signature: 'TEST-' + params[0] } };
      }
      writes.push(method);
      return { success: true, data: { hash: 'ab'.repeat(32) } };
    },
  };
  const service = {
    prepare() {
      if (!created) return { ...read(), created: false };
      created = false;
      operation = { id: auth.operationId, status: 'agreement_pending', expiresAt: iso(start + order),
        terms: { network: 'testnet', domain: { chainIdentity: 'TEST-chain' }, buyer: { wallet: selection.walletAddress },
          preparedAt: iso(start), approvalExpiresAt: iso(start + approval) }, state: { protocol: { stage: 'identity' } } };
      return { ...read(), created: true };
    },
    agreementBeginRequest() { return { ...read(), message: 'begin' }; },
    agreementBeginAccept() { return read(); },
    agreementIdentity() { return { ...read(), delegation: { message: 'delegation' } }; },
    agreementDelegation() { return { ...read(), message: 'identity' }; },
    agreementIdentityAccept({ presentationSignature }) {
      const expiresAt = start + delegation;
      Object.assign(protocol(), {
        sessionBegin: { claim: 'TEST-claim', scope: { expiresAt }, approvalSnapshot: { purchaseId: operation.id, buyer: 'TEST', bindingDigest: 'ab'.repeat(32),
          originalDeadline: start + approval, currentDeadline: start + order, expiresAt, signedRev: null, approved: null } },
        sessionCommandCapability: { expiresAt: start + session }, sessionDelegation: { signature: 'TEST-delegation', payload: { expiresAt } },
        identity: { message: 'identity' }, challenge: { sessionNonce: 'TEST-nonce' },
        buyerBundle: { sessionNonce: 'TEST-nonce', presentation: { signatures: [{ signature: presentationSignature }] } }, contextChallenge: { answer: {} },
      });
      return read();
    },
    agreementContextAccept(input) {
      calls.push(input);
      const p = protocol();
      if (!p.contextAcceptance) {
        const requestId = 'TEST-context-' + calls.length, body = { requestId, body: { route } };
        p.contextAcceptance = { requestId, body };
        p.delegatedCommandHandoffs = { [requestId]: { stage: 'pending', route, bodyB64: Buffer.from(JSON.stringify(body)).toString('base64url') } };
        p.sellerRequests = {};
      }
      const { requestId } = p.contextAcceptance, entry = p.delegatedCommandHandoffs[requestId];
      const request = { sentAt: Date.now(), bodyB64: entry.bodyB64, attemptId: 'TEST-' + calls.length };
      p.sellerRequests[sessionRequestKey(requestId)] = request;
      requests.push({ at: elapsed, requestId, bytes: Buffer.from(entry.bodyB64, 'base64url') });
      const answer = answers.shift();
      if (answer === 'accepted') {
        entry.stage = 'answered';
        p.contextAcceptance.resolved = {};
        return read();
      }
      if (answer === 'refused') {
        entry.stage = 'answered';
        entry.answer = {};
        entry.refusal = { status: 403, error: 'seller_refused' };
        throw Object.assign(new Error('TEST final'), { code: 'seller_refused', details: { status: 403 } });
      }
      if (answer === 'undecided') request.undecided = true;
      throw Object.assign(new Error('TEST unsigned'), { code: stopCode, details: { unsignedStatus: 503 } });
    },
    status: read,
    agreementPlan({ signature }) {
      plans.push(signature);
      return { ...step('agreement_pending', 'agreement-signing'), request: { agreementMessage: 'agreement', anchorMessage: 'anchor' } };
    },
    agreementSubmit() { writes.push('agreement'); return step('awaiting_approval', 'seller-committed'); },
    issueApprovalChallenge() { return { message: 'approval', challengeId: 'TEST' }; },
    approve() { return { ...step('payment_handoff', 'seller-committed'), payload: {} }; },
    nativePaymentLane() { return { record: { stage: 'broadcast-accepted', hash: 'cd'.repeat(32), nonce: 1 } }; },
    reportWalletResult() { writes.push('report'); return step('settled_verified', 'delivered'); },
  };
  const passiveReadback = { service: { status: read, verifyDeal: () => ({ verification: { outcome: 'readback_only',
    authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } }) } };
  function driver() {
    const latch = createRunLatch(), record = createRunRecord(iso(Date.now()));
    const buyer = { ...selection, service, wallet, soleRetainedPurchase: () => ({ accountId: selection.accountId, ...auth }) };
    return { buyer, passiveReadback, latch, record, selection, clock };
  }
  function run() {
    const options = driver();
    return { latch: options.latch, record: options.record, done: runPurchase(options) };
  }
  function windowEnd() {
    return computeTokenWindowEnd(operation, { clock, now: Date.now }).tokenWindowEnd;
  }
  function resume(tokenWindowEnd = windowEnd()) {
    const options = driver();
    const retained = { ...options.buyer.soleRetainedPurchase(), ...read() };
    return resumePurchase({ ...options, retained, tokenWindowEnd });
  }
  function check(times, paid = false) {
    assert.deepEqual(requests.map((request) => request.at), times);
    assert.deepEqual(calls, times.map(() => auth));
    for (const request of requests) {
      assert.equal(request.requestId, 'TEST-context-1');
      assert.deepEqual(request.bytes, requests[0].bytes);
    }
    assert.deepEqual(signed, paid ? [...identitySigns, 'agreement', 'anchor', 'approval'] : identitySigns);
    assert.deepEqual(plans, paid ? ['TEST-identity'] : []);
    assert.deepEqual(writes, paid ? ['agreement', 'sendTransaction', 'report'] : []);
  }
  return { run, resume, windowEnd, clock, advance, check, printed, timers, protocol, service };
}

test('one undecided context answer waits one client gap and the same command completes the purchase', async (t) => {
  const w = purchase(t, ['undecided', 'accepted']), { done } = w.run();
  await setImmediate();
  await w.advance(REASK_GAP_MS - 1);
  w.check([0]);
  await w.advance(1);
  const record = await done;
  assert.equal(record.success, true);
  assert.ok(w.printed.join('').includes(iso(start + 60_000)));
  assert.deepEqual(record.steps.filter(({ step }) => step === 'agreement-context-accept'), [{ step: 'agreement-context-accept', outcome: 'ok' }]);
  w.check([0, REASK_GAP_MS], true);
  assert.equal(w.timers.size, 0);
});

for (const [name, limits] of [
  ['session', { session: 2 * REASK_GAP_MS }],
  ['approval', { approval: 2 * REASK_GAP_MS }],
  ['order', { order: 2 * REASK_GAP_MS }],
  ['delegation margin', { delegation: SELLER_DELEGATION_SAFETY_MARGIN_MS + 2 * REASK_GAP_MS }],
]) test(`an undecided context stops at the stated ${name} bound, including a send due exactly then`, async (t) => {
  const w = purchase(t, ['undecided', 'undecided', 'accepted'], limits), { done, latch } = w.run();
  await setImmediate();
  await w.advance(REASK_GAP_MS);
  await w.advance(REASK_GAP_MS - 1);
  w.check([0, REASK_GAP_MS]);
  assert.equal(latch.stopped(), false);
  assert.ok(w.printed.join('').includes(iso(start + 2 * REASK_GAP_MS)));
  await w.advance(1);
  const record = await done;
  assert.deepEqual(record.stop, { reason: 'refused', code: stopCode });
  assert.equal(record.success, false);
  assert.equal(w.protocol().delegatedCommandHandoffs['TEST-context-1'].stage, 'pending');
  w.check([0, REASK_GAP_MS]);
  assert.equal(w.timers.size, 0);
});

test('operator interruption clears the context wait without advancing time', async (t) => {
  const w = purchase(t, ['undecided', 'accepted']), { latch, done } = w.run();
  await setImmediate();
  latch.stop('operator-interrupt');
  assert.equal((await done).stop.reason, 'operator-interrupt');
  assert.equal(w.timers.size, 0);
  await w.advance(REASK_GAP_MS);
  w.check([0]);
});

test('a restarted driver waits the remaining gap and uses the retained identity presentation and command', async (t) => {
  const w = purchase(t, ['undecided', 'accepted']), first = w.run();
  await setImmediate();
  await w.advance(1_000);
  first.latch.stop('operator-interrupt');
  await first.done;
  w.check([0]);
  const second = w.run();
  await setImmediate();
  await w.advance(REASK_GAP_MS - 1_001);
  w.check([0]);
  await w.advance(1);
  assert.equal((await second.done).success, true);
  w.check([0, REASK_GAP_MS], true);
  assert.equal(w.timers.size, 0);
});

test('resume waits the remaining context gap within the original window and reuses the saved command and presentation', async (t) => {
  const w = purchase(t, ['undecided', 'accepted']), first = w.run();
  await setImmediate();
  await w.advance(1_000);
  first.latch.stop('operator-interrupt');
  await first.done;
  const prepare = t.mock.method(w.service, 'prepare');
  const clear = t.mock.method(w.clock, 'clearTimer');
  const done = w.resume();
  await setImmediate();
  assert.equal(clear.mock.callCount(), 0);
  assert.deepEqual([...w.timers.values()].sort((a, b) => a - b), [REASK_GAP_MS, TOKEN_WINDOW_MS]);
  await w.advance(REASK_GAP_MS - 1_001);
  w.check([0]);
  await w.advance(1);
  assert.equal((await done).success, true);
  assert.equal(prepare.mock.callCount(), 0);
  w.check([0, REASK_GAP_MS], true);
  assert.equal(w.timers.size, 0);
});

test('resume takes a resolved context to planning within the computed monotonic window', async (t) => {
  const w = purchase(t, ['accepted']);
  const accept = w.service.agreementContextAccept;
  w.service.agreementContextAccept = (input) => {
    const answer = accept(input);
    first.latch.stop('operator-interrupt');
    return answer;
  };
  const first = w.run();
  await first.done;
  w.check([0]);
  const end = w.windowEnd();
  Date.now.mock.mockImplementation(() => start + TOKEN_WINDOW_MS);
  assert.equal((await w.resume(end)).success, true);
  w.check([0], true);
  assert.equal(w.timers.size, 0);
});

test('resume reports the saved context refusal from the client', async (t) => {
  const w = purchase(t, ['refused']);
  await w.run().done;
  const p = w.protocol(), entry = p.delegatedCommandHandoffs[p.contextAcceptance.requestId];
  const replay = t.mock.method(w.service, 'agreementContextAccept', () => {
    throw Object.assign(new Error('TEST saved refusal'), { code: entry.refusal.error });
  });
  const record = await w.resume();
  assert.deepEqual(record.stop, { reason: 'refused', code: 'seller_refused' });
  assert.deepEqual(replay.mock.calls.map(call => call.arguments), [[auth]]);
  w.check([0]);
  assert.equal(w.timers.size, 0);
});

for (const digest of ['with', 'without']) {
  test(`resume asks immediately for an unmarked pending context ${digest} a saved approval digest`, async (t) => {
    const w = purchase(t, ['unmarked 503', 'accepted']);
    await w.run().done;
    if (digest === 'with') w.protocol().sessionBegin.approvalSnapshot.valuesDigest = 'cd'.repeat(32);
    assert.equal((await w.resume()).success, true);
    w.check([0, 0], true);
    assert.equal(w.timers.size, 0);
  });
}

for (const [answer, code] of [['refused', 'seller_refused'], ['unmarked 503', stopCode]]) {
  test(`a context answer of ${answer} ends the run after one call`, async (t) => {
    const w = purchase(t, [answer, 'accepted']), record = await w.run().done;
    assert.deepEqual(record.stop, { reason: 'refused', code });
    assert.equal(w.printed.length, 0);
    assert.equal(w.timers.size, 0);
    w.check([0]);
  });
}

test('a restart at the original token limit keeps the context unpaid', async (t) => {
  const w = purchase(t, ['undecided', 'accepted']), first = w.run();
  await setImmediate();
  first.latch.stop('operator-interrupt');
  await first.done;
  await w.advance(TOKEN_WINDOW_MS);
  const record = await w.run().done;
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(record.success, false);
  w.check([0]);
  assert.equal(w.timers.size, 0);
});

for (const change of ['missing mark', 'different bytes', 'failed read', 'different purchase', 'changed send time']) {
  test(`the driver checks the retained context before sending and stops on detecting ${change}`, async (t) => {
    const w = purchase(t, ['undecided', 'accepted']), { done } = w.run();
    await setImmediate();
    const p = w.protocol(), { requestId } = p.contextAcceptance;
    const request = p.sellerRequests[sessionRequestKey(requestId)];
    if (change === 'missing mark') delete request.undecided;
    if (change === 'different bytes') {
      request.bodyB64 = Buffer.from('TEST-other').toString('base64url');
      p.delegatedCommandHandoffs[requestId].bodyB64 = request.bodyB64;
    }
    if (change === 'changed send time') request.sentAt += 1;
    if (change === 'different purchase') {
      const read = w.service.status;
      w.service.status = () => ({ operation: { ...read().operation, id: 'TEST-other' } });
    }
    if (change === 'failed read') w.service.status = () => { throw Object.assign(new Error('TEST read'), { code: 'not_found' }); };
    await w.advance(REASK_GAP_MS);
    assert.deepEqual((await done).stop, { reason: 'refused', code: change === 'failed read' ? 'not_found' : stopCode });
    w.check([0]);
    assert.equal(w.timers.size, 0);
  });
}
