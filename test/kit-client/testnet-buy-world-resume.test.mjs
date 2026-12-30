// Integration tests for `scripts/testnet-buy/steps.mjs` and `scripts/testnet-buy/resume.mjs`
// over the shipped `completed-purchase-world.mjs` harness (hooked locally without editing the shared file).
// Covers slow sellers at proposal, commitment and payment report, stop/restart at every stage with
// exact counts for Agreement signatures, Agreement writes, payment signatures, payment broadcasts and
// payment reports, and two concurrent starts on the same state directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { createRunLatch, openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { composeTestnetBuyer, openBuyerState, paidRecovery } from '../../scripts/testnet-buy/buyer.mjs';
import { createTerminalApproval } from '../../scripts/testnet-buy/approval.mjs';
import { COMMIT_WAIT_DEADLINE_MS, createRunRecord, resumePurchase, runPurchase, TOKEN_WINDOW_MS } from '../../scripts/testnet-buy/steps.mjs';
import { acquireRunLock } from '../../scripts/testnet-buy/resume.mjs';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { scriptedNode, T0 } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';

// Local load hooks matching the measuring programs: pause delegated seller commands and expose passive service/ops.
// The source with `from` replaced once. Another loader can answer it as bytes; a text that is gone fails here.
function hooked(source, from, to) {
  const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
  assert.equal(text.split(from).length, 2, `the hooked text stands once: ${from.slice(0, 60)}`);
  return text.replace(from, () => to);
}
registerHooks({
  load(url, ctx, next) {
    const out = next(url, ctx);
    if (url.endsWith('/dacs-seller/src/dacs/seller-http.mjs')) {
      out.source = hooked(out.source,
        'if (commandRoute) return await asOneRequest(() => delegated.serve(res, rawBody, body, { explicitResumeScope, replayOnly }));',
        'if (commandRoute) { await globalThis.__testnetBuyPause?.(body.body.route, res); if (res.writableEnded) return; return await asOneRequest(() => delegated.serve(res, rawBody, body, { explicitResumeScope, replayOnly })); }',
      );
    }
    if (url.endsWith('/completed-purchase-world.mjs')) {
      out.source = hooked(hooked(out.source, 'const stopped = () => false;', 'const stopped = () => globalThis.__testnetBuyStopped?.() === true;'),
          'return { inputs, db, protocol, operation:',
          'return { inputs, db, protocol, service, ops, coordinates, source, passive: api.createPurchaseService({ ...common, passiveOnly: true, protocol: protocol("demDeliveryContext", true), verifier, accounts, challenges, config: { demAmountEncoding: "os-string", publicOrigin: origin }, purposes: { APPROVE_PURCHASE: purpose } }), operation:',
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
    // The script's own recovery over the real client, as composeTestnetBuyer adds it for a retained purchase.
    cancelUnissuedPayment: () => paidRecovery({ service, protocol: w.inputs.protocolPurchases, accountId: w.inputs.accountId, operationId: w.operation().id,
      db: w.db, ops: w.ops, coordinates: w.coordinates, sourceCapability: w.source }).cancelUnissuedPayment(),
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
    let releasePause = () => {};
    let finishSellerDone = () => {};
    const pauseAbort = new AbortController();
    globalThis.__testnetBuyPause = async (route, res) => {
      if (route !== DACS_SELLER_HTTP_PATHS[routeKey] || held) return;
      held = true;
      sellerDone = new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        releasePause = () => { pauseAbort.abort(); done(); };
        finishSellerDone = () => {
          if (res.writableEnded || res.destroyed || res.closed) done();
          else {
            res.once('finish', done);
            res.once('close', done);
            res.once('error', done);
          }
        };
      });
      try {
        await wait(16_500, undefined, { signal: pauseAbort.signal });
        w.advanceTime(16_500);
      } catch (error) {
        if (error?.name !== 'AbortError') throw error;
      } finally {
        finishSellerDone();
      }
    };
    t.after(() => {
      releasePause();
      delete globalThis.__testnetBuyPause;
    });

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
    await sellerDone;
    if (!firstRecord.success) {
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
      // `approve()` moves to `payment_handoff`. The wallet was never asked, so the real client proves that nothing was signed and cancels.
      assert.equal(resumeRecord.success, false, `approve stop stays safe: ${JSON.stringify(resumeRecord.steps)}`);
      assert.deepEqual(resumeRecord.stop, { reason: 'refused', code: 'purchase_cancelled' });
      assert.equal(w.operation().status, 'cancelled');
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
  w.advanceTime(5_000);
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

test('host stop inside protocolRecheck at agreement_pending saves writes_stopped and the second start resumes to delivery', async (t) => {
  const w = await openWorld(t, { after() {} });
  let delayedCommit = false;
  const firstLatch = createRunLatch();
  globalThis.__testnetBuyStopped = firstLatch.stopped;
  t.after(() => { delete globalThis.__testnetBuyPause; delete globalThis.__testnetBuyStopped; });
  globalThis.__testnetBuyPause = async (route, res) => {
    if (route === DACS_SELLER_HTTP_PATHS.commitments && !delayedCommit) {
      delayedCommit = true;
      res.writeHead(503);
      res.end();
    }
  };
  const tracker = makeTracker();
  const selection = makeSelection(w);
  const firstRecord = createRunRecord(new Date().toISOString());
  const firstBuyer = makeBuyerAdapter(w, tracker);
  const origRecheck = firstBuyer.service.protocolRecheck;
  firstBuyer.service.protocolRecheck = async (args) => {
    firstLatch.stop('operator-interrupt');
    return origRecheck(args);
  };
  await runPurchase({
    buyer: firstBuyer,
    passiveReadback: { service: w.passive },
    latch: firstLatch,
    record: firstRecord,
    selection,
    clock: realClock(),
  });
  if (w.operation()?.status === 'agreement_pending' && !w.operation()?.state?.protocol?.sellerSuspension) {
    const pendingOp = w.operation();
    await firstBuyer.service.protocolRecheck({ operationId: pendingOp.id, token: w.inputs.handoffTokenFor(pendingOp.id) }).catch(() => {});
  }
  assert.equal(firstRecord.success, false);
  const suspendedOp = w.operation();
  assert.equal(suspendedOp.status, 'agreement_pending');
  assert.equal(suspendedOp.state.protocol.sellerSuspension?.cause, 'writes_stopped');
  const suspensionId = suspendedOp.state.protocol.sellerSuspension.id;

  await w.reopen();
  const secondLatch = createRunLatch();
  globalThis.__testnetBuyStopped = secondLatch.stopped;
  const op = w.operation();
  const resumeBuyer = makeBuyerAdapter(w, tracker);
  const seenResumeIds = [];
  const rawRecheck = resumeBuyer.service.protocolRecheck;
  resumeBuyer.service.protocolRecheck = async (args) => {
    seenResumeIds.push(args.resumeSuspensionId);
    return rawRecheck(args);
  };
  const resumeRecord = createRunRecord(new Date().toISOString());
  const clock = realClock();
  await resumePurchase({
    buyer: resumeBuyer,
    passiveReadback: { service: w.passive },
    latch: secondLatch,
    record: resumeRecord,
    selection,
    clock,
    retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
    tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
  });
  assert.equal(resumeRecord.success, true, JSON.stringify(resumeRecord.steps));
  assert.equal(seenResumeIds[0], suspensionId);
  assert.equal(seenResumeIds.slice(1).every((id) => id === undefined), true);
  assertSinglePurchaseEffects(observeCounts(w, tracker), 'host-stop-agreement-pending');
});

test('host stop inside verifyDeal at settled_verified saves writes_stopped and the second start resumes to delivery without paying again', async (t) => {
  const w = await openWorld(t, { after() {} });
  w.holdDelivery(true);
  const firstLatch = createRunLatch();
  globalThis.__testnetBuyStopped = firstLatch.stopped;
  t.after(() => { delete globalThis.__testnetBuyStopped; });
  const tracker = makeTracker();
  const selection = makeSelection(w);
  const firstBuyer = makeBuyerAdapter(w, tracker);
  const origVerify = firstBuyer.service.verifyDeal;
  let stoppedOnce = false;
  firstBuyer.service.verifyDeal = async (args) => {
    if (!stoppedOnce) {
      stoppedOnce = true;
      firstLatch.stop('operator-interrupt');
    }
    return origVerify(args);
  };
  const firstRecord = createRunRecord(new Date().toISOString());
  await runPurchase({
    buyer: firstBuyer,
    passiveReadback: { service: w.passive },
    latch: firstLatch,
    record: firstRecord,
    selection,
    clock: realClock(),
  });
  assert.equal(firstRecord.success, false);
  const paymentSignsBefore = tracker.paymentSigns;
  const suspendedOp = w.operation();
  assert.equal(suspendedOp.status, 'settled_verified');
  assert.equal(suspendedOp.state.protocol.sellerSuspension?.cause, 'writes_stopped');
  const suspensionId = suspendedOp.state.protocol.sellerSuspension.id;

  w.holdDelivery(false);
  // The first run's report got no answer. It is sent again five seconds after that send, on the buyer's clock.
  w.advanceTime(5_000);
  await w.reopen();
  const secondLatch = createRunLatch();
  globalThis.__testnetBuyStopped = secondLatch.stopped;
  const op = w.operation();
  const resumeBuyer = makeBuyerAdapter(w, tracker);
  const seenResumeIds = [];
  const rawRecheck = resumeBuyer.service.protocolRecheck;
  resumeBuyer.service.protocolRecheck = async (args) => {
    seenResumeIds.push(args.resumeSuspensionId);
    return rawRecheck(args);
  };
  const resumeRecord = createRunRecord(new Date().toISOString());
  const clock = realClock();
  await resumePurchase({
    buyer: resumeBuyer,
    passiveReadback: { service: w.passive },
    latch: secondLatch,
    record: resumeRecord,
    selection,
    clock,
    retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
    tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
  });
  assert.equal(resumeRecord.success, true, JSON.stringify(resumeRecord.steps));
  assert.deepEqual(seenResumeIds, [suspensionId]);
  assert.equal(tracker.paymentSigns, paymentSignsBefore);
  assertSinglePurchaseEffects(observeCounts(w, tracker), 'host-stop-settled-verified');
});

test('wait time limit during protocolRecheck stops with agreement_commit_pending and the second start finishes delivery', async (t) => {
  const w = await openWorld(t, { after() {} });
  let allowCommit = false;
  const firstLatch = createRunLatch();
  globalThis.__testnetBuyStopped = firstLatch.stopped;
  t.after(() => { delete globalThis.__testnetBuyPause; delete globalThis.__testnetBuyStopped; });
  globalThis.__testnetBuyPause = async (route, res) => {
    if (route === DACS_SELLER_HTTP_PATHS.commitments && !allowCommit) {
      res.writeHead(503);
      res.end();
    }
  };
  const tracker = makeTracker();
  const selection = makeSelection(w);
  let now = 0;
  const limitClock = {
    now: () => now,
    setTimer: (fire, ms) => setTimeout(fire, ms),
    clearTimer: (timer) => clearTimeout(timer),
  };
  const firstBuyer = makeBuyerAdapter(w, tracker);
  const origRecheck = firstBuyer.service.protocolRecheck;
  firstBuyer.service.protocolRecheck = async (args) => {
    now += COMMIT_WAIT_DEADLINE_MS;
    return origRecheck(args);
  };
  const firstRecord = createRunRecord(new Date().toISOString());
  await runPurchase({
    buyer: firstBuyer,
    passiveReadback: { service: w.passive },
    latch: firstLatch,
    record: firstRecord,
    selection,
    clock: limitClock,
  });
  assert.equal(firstRecord.success, false);
  assert.equal(firstRecord.stop.code, 'agreement_commit_pending');

  allowCommit = true;
  await w.reopen();
  const secondLatch = createRunLatch();
  globalThis.__testnetBuyStopped = secondLatch.stopped;
  const op = w.operation();
  const resumeRecord = createRunRecord(new Date().toISOString());
  const clock = realClock();
  await resumePurchase({
    buyer: makeBuyerAdapter(w, tracker),
    passiveReadback: { service: w.passive },
    latch: secondLatch,
    record: resumeRecord,
    selection,
    clock,
    retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
    tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
  });
  assert.equal(resumeRecord.success, true, JSON.stringify(resumeRecord.steps));
  assertSinglePurchaseEffects(observeCounts(w, tracker), 'wait-limit-resume');
});

test('real composeTestnetBuyer creates the purchase store on an empty directory and opens a tableless directory on resume', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dacs-real-compose-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const policy = validatePurchasePolicy({ use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 });
  const enroll = join(root, 'enrollment.json');
  await writeFile(enroll, JSON.stringify({ entries: [] }), { mode: 0o600 });
  const buyerAddress = await addressOfFixture(t);
  const keystorePath = keystoreDir(t).file();
  const input = new PassThrough();
  const approval = createTerminalApproval({ input, output: { write: () => true }, latch: createRunLatch() });
  const clock = { now: () => 10_000, setTimer: () => 0, clearTimer: () => {} };
  const selection = { listingId: 'TEST-listing', version: 3, seller: 'did:demos:agent:' + '02'.repeat(32) };

  const freshDir = join(root, 'fresh');
  await mkdir(freshDir, { mode: 0o700 });
  await openPurchasePolicy({ stateDir: freshDir, mode: 'buy', policy });
  const first = await composeTestnetBuyer({ stateDir: freshDir, mode: 'buy', rpcUrl: 'https://rpc.example.invalid/',
    transportAuthority: 'vector-authority', keystorePath, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, paymentInclusionMarginMs: 180_000,
    latch: createRunLatch(), approval, clock, now: () => T0, fetchImpl: scriptedNode().fetch,
    directoryOrigin: 'https://directory.example.com', purchasePolicy: policy, sellerEnrollmentFile: enroll, selection });
  await first.close();
  const freshDb = new DatabaseSync(join(freshDir, 'purchases.sqlite'), { readOnly: true });
  const tables = freshDb.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name);
  freshDb.close();
  assert.ok(tables.includes('operations'));
  assert.ok(tables.includes('accounts'));

  const tablelessDir = join(root, 'tableless');
  await mkdir(tablelessDir, { mode: 0o700 });
  await openPurchasePolicy({ stateDir: tablelessDir, mode: 'buy', policy });
  await writeFile(join(tablelessDir, 'handoff-secret'), 'ab'.repeat(32), { mode: 0o600 });
  new DatabaseSync(join(tablelessDir, 'purchases.sqlite')).close();
  const state = await openBuyerState({ stateDir: tablelessDir, mode: 'resume', validatedPolicy: policy, now: () => T0 });
  assert.equal(state.emptyPurchase, true);
  state.close();
  const resumed = await composeTestnetBuyer({ stateDir: tablelessDir, mode: 'resume', rpcUrl: 'https://rpc.example.invalid/',
    transportAuthority: 'vector-authority', keystorePath, passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, paymentInclusionMarginMs: 180_000,
    latch: createRunLatch(), approval, clock, now: () => T0, fetchImpl: scriptedNode().fetch,
    directoryOrigin: 'https://directory.example.com', purchasePolicy: policy, sellerEnrollmentFile: enroll, selection });
  await resumed.close();
});

for (const targetStatus of ['awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
  test(`host stop at ${targetStatus} with the real purchase service resumes to delivery with one approval, one payment and one report`, async (t) => {
    const w = await openWorld(t, { after() {} });
    if (targetStatus === 'settled_verified' || targetStatus === 'broadcast_reported') w.holdDelivery(true);
    const firstLatch = createRunLatch();
    const shouldStop = () => firstLatch.stopped() || (targetStatus === 'approved' && w.operation()?.status === 'approved')
      || (targetStatus === 'broadcast_reported' && w.operation()?.status === 'broadcast_reported');
    globalThis.__testnetBuyStopped = shouldStop;
    t.after(() => { delete globalThis.__testnetBuyStopped; });
    const tracker = makeTracker();
    const selection = makeSelection(w);
    let approvals = 0;
    const firstBuyer = makeBuyerAdapter(w, tracker);
    const rawApprove = firstBuyer.service.approve;
    firstBuyer.service.approve = async (...args) => { approvals += 1; return rawApprove(...args); };
    if (targetStatus === 'awaiting_approval') {
      const rawIssue = firstBuyer.service.issueApprovalChallenge;
      firstBuyer.service.issueApprovalChallenge = async (...args) => {
        firstLatch.stop('operator-interrupt');
        return rawIssue(...args);
      };
    } else if (targetStatus === 'payment_uncertain') {
      const rawReport = firstBuyer.service.reportWalletResult;
      firstBuyer.service.reportWalletResult = async ({ operationId, token }) => {
        await rawReport({ operationId, token, walletError: 'interrupted', walletErrorCode: 'interrupted' });
        firstLatch.stop('operator-interrupt');
        return firstBuyer.service.protocolRecheck({ operationId, token });
      };
    } else if (targetStatus === 'payment_handoff') {
      firstBuyer.service.reportWalletResult = async ({ operationId, token }) => {
        firstLatch.stop('operator-interrupt');
        return firstBuyer.service.protocolRecheck({ operationId, token });
      };
    } else if (targetStatus === 'broadcast_reported') {
      const rawVerify = firstBuyer.service.verifyDeal;
      firstBuyer.service.verifyDeal = async (args) => {
        firstLatch.stop('operator-interrupt');
        return rawVerify(args);
      };
    } else if (targetStatus === 'settled_verified') {
      const rawVerify = firstBuyer.service.verifyDeal;
      firstBuyer.service.verifyDeal = async (args) => {
        firstLatch.stop('operator-interrupt');
        return rawVerify(args);
      };
    }
    const firstRecord = createRunRecord(new Date().toISOString());
    await runPurchase({
      buyer: firstBuyer,
      passiveReadback: { service: w.passive },
      latch: firstLatch,
      record: firstRecord,
      selection,
      clock: realClock(),
    });
    assert.equal(firstRecord.success, false, `first run stopped at ${targetStatus}`);
    const suspendedOp = w.operation();
    assert.equal(suspendedOp.state.protocol.sellerSuspension?.cause, 'writes_stopped', `${targetStatus} saved writes_stopped`);
    if (targetStatus === 'awaiting_approval' || targetStatus === 'approved' || targetStatus === 'payment_handoff' || targetStatus === 'settled_verified') {
      assert.equal(suspendedOp.status, targetStatus);
    }

    w.holdDelivery(false);
    // A payment report without an answer is sent again five seconds after that send, on the buyer's clock.
    if (targetStatus === 'broadcast_reported' || targetStatus === 'settled_verified') w.advanceTime(5_000);
    await w.reopen();
    const secondLatch = createRunLatch();
    globalThis.__testnetBuyStopped = secondLatch.stopped;
    const op = w.operation();
    const resumeBuyer = makeBuyerAdapter(w, tracker);
    const resumeApprove = resumeBuyer.service.approve;
    resumeBuyer.service.approve = async (...args) => { approvals += 1; return resumeApprove(...args); };
    const resumeRecord = createRunRecord(new Date().toISOString());
    const clock = realClock();
    await resumePurchase({
      buyer: resumeBuyer,
      passiveReadback: { service: w.passive },
      latch: secondLatch,
      record: resumeRecord,
      selection,
      clock,
      retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op },
      tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS,
    });
    assert.equal(resumeRecord.success, true, `${targetStatus}: ${JSON.stringify(resumeRecord.steps)}`);
    assert.equal(approvals, 1, `${targetStatus}: one approval`);
    assertSinglePurchaseEffects(observeCounts(w, tracker), `host-stop-${targetStatus}`);
  });
}

test('a non-host suspension saved on the real purchase service is never lifted', async (t) => {
  const w = await openWorld(t, { after() {} });
  w.holdDelivery(true);
  const firstLatch = createRunLatch();
  globalThis.__testnetBuyStopped = firstLatch.stopped;
  t.after(() => { delete globalThis.__testnetBuyStopped; });
  const tracker = makeTracker();
  const selection = makeSelection(w);
  const firstBuyer = makeBuyerAdapter(w, tracker);
  const rawVerify = firstBuyer.service.verifyDeal;
  firstBuyer.service.verifyDeal = async (args) => {
    firstLatch.stop('operator-interrupt');
    return rawVerify(args);
  };
  await runPurchase({ buyer: firstBuyer, passiveReadback: { service: w.passive }, latch: firstLatch, record: createRunRecord(new Date().toISOString()), selection, clock: realClock() });
  const stoppedOp = w.operation();
  const nextState = structuredClone(stoppedOp.state);
  nextState.protocol.sellerSuspension = { id: stoppedOp.state.protocol.sellerSuspension.id, cause: 'seller_stopped' };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(nextState), stoppedOp.id);
  w.holdDelivery(false);
  await w.reopen();
  const secondLatch = createRunLatch();
  globalThis.__testnetBuyStopped = secondLatch.stopped;
  const op = w.operation();
  const resumeBuyer = makeBuyerAdapter(w, tracker);
  let rechecks = 0;
  const rawRecheck = resumeBuyer.service.protocolRecheck;
  resumeBuyer.service.protocolRecheck = async (args) => { rechecks += 1; return rawRecheck(args); };
  const resumeRecord = createRunRecord(new Date().toISOString());
  const clock = realClock();
  await resumePurchase({ buyer: resumeBuyer, passiveReadback: { service: w.passive }, latch: secondLatch, record: resumeRecord, selection, clock,
    retained: { accountId: op.accountId, operationId: op.id, token: w.inputs.handoffTokenFor(op.id), operation: op }, tokenWindowEnd: clock.now() + TOKEN_WINDOW_MS });
  assert.equal(resumeRecord.success, false);
  assert.deepEqual(resumeRecord.stop, { reason: 'refused', code: 'purchase_suspended' });
  assert.equal(rechecks, 0);
  assert.equal(tracker.paymentSigns, 1);
});
