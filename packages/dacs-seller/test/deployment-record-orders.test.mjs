// New orders near the end of the deployment record's 30 days: the last time an order still fits, and the production seller host on both
// sides of that time. An open order goes on to its delivery; a new one is refused before anything is signed or stored. The world that
// builds the wallet is imported first, because it installs the client's hooks before any client module links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { PAST_LEASE_MS, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { ENDPOINT, privateDataDirectory, T0 } from './helpers/seller-node-wallet-world.mjs';
import { onPackagedDeployment } from './helpers/order-deployment.mjs';
import { shippedBuildEvidence } from './helpers/shipped-build-evidence.mjs';

const { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { classifySellerAnswer } = await import('../../dacs-client/src/dacs/seller-response-class.mjs');
const { admitCapabilityNames, newOrdersUntilOption } = await import('../src/dacs/host-start-options.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { createVerifiedDeploymentEvidenceReader, lastNewOrderAt, packagedDeploymentRecordEnd, readPackagedDeploymentRecord } = await import('../src/devnet-demo/deployment-qualification.mjs');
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

test('the README computes the CLI order limit from the verified deployment payload', async (t) => {
  const recordBytes = await readPackagedDeploymentRecord();
  const record = JSON.parse(Buffer.from(recordBytes).toString('utf8'));
  const clock = { now: () => record.payload.observedAt };
  const readDeploymentEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: RECORD_MS, clock });
  const lease = { signal: t.signal }, listing = { terms: { deadlineSecAfterCommit: 3600 } };

  const evidence = await readDeploymentEvidence({ signal: lease.signal });
  const recordEnd = evidence.observedAt + 30 * 86_400_000;
  const newOrdersUntil = Math.max(0, recordEnd - 26 * 3_600_000 - listing.terms.deadlineSecAfterCommit * 1000);

  assert.equal(evidence.observedAt, record.payload.observedAt);
  assert.equal(newOrdersUntil, await lastNewOrderAt({ readDeploymentEvidence, deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit }));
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

test('a DEM host starts before observation and reopens after expiry for its existing orders only', async t => {
  const end = await packagedDeploymentRecordEnd();
  let wall = end - RECORD_MS - 1;
  t.mock.method(Date, 'now', () => wall);
  const r = await resumeHostWorld(t);
  assert.equal((await r.commit(A)).body.status, 'committed');
  wall = end + 1;
  r.clock.advance(wall - r.clock.now());
  await r.restart();

  const ready = await (await fetchAsHost()(r.world.url + '/ready')).json();
  assert.deepEqual([ready.ready, ready.causes], [false, ['deployment_record_ending']]);
  const refused = await r.world.driver.http.challenge(B);
  assert.deepEqual([refused.status, refused.body.error], [503, 'seller_not_ready']);
  const existing = await r.state(A);
  assert.deepEqual([existing.status, existing.signed], [200, true]);
});

function challengeActivity(r, jobId) {
  const db = new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try {
    const challenges = db.prepare('SELECT count(*) AS n FROM kit_challenges WHERE jobId = ?').get(jobId).n;
    return { ...r.effects(), challenges, reservations: r.world.reservationCount(jobId), approvals: r.approvals().length,
      events: r.world.trace.events().filter((event) => ['sign', 'approve', 'agent-sign'].includes(event)) };
  } finally { db.close(); }
}

test('after restart past the last order time the seller refuses new orders and delivers a paid order once', async (t) => {
  const r = await resumeHostWorld(t, { newOrdersUntil: T0 + PAST_LEASE_MS });
  assert.equal((await r.commit(A)).body.status, 'committed');
  const { txHash } = await r.world.payShared([{ jobId: A }]);
  r.clock.advance(PAST_LEASE_MS + 1);
  await r.restart();

  const { ready, causes } = await (await fetchAsHost()(r.world.url + '/ready')).json();
  assert.deepEqual([ready, causes], [false, ['deployment_record_ending']]);
  const before = challengeActivity(r, B);
  const fresh = await r.world.driver.http.challenge(B);
  assert.deepEqual([fresh.status, fresh.body.error], [503, 'seller_not_ready']);
  assert.deepEqual(challengeActivity(r, B), before);
  const paid = await r.send(PATHS.payments, A, { jobId: A, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  assert.deepEqual([paid.status, paid.body.delivery.status], [200, 'delivered']);
  assert.equal(r.broadcasts(A, deliverableAddress(A)).length, 1);
});

test('the production wallet session requires a last order time from the factory with or without afterFinalize', async () => {
  const factory = { signer: {}, listing: {}, listener: {}, buyerAccess: {}, artifactAnchor: {}, deliverableProducer: {},
    walletSession: {}, participantImplementations: {}, receiptFeeCeilings: {} };
  const session = { agreementAnchor: {}, demDeliveryContext: {}, nativeDemDelivery: {}, railAuthority: {}, sessionAdmission: {}, readCommitmentReceipt: () => {} };
  const last = await lastNewOrderAt({ readDeploymentEvidence: evidenceAt(T0), deadlineSecAfterCommit: 3600 });
  const required = { name: 'TypeError', message: /newOrdersUntil/ };
  for (const [label, members] of [['direct', session], ['afterFinalize', { afterFinalize: () => session }]]) {
    const admit = (options) => admitCapabilityNames({ ...factory, ...members, ...options }, { productionPort: true });
    assert.throws(() => admit({}), required, label);
    assert.throws(() => admit({}), /record\.payload\.observedAt.*evidence\.observedAt/, label);
    for (const newOrdersUntil of [undefined, null, 1.5, -1, Number.MAX_SAFE_INTEGER + 1, Infinity, -Infinity, NaN]) {
      assert.throws(() => admit({ newOrdersUntil }), required, `${label}: ${newOrdersUntil}`);
    }
    for (const newOrdersUntil of [0, T0 - 1, last]) assert.equal(admit({ newOrdersUntil }).newOrdersUntil, newOrdersUntil, label);
  }
  const fixture = { ...factory, ...session, nativePaymentEvidence: {}, reconcilePaymentEvidence: () => {} };
  assert.equal(admitCapabilityNames(fixture, { productionPort: false }), fixture);
});

test('the production host uses one reading of the order limit with or without afterFinalize', async (t) => {
  const { createSellerSessionHostWorld } = await import('./helpers/seller-session-host-world.mjs');
  for (const afterFinalize of [null, (input, members) => members]) {
    let reads = 0;
    const world = await createSellerSessionHostWorld(t, { readDeploymentEvidence: evidenceAt(T0), afterFinalize,
      get newOrdersUntil() { reads++; return reads === 1 ? 0 : T0; } });
    const { ready, causes } = await (await fetchAsHost()(world.url + '/ready')).json();
    assert.equal(reads, 1);
    assert.deepEqual([ready, causes], [false, ['deployment_record_ending']]);
    await world.close();
  }
});

test('the host checks the production order limit before finalization, signing and opening order stores', async (t) => {
  const { createSellerSessionHostWorld } = await import('./helpers/seller-session-host-world.mjs');
  const { createPublishTrace } = await import('./helpers/seller-publish-trace.mjs');
  const files = { dataDirectory: privateDataDirectory(t), vetDirectory: privateDataDirectory(t), journalMode: 'create' };
  const trace = createPublishTrace();
  let finalized = false;
  await assert.rejects(createSellerSessionHostWorld(t, { files, trace, readDeploymentEvidence: evidenceAt(T0), newOrdersUntil: undefined,
    afterFinalize: (input, members) => { finalized = true; return members; } }), { name: 'TypeError', message: /newOrdersUntil/ });
  assert.equal(finalized, false);
  assert.deepEqual(trace.events().filter((event) => ['sign', 'approve', 'agent-sign'].includes(event)), []);
  assert.equal(existsSync(join(files.dataDirectory, 'transport', 'transport.sqlite')), false);
  assert.equal(existsSync(join(files.dataDirectory, 'seller', 'seller-state.sqlite')), false);
});

test('a zero order limit starts the production host with new admission closed', async (t) => {
  const r = await resumeHostWorld(t, { newOrdersUntil: 0, afterFinalize: (input, members) => members });
  const { ready, causes } = await (await fetchAsHost()(r.world.url + '/ready')).json();
  assert.deepEqual([ready, causes], [false, ['deployment_record_ending']]);
  const { status, body } = await r.world.driver.http.challenge(A);
  assert.deepEqual([status, body.error], [503, 'seller_not_ready']);
  assert.equal(r.world.reservationCount(A), 0);

  await r.restart();
  const reopened = await (await fetchAsHost()(r.world.url + '/ready')).json();
  assert.deepEqual([reopened.ready, reopened.causes], [false, ['deployment_record_ending']]);
  const before = challengeActivity(r, B);
  const fresh = await r.world.driver.http.challenge(B);
  assert.deepEqual([fresh.status, fresh.body.error], [503, 'seller_not_ready']);
  assert.deepEqual(challengeActivity(r, B), before);
});

test('the CLI factory supplies the last order time for its published listing', async (t) => {
  const { installFactoryStandIns } = await import('./helpers/cli-start-factory-stand-ins.mjs');
  installFactoryStandIns();
  const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
  const world = await purchaseWorld(t);
  let cutoff;
  await world.start({ afterFactory: (result) => { cutoff = result.newOrdersUntil; } });
  assert.equal(cutoff, T0 + RECORD_MS - MARGIN_MS - world.listing.terms.deadlineSecAfterCommit * 1000);
});

test('after restart on the packaged build a previously committed order still receives its delivery once', async t => {
  const r = await resumeHostWorld(t);
  assert.equal((await r.commit(A)).body.status, 'committed');
  const { txHash } = await r.world.payShared([{ jobId: A }]);
  await onPackagedDeployment(() => r.restart());
  const before = challengeActivity(r, B);
  const fresh = await r.world.driver.http.challenge(B);
  assert.deepEqual([fresh.status, fresh.body.error, fresh.signed], [503, 'seller_not_ready', false]);
  assert.deepEqual(challengeActivity(r, B), before);
  const pay = () => r.send(PATHS.payments, A, { jobId: A, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const paid = await pay();
  assert.deepEqual([paid.status, paid.body.delivery.status], [200, 'delivered']);
  assert.equal(r.broadcasts(A, deliverableAddress(A)).length, 1);
});
