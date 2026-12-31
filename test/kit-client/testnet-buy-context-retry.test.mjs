// Two-sided orders repeat agreementContextAccept through the same 503 undecided wait/retry loop,
// and record agreement-context-accept as ok only once contextAcceptance.resolved is true.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { REASK_GAP_MS } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { OFFLINE_AGREEMENT_MODE } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { createRunRecord, runPurchase } from '../../scripts/testnet-buy/steps.mjs';

const start = Date.parse('2026-01-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const selection = {
  accountId: 'local:TEST', walletAddress: 'TEST', listingId: 'TEST-listing', version: 1, seller: 'TEST-seller',
  publicEndpoint: 'https://seller.example.com', idempotencyKey: 'TEST-buy', protocol: OFFLINE_AGREEMENT_MODE,
};
const auth = { operationId: 'TEST-purchase', token: 'TEST-retained' };
const route = DACS_SELLER_HTTP_PATHS.context;

function makeFixture(t, answers, { partyCheck = 'two-sided' } = {}) {
  let elapsed = 0, operation;
  const timers = new Map(), printed = [], contextCalls = [], signed = [], plans = [], vetCalls = [];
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
  const wallet = {
    request({ method, params }) {
      assert.equal(method, 'sign');
      signed.push(params[0]);
      return { success: true, data: { signature: 'TEST-' + params[0] } };
    },
  };
  const service = {
    prepare() {
      operation = {
        id: auth.operationId, status: 'agreement_pending', expiresAt: iso(start + 900_000),
        terms: {
          network: 'testnet', domain: { chainIdentity: 'TEST-chain' }, buyer: { wallet: selection.walletAddress },
          preparedAt: iso(start), approvalExpiresAt: iso(start + 900_000),
          protocol: partyCheck ? { partyCheck } : {},
        },
        state: { protocol: { stage: 'identity' } },
      };
      return { ...read(), created: true };
    },
    agreementBeginRequest() { return { ...read(), message: 'begin' }; },
    agreementBeginAccept() { return read(); },
    agreementIdentity() { return { ...read(), delegation: { message: 'delegation' } }; },
    agreementDelegation() { return { ...read(), message: 'identity' }; },
    agreementIdentityAccept({ presentationSignature }) {
      const expiresAt = start + 840_000;
      Object.assign(protocol(), {
        sessionBegin: {
          claim: 'TEST-claim', scope: { expiresAt },
          approvalSnapshot: {
            purchaseId: operation.id, buyer: 'TEST', bindingDigest: 'ab'.repeat(32),
            originalDeadline: start + 900_000, currentDeadline: start + 900_000, expiresAt, signedRev: null, approved: null,
          },
        },
        sessionCommandCapability: { expiresAt: start + 60_000 },
        sessionDelegation: { signature: 'TEST-delegation', payload: { expiresAt } },
        identity: { message: 'identity' }, challenge: { sessionNonce: 'TEST-nonce' },
        buyerBundle: { sessionNonce: 'TEST-nonce', presentation: { signatures: [{ signature: presentationSignature }] } },
        contextChallenge: { answer: {} },
      });
      return read();
    },
    vetStep() { vetCalls.push(elapsed); return read(); },
    agreementContextAccept(input) {
      contextCalls.push({ at: elapsed, input });
      const p = protocol();
      if (!p.contextAcceptance) {
        const requestId = 'TEST-context-1', body = { requestId, body: { route } };
        p.contextAcceptance = { requestId, body };
        p.delegatedCommandHandoffs = { [requestId]: { stage: 'pending', route, bodyB64: Buffer.from(JSON.stringify(body)).toString('base64url') } };
        p.sellerRequests = {};
      }
      const { requestId } = p.contextAcceptance, entry = p.delegatedCommandHandoffs[requestId];
      const request = { sentAt: Date.now(), bodyB64: entry.bodyB64, attemptId: 'TEST-' + contextCalls.length };
      p.sellerRequests[sessionRequestKey(requestId)] = request;
      const answer = answers.shift();
      if (answer === 'open') {
        entry.stage = 'answered';
        p.contextAcceptance.resolved = null;
        return read();
      }
      if (answer === '503') {
        entry.stage = 'pending';
        request.undecided = true;
        throw Object.assign(new Error('operation_uncertain'), { code: 'seller_command_answer_invalid', details: { unsignedStatus: 503 } });
      }
      if (answer === 'resolved') {
        entry.stage = 'answered';
        p.contextAcceptance.resolved = { disposition: 'accepted' };
        return read();
      }
      throw new Error('unexpected scripted answer: ' + String(answer));
    },
    agreementPlan() {
      plans.push(elapsed);
      throw Object.assign(new Error('TEST-stop-at-plan'), { code: 'test_stop' });
    },
    status() { return read(); },
  };
  const buyer = {
    accountId: selection.accountId, walletAddress: selection.walletAddress, service, wallet,
    soleRetainedPurchase: () => ({ accountId: selection.accountId, operationId: auth.operationId, token: auth.token }),
  };
  const record = createRunRecord(iso(start));
  const latch = createRunLatch();
  const passiveReadback = { service: { status: read, verifyDeal: () => ({ verification: { outcome: 'readback_only',
    authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } }) } };
  const run = () => runPurchase({ buyer, passiveReadback, latch, record, selection, clock });
  return { run, advance, contextCalls, signed, plans, vetCalls, record, printed };
}

test('two-sided second agreementContextAccept waits REASK_GAP_MS on 503 and retries before recording ok', async (t) => {
  const f = makeFixture(t, ['open', '503', 'resolved']);
  const done = f.run();
  await setImmediate();
  assert.equal(f.contextCalls.length, 2, 'first open reply and immediate second call after vetStep');
  assert.equal(f.record.steps.some((s) => s.step === 'agreement-context-accept' && s.outcome === 'ok'), false);
  await f.advance(REASK_GAP_MS - 1);
  assert.equal(f.contextCalls.length, 2, 'must wait the full REASK_GAP_MS');
  await f.advance(1);
  await done;
  assert.equal(f.contextCalls.length, 3);
  assert.equal(f.contextCalls[2].at - f.contextCalls[1].at, REASK_GAP_MS);
  assert.deepEqual(f.signed, ['begin', 'delegation', 'identity']);
  assert.equal(f.record.steps.filter((s) => s.step === 'agreement-context-accept' && s.outcome === 'ok').length, 1);
  assert.equal(f.plans.length, 1);
});

test('two-sided unresolved context after second agreementContextAccept stops incomplete instead of recording ok', async (t) => {
  const f = makeFixture(t, ['open', 'open']);
  await f.run();
  assert.equal(f.contextCalls.length, 2);
  assert.equal(f.plans.length, 0);
  assert.equal(f.record.steps.some((s) => s.step === 'agreement-context-accept' && s.outcome === 'ok'), false);
  assert.deepEqual(f.record.steps.find((s) => s.step === 'agreement-context-accept'),
    { step: 'agreement-context-accept', outcome: 'incomplete', code: 'agreement_context_missing' });
  assert.equal(f.record.stop.reason, 'unknown-outcome');
  assert.equal(f.record.stop.code, 'agreement_context_missing');
});

test('ordinary fixed-price purchase calls agreementContextAccept once', async (t) => {
  // null leaves the field out; undefined would select the two-sided default.
  const f = makeFixture(t, ['resolved'], { partyCheck: null });
  await f.run();
  assert.equal(f.vetCalls.length, 0);
  assert.equal(f.contextCalls.length, 1);
  assert.equal(f.plans.length, 1);
  assert.equal(f.record.steps.filter((s) => s.step === 'agreement-context-accept' && s.outcome === 'ok').length, 1);
});
