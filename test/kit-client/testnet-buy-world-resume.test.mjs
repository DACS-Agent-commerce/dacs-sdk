// Integration tests for `scripts/testnet-buy/steps.mjs` and `scripts/testnet-buy/resume.mjs`
// over the shipped `completed-purchase-world.mjs` harness (hooked locally without editing the shared file).
// Covers slow sellers at proposal, commitment and payment report, stop/restart at every stage with
// exact counts for Agreement signatures, Agreement writes, payment signatures, payment broadcasts and
// payment reports, and two concurrent starts on the same state directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { createRunRecord, resumePurchase, runPurchase, TOKEN_WINDOW_MS } from '../../scripts/testnet-buy/steps.mjs';
import { acquireRunLock } from '../../scripts/testnet-buy/resume.mjs';

// Local load hooks matching the measuring programs: pause delegated seller commands and expose passive service/ops.
registerHooks({
  load(url, ctx, next) {
    const out = next(url, ctx);
    if (url.endsWith('/dacs-seller/src/dacs/seller-http.mjs')) {
      out.source = String(out.source).replace(
        'if (commandRoute) return await delegated.serve',
        'if (commandRoute) await globalThis.__testnetBuyPause?.(body.body.route, res); if (commandRoute) return await delegated.serve',
      );
    }
    if (url.endsWith('/completed-purchase-world.mjs')) {
      out.source = String(out.source).replace(
        'return { inputs, db, protocol, operation:',
        'return { inputs, db, protocol, service, ops, passive: api.createPurchaseService({ ...common, passiveOnly: true, protocol: protocol("demDeliveryContext", true), verifier, accounts, challenges, config: { demAmountEncoding: "os-string", publicOrigin: origin }, purposes: { APPROVE_PURCHASE: purpose } }), operation:',
      );
    }
    return out;
  },
});

const { openWorld } = await import('../../packages/dacs-client/test/helpers/completed-purchase-world.mjs');

const realClock = () => ({
  now: () => performance.now(),
  setTimer: (fire, ms) => setTimeout(fire, ms),
  clearTimer: (timer) => clearTimeout(timer),
});

function makeSelection(w) {
  const { listingId, version, seller } = w.inputs.listing;
  const walletAddress = w.inputs.wallet.getPublicAccount().address;
  return {
    listingId,
    version,
    seller,
    accountId: w.inputs.accountId,
    walletAddress,
    protocol: OFFLINE_AGREEMENT_MODE,
    publicEndpoint: w.inputs.sellerOrigin,
    idempotencyKey: sha256Hex(canonicalize(['testnet-buy-world-resume/v1', w.inputs.accountId, walletAddress, listingId, version, seller])),
  };
}

function makeBuyerAdapter(w, tracker, { stopAfter } = {}) {
  const raw = w.inputs.purchaseService;
  const walletAddress = w.inputs.wallet.getPublicAccount().address;
  const wrapStep = (name, fn) => async (...args) => {
    const answer = await fn(...args);
    if (stopAfter === name) throw Object.assign(new Error(`stop_after_${name}`), { code: 'test_stop' });
    return answer;
  };
  const service = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'function') { service[name] = value; continue; }
    if (name === 'verifyDeal') {
      service.verifyDeal = wrapStep(name, ({ accountId, operationId, token }) => raw.verifyDeal({ accountId, operationId, token }));
    } else if (name === 'agreementPlan') {
      service.agreementPlan = wrapStep(name, async (...args) => {
        const answer = await raw.agreementPlan(...args);
        if (answer?.request?.agreementMessage) tracker.agreementMessageHash = sha256Hex(answer.request.agreementMessage);
        return answer;
      });
    } else if (name === 'reportWalletResult') {
      service.reportWalletResult = wrapStep(name, async (...args) => {
        tracker.paymentReports += 1;
        return raw.reportWalletResult(...args);
      });
    } else {
      service[name] = wrapStep(name, value);
    }
  }
  const wallet = {
    getPublicAccount: () => w.inputs.wallet.getPublicAccount(),
    async request(request, options) {
      if (request.method === 'sign') {
        const answer = await w.inputs.wallet.request(request);
        if (answer?.success === true && typeof answer.data?.signature === 'string' && !answer.data.signature.startsWith('0x')) {
          return { ...answer, data: { ...answer.data, signature: `0x${answer.data.signature}` } };
        }
        return answer;
      }
      if (request.method === 'sendTransaction') {
        tracker.paymentSigns += 1;
        const paidApproval = await w.inputs.authorizePaidSend(request, { feeCeilingOs: options?.feeCeilingOs });
        const answer = await w.inputs.wallet.request(request, { paidApproval });
        if (stopAfter === 'sendTransaction') throw Object.assign(new Error('stop_after_sendTransaction'), { code: 'test_stop' });
        return answer;
      }
      return w.inputs.wallet.request(request, options);
    },
  };
  return {
    service,
    wallet,
    accountId: w.inputs.accountId,
    walletAddress,
    soleRetainedPurchase() {
      const op = w.operation();
      if (!op) throw Object.assign(new Error('no retained purchase'), { code: 'retained_purchase_not_singular' });
      return { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id) };
    },
  };
}

function makeTracker() {
  return { agreementMessageHash: null, paymentSigns: 0, paymentReports: 0 };
}

function observeCounts(w, tracker) {
  const applied = [...w.node.applied.values()];
  const agreementWrites = applied.filter((tx) => tx.content.type !== 'native' && tx.content.data?.[1]?.metadata?.artifactKind === 'Agreement').length;
  const paymentBroadcasts = applied.filter((tx) => tx.content.type === 'native').length;
  const agreementSignatures = tracker.agreementMessageHash
    ? w.events.signatures.filter((hash) => hash === tracker.agreementMessageHash).length
    : 0;
  return {
    agreementSignatures,
    agreementWrites,
    paymentSignatures: tracker.paymentSigns,
    paymentBroadcasts,
    paymentReports: tracker.paymentReports,
  };
}

function assertSinglePurchaseEffects(counts, label) {
  assert.equal(counts.agreementSignatures, 1, `${label}: agreementSignatures`);
  assert.equal(counts.agreementWrites, 1, `${label}: agreementWrites`);
  assert.equal(counts.paymentSignatures, 1, `${label}: paymentSignatures`);
  assert.equal(counts.paymentBroadcasts, 1, `${label}: paymentBroadcasts`);
  assert.ok(counts.paymentReports <= 1, `${label}: paymentReports (${counts.paymentReports})`);
}

for (const routeKey of ['proposals', 'commitments', 'payments']) {
  test(`slow seller at ${routeKey} finishes with one Agreement signature, one Agreement write, one payment and at most one report`, async (t) => {
    const w = await openWorld(t, { after() {} });
    let held = false;
    let sellerDone = Promise.resolve();
    globalThis.__testnetBuyPause = async (route, res) => {
      if (route !== DACS_SELLER_HTTP_PATHS[routeKey] || held) return;
      held = true;
      sellerDone = new Promise((resolve) => res.once('finish', resolve));
      await wait(16_500);
      w.advanceTime(16_500);
    };
    t.after(() => { delete globalThis.__testnetBuyPause; });

    const tracker = makeTracker();
    const selection = makeSelection(w);
    const firstRecord = createRunRecord(new Date().toISOString());
    const firstBuyer = makeBuyerAdapter(w, tracker);
    await runPurchase({
      buyer: firstBuyer,
      passiveReadback: { service: w.passive },
      latch: createRunLatch(),
      record: firstRecord,
      selection,
      clock: realClock(),
    });
    assert.equal(held, true, `pause fired at ${routeKey}`);
    if (!firstRecord.success) {
      await sellerDone;
      await w.reopen();
      const op = w.operation();
      const resumeRecord = createRunRecord(new Date().toISOString());
      const clock = realClock();
      await resumePurchase({
        buyer: makeBuyerAdapter(w, tracker),
        passiveReadback: { service: w.passive },
        latch: createRunLatch(),
        record: resumeRecord,
        selection,
        clock,
        retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
        tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
      });
      assert.equal(resumeRecord.success, true, JSON.stringify(resumeRecord.steps));
    }
    assertSinglePurchaseEffects(observeCounts(w, tracker), `slow-${routeKey}`);
  });
}

const STOP_STAGES = [
  'prepare',
  'agreementBeginRequest',
  'agreementBeginAccept',
  'agreementIdentity',
  'agreementDelegation',
  'agreementIdentityAccept',
  'agreementContextAccept',
  'agreementPlan',
  'agreementSubmit',
  'approve',
  'sendTransaction',
  'reportWalletResult',
];

for (const stopAfter of STOP_STAGES) {
  test(`stop after ${stopAfter} and resume on the same state directory finishes with single Agreement and payment effects`, async (t) => {
    const w = await openWorld(t, { after() {} });
    const tracker = makeTracker();
    const selection = makeSelection(w);
    const firstRecord = createRunRecord(new Date().toISOString());
    await runPurchase({
      buyer: makeBuyerAdapter(w, tracker, { stopAfter }),
      passiveReadback: { service: w.passive },
      latch: createRunLatch(),
      record: firstRecord,
      selection,
      clock: realClock(),
    });
    assert.equal(firstRecord.success, false, `first run stopped after ${stopAfter}`);

    const paymentSignsBeforeResume = tracker.paymentSigns;
    const paymentReportsBeforeResume = tracker.paymentReports;
    await w.reopen();
    const op = w.operation();
    assert.ok(op, 'retained operation exists after stop');
    const resumeRecord = createRunRecord(new Date().toISOString());
    const clock = realClock();
    await resumePurchase({
      buyer: makeBuyerAdapter(w, tracker),
      passiveReadback: { service: w.passive },
      latch: createRunLatch(),
      record: resumeRecord,
      selection,
      clock,
      retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
      tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
    });
    const counts = observeCounts(w, tracker);
    if (stopAfter === 'approve') {
      // `approve()` moves to `payment_handoff`; without a signed transfer in the journal, resume stops unknown and pays nothing.
      assert.equal(resumeRecord.success, false, `approve stop stays safe: ${JSON.stringify(resumeRecord.steps)}`);
      assert.equal(resumeRecord.stop.reason, 'unknown-outcome');
      assert.equal(resumeRecord.stop.code, 'payment_recovery_uncertain');
      assert.equal(counts.agreementSignatures, 1);
      assert.equal(counts.agreementWrites, 1);
      assert.equal(counts.paymentSignatures, 0);
      assert.equal(counts.paymentBroadcasts, 0);
      return;
    }
    assert.equal(resumeRecord.success, true, `${stopAfter}: ${JSON.stringify(resumeRecord.steps)}`);
    assertSinglePurchaseEffects(counts, `resume-after-${stopAfter}`);
    if (stopAfter === 'sendTransaction' || stopAfter === 'reportWalletResult') {
      assert.equal(tracker.paymentSigns, paymentSignsBeforeResume, 'wallet not asked again after payment sent');
      assert.equal(tracker.paymentReports, paymentReportsBeforeResume, 'payment not reported twice after restart');
    }
  });
}

test('stop while settled and not delivered resumes delivery without touching the wallet', async (t) => {
  const w = await openWorld(t, { after() {} });
  w.holdDelivery(true);
  const tracker = makeTracker();
  const selection = makeSelection(w);
  const firstRecord = createRunRecord(new Date().toISOString());
  await runPurchase({
    buyer: makeBuyerAdapter(w, tracker, { stopAfter: 'reportWalletResult' }),
    passiveReadback: { service: w.passive },
    latch: createRunLatch(),
    record: firstRecord,
    selection,
    clock: realClock(),
  });
  assert.equal(firstRecord.success, false);
  const paymentSignsBefore = tracker.paymentSigns;
  const paymentReportsBefore = tracker.paymentReports;

  w.holdDelivery(false);
  await w.reopen();
  const op = w.operation();
  const resumeRecord = createRunRecord(new Date().toISOString());
  const clock = realClock();
  await resumePurchase({
    buyer: makeBuyerAdapter(w, tracker),
    passiveReadback: { service: w.passive },
    latch: createRunLatch(),
    record: resumeRecord,
    selection,
    clock,
    retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
    tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
  });
  assert.equal(resumeRecord.success, true, JSON.stringify(resumeRecord.steps));
  assertSinglePurchaseEffects(observeCounts(w, tracker), 'settled-not-delivered');
  assert.equal(tracker.paymentSigns, paymentSignsBefore);
  assert.equal(tracker.paymentReports, paymentReportsBefore);
});

test('two concurrent starts on the same state directory refuse the second with state_dir_busy', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-concurrent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await acquireRunLock(dir);
  t.after(() => first.release());
  await assert.rejects(() => acquireRunLock(dir), { code: 'state_dir_busy' });
});
