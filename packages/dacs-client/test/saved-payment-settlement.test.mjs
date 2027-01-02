await import('../../../test/wire/privateProfile.mjs');
// Which transaction hash may settle a purchase: own native payments require matching signed bytes in the wallet's intent row or
// dispatch history, competing hashes at the same nonce stay independent, contradicting entries for the same hash stay unknown,
// externally signed payments follow the base rule, and an unreadable/empty journal holds the payment open without clearing it.
const { walletPaymentContent } = await import('./helpers/signed-transfer.mjs');
const { BOUND_PIN_VERSION, NOW, signPayment } = await import('./helpers/native-payment-relay.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { installRetainedReadbackStandIns } = await import('./helpers/retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { retainedLaneWorld, IDENTITY, transferContent } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { createLocalPurchaseAccount, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');

const CHILD = fileURLToPath(new URL('./fixtures/saved-payment-child.mjs', import.meta.url));
const RELAY_CHILD = fileURLToPath(new URL('./fixtures/payment-relay-child.mjs', import.meta.url));
const OTHER_HASH = '8'.repeat(64);
// The source refuses to read a payment whose saved rows contradict it. The order then stays open with this outcome.
const UNREAD = 'chain_unavailable';
const CONFIRMING = [['p1', 'signed'], ['p1', 'confirm-started']];
const verify = (w, p, txHash) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}) });
const laneOf = (w) => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const intentOf = (hash) => `devnet/native-transfer/${hash}`;
const usedByWallet = (w) => [...new Set(JSON.parse(w.table('wallet_nonce_consumptions')).map((row) => row.tx_hash))];

async function issued(t, name = 'TEST-payment') {
  const w = await timedLane(await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION }));
  return { w, p: await w.issue(name) };
}
function includes(w, p, request) {
  w.node.set(p, { hash: request.hash, mode: 'executed', content: request.tx.content });
  w.chainNonce = p.expectedNonce;
}
function killChild(script, args) {
  const child = spawnSync(process.execPath, [...process.execArgv, script, JSON.stringify(args)], {
    encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' },
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}
async function putIntent(w, request, { stage = 'broadcast-accepted', pinVersion = BOUND_PIN_VERSION, tx = request.tx } = {}) {
  const row = { stage, hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx, networkBinding: { ...await w.native.source.observeBinding(), pinVersion } };
  await w.durable.put(intentOf(tx.hash), row);
  await w.durable.put(laneOf(w), row);
  return row;
}
// Build a second valid signed transfer using a different wallet address, timestamp, or content change.
async function signedVariant(w, p, { address = w.wallet.address, sign = w.wallet.signHex, change = {} } = {}) {
  const base = w.coordinates.get(p.operationId).payload.content;
  const content = { ...transferContent({ ...w.coordinates.get(p.operationId), from: address }), timestamp: base.timestamp, ...change };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, tx: { hash, content, signature: { type: 'ed25519', data: sign(hash) }, status: '', blockNumber: null } };
}

for (const killAt of ['confirm-started', 'dispatch-started', 'intent']) {
  test(`own payment killed at ${killAt} settles from the journal after restart`, async (t) => {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    const script = killAt === 'intent' ? CHILD : RELAY_CHILD;
    killChild(script, { journalPath: w.journalPath, clock: killAt === 'intent' ? NOW : NOW - 60_000, request, killAt });
    await w.restart();
    const hasIntent = (await w.durable.get(intentOf(request.hash))) !== undefined;
    assert.equal(hasIntent, killAt === 'intent');
    includes(w, p, request);
    const { operation, verification } = await verify(w, p, request.hash);
    // The wallet saves its intent before it sends. Without that row the order is paid once, and its proof stays open for the delivery.
    assert.deepEqual([operation.status, verification.outcome, usedByWallet(w), w.sends()], ['settled_verified', hasIntent ? 'verified' : 'not-proven', [request.hash], 0]);
  });
}

test('two signed transfers at the same nonce only settle their own asked hash', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  const other = await w.parallelHandoff(p, 'TEST-other', '3000000000');
  const otherRequest = await signPayment(w, other);
  await w.recordPasses(otherRequest.tx, CONFIRMING);
  await putIntent(w, otherRequest);
  await w.recordPasses(request.tx, CONFIRMING);
  await putIntent(w, request);
  w.node.set(p, { hash: otherRequest.hash, mode: 'executed', content: otherRequest.tx.content });
  w.chainNonce = p.expectedNonce;
  const wrong = await verify(w, p, otherRequest.hash);
  assert.notEqual(wrong.operation.status, 'settled_verified');
  assert.equal(wrong.verification.outcome, 'mismatch_unproven');
  includes(w, p, request);
  const right = await verify(w, p, request.hash);
  assert.deepEqual([right.operation.status, right.verification.outcome], ['settled_verified', 'verified']);
});

test('contradicting records for the same hash stay unknown without clearing the pointer', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  await w.recordPasses(request.tx, CONFIRMING);
  const altered = { ...request.tx, status: 'tampered' };
  await putIntent(w, request, { tx: altered });
  includes(w, p, request);
  const { operation, verification } = await verify(w, p, request.hash);
  assert.deepEqual([operation.status, verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', UNREAD, request.hash, 0]);
});

test('a row whose wrapper hash disagrees with its signed transaction stays unknown', async (t) => {
  for (const [target, wrapperHash, txHash] of [
    ['intent-wrapper', OTHER_HASH, 'own'],
    ['intent-tx', 'own', OTHER_HASH],
    ['lane-wrapper', OTHER_HASH, 'own'],
    ['lane-tx', 'own', OTHER_HASH],
  ]) {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    const networkBinding = { ...await w.native.source.observeBinding(), pinVersion: BOUND_PIN_VERSION };
    const signed = txHash === 'own' ? request.tx : { ...request.tx, hash: txHash };
    const row = { stage: 'broadcast-accepted', hash: wrapperHash === 'own' ? request.hash : wrapperHash, nonce: request.tx.content.nonce, signedTransaction: signed, networkBinding };
    if (target.startsWith('lane')) {
      await putIntent(w, request);
      await w.durable.put(laneOf(w), row);
    } else {
      await w.durable.put(intentOf(row.hash), row);
      if (wrapperHash !== 'own') await w.durable.put(intentOf(request.hash), { ...row, hash: request.hash, signedTransaction: request.tx });
    }
    if (target === 'lane-tx') {
      const coords = w.coordinates.get(p.operationId);
      w.node.answer(request.hash, {
        observation: { status: 'included', txHash: request.hash, payer: coords.from, payee: coords.target, amountOs: coords.amountOs, blockNumber: 7, sourceDisposition: 'included' },
        body: { hash: request.hash, status: 'confirmed', blockNumber: 7, content: request.tx.content },
      });
      w.chainNonce = p.expectedNonce;
    } else includes(w, p, request);
    const { operation, verification } = await verify(w, p, request.hash);
    assert.deepEqual([operation.status, verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
      ['broadcast_reported', target === 'intent-tx' ? UNREAD : 'transaction_unconfirmed', request.hash, 0], target);
  }
});

test('unreadable or empty journal holds an own payment open and settles once readable', async (t) => {
  const { w, p } = await issued(t), request = await signPayment(w, p);
  includes(w, p, request);
  const empty = await verify(w, p, request.hash);
  assert.deepEqual([empty.operation.status, empty.verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0]);
  await putIntent(w, request);
  const entries = w.durable.entries.bind(w.durable);
  w.durable.entries = async () => { throw new Error('TEST-journal-unreadable'); };
  const broken = await verify(w, p);
  assert.deepEqual([broken.operation.status, broken.verification.outcome, w.coordinates.get(p.operationId).reportedTxHash, w.sends()],
    ['broadcast_reported', 'transaction_unconfirmed', request.hash, 0]);
  w.durable.entries = entries;
  const settled = await verify(w, p);
  assert.deepEqual([settled.operation.status, settled.verification.outcome, w.sends()], ['settled_verified', 'verified', 0]);
});

test('externally signed non-native payment settles and replaces a hash under the base rule', async (t) => {
  const { w } = await issued(t), from = w.wallet.address, to = w.seller.address, amountOs = '2500000000';
  const terms = { buyer: { accountId: w.accountId, wallet: from }, seller: { claim: w.seller.claim, payee: to }, price: { amount: '2.5', amountOs },
    network: 'testnet', rail: 'demos-native:DEM', listing: { listingId: 'TEST-ext', version: 1, contentHash: 'a'.repeat(64) },
    domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY } };
  const { operation } = w.ops.createIdempotent({ accountId: w.accountId, kind: 'purchase', idempotencyKey: 'TEST-ext-key', request: {}, status: 'payment_handoff',
    terms, termsHash: 'd'.repeat(64), expiresAt: new Date(NOW + 1_800_000).toISOString() });
  const payload = buildNativeTransferPayload({ from, to, amountOs, nonce: 7, timestamp: NOW, encoding: 'os-string' });
  w.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: 'testnet', from, nonceFence: 6, expectedNonce: 7, target: to, amountOs, payload });
  w.chainNonce = 6;
  const store = createSqlitePurchaseStore();
  const service = createPurchaseService({ db: w.db, ops: w.ops, coordinates: w.coordinates, store, verifier: w.verifier, chain: w.chain,
    accounts: createLocalPurchaseAccount({ db: w.db, store, wallet: from, now: () => NOW }),
    challenges: { issue: () => ({}), verifyAndConsume: () => ({}) }, protocol: null,
    purposes: { APPROVE_PURCHASE: 'TEST-approve' }, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid' },
    now: () => NOW, feeCeilingOs: '100000000000', paymentInclusionMarginMs: 180_000 });
  w.node.answer(OTHER_HASH, { observation: { status: 'not-found' } });
  const first = await service.verifyDeal({ accountId: w.accountId, operationId: operation.id, txHash: OTHER_HASH });
  assert.equal(first.verification.outcome, 'awaiting_inclusion');
  const content = walletPaymentContent(payload.content);
  const realHash = sha256Hex(JSON.stringify(content));
  w.node.set({ operationId: operation.id }, { hash: realHash, mode: 'executed', content });
  w.chainNonce = 7;
  const settled = await service.verifyDeal({ accountId: w.accountId, operationId: operation.id, txHash: realHash });
  assert.deepEqual([settled.operation.status, settled.verification.outcome], ['settled_verified', 'verified']);
});

test('controls: bytes of another purchase, another timestamp, another signer, and a changed payload do not settle', async (t) => {
  // 1. Bytes of another purchase
  {
    const { w, p } = await issued(t);
    const other = await w.parallelHandoff(p, 'TEST-other-buy', '3000000000');
    const otherRequest = await signPayment(w, other);
    await putIntent(w, otherRequest);
    w.node.set(p, { hash: otherRequest.hash, mode: 'executed', content: otherRequest.tx.content });
    w.chainNonce = p.expectedNonce;
    const res = await verify(w, p, otherRequest.hash);
    assert.notEqual(res.operation.status, 'settled_verified');
  }
  // 2. Another timestamp
  {
    const { w, p } = await issued(t), coords = w.coordinates.get(p.operationId);
    const alt = await signedVariant(w, p, { change: { timestamp: coords.payload.content.timestamp + 1 } });
    await putIntent(w, alt);
    includes(w, p, alt);
    const res = await verify(w, p, alt.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', UNREAD]);
  }
  // 3. Another signer (payer's address, another key's signature)
  {
    const { w, p } = await issued(t);
    const alt = await signedVariant(w, p, { sign: w.seller.signHex });
    await putIntent(w, alt);
    includes(w, p, alt);
    const res = await verify(w, p, alt.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', UNREAD]);
  }
  // 4. Changed saved payload
  {
    const { w, p } = await issued(t), request = await signPayment(w, p);
    await putIntent(w, request);
    includes(w, p, request);
    const coords = w.coordinates.get(p.operationId);
    const changed = { ...coords.payload, content: { ...coords.payload.content, timestamp: coords.payload.content.timestamp + 5 } };
    w.db.prepare('UPDATE write_coordinates SET payload = ? WHERE operation_id = ?').run(canonicalize(changed), p.operationId);
    const res = await verify(w, p, request.hash);
    assert.deepEqual([res.operation.status, res.verification.outcome], ['broadcast_reported', 'transaction_unconfirmed']);
  }
});

// Signing and restarting a saved two-sided payment requires the same private
// wire profile and retained chain readers as its later settlement.
import { StatementSync } from 'node:sqlite';
const { openPaymentRelay, releasePayment } = await import('./helpers/native-payment-relay.mjs');
const { paymentTimeLeft } = await import('../src/wallet/payment-time.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const over = { code: 'pay_time_over' };
const repeated = { code: 'native_payment_already_issued' };
const purchase = t => retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
const timedPurchase = async t => timedLane(await purchase(t));
const auth = ({ operationId, token, key }) => ({ operationId, token, key });
const issue = (w, p, left) => w.protocol.readNativePaymentLane(w.operation(p), p.key, left);
const msLeft = (w, request) => paymentTimeLeft(w.native.source.journal, request.address, request.transfer.payloadDigest, 30_000);
const requestLease = async (t, w, { address, transfer }) => {
  const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
  t.after(() => relay.transport.close());
  const { binding } = await relay.transport.binding({ phase: 'bind', address });
  const lease = await relay.transport.binding({ phase: 'signature', address, binding, transfer });
  return { relay, lease };
};

test('the public purchase service gives the wallet only the signing time left at its source', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const limit of ['approval', 'agreement', 'expired', 'unknown', 'error']) {
    const w = await timedPurchase(t), start = w.clock;
    const deadline = start + 600_000;
    const p = await w.handOff('TEST-service-time', limit === 'agreement' ? { deadline } : {});
    const { from: address, target, amountOs, expectedNonce, payload } = w.coordinates.get(p.operationId);
    const transfer = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    const wallet = t.mock.fn(() => signPayment(w, p));
    const end = limit === 'agreement' ? deadline - 180_000 : start + 900_000;
    w.clock = end - 20_000;
    const { record } = await w.service.nativePaymentLane(auth(p));
    assert.equal(record.hash, p.txHash);
    w.clock = end - 10_000;
    if (limit === 'expired') w.clock = end;
    if (limit === 'unknown') w.clock = NaN;
    if (limit === 'error') Object.defineProperty(w, 'clock', { get() { throw new Error('TEST clock unavailable'); } });
    const sign = async () => {
      const { relay, lease } = await requestLease(t, w, { address, transfer });
      try {
        assert.equal(lease.signWithinMs, 10_000);
        return await wallet();
      } finally { await releasePayment(relay, { address }, lease.leaseId); }
    };
    if (limit === 'approval' || limit === 'agreement') {
      assert.deepEqual((await sign()).transfer, transfer);
      assert.equal(wallet.mock.callCount(), 1);
    } else {
      await assert.rejects(sign(), over);
      assert.equal(wallet.mock.callCount(), 0);
    }
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  }
});

test('the public purchase service refuses an elapsed payment before asking the wallet', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await timedPurchase(t), p = await w.handOff('TEST-service-end');
  w.clock += 900_000;
  const wallet = t.mock.fn();
  await assert.rejects(w.service.nativePaymentLane(auth(p)).then(wallet), over);
  assert.equal(wallet.mock.callCount(), 0);
  assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal(w.sends(), 0);
});

test('the go-ahead sets the time of exactly this payment, and one refused for its time issues nothing', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await timedPurchase(t), p = await w.handOff('TEST-time'), request = await signPayment(w, p);
  // The transport reads the durable approval window. The independent
  // source callback below can refuse an issue without rewinding that clock.
  w.clock += 890_000;
  let sourceTime = w.clock;
  const end = sourceTime + 10_000, margin = 180_000;
  const requireInclusionMargin = () => assert.ok(margin > 0 && margin < 420_000);
  const payLeft = () => end - sourceTime, signLeft = () => Math.max(0, Math.min(payLeft(), end + margin - sourceTime - margin));
  const ask = () => {
    requireInclusionMargin();
    return issue(w, p, signLeft);
  };
  // Stand in for the service clock and the lane's synchronous time check at the issue transaction.
  const run = StatementSync.prototype.run;
  t.mock.method(StatementSync.prototype, 'run', function (...args) {
    if (args.includes('protocol_native_wallet_guard_issued')) {
      assert.equal(msLeft(w, request), 0);
      if (!signLeft()) throw Object.assign(new Error('TEST'), over);
    }
    return Reflect.apply(run, this, args);
  });
  const hold = w.holdJournalGet(), pending = ask();
  await hold.reached;
  sourceTime = end;
  hold.release();
  await assert.rejects(pending, over);
  assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal(w.history(p).some(row => row.type === 'protocol_native_wallet_guard_issued'), false);
  sourceTime = w.clock;
  assert.equal(msLeft(w, request), 0);
  assert.equal((await ask()).hash, p.txHash);
  assert.equal(msLeft(w, request), 10_000);
  await assert.rejects(requestLease(t, w, { ...request, transfer: { ...request.transfer, payloadDigest: 'a'.repeat(64) } }), over);
  const { relay, lease } = await requestLease(t, w, request);
  assert.equal(lease.signWithinMs, 10_000);
  await releasePayment(relay, request, lease.leaseId);
});

test('a repeated go-ahead is refused and gives no new time', async t => {
  const w = await timedPurchase(t), p = await w.handOff('TEST-repeat'), request = await signPayment(w, p);
  const end = w.clock + 310_000, ask = () => issue(w, p, () => end - w.clock);
  const both = await Promise.allSettled([ask(), ask()]);
  assert.equal(both.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(both.find(row => row.status === 'rejected').reason.code, repeated.code);
  await assert.rejects(issue(w, p, () => 1), repeated);
  w.clock += 300_000;
  await assert.rejects(issue(w, p, () => 1), repeated);
  assert.equal(msLeft(w, request), 10_000);
  await w.restart();
  await assert.rejects(ask(), repeated);
  await assert.rejects(requestLease(t, w, request), over);
  assert.equal(w.sends(), 0);
});

test('a process stopped after saving the guard leaves one issue and no signing time on restart', async t => {
  const w = await timedPurchase(t), p = await w.handOff('TEST-restart'), request = await signPayment(w, p);
  const path = fileURLToPath(new URL('./fixtures/payment-time-child.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [path, JSON.stringify({ directory: w.directory, address: w.wallet.address, operationId: p.operationId, key: p.key })], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await w.restart();
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal(w.history(p).filter(row => row.type === 'protocol_native_wallet_guard_issued').length, 1);
  await assert.rejects(w.service.nativePaymentLane(auth(p)), repeated);
  await assert.rejects(requestLease(t, w, request), over);
  assert.equal(w.sends(), 0);
});
