// A late 202 asks a person at the seller to check the payment. It is still an unanswered command.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { committedPurchase, effectsOf, outcomeOf, paidReportLost, PAYMENTS, protocolOf, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');
const { buyerTransfers } = await import('./helpers/paid-order-steps.mjs');
const { entriesOn, paymentHeaders, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { reportLate } = await import('../src/dacs/late-payment.mjs');

const status = 'payment_reported_after_release';
const reply = (value, http = 202, headers = {}) => ({ status: http, headers, body: Buffer.from(JSON.stringify(value)) });
const review = reply({ status, message: 'The seller needs to check this payment. Do not pay again.' });

// These command tests have only a seller connector. There is no wallet or transaction transport.
function clientFor(answer, sent) {
  return createSellerSessionCommandClient({
    endpoint: 'https://seller.invalid', seller: 'seller', now: () => 20_000, assertNotStopped() {},
    admission: { binding: {}, currentLocal: () => ({}) },
    requestRecords: { start: (path, body) => ({ text: JSON.stringify(body), check() {}, finish: () => assert.fail('unsigned answer finished the command') }) },
    connector: { send: async ({ body, beforeTransmit }) => { beforeTransmit(); sent.push(body); return answer; } },
  });
}

for (const [label, answer, mark, options = { late: true }, route = PAYMENTS] of [
  ['the exact status', reply({ status }), 'seller-review'],
  ['the status and message', review, 'seller-review'],
  ['another status', reply({ status: 'payment_in_progress' })],
  ['an error instead of status', reply({ error: status })],
  ['another HTTP code', reply({ status }, 200)],
  ['an extra field', reply({ status, delivery: {} })],
  ['a non-text message', reply({ status, message: 1 })],
  ['a malformed body', { ...review, body: Buffer.from('{') }],
  ['a derived request', reply({ status }, 202, { 'x-dacs-derived-request': 'invalid' })],
  ['a peer proof', reply({ status }, 202, { 'x-dacs-seller-peer': 'invalid' })],
  ['a session proof', reply({ status }, 202, { 'x-dacs-session-answer': 'invalid' })],
  ['a lookup', review, undefined, { replayOnly: true }],
  ['an ordinary report', review, undefined, {}],
  ['a commitment', review, undefined, {}, DACS_SELLER_HTTP_PATHS.commitments],
]) test(`a command with ${label} ${mark ? 'carries' : 'omits'} the seller review hint`, async () => {
  const sent = [], body = { requestId: 'report', body: { route } };
  await assert.rejects(clientFor(answer, sent).command({ body, ...options }), error => {
    assert.equal(error.code, answer.headers['x-dacs-session-answer'] ? 'seller_session_answer_invalid' : 'seller_command_answer_invalid');
    assert.equal(error.retryLateReport, mark);
    if (!answer.headers['x-dacs-session-answer'] && !answer.headers['x-dacs-seller-peer']) assert.deepEqual(error.details, { unsignedStatus: answer.status });
    return true;
  });
  assert.deepEqual(sent, [Buffer.from(JSON.stringify(body))]);
});

test('a non-final lookup cannot hide the review mark or start a retry', async () => {
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, payload = { jobId: 'job', txHash: 'ab'.repeat(32) };
  const bytes = Buffer.from(JSON.stringify({ requestId: 'report', scope, body: { route: PAYMENTS, payload } }));
  const entry = { ...scope, route: PAYMENTS, stage: 'pending', revision: 1, bodyB64: bytes.toString('base64url') };
  const protocol = { sessionBegin: { scope }, sessionCommandCapability: { generation: 1 }, delegatedCommandHandoffs: { report: entry }, sellerRequests: {} };
  const sent = [], client = clientFor(review, sent);
  const answer = { delivery: { status: 'delivery-ready', evidencePublication: 'held-readback-only' }, signedProjection: '{"hash":"test"}' };
  const pipe = { holder: { get: () => ({ state: { protocol } }) }, failures: { send: send => send() },
    client: { command: options => options.replayOnly
      ? { status: 200, request: { listingPin: {} }, bodyBytes: Buffer.from(JSON.stringify({ request: {}, result: { answer } })) }
      : client.command(options) } };
  await assert.rejects(reportLate(pipe, payload, 60_000, 'report', { now: () => 20_000, minimum: 1_000, paymentOpen: () => true }),
    { code: 'seller_command_answer_invalid', retryLateReport: 'seller-review' });
  assert.deepEqual(sent, [bytes]);
});

const buyerActions = b => [b.signatures(), b.approvalSignatures(), buyerTransfers(b), b.native.node.accountNonce(b.address)];
const paidState = (b, p) => {
  const { stage, transfer, delivery, nativeEvidence, paymentProgress, sellerSuspension } = protocolOf(b, p);
  return { status: b.stored(p.id).status, stage, transfer, delivery, nativeEvidence, paymentProgress, sellerSuspension, commands: entriesOn(b, p) };
};

// Only the seller's read is inconclusive. The front supplies the unsigned reply to the report after the lookup.
async function checkReport(b, p, answer, text) {
  const before = paymentHeaders(b).length, effects = effectsOf(b, p), actions = buyerActions(b);
  b.beforeConnect(() => { b.native.node.script.transferRead = () => null; });
  b.changeNext(PAYMENTS, () => { b.changeNext(PAYMENTS, () => answer); return reply({ error: 'unknown' }, 404); });
  await p.call('protocolRecheck');
  b.native.node.script.transferRead = null;
  assert.deepEqual(paymentHeaders(b).slice(before).map(headers => headers['x-dacs-replay-only']), ['1', undefined]);
  assert.deepEqual(sentOn(b, PAYMENTS).slice(before), [text, text]);
  assert.deepEqual(buyerActions(b), actions);
  assert.deepEqual(effectsOf(b, p), effects);
  return viewOf(b, p).lastAttempt;
}

test('the review mark alone survives reopening and the same payment command then delivers', async t => {
  const { b, p, minute, txHash } = await paidReportLost(t, { approved: 8, paid: 9 });
  const text = savedReport(b), actions = buyerActions(b);
  minute(31);
  const ordinary = await checkReport(b, p, reply({ status: 'payment_in_progress' }), text);
  assert.equal(ordinary.retryLateReport, undefined);
  const unanswered = paidState(b, p);
  const held = await checkReport(b, p, review, text);
  assert.deepEqual(held, { ...ordinary, at: held.at, retryLateReport: 'seller-review' });
  assert.deepEqual(paidState(b, p), unanswered);
  assert.deepEqual([unanswered.status, unanswered.stage, held.step, held.outcome], ['settled_verified', 'payment-observed', 'native-evidence', 'held']);
  b.restart();
  assert.deepEqual(protocolOf(b, p).attempts.at(-1), held);
  const before = paymentHeaders(b).length;
  await p.call('protocolRecheck');
  assert.equal(paymentHeaders(b)[before]['x-dacs-replay-only'], '1');
  assert.ok(paymentHeaders(b).slice(before).some(headers => !headers['x-dacs-replay-only']));
  assert.ok(sentOn(b, PAYMENTS).every(body => body === text));
  assert.deepEqual([protocolOf(b, p).stage, protocolOf(b, p).transfer.txHash, viewOf(b, p).lastAttempt.retryLateReport], ['delivered', txHash, undefined]);
  assert.deepEqual(buyerActions(b), actions);
});

test('a signed final refusal on the next lookup ends review without another report', async t => {
  const { b, p, minute } = await committedPurchase(t);
  minute(8);
  await b.handOff(p);
  minute(9);
  b.host.interceptNextBaseCall('submitDelegatedPayment', async () => ({ status: 'indeterminate', reason: 'demos-observation-invalid-result' }));
  b.gate(PAYMENTS, 'lose-answer');
  const txHash = b.buyerPays(p);
  await outcomeOf(() => p.call('reportWalletResult', { txHash }));
  const text = savedReport(b), actions = buyerActions(b), original = b.relayed(PAYMENTS)[0].host;
  minute(31);
  assert.equal((await checkReport(b, p, review, text)).retryLateReport, 'seller-review');
  const before = paymentHeaders(b).length, error = 'peer_operation_mismatch';
  const refused = await resignedAnswer(b, () => ({ error, message: error }), 409)(original);
  b.changeNext(PAYMENTS, () => refused);
  await p.call('protocolRecheck');
  const last = viewOf(b, p).lastAttempt;
  assert.match(last.reason, /409 peer_operation_mismatch/);
  assert.deepEqual([last.retryLateReport, b.stored(p.id).status, protocolOf(b, p).transfer.txHash], [undefined, 'settled_verified', txHash]);
  assert.deepEqual(paymentHeaders(b).slice(before).map(headers => headers['x-dacs-replay-only']), ['1']);
  assert.deepEqual(sentOn(b, PAYMENTS).slice(before), [text]);
  assert.deepEqual(buyerActions(b), actions);
});
