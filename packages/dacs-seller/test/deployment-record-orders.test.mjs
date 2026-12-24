// New orders near the end of the deployment record's 30 days: the last time an order still fits, and the production seller host on both
// sides of that time. An open order goes on to its delivery; a new one is refused before anything is signed or stored. The world that
// builds the wallet is imported first, because it installs the client's hooks before any client module links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { PAST_LEASE_MS, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { ENDPOINT, T0 } from './helpers/seller-node-wallet-world.mjs';
import { shippedBuildEvidence } from './helpers/shipped-build-evidence.mjs';

const { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { classifySellerAnswer } = await import('../../dacs-client/src/dacs/seller-response-class.mjs');
const { newOrdersUntilOption } = await import('../src/dacs/host-start-options.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { lastNewOrderAt } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');

const HOUR_MS = 3_600_000, RECORD_MS = 30 * 24 * HOUR_MS, MARGIN_MS = 26 * HOUR_MS, CLOCK_AHEAD_MS = 600_000;
const [A, B, C] = [1, 2, 3].map(resumeJob);
const evidenceAt = (observedAt) => async () => shippedBuildEvidence({ endpoint: ENDPOINT, observedAt });

test('the last time for a new order leaves its deadline and 26 hours before the record ends, and no time when none fits', async () => {
  const last = (deadlineSecAfterCommit, readDeploymentEvidence = evidenceAt(T0)) => lastNewOrderAt({ readDeploymentEvidence, deadlineSecAfterCommit });
  assert.equal(await last(3600), T0 + RECORD_MS - MARGIN_MS - HOUR_MS);
  assert.equal(await last(7 * 24 * 3600), T0 + RECORD_MS - MARGIN_MS - 7 * 24 * HOUR_MS, 'a longer deadline ends it earlier');
  assert.equal(await last(Number.MAX_SAFE_INTEGER), 0, 'no order fits');
  await assert.rejects(last(3600, async () => ({ ...shippedBuildEvidence({ endpoint: ENDPOINT, observedAt: T0 }), observedAt: 'TEST-no-time' })),
    { code: 'deployment_unqualified', details: 'node_build_unverified' });
  await assert.rejects(last(3600, async () => { throw new Error('TEST the record cannot be read'); }), { code: 'deployment_unqualified', details: 'node_build_unavailable' });
});

test('the host takes only a time in epoch milliseconds as newOrdersUntil, and none means no limit', () => {
  assert.deepEqual([newOrdersUntilOption(undefined), newOrdersUntilOption(0), newOrdersUntilOption(T0)], [Infinity, 0, T0]);
  for (const value of [null, -1, 1.5, NaN, Infinity, String(T0), new Date(T0)]) assert.throws(() => newOrdersUntilOption(value), TypeError, String(value));
});

test('past the last time a new order is refused before anything is signed or stored, and the order paid before it is still delivered', async (t) => {
  const r = await resumeHostWorld(t, { newOrdersUntil: T0 + PAST_LEASE_MS }), { http } = r.world.driver, get = (path) => fetchAsHost()(r.world.url + path);
  const ready = async () => { const { ready: open, causes } = await (await get('/ready')).json(); return [open, causes]; };
  const discoveryReady = async () => (await http.verifyDiscovery(Buffer.from(await (await get(DACS_SELLER_DISCOVERY_PATH)).arrayBuffer()))).ready;
  const done = () => ({ ...r.effects(), signed: r.world.trace.events().filter((event) => ['sign', 'approve', 'agent-sign'].includes(event)).length,
    files: readdirSync(r.files.dataDirectory, { recursive: true }).filter((name) => !/-(?:wal|shm|journal)$/.test(name)).sort() });
  assert.equal((await r.commit(A)).body.status, 'committed');
  const { txHash } = await r.world.payShared([{ jobId: A }]);
  r.clock.advance(PAST_LEASE_MS);
  assert.deepEqual([await ready(), await discoveryReady()], [[true, []], true], 'the last time itself still takes an order');
  const early = await http.challenge(B);
  assert.equal(early.status, 200);
  // A buyer whose clock is ahead: the order's deadline counts from the order's own time, which may not be past the last one.
  const kept = done();
  for (const ahead of [1, CLOCK_AHEAD_MS]) {
    const { status, body } = await http.send(PATHS.contextChallenge, C, { scope: { ...http.scopeFor(C), generatedAt: r.clock.now() + ahead } });
    assert.deepEqual([status, body.error], [409, 'context_generated_at'], `${ahead} ms ahead`);
  }
  assert.deepEqual(done(), kept, 'nothing was signed, approved, sent or stored for it');

  r.clock.advance(1);
  assert.deepEqual([await ready(), await discoveryReady()], [[false, ['deployment_record_ending']], false]);
  const before = done();
  for (const [answer, path] of [[await http.context(B, early.body.sessionNonce), PATHS.context], [await http.challenge(C), PATHS.contextChallenge]]) {
    const { signed, status, body } = answer;
    const { answerClass } = classifySellerAnswer({ signed, status, body }, { dispatched: true, path, newPurchase: true, continuation: false });
    assert.deepEqual([status, body.error, answerClass], [503, 'seller_not_ready', 'not-started'], path);
  }
  assert.deepEqual(done(), before, 'nothing was signed, approved, sent or stored for either');

  const claim = { jobId: A, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  assert.equal((await r.send(PATHS.payments, A, claim)).status, 200);
  assert.equal(r.broadcasts(A, deliverableAddress(A)).length, 1, 'the open order is delivered, once');
  assert.deepEqual(await ready(), [false, ['deployment_record_ending']]);
});
