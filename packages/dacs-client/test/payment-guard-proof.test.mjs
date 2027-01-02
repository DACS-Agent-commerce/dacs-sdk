import assert from 'node:assert/strict';
import test from 'node:test';
import { FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { block, blockHash } from './helpers/used-number-node.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const client = await import('../src/index.mjs');
const { hostStopSourceOf } = await import('../src/host-stop.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../src/devnet-demo/commitment-consumer.mjs');
const { registerHeldTransportFacade } = await import('../src/wallet/devnet-native-transport.mjs');
const { duringPayment, paymentKeyCall } = await import('../src/wallet/payment-key.mjs');
const { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } = await import('../src/wallet/storage-write-fate.mjs');
const { walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

// A purchase whose public guard was issued over the durable handle that the source and the wallet share.
function paymentService(w, operationId) {
  const { db, ops, coordinates, chain, binding, durable: journal } = w;
  const current = () => ops.get(w.accountId, operationId);
  const { jobId } = current().terms.protocol;
  // Use the durable handle behind the fixture's counting views for both the source and the guard.
  const source = { ...w.native.source, journal };
  registerHeldTransportFacade(source, w.native.source);
  const protocol = client.createProtocolPurchases({
    db, ops, coordinates, chain, store: client.createSqlitePurchaseStore(), now: () => w.clock,
    admission: { binding, currentLocal: () => ({ ...binding.local }) }, stopped: hostStopSourceOf(w.protocol),
    feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, ...FIXTURE_RECEIPT_LIMITS, listingVerifier: w.verifier,
    buyerAccess: { assertWallet(address) { assert.equal(address, w.wallet.address); } }, service: { kind: 'fixed-text' },
    dacsProtocol: {
      walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: source.pins.endpoint, journal, bridgeFor: () => ({}) },
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-retained-lane0' }),
      nativeAgreementPayment: source,
    },
  });
  const purchases = { findByJobId: id => id === jobId ? current() : null };
  return { service: w.serviceWith(protocol), source, purchases, current };
}

async function markAgreement(w, { key, operationId }) {
  const { jobId } = w.operation({ operationId }).terms.protocol, journal = w.durable;
  const laneKey = walletLaneKey(key), lane = await journal.get(laneKey);
  lane.signedTransaction.content.data = ['storageProgram', { metadata: { artifactKind: 'Agreement' }, data: { jobId } }];
  await journal.put(laneKey, lane);
}

async function guardedPayment(t) {
  const w = await retainedLaneWorld(t, standIns);
  const { ops, coordinates, durable: journal } = w;
  const purchase = await w.handOff('TEST-payment-guard');
  const { operationId, token, key, txHash, createNonce } = purchase;
  await markAgreement(w, purchase);
  const { service, source, purchases, current } = paymentService(w, operationId);
  const input = { operationId, token, key };
  const guard = await service.nativePaymentLane(input);
  assert.deepEqual(guard.record, { hash: txHash, nonce: createNonce, stage: 'broadcast-accepted' });
  const coords = coordinates.get(operationId);
  assert.equal(current().state.protocol.nativePaymentRequestHash, coords.payloadHash);
  return { w, ops, service, source, journal, purchases, coords, input, guard, current, operationId };
}

const COMMIT = '6efbaae1d337adc89009955b59585dc25bee568a', BUILD = '1.0.0-rc.35@' + COMMIT, FORKS = { l2psSettlement: 0, referenceBlockRoom10: true };
const REFERENCE = 1, NEVER_RAN = { numberUsedBy: null, sameLogicalAddress: false };
const FIRST = REFERENCE + EXECUTION_WINDOW_BLOCKS, END = FIRST + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

function emptyChain(w, source) {
  const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
  w.head = REFERENCE;
  w.build = BUILD;
  w.readNode = (message, data) => {
    if (message === 'getAddressNonce') return ok(w.chainNonce);
    if (message === 'getLastBlockNumber') return ok(w.head);
    if (message === 'getNetworkInfo') return ok({ ...w.networkInfo, nodeVersion: w.build === BUILD ? { version: '1.0.0-rc.35', commit: COMMIT, dirty: false } : { version: w.build },
      forks: { ...w.networkInfo.forks, l2psSettlement: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true } } });
    // The first block carries the chain identity and stays the fixture's own.
    if (message === 'getBlockByNumber' && data.blockNumber > 0) return ok({ ...block(data.blockNumber, []), validation_data: { chainIdentity: source.pins.chainIdentity } });
    if (message === 'getTransactionHistory') return ok([]);
    if (message === 'getTransactionStatus') return Response.json({ result: 404, response: { state: 'unknown', checkedThroughBlock: w.head }, require_reply: false, extra: { reason: 'not_found' } });
    if (message === 'getTxByHash') return Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: w.head } });
    return undefined;
  };
}

// The wallet calls its key once for the guarded payment and stops before anything records the signature. `world.head` is the node's last block.
async function calledPayment(t, { change = {} } = {}) {
  const p = await guardedPayment(t), { w, source, journal, purchases, coords, operationId } = p;
  const content = { ...coords.payload.content, reference_block: REFERENCE, ...change };
  let calls = 0;
  const call = () => paymentKeyCall(source, content, () => {}, () => { calls++; return { result: null }; });
  const send = () => duringPayment(source, purchases, { method: 'sendTransaction', params: [coords.payload] }, async () => { await call(); throw new Error('TEST-stop'); });
  await assert.rejects(send(), /TEST-stop/);
  const [key] = (await journal.entries()).map(([name]) => name).filter(name => name.startsWith('devnet/payment-key/'));
  emptyChain(w, source);
  const cancel = async head => { w.head = head; return (await p.service.cancel({ accountId: w.accountId, operationId })).cancelled; };
  return { ...p, key, content, send, cancel, row: () => journal.get(key), calls: () => calls };
}

test('a cancel after the payment key was called waits for the proof of its own bytes', async t => {
  const p = await calledPayment(t), { coords, cancel, row } = p, contentJson = JSON.stringify(p.content), called = await row();
  const { call, ...own } = called;
  assert.equal(call, undefined);
  assert.deepEqual([own.stage, own.requestHash, own.nonce, own.referenceBlock, own.contentJson, own.hash, typeof own.requestId],
    ['key-called', coords.payloadHash, coords.expectedNonce, REFERENCE, contentJson, sha256Hex(contentJson), 'string']);
  assert.equal(await cancel(FIRST - 1), false);
  assert.deepEqual(await row(), { ...called, closing: {} });
  const closing = { build: BUILD, block: { number: FIRST, hash: blockHash(FIRST) } };
  for (const head of [FIRST, END - 1]) {
    assert.equal(await cancel(head), false);
    assert.deepEqual(await row(), { ...called, closing });
    assert.notEqual(p.current().status, 'cancelled');
  }
  assert.equal(await cancel(END), true);
  assert.deepEqual([p.current().status, await row()], ['cancelled', { ...called, closing: { ...closing, proof: NEVER_RAN, forks: FORKS } }]);
  assert.equal((await p.send()).error.code, 'paid_approval_used');
  assert.deepEqual([p.calls(), p.w.sends()], [1, 0]);
});

const closingAt = change => ({ build: BUILD, block: { number: FIRST, hash: blockHash(FIRST) }, proof: NEVER_RAN, forks: FORKS, ...change });
for (const [name, change] of [
  ['names no hash and reference block', ({ operationId, createHash, requestHash, nonce, stage }) => ({ operationId, createHash, requestHash, nonce, stage })],
  ['names only its stage', ({ stage }) => ({ stage })],
  ['has an end without a node build', row => ({ ...row, closing: closingAt({ build: null }) })],
  ['has an end on a build without a window', row => ({ ...row, closing: closingAt({ build: '0.9.8' }) })],
  ['names another hash', row => ({ ...row, hash: 'd'.repeat(64), closing: closingAt({}) })],
  ['belongs to another purchase', row => ({ ...row, operationId: 'other', closing: closingAt({}) })],
  ['has another content', row => ({ ...row, contentJson: row.contentJson.replace('"native"', '"other"') })],
  ['has an unknown stage', row => ({ ...row, stage: 'other' })],
  ['is empty', () => ({})],
]) {
  test(`a cancel keeps the payment held when its key record ${name}`, async t => {
    const p = await calledPayment(t), changed = change(await p.row());
    await p.journal.put(p.key, changed);
    for (const head of [FIRST, END, END + 100]) assert.equal(await p.cancel(head), false);
    assert.notEqual(p.current().status, 'cancelled');
    assert.deepEqual([await p.row(), p.calls(), p.w.sends()], [changed, 1, 0]);
  });
}

test('a cancel keeps the payment held while its key record is missing or cannot be read under the locks', async t => {
  const p = await guardedPayment(t), { w, service, journal, operationId } = p, { get, entries } = journal, isKey = name => name.startsWith('devnet/payment-key/');
  const cancel = async () => (await service.cancel({ accountId: w.accountId, operationId })).cancelled;
  journal.entries = async () => (await entries()).filter(([name]) => !isKey(name));
  assert.equal(await cancel(), false);
  journal.entries = entries;
  for (const read of [async () => { throw new Error('TEST-read'); }, async () => undefined, async name => ({ ...await get(name), stage: 'key-called' })]) {
    journal.get = async name => (isKey(name) ? read(name) : get(name));
    assert.equal(await cancel(), false);
    assert.notEqual(p.current().status, 'cancelled');
  }
  journal.get = get;
  assert.equal(await cancel(), true);
});

test('a used number, another reference block rule and signed bytes do not end a called payment key', async t => {
  const p = await calledPayment(t), { w, journal, coords } = p;
  assert.equal(await p.cancel(FIRST), false);
  const closing = (await p.row()).closing;
  assert.ok(closing.block);
  w.build = '0.9.8';
  assert.equal(await p.cancel(END), false);
  w.build = BUILD;
  const { entries } = journal, tx = { hash: (await p.row()).hash, content: p.content };
  journal.entries = async () => [...await entries(), ['devnet/native-transfer/' + tx.hash, { stage: 'broadcast-started', hash: tx.hash, nonce: coords.expectedNonce, signedTransaction: tx }]];
  assert.equal(await p.cancel(END), false);
  journal.entries = entries;
  w.chainNonce = coords.expectedNonce;
  assert.equal(await p.cancel(END), false);
  assert.deepEqual([p.current().status === 'cancelled', (await p.row()).closing, p.calls()], [false, closing, 1]);
});

test('the public guard saves its request hash and passive readback shares the wallet decision', async t => {
  const { ops, service, source, purchases, coords, input, guard, operationId } = await guardedPayment(t);
  const send = () => duringPayment(source, purchases, { method: 'sendTransaction', params: [coords.payload] },
    () => ({ success: false, data: null, error: { code: 'writes_stopped' } }));
  const answer = await send();
  assert.equal(answer.error.code, 'payment_refused_before_signature');
  const read = async () => (await service.nativePaymentLaneRead(input)).record;
  assert.deepEqual(await read(), { readback: true, retained: guard.record, refusal: answer.error });
  assert.deepEqual(await send(), answer);

  const check = source.nativeTransferRefused;
  source.nativeTransferRefused = (...args) => {
    source.nativeTransferRefused = check;
    ops.record(operationId, 'cancel_deferred', { usedNonce: coords.expectedNonce });
    return check(...args);
  };
  await assert.rejects(read(), { code: 'native_payment_lane_unverified' });
  assert.equal((await read()).refusal, undefined);
  assert.equal((await send()).error.code, 'paid_approval_used');
});

for (const causeCode of ['payload_mismatch', 'upstream_unavailable', 'sdk_error', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
  test('the issued payment records a refusal before the key for ' + causeCode, async t => {
    const { w, service, source, purchases, coords, input, operationId } = await guardedPayment(t);
    const request = { method: 'sendTransaction', params: [coords.payload] };
    const answer = await duringPayment(source, purchases, request,
      () => ({ success: false, data: null, error: { code: causeCode } }));
    assert.equal(answer.error.code, 'payment_refused_before_signature');
    assert.deepEqual([answer.error.causeCode, answer.error.operationId, answer.error.requestHash], [causeCode, operationId, coords.payloadHash]);
    assert.deepEqual((await service.nativePaymentLaneRead(input)).record.refusal, answer.error);
    assert.deepEqual(await duringPayment(source, purchases, request, () => assert.fail('closed request entered the wallet again')), answer);
    assert.equal(w.sends(), 0);
  });
}

test('the buy driver stops after the payment key call and cancels after restart only on the wallet proof', async t => {
  const { createRunRecord, resumePurchase } = await import('../../../scripts/testnet-buy/steps.mjs');
  const { createRunLatch } = await import('../../../scripts/testnet-buy/limits.mjs');
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const purchase = await w.seedCommitted('TEST-driver');
  await markAgreement(w, purchase);
  const { operationId, token } = purchase, { accountId, wallet } = w;
  const { service, source, purchases, current } = paymentService(w, operationId);
  const retained = { accountId, operationId, token, operation: current() };
  const { listing, seller } = retained.operation.terms;
  const selection = { accountId, walletAddress: wallet.address, listingId: listing.listingId, version: listing.version,
    seller: seller.claim, publicEndpoint: 'https://seller.invalid', idempotencyKey: 'TEST-driver', protocol: client.OFFLINE_AGREEMENT_MODE };
  let calls = 0;
  const buyer = { accountId, walletAddress: wallet.address, service, soleRetainedPurchase: () => retained, wallet: {
    async request(request) {
      if (request.method === 'sign') return { success: true, data: wallet.signHex(request.params[0]) };
      assert.equal(request.method, 'sendTransaction');
      return duringPayment(source, purchases, request, async () => {
        const content = { ...request.params[0].content, reference_block: REFERENCE };
        const observed = { retained: true, beforePaymentGuard: !current().state.protocol.nativePaymentLaneIssued };
        await paymentKeyCall(source, content, () => {}, () => { calls++; return { result: null }; }, observed);
        throw new Error('TEST stop before saving signed bytes');
      });
    },
  } };
  const clock = { now: () => w.clock, setTimer: setTimeout, clearTimer: clearTimeout };
  const record = await resumePurchase({ buyer, passiveReadback: w.compose({ passiveOnly: true }), latch: createRunLatch(),
    record: createRunRecord(new Date(w.clock).toISOString()), selection, clock, retained, tokenWindowEnd: w.clock + 60_000 });
  assert.equal(record.success, false);
  assert.deepEqual([calls, w.sends(), current().status], [1, 0, 'payment_handoff'], JSON.stringify(record.steps));

  await w.restart();
  const after = paymentService(w, operationId);
  emptyChain(w, after.source);
  const cancel = async head => { w.head = head; return (await after.service.cancel({ accountId, operationId })).cancelled; };
  assert.equal(await cancel(FIRST), false);
  assert.equal(await cancel(END - 1), false);
  assert.equal(await cancel(END), true);
  const [[, row]] = (await w.durable.entries()).filter(([name]) => name.startsWith('devnet/payment-key/'));
  assert.equal(row.requestHash, w.coordinates.get(operationId).payloadHash);
  assert.deepEqual(row.closing.proof, NEVER_RAN);
  assert.deepEqual([after.current().status, calls, w.sends()], ['cancelled', 1, 0]);
});
