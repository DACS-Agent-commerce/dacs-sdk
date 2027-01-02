// Keep the purchase admission and negotiated-price fixture local to this file.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { registerHooks } from 'node:module';

// Select the negotiated entry route profile before loading the SDK.
await import('../../../test/wire/privateProfile.mjs');

// The talk fixture needs the schema of a two-sided buyer. Its in-memory vet also
// predates the policy check. Supply that method only on the fixture's data URL.
const fixture = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (!context.parentURL?.endsWith('/test/helpers/rfq-buyer.mjs') || specifier !== './purchase-integrity-database.mjs') return resolved;
    const database = JSON.stringify(resolved.url);
    const source = `export * from ${database}; import { openDatabase as open } from ${database};
      export const openDatabase = file => open(file, { twoSided: true });`;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.startsWith('data:text/javascript,')) return loaded;
    const stub = Buffer.from(loaded.source).toString();
    if (!stub.includes('joinTwoSidedVet') || stub.includes('requireApprovedPolicy')) return loaded;
    return { ...loaded, source: stub + '\nexport function requireApprovedPolicy() {}' };
  },
});
const { end, generatedAt, knownBuild, paymentLaneHeld, pins, sent, wallet, world } = await import('./helpers/rfq-payment-world.mjs');
fixture.deregister();

const { keystoreDir, keystoreWorld, buildCountingSigns } = await import('./helpers/keystore-world.mjs');
const { createPaidApprovedWalletFactory } = await import('../../../scripts/testnet-buy/approval.mjs');
const { createSellerCreatePass } = await import('../../dacs-seller/src/devnet-demo/create-pass.mjs');
const { fakeClock, FEE_CEILING_OS } = await import('../../dacs-seller/test/helpers/effect-boundary-fixture.mjs');
const { createEffectBoundary } = await import('../../dacs-seller/src/dacs/effect-boundary.mjs');
const { createEffectHistory } = await import('../../dacs-seller/src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../../dacs-seller/src/dacs/operation-suspension.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { talkedHold } = await import('../src/wallet/pass-context.mjs');
const { SIGN_WITHIN_MS } = await import('../src/dacs/rfq-pay.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../src/public-admission.mjs');

const test = process.argv[2] === '--exit-in-wait' ? () => {} : nodeTest;
const lane = nativeWalletLaneKey(pins, wallet);
const fixedPrice = '2500000000';
const fee = '2000000010';

// Both the purchase service and the scripted wallet read the steady clock. Give
// each read a tick so disk latency cannot consume the approval while saving it.
// The wallet's actual deadline timer and abort signal still run in real time.
function purchaseClock(t) {
  let time = 0;
  t.mock.method(performance, 'now', () => ++time);
}

function fixedBuyer(session, owner, now, promptExact, synchronousChecks = []) {
  return createPaidApprovedWalletFactory({ session, owner, binding: session.binding, now, ceilingOs: fee,
    approval: { stopped: () => false, promptExact, synchronousChecks } })();
}

// The fixture builds the wallet during open. Forward the view lazily so all three calls use
// that very session, its one owner and its original approval. Only the pass options are watched.
async function watchTalk(f, watch) {
  let w;
  const session = {
    walletFactory(options) {
      let view;
      const forward = name => (...args) => {
        view ??= w.nodeWallet.session.walletFactory(options);
        return view[name](...args);
      };
      return { preparePaidWrite: forward('preparePaidWrite'), authorizePaidWrite: forward('authorizePaidWrite'), request: forward('request') };
    },
    effectPass: options => watch(w, options, w.nodeWallet.session.effectPass),
    runInEffectPass: (...args) => w.nodeWallet.session.runInEffectPass(...args),
  };
  w = await f.open({ ports: { wallet: { session, now: f.now, stopped: () => f.s.stopped,
    owner: { acquireConnectionFence: () => w.nodeWallet.owner.acquireConnectionFence() },
    refreshAuthority: step => w.nodeWallet.refreshAuthority(step), approval: content => w.nodeWallet.approval(content) } } });
  return w;
}

function checkPasses(passes, talked) {
  assert.equal(passes.length, 1);
  assert.equal('hold' in passes[0], talked);
  if (talked) assert.equal(typeof passes[0].hold.wait, 'function');
}

test('The released fixed-price buyer goes from approval to broadcast in an ordinary pass', async t => {
  const w = await keystoreWorld(t, keystoreDir(t).file()), counts = await buildCountingSigns(t, w);
  const passes = [], trace = [];
  counts.atKey = () => trace.push('key');
  w.node.intercept = row => {
    if (row.body?.method === 'execute') trace.push('node ' + row.body.params[0].extra);
  };
  const session = { ...w.session, effectPass(options) {
    passes.push(options);
    trace.push('pass');
    return w.session.effectPass(options);
  } };
  const buyer = fixedBuyer(session, w.passOwner, w.clock.now, () => { trace.push('approve'); return true; },
    [({ phase }) => { trace.push(phase); }]);
  const answer = await buyer.request(w.request(), { agreedAmountOs: fixedPrice });
  assert.equal(answer.success, true, answer.error?.code);
  checkPasses(passes, false);
  assert.deepEqual(trace, ['approve', 'pass', 'sign', 'key', 'confirmTx', 'node confirmTx', 'broadcastTx', 'node broadcastTx']);
  assert.deepEqual([counts.inSign, w.node.confirms.length, w.node.broadcasts.length], [1, 1, 1]);
  assert.throws(() => checkPasses([{ ...passes[0], hold: null }], false), assert.AssertionError);
});

test('The seller CREATE boundary enters and leaves a real session pass without a hold', async t => {
  const keys = keystoreDir(t), w = await keystoreWorld(t, keys.file());
  await w.build();
  const stopped = () => false, clock = fakeClock(), dataDirectory = keys.dir;
  const effectBoundary = createEffectBoundary({ stopped, clock, binding: w.session.binding,
    currentLocal: () => w.passOwner.currentLocal(), assertLocalEffectAdmission() {}, feeCeilingOs: FEE_CEILING_OS,
    history: createEffectHistory({ dataDirectory }), suspensions: createOperationSuspensions({ dataDirectory, now: w.clock.now }) });
  const passes = [], trace = [];
  const session = { ...w.session, acquireConnectionFence: () => w.passOwner.acquireConnectionFence(),
    effectPass(options) { passes.push(options); trace.push('pass'); return w.session.effectPass(options); } };
  const { runCreate } = createSellerCreatePass({ session, effectBoundary, stopped, clock: w.clock, feeCeilingOs: FEE_CEILING_OS });
  await runCreate({ operationId: 'demo/artifact/TEST-hold', operationClass: 'job-create',
    currentAuthorization: () => true, lane: 'seller-wallet' }, () => { trace.push('work'); });
  checkPasses(passes, false);
  assert.deepEqual(trace, ['pass', 'work']);
  assert.throws(() => checkPasses([{ ...passes[0], hold: {} }], false), assert.AssertionError);
});

test('Only the negotiated payment waits, once before each transmission, within two minutes', async t => {
  purchaseClock(t);
  const f = await world(t), passes = [], trace = [];
  f.s.onAuthority = ({ phase }) => { trace.push(phase); };
  const w = await watchTalk(f, (opened, options, issue) => {
    passes.push(options);
    const { hold } = options;
    assert.ok(hold.until > f.now() + 60_000 && hold.until <= f.now() + 120_000);
    assert.throws(() => issue({ ...options, hold: talkedHold({ ...hold, until: f.now() + 121_000 }, SIGN_WITHIN_MS) }), { code: 'effect_pass_invalid' });
    return issue({ ...options, hold: talkedHold({ until: hold.until, wait(step) {
      trace.push('wait ' + step.phase);
      return hold.wait(step);
    } }, SIGN_WITHIN_MS) });
  });
  const answer = await w.step('pay', await w.approved());
  checkPasses(passes, true);
  assert.deepEqual(sent(f), [1, 1, 1]);
  assert.equal(answer.value.txHash, f.node.broadcasts[0].hash);
  assert.deepEqual(trace, ['sign', 'wait confirmTx', 'confirmTx', 'wait broadcastTx', 'broadcastTx']);
  const withoutHold = { ...passes[0] };
  delete withoutHold.hold;
  assert.throws(() => checkPasses([withoutHold], true), assert.AssertionError);
});

test('Only the hold of a talked price may last longer than 60 seconds, and only two minutes', async t => {
  purchaseClock(t);
  const f = await world(t), refused = { code: 'effect_pass_invalid' };
  let checked = false;
  const w = await watchTalk(f, (opened, options, issue) => {
    const { hold: { wait }, ...ordinary } = options, held = (ms, extra) => ({ ...options, hold: { until: f.now() + ms, wait, ...extra } });
    // An ordinary pass has the time it had before price talks, and no hold gives its reads more.
    issue({ ...ordinary, deadline: f.now() + AUTHORITY_READ_DEADLINE_MS });
    assert.throws(() => issue({ ...ordinary, deadline: f.now() + AUTHORITY_READ_DEADLINE_MS + 1_000 }), refused);
    assert.throws(() => issue({ ...options, deadline: f.now() + AUTHORITY_READ_DEADLINE_MS + 1_000 }), refused);
    issue(held(60_000));
    assert.throws(() => issue(held(61_000)), refused);
    // The number alone, any other number and a copy of the talked hold are no wish of a talked price.
    for (const passMs of [SIGN_WITHIN_MS, 60_000, 90_000, Infinity, undefined]) assert.throws(() => issue(held(30_000, { passMs })), refused, String(passMs));
    assert.throws(() => issue({ ...options, hold: { ...options.hold } }), refused);
    for (const passMs of [undefined, 60_000, 119_999, 120_001, '120000']) assert.throws(() => talkedHold({ until: f.now() + 30_000, wait }, passMs), TypeError);
    issue({ ...options, hold: talkedHold({ until: f.now() + 120_000, wait }, SIGN_WITHIN_MS) });
    checked = true;
    return issue(options);
  });
  await w.step('pay', await w.approved());
  assert.ok(checked);
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A pass ends with its own time: ordinary, held and talked', async t => {
  const plain = ms => (f, { wait }) => ({ until: f.now() + ms, wait }), talked = ms => (f, { wait }) => talkedHold({ until: f.now() + ms, wait }, SIGN_WITHIN_MS);
  // The transport looks at its own 30 second lease before each wait, so the long wait is the last one.
  const long = { confirmTx: 15_000, broadcastTx: 60_000 };
  for (const [name, holdOf, times, counts] of [
    ['held, in time', plain(60_000), { confirmTx: 15_000, broadcastTx: 15_000 }, [1, 1, 1]], ['held, after 60 seconds', plain(60_000), { confirmTx: 61_000 }, [1, 0, 0]],
    ['held, over 60 seconds in all steps', plain(60_000), long, [1, 1, 0]], ['talked, over 60 seconds in all steps', talked(120_000), long, [1, 1, 1]],
    ['talked, after two minutes', talked(120_000), { confirmTx: 121_000 }, [1, 0, 0]],
    ['talked, after its own earlier end', talked(30_000), { confirmTx: 31_000 }, [1, 0, 0]],
  ]) await t.test(name, async t => {
    purchaseClock(t);
    const f = await world(t);
    const w = await watchTalk(f, (opened, options, issue) => {
      const given = holdOf(f, { async wait(step) {
        f.s.ahead += times[step.phase] ?? 0;
        return options.hold.wait(step);
      } });
      // The payment's own limit is two minutes, so an earlier end is the pass's own.
      return issue({ ...options, hold: given });
    });
    await w.step('pay', await w.approved());
    assert.deepEqual(sent(f), counts);
  });
  await t.test('ordinary, after its deadline', async t => {
    purchaseClock(t);
    const f = await world(t);
    f.s.onAuthority = ({ phase }) => { if (phase === 'sign') f.s.ahead += AUTHORITY_READ_DEADLINE_MS + 1; };
    const w = await watchTalk(f, (opened, { ...ordinary }, issue) => { delete ordinary.hold; return issue(ordinary); });
    await w.step('pay', await w.approved());
    assert.deepEqual(sent(f), [0, 0, 0]);
  });
});

const { spawnSync } = await import('node:child_process');
const { fileURLToPath } = await import('node:url');
const { writeFileSync, rmSync } = await import('node:fs');
const { dirname } = await import('node:path');
const { NEVER_EXECUTED, failedPaymentHeld, CANCELLED_FAILED } = await import('../src/wallet/payment-proof-lane.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const cancel = (f, w) => w.service.cancel({ accountId: f.accountId, operationId: f.operationId });
const journalRow = w => w.source.journal.get(lane);
const atWait = [1, 1, 0];

async function rowsAtWait(w, hash) {
  const row = await journalRow(w), intent = await w.source.journal.get('devnet/native-transfer/' + hash);
  assert.equal(row.stage, 'broadcast-started');
  assert.equal(row.hash, hash);
  assert.equal(row.signedTransaction.hash, hash);
  assert.equal(row.nonce, w.coords().expectedNonce);
  assert.deepEqual(intent, row);
  assert.equal(w.saved().stage, 'issued');
  assert.equal(w.saved().signed.txHash, hash);
}

// An abort of the wait must be distinguishable from a host error.
async function interrupt(t, kind) {
  purchaseClock(t);
  const f = await world(t), waits = [], codes = [];
  let reached = false, aborted = false, proof;
  const w = await watchTalk(f, (opened, options, issue) => {
    const { hold } = options;
    return issue({ ...options, onRequestRefusal(error) {
      for (let e = error; e; e = e.cause) codes.push(e.code);
    }, hold: talkedHold({ until: hold.until, async wait(step) {
      waits.push(step.phase);
      if (step.phase !== 'broadcastTx') return hold.wait(step);
      const { hash } = f.node.confirms[0];
      await rowsAtWait(opened, hash);
      assert.deepEqual(sent(f), atWait);
      reached = true;
      if (kind === 'exit') {
        writeFileSync(3, JSON.stringify({ database: opened.db.location(), journal: opened.composed.path,
          keystore: opened.composed.options.keystorePath, operationId: f.operationId, accountId: f.accountId,
          proof, hash, counts: sent(f), waits, time: f.now() }));
        process.exit(73);
      }
      if (kind === 'throw') throw Object.assign(new Error('TEST wait failed'), { code: 'TEST_wait_failed' });
      step.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      return new Promise(() => {});
    } }, SIGN_WITHIN_MS) });
  });
  proof = await w.approved();
  const answer = await w.step('pay', proof);
  assert.deepEqual(waits, ['confirmTx', 'broadcastTx']);
  assert.ok(reached, 'both copies were already durable inside the wait');
  assert.equal(aborted, kind === 'timeout');
  t.after(() => assert.ok(codes.includes(kind === 'timeout' ? 'stop_check_timeout' : 'TEST_wait_failed'), JSON.stringify(codes)));
  const { hash } = f.node.confirms[0];
  assert.deepEqual(answer, { ok: true, value: { stage: 'checking', txHash: hash } });
  return { f, w, proof, hash, counts: () => sent(f) };
}

if (process.argv[2] === '--exit-in-wait') {
  const { mock } = await import('node:test');
  await interrupt({ mock, after() {} }, 'exit');
  assert.fail('the process should have ended in wait');
}

// Open the exact files left by the exited process. The normal world() constructor would
// prepare a fresh purchase. Reuse its fixtures for the existing order and the scripted node.
async function afterExit(t) {
  purchaseClock(t);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--exit-in-wait'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], timeout: 300_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 73, child.stderr.toString());
  const saved = JSON.parse(child.output[3]);
  const { database, journal, keystore, operationId, accountId, hash, proof } = saved;
  t.after(() => {
    for (const file of [database, journal, keystore]) rmSync(dirname(file), { recursive: true, force: true });
  });
  assert.deepEqual(saved.counts, atWait);
  assert.deepEqual(saved.waits, ['confirmTx', 'broadcastTx']);
  const { open, jobId } = await import('./helpers/rfq-buyer.mjs');
  const { consumer, unused, expected } = await import('./helpers/negotiation-payment.mjs');
  const { transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
  const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
  const { createDemosChainReader } = await import('../src/dacs/chain.mjs');
  const { buyerAdmission } = await import('../src/public-admission.mjs');
  const { buyerTalkOf, createProtocolPurchases, unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs?talk');
  const { createPurchaseService } = await import('../src/purchases.mjs?talk');
  const { db, ops, approval, state, buyerAccess } = open(database, operationId);
  t.after(() => db.close());
  const s = { ahead: 0 }, start = performance.now(), stopped = () => false;
  const now = () => saved.time + s.ahead + Math.floor(performance.now() - start);
  Object.defineProperty(state, 'time', { get: now });
  const read = () => ops.get(accountId, operationId);
  const composed = await keystoreWorld(t, keystore, { clock: { now }, stopped,
    purchases: { findByJobId: id => id === jobId ? read() : null } }, { path: journal });
  const signs = await buildCountingSigns(t, composed);
  const { session, passOwner: owner, node } = composed, source = session.transport;
  node.blockAt = saved.time;
  node.intercept = row => s.intercept?.(row, row.body?.params?.[0]);
  const f = { operationId, accountId, s, node, now };
  const chain = createDemosChainReader({ rpcUrl: expected.endpoint, network: pins.network, pinnedIdentity: expected.chainIdentity, fetchImpl: node.fetch });
  const store = { transaction, isUniqueViolation }, coordinates = createCoordinateStore({ db, now });
  const nodeWallet = { session, owner, now, stopped, refreshAuthority() {}, approval: async () => true };
  const protocol = createProtocolPurchases({ db, ops, store, coordinates, buyerAccess, chain, now, stopped, fetchImpl: unused,
    feeCeilingOs: fee, buyerMandateCapOs: '4400000000', receiptFeeCeilings: { payFeeCeilingOs: fee, anchorFeeCeilingOs: '5000000000' },
    admission: { binding: approval.read().binding },
    dacsProtocol: { nativeAgreementPayment: source, nativeSellerCommitment: consumer().sellerSr2Commitment, rfqPaymentScreen: () => true,
      twoSidedVet: { usePaymentClock() {}, vetStep: unused, refreshCredentials: async () => true, step: unused },
      buyerTalk: { accountId, buyer: 'did:demos:agent:' + wallet.slice(2), withJobLock: () => true, purchase: {},
        payment: { withJob: (_, run) => run(), wallet: nodeWallet, spend: unused, readRfqCommitment: unused } },
      walletAgreement: { sourceCapability: source, journal: composed.journal, rpcUrl: expected.endpoint, bridgeFor: unused } } });
  const purchaseChecks = { admission: () => ({ status: 'ok' }), requiredCredentials: () => 'current',
    walletFactsSync: () => ({ signed: 'present', claim: 'none' }), provenUnpaid: unpaidProofOf(protocol), proofStart: () => checkpoint(0),
    closeUnpaid: unused, closingText: unused, provePayment: unused, finalResultFrom: 1_000_000 };
  const service = createPurchaseService({ db, ops, store, coordinates, chain, protocol, now, purchaseChecks, stopped,
    config: { demAmountEncoding: 'os-string' }, paymentInclusionMarginMs: 1000, purposes: { APPROVE_PURCHASE: 'approve-purchase' },
    accounts: { listWallets: () => [{ address: wallet }] } }, () => false, false, buyerAdmission(buyerTalkOf(protocol)));
  const w = { source, read, service, nodeWallet, coords: () => coordinates.get(operationId),
    step: (action, proof) => service.talkStep({ operationId, token: ops.handoffTokenFor(operationId), jobId, action, proof }),
    saved: () => JSON.parse(db.prepare('SELECT payment FROM buyer_payments WHERE operation_id = ?').get(operationId).payment),
    events: type => ops.history(operationId).filter(e => e.type === type) };
  await rowsAtWait(w, hash);
  return { f, w, hash, proof, counts: () => [signs.inSign, node.confirms.length, node.broadcasts.length].map((n, i) => n + saved.counts[i]) };
}

// A different transfer on the same real session is the control for a held number.
// Use the identical request before and after the proof, with a fresh approval each time.
function nextTransfer(f, nonce) {
  return { method: 'sendTransaction', params: [buildNativeTransferPayload({ from: wallet, to: '0x' + '2'.repeat(64),
    amountOs: fixedPrice, nonce, timestamp: f.now(), encoding: 'os-string' })] };
}
async function tryTransfer(w, request, allowed) {
  const { session, owner, now } = w.nodeWallet;
  const buyer = fixedBuyer(session, owner, now, () => true);
  const answer = await buyer.request(structuredClone(request), { agreedAmountOs: fixedPrice });
  assert.equal(answer.success, allowed, answer.error?.code);
}

async function stillChecking(f, w, proof, hash, counts) {
  for (const action of ['pay', 'offer', 'recover', 'pay', 'offer', 'recover']) {
    assert.deepEqual(await w.step(action, proof), { ok: true, value: { stage: 'checking', txHash: hash } }, action);
    assert.deepEqual(counts(), atWait);
  }
  assert.equal(w.saved().stage, 'issued');
  assert.ok(BigInt(w.saved().holdOs) > 0n);
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), true);
  assert.equal((await journalRow(w)).hash, hash);
  assert.equal(w.events('payment_failure_checked').length, 0);
  assert.ok(f.node.nonce < w.coords().expectedNonce);
}

for (const kind of ['throw', 'timeout', 'exit']) {
  test('Broadcast wait interrupted by ' + kind + ' keeps both records until proof for this hash', async t => {
    const run = kind === 'exit' ? await afterExit(t) : await interrupt(t, kind);
    const { f, proof, hash, counts } = run;
    let { w } = run;
    await rowsAtWait(w, hash);
    await stillChecking(f, w, proof, hash, counts);
    if (kind !== 'exit') w = await w.restart();
    await stillChecking(f, w, proof, hash, counts);
    f.s.ahead = end - generatedAt + 60_000;
    await stillChecking(f, w, proof, hash, counts);
    assert.equal(w.read().status, 'broadcast_reported');
    await assert.rejects(cancel(f, w), { code: 'invalid_state' }, 'time alone');
    const { expectedNonce, nonceFence } = w.coords();
    // Withhold the node's searched height. Even a closed window and an unused number are insufficient.
    knownBuild(f);
    f.s.silent = true;
    f.node.head = 5000;
    await stillChecking(f, w, proof, hash, counts);
    assert.equal(w.read().status, 'broadcast_reported');
    await assert.rejects(cancel(f, w), { code: 'invalid_state' });
    f.node.head = 10000;
    await stillChecking(f, w, proof, hash, counts);
    const request = nextTransfer(f, expectedNonce);
    await tryTransfer(w, request, false);
    assert.deepEqual(counts(), atWait);
    const start = f.node.calls.length;
    f.s.silent = false;
    await w.step('recover');
    assert.equal(w.read().status, 'payment_uncertain');
    assert.equal(w.coords().reportedTxHash, hash);
    assert.equal((await cancel(f, w)).cancelled, true);
    const calls = f.node.calls.slice(start).map(row => row.body?.params?.[0]);
    for (const message of ['getTxByHash', 'getTransactionStatus']) {
      assert.ok(calls.some(call => call?.message === message && call.data.hash === hash), message);
    }
    const closed = await journalRow(w);
    assert.deepEqual([closed.stage, closed.hash, closed.failure.nonceFence], ['failed', hash, nonceFence]);
    assert.ok(closed.closing.block.number > closed.signedTransaction.content.reference_block);
    assert.equal(f.node.applied.has(hash), false);
    assert.equal(f.node.nonce, nonceFence);
    assert.deepEqual(w.events('payment_failure_checked').map(e => e.data), [{ txHash: hash, nonceFence }]);
    assert.equal(w.events('cancelled')[0].data.reason, NEVER_EXECUTED);
    assert.deepEqual((await w.step('recover')).value, { stage: 'cancelled', txHash: hash });
    assert.equal(w.saved().holdOs, '0');
    assert.equal(w.saved().chargeOs, '0');
    assert.equal(paymentLaneHeld(w.source, wallet, expectedNonce), false);
    assert.deepEqual(counts(), atWait);
    await tryTransfer(w, request, true);
    assert.deepEqual(counts(), [2, 2, 1]);
    assert.equal(f.node.broadcasts[0].content.nonce, expectedNonce);
    assert.notEqual(f.node.broadcasts[0].hash, hash);
  });
}

const { contentHash } = await import('@kynesyslabs/dacs');
const { nodeTransactionAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');

// A second handoff at a busy number cannot be made by a normal approval. At the store
// boundary, replay the talked handoff and a distinct ordinary handoff in either order.
// Use the real store queries and the same durable wallet journal throughout.
function orders(t, file, f, w) {
  const db = openDatabase(file), store = { transaction, isUniqueViolation };
  t.after(() => db.close());
  const ops = createPurchaseOperations({ db, store, now: f.now, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 600_000 });
  const coordinates = createCoordinateStore({ db, now: f.now });
  bindPaymentLane({}, w.source, db);
  const { expectedNonce, nonceFence } = w.coords();
  function add(talked) {
    const { terms, expiresAt } = w.read(), { accountId } = f;
    const key = talked ? 'talked' : 'ordinary';
    const target = '0x' + '3'.repeat(64), amountOs = '1000000000';
    if (!talked) {
      terms.protocol = { substrate: 'source-pinned-native', partyCheck: 'two-sided' };
      terms.price = { amountOs };
      terms.seller.payee = target;
    }
    const { operation: { id } } = ops.createIdempotent({ accountId, kind: 'purchase', status: 'approved', terms,
      termsHash: contentHash(terms), expiresAt, request: { key }, idempotencyKey: key });
    const details = talked ? w.coords() : { kind: 'dem-transfer', network: pins.network, from: wallet, target, amountOs, nonceFence, expectedNonce,
      payload: buildNativeTransferPayload({ from: wallet, to: target, amountOs, nonce: expectedNonce, timestamp: f.now(), encoding: 'os-string' }) };
    const { payloadHash } = coordinates.save({ ...details, operationId: id });
    const txHash = talked ? details.reportedTxHash : contentHash(details.payload);
    ops.transition(id, 'approved', 'payment_handoff', { data: { expectedNonce, nonceFence, payloadHash, proofStart: checkpoint(0) } });
    assert.equal(coordinates.reportHash(id, txHash), true);
    ops.transition(id, 'payment_handoff', 'payment_uncertain', { data: { txHash } });
    return { id, txHash };
  }
  // The persisted proof includes the checked hash, the number and the immediately following cancellation.
  function observe({ id, txHash }, observedHash) {
    assert.equal(coordinates.recordObservation(id, { txHash, txNonce: expectedNonce, txStatus: 'failed',
      observation: { txHash: observedHash, status: 'failed' } }, false), true);
  }
  function close({ id, txHash }, observedHash) {
    transaction(db, () => {
      observe({ id, txHash }, observedHash);
      ops.record(id, 'payment_failure_checked', { txHash, nonceFence });
      ops.transition(id, 'payment_uncertain', 'cancelled', { data: { reason: CANCELLED_FAILED, txHash, nonceFence } });
    });
  }
  return { db, add, close, observe };
}

for (const order of ['ordinary first', 'talked first', 'talked alone']) {
  test('A failed talked hash exempts only that order at the wallet number, ' + order, async t => {
    purchaseClock(t);
    const f = await world(t);
    let w = await f.open();
    knownBuild(f, {
      getTransactionStatus: ({ hash }) => f.node.applied.has(hash) && { state: 'failed', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 },
      getTxByHash: ({ hash }) => f.node.applied.has(hash) && { ...nodeTransactionAnswer(f.node.applied.get(hash), { blockNumber: 1 }), status: 'failed' },
    });
    f.node.mode = 'drop';
    const paid = await w.step('pay', await w.approved());
    assert.deepEqual(sent(f), [1, 1, 1], JSON.stringify(paid));
    const { hash } = f.node.broadcasts[0];
    await w.step('recover');
    assert.equal(w.read().status, 'payment_uncertain');
    const { expectedNonce, nonceFence, reportedTxHash } = w.coords();
    assert.equal(reportedTxHash, hash);
    const file = w.composed.path + '.orders';
    let store = orders(t, file, f, w);
    store.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(f.accountId, 'test', f.accountId, new Date(f.now()).toISOString());
    let ordinary;
    if (order === 'ordinary first') ordinary = store.add(false);
    const talked = store.add(true);
    if (order === 'talked first') ordinary = store.add(false);
    const readFailure = () => w.source.binding({ phase: 'readback', address: wallet, hash, failedNonceFence: nonceFence });
    const request = nextTransfer(f, f.node.nonce + 1);
    const retained = await journalRow(w);
    assert.equal(retained.hash, hash);
    assert.notEqual(retained.stage, 'failed');
    const blocked = async () => {
      assert.ok(failedPaymentHeld(w.source, wallet, expectedNonce, hash));
      assert.equal((await readFailure()).disposition, 'pending');
      await tryTransfer(w, request, false);
      assert.deepEqual(sent(f), [1, 1, 1]);
      assert.deepEqual(await journalRow(w), retained);
    };
    if (ordinary) {
      assert.notEqual(ordinary.txHash, hash);
      assert.equal(failedPaymentHeld(w.source, wallet, expectedNonce, ordinary.txHash), true);
      await blocked();
      w = await w.restart();
      store = orders(t, file, f, w);
      await blocked();
      // Withdraw a mismatched observation again. It cannot close this lane.
      store.close(ordinary, hash);
      await blocked();
      store.observe(ordinary, ordinary.txHash);
    }
    assert.equal(failedPaymentHeld(w.source, wallet, expectedNonce, 'd'.repeat(64)), true);
    assert.equal(failedPaymentHeld(w.source, wallet, expectedNonce, hash), false);
    const failure = await readFailure();
    assert.deepEqual([failure.disposition, failure.resolved, failure.hash], ['failed', true, hash]);
    assert.equal((await journalRow(w)).stage, 'failed');
    // Let the original purchase finish through its own service as well. A resolved
    // wallet row alone cannot retire the purchase's separate key guard.
    const result = await cancel(f, w);
    assert.equal(result.cancelled, true, result.message);
    assert.equal(w.events('payment_failure_checked')[0].data.txHash, hash);
    store.close(talked, hash);
    assert.equal(paymentLaneHeld(w.source, wallet, expectedNonce), false);
    f.node.mode = 'accept';
    await tryTransfer(w, request, true);
    assert.deepEqual(sent(f), [2, 2, 2]);
  });
}
