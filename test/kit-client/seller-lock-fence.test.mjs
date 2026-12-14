// Lock-fence acceptance on the installed paid-purchase world: the installed seller, started from its packed unit, loses its job
// fence after the buyer's Agreement is signed and paid, while its guarded Deliverable submission waits for its nonce read. The
// fenced holder must write no Deliverable CREATE, ask its policy for no signing decision and keep no delivery result; a same-process
// recheck must stay pending with no second effect. Delivery by a later holder after a restart is covered by the seller suite's
// native delivery tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { FIRST_CLAIM_STOP_CODE } from './client-purchase.mjs';
import { PUBLIC_ORIGIN } from './disposition-world.mjs';
import { delegatedCommandBody } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { freshPaymentCommand } from './seller-disposition-child.mjs';
import { retainedIntent, runFenceCut } from './lock-fence-world.mjs';
import { WORLD_RECEIPT_FEE_CEILINGS } from './shared-purchase-node.mjs';

const INSTALLED_TEST_TIMEOUT_MS = 900_000;
const PAYMENTS_PATH = DACS_SELLER_HTTP_PATHS.payments;
const OS_PER_DEM = 1_000_000_000n;
// Buyer stages that mean the seller delivered.
const DELIVERED_STAGES = ['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed'];
// The original command stays uncertain; a fresh command for the same payment sees the live attempt and stays pending.
const UNCERTAIN_ANSWER = Object.freeze({ status: 503, error: 'operation_uncertain', delivery: false });
const PENDING_ANSWER = Object.freeze({ status: 503, error: 'seller_effect_pending', delivery: false });
const RECHECKS = 2;

const deliverableAddress = (jobId) => `dacs4:deliverable:${jobId}`;
const createsSince = (before, snapshot) => snapshot.creates.filter((create) => !before.creates.some((old) => old.hash === create.hash));
// The applied transactions of `snapshot`, other than CREATEs, that `before` does not hold: the native payments.
const paymentsSince = (before, snapshot) => snapshot.hashes.filter((hash) => !before.hashes.includes(hash) && !snapshot.creates.some((create) => create.hash === hash));
const reservations = (rows) => rows.map((row) => row.reservationId);
// A recorded seller answer (its body recorded as base64) as `{ status, error, delivery }`: its HTTP status, its error code and
// whether its body has a delivery member.
function answerOf(entry) {
  const body = JSON.parse(Buffer.from(entry.response.body, 'base64').toString('utf8'));
  return { status: entry.response.status, error: body.error ?? null, delivery: Object.hasOwn(body, 'delivery') };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
// The buyer's purchase state for the operation `prepared` names.
const buyerState = async (cut) => (await cut.world.buyer.call({ type: 'state', operationId: cut.prepared.operationId, token: cut.prepared.token })).state;
const completedPayment = (cut) => cut.completed.payments.find((entry) => entry.route === PAYMENTS_PATH);
const derivedNonce = (entry) => JSON.parse(Buffer.from(entry.response.derived, 'base64url').toString('utf8')).envelope.payload.nonce;

// The checks both tests make on the cut: the world as set up, the seller's state at the pause, and what the fenced holder left.
async function assertFencedFirstHolder(cut) {
  const { world, before, reached, atPause, afterAnswer, completed, sellerAddress } = cut, { startConfig, route, listing, credit, buyerIdentity, seller } = world;

  // Setup: one receipt fee pair on both sides, the proxy listener at the Listing's origin, and the buyer funded as read back.
  assert.deepEqual(startConfig.config.receiptFeeCeilings, WORLD_RECEIPT_FEE_CEILINGS);
  assert.equal(startConfig.config.listener.mode, 'proxy');
  assert.ok(route.url.startsWith('http://127.0.0.1:'), route.url);
  assert.equal(route.publicOrigin, listing.seller.publicEndpoint);
  assert.equal(credit.balanceOs, credit.creditDem * OS_PER_DEM, 'the node reads back exactly the credited balance');
  assert.equal(cut.opened.buyerAddress, buyerIdentity.address, 'the buyer world signs with the derived identity');

  const { requests } = await world.buyer.call({ type: 'requests' });
  for (const path of [DACS_SELLER_SESSION_PATHS.begin, DACS_SELLER_SESSION_PATHS.bootstrap, DACS_SELLER_SESSION_PATHS.identity]) {
    assert.ok(requests.some((entry) => entry.route === path), `the buyer used ${path}`);
  }
  assert.ok(requests.filter((entry) => entry.route === PAYMENTS_PATH).every((entry) => entry.request.header === null && JSON.parse(entry.request.body).body.route === PAYMENTS_PATH), 'payments used delegated commands');

  // The pause was reached by the seller's own nonce read, after the job's session held its delivery intent.
  assert.equal(cut.prepared?.type, 'prepared', JSON.stringify(cut.prepared));
  assert.notEqual(reached, null, `the purchase ended before the guarded nonce read: ${JSON.stringify(completed)}`);
  assert.equal(reached.address, sellerAddress);
  assert.equal(atPause.jobs.length, 1, 'one stored job');
  const [{ jobId, session }] = atPause.jobs, intent = retainedIntent(session);
  const agreement = atPause.snapshot.creates.find((create) => create.logicalAddress === `dacs3:agreement:${jobId}`);
  assert.equal(agreement?.from, buyerIdentity.address, 'the Agreement of this job is the derived buyer\'s');
  assert.ok(atPause.snapshot.creates.some((create) => create.artifactKind === 'FinalityCommitmentRecord' && create.from === sellerAddress), 'the seller committed first');
  assert.ok(createsSince(before, atPause.snapshot).every((create) => create.from === buyerIdentity.address || create.from === sellerAddress));
  assert.equal(intent.deliveryAdapter.deliveryBinding.jobId, jobId);
  assert.equal(intent.deliveryAdapter.deliveryBinding.payloadHash, sha256Hex(intent.deliverySentReport.canonical), 'the binding names the retained report');
  assert.equal(atPause.snapshot.creates.filter((create) => create.logicalAddress === deliverableAddress(jobId)).length, 0);
  assert.equal(atPause.holder?.pid, seller.pid, 'the installed process holds the job');
  assert.ok(alive(seller.pid));

  // The fence was lost while the read was held, and the read was answered before its deadline.
  assert.equal(cut.dropped, 1);
  assert.equal(cut.delivered, true, 'hold outlived the nonce read');

  // The driver stopped at the first claim answer: the seller's fixed uncertain answer, with no delivery.
  assert.equal(completed?.type, 'complete', JSON.stringify(completed));
  assert.equal(completed.outcome.code, FIRST_CLAIM_STOP_CODE, JSON.stringify(completed.outcome));
  assert.deepEqual(completed.payments.map((entry) => [entry.route, answerOf(entry)]), [[PAYMENTS_PATH, UNCERTAIN_ANSWER]]);

  // The fenced holder wrote, broadcast and decided nothing more, and kept its intent with no result.
  assert.deepEqual(createsSince(atPause.snapshot, afterAnswer.snapshot), []);
  assert.deepEqual(afterAnswer.sellerBroadcasts, atPause.sellerBroadcasts);
  assert.deepEqual(reservations(afterAnswer.decisions), reservations(atPause.decisions));
  assert.deepEqual(afterAnswer.jobs.map((job) => [job.jobId, job.revision, retainedIntent(job.session)]), [[jobId, atPause.jobs[0].revision, intent]]);
  assert.equal(afterAnswer.jobs[0].session.deliveryReady, undefined);
  assert.equal(afterAnswer.jobs[0].session.deliveryAdapter.reconciliationId, undefined);
  assert.deepEqual(cut.approved.filter((approval) => approval.artifactKind === 'Deliverable'), [], 'no Deliverable write was asked');
  return { jobId, intent };
}

// The checks after the first answer and after each recheck: one payment, sent and granted once, and no delivery for the buyer.
async function assertOnePaymentNoDelivery(cut) {
  const counted = cut.counts();
  assert.equal(paymentsSince(cut.before, cut.world.node.snapshot()).length, 1);
  assert.deepEqual([counted.buyerSendTransactions, counted.nativePaymentApprovalAttempts, counted.nativePaymentApprovals], [1, 1, 1]);
  const state = await buyerState(cut);
  assert.ok(!DELIVERED_STAGES.includes(state.stage), `the purchase stays short of delivery: ${state.stage}`);
  assert.equal(state.delivery, null, 'no delivery reached the buyer');
}

test('a fresh payment command retains its authorization and hashes its new request ID', () => {
  const protocol = { sessionCommandCapability: { token: 'TEST-capability' }, sessionDelegation: { payload: { buyer: 'TEST-buyer' }, signature: 'TEST-signature' },
    sessionBegin: { scope: { jobId: 'TEST-job', expiresAt: 12345 } }, agreementBinding: { agreementHash: sha256Hex('TEST-agreement') } };
  const original = delegatedCommandBody(protocol, 'TEST-original', PAYMENTS_PATH, { jobId: 'TEST-job', payment: 'TEST-payment' });
  const before = structuredClone(original), ids = new Set([original.requestId]);
  for (let attempt = 0; attempt < RECHECKS; attempt++) {
    const command = freshPaymentCommand(protocol, original), { bodyHash, ...unhashed } = command;
    assert.ok(!ids.has(command.requestId));
    ids.add(command.requestId);
    assert.equal(bodyHash, sha256Hex(canonicalize(unhashed)));
    assert.deepEqual({ ...command, requestId: original.requestId, bodyHash: original.bodyHash }, original);
    assert.deepEqual(original, before, 'the retained command stays unchanged');
  }
});

test('Policy mode: a lost job fence after the protocol signature submits no native CREATE and retains no result', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const cut = await runFenceCut(t);
  await assertFencedFirstHolder(cut);
  await assertOnePaymentNoDelivery(cut);

  // The seller is still the same live process and still ready.
  assert.ok(alive(cut.world.seller.pid));
  const ready = await fetchAsHost({ authority: new URL(PUBLIC_ORIGIN).host })(`${cut.world.route.url}/ready`);
  assert.deepEqual([ready.status, await ready.json()], [200, { ready: true, causes: [] }]);
});

test('Policy mode: a same-process recheck after a lost job fence stays pending with no second effect', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const cut = await runFenceCut(t), { world, atPause, afterAnswer, prepared } = cut;
  const { jobId, intent } = await assertFencedFirstHolder(cut);

  const initialCommand = JSON.parse(completedPayment(cut).request.body);
  const initialNonce = derivedNonce(completedPayment(cut));
  const requestIds = new Set([initialCommand.requestId]), nonces = new Set([initialNonce]);
  for (const fresh of [false, true]) await t.test(fresh ? 'a fresh command for the same payment remains pending' : 'a retained command replays without another effect', async () => {
    for (let attempt = 1; attempt <= RECHECKS; attempt++) {
      const { result: resumed, approved } = await world.approving(() => world.buyer.call(fresh ? { type: 'reaskPayment', operationId: prepared.operationId }
        : { type: 'resume', operationId: prepared.operationId, token: prepared.token }));
      const payments = resumed.sellerAnswers.filter((entry) => entry.route === PAYMENTS_PATH);
      assert.equal(payments.length, 1, `recheck ${attempt} reached the seller once`);
      for (const payment of payments) {
        assert.equal(payment.verified, true, 'the seller signed the answer');
        const command = JSON.parse(payment.request.body), nonce = derivedNonce(payment);
        assert.deepEqual({ ...command, requestId: initialCommand.requestId, bodyHash: initialCommand.bodyHash }, initialCommand, 'only the command ID and its hash may change');
        const { bodyHash, ...unhashed } = command;
        assert.equal(bodyHash, sha256Hex(canonicalize(unhashed)), 'the command hash covers its request ID');
        if (fresh) {
          assert.ok(!requestIds.has(command.requestId), 'a fresh recheck uses a new command ID');
          assert.ok(!nonces.has(nonce), 'the seller derives a new request nonce');
          requestIds.add(command.requestId);
          nonces.add(nonce);
        } else {
          assert.equal(payment.request.body, completedPayment(cut).request.body, 'a retained retry sends the same bytes');
          assert.equal(nonce, initialNonce, 'a retained retry uses the same derived request');
        }
      }
      if (fresh) assert.deepEqual(payments.map(answerOf), payments.map(() => PENDING_ANSWER), `recheck ${attempt}`);
      else assert.deepEqual(payments.map(answerOf), payments.map(() => UNCERTAIN_ANSWER), `recheck ${attempt}`);
      assert.deepEqual(approved, [], `recheck ${attempt} asked for no approval`);
      const now = cut.read();
      assert.deepEqual(createsSince(atPause.snapshot, now.snapshot), [], `recheck ${attempt} added no CREATE`);
      assert.equal(now.snapshot.creates.filter((create) => create.logicalAddress === deliverableAddress(jobId)).length, 0);
      assert.deepEqual(now.sellerBroadcasts, atPause.sellerBroadcasts, `recheck ${attempt} added no seller broadcast`);
      assert.deepEqual(reservations(now.decisions), reservations(atPause.decisions), `recheck ${attempt} added no sign decision`);
      assert.deepEqual(now.holder, afterAnswer.holder, `recheck ${attempt} took no new lock row`);
      assert.deepEqual(now.jobs.map((job) => [job.jobId, job.revision, retainedIntent(job.session)]), [[jobId, atPause.jobs[0].revision, intent]]);
      await assertOnePaymentNoDelivery(cut);
    }
  });
});
