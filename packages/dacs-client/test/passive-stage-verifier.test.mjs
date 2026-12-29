import { withTransaction } from '../src/dacs/transfer-record.mjs';
// The passive stage reader: one stage of one purchase answered verified or
// unavailable from authenticated retained rows and pinned passive chain reads,
// with no effect. It runs on the composed public service over the package's own
// adapters; chain reads are TEST doubles or the native source over a fake node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { copyWithAdmission, installPackedPair } from './helpers/packed-install.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { passiveNativeWorld, HASH, IDENTITY } = await import('./helpers/passive-native-world.mjs');
const { verifyDealPassive, OperationError } = await import('../src/index.mjs');
const { createDemosPublicChainReader } = await import('../src/substrate/demos.mjs');

const admitted = (t) => { setPurchaseAdmission('testnet-tp1'); t.after(() => setPurchaseAdmission('held')); };
const NATIVE_TERMS = { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };
const PRICE_OS = '2500000000', NONCE = 7, BLOCK = 7;
const TAKER = '9'.repeat(64), OTHER_HASH = '8'.repeat(64), OTHER_ADDRESS = '0x' + '6'.repeat(64);
const READS = ['networkIdentity', 'observePassiveTransfer', 'getTransaction', 'getAddressNonce', 'findTransferAtNonce'];
const NO_READS = Object.fromEntries(READS.map((name) => [name, 0]));
const typeError = (message) => (error) => error instanceof TypeError && error.message === message;
const notFound = (error) => error instanceof OperationError && error.code === 'not_found';
const unavailable = (operation, stage = 'payment') => ({ status: 'unavailable', stage, operationId: operation.id });
const verified = (operation, hash = HASH) => ({ status: 'verified', stage: 'payment', operationId: operation.id, evidence: { txHash: hash, nonce: NONCE, chainIdentity: IDENTITY } });

// Counts every chain read the service makes, on the chain object it holds, and keeps the options each read received.
function countReads(chain) {
  const counts = { ...NO_READS }, options = {};
  for (const name of READS) {
    const read = chain[name];
    if (typeof read !== 'function') continue;
    chain[name] = function countedRead(...args) { counts[name]++; options[name] = args.at(-1); return read.apply(this, args); };
  }
  return { counts, options };
}

// One included transfer from the buyer wallet whose passive observation and canonical body agree member for member.
// `observation`, `body` and `content` override single members; `omit` removes observation members.
function transfer(world, operation, { hash = HASH, payee = operation.terms.seller.payee, amountOs = PRICE_OS, observation = {}, body = {}, content = {}, omit = [] } = {}) {
  const payer = world.wallet.address;
  const seen = { status: 'included', execution: 'executed', nonce: NONCE, txHash: hash, payer, payee, amountOs, blockNumber: BLOCK, sourceDisposition: 'included', ...observation };
  for (const name of omit) delete seen[name];
  const transaction = { hash, status: 'confirmed', blockNumber: BLOCK, ...body, content: { type: 'native', from: payer, from_ed25519_address: payer, to: payee, amount: amountOs, nonce: NONCE, ...content } };
  return { hash, observation: withTransaction(seen, transaction), body: transaction };
}

// A complete set of agreeing passive reads on the world's chain: each transfer answers by its own hash. Returns the read counter.
function decisiveReads(world, transfers, { accountNonce = NONCE, slot = { status: 'not-found' } } = {}) {
  const byHash = new Map(transfers.map((entry) => [entry.hash, entry]));
  Object.assign(world.chain, {
    // Like the source reader, one observation reads the transaction once and keeps that body with its answer.
    observePassiveTransfer: async (hash, options) => {
      const seen = byHash.get(hash)?.observation;
      if (!seen) return { status: 'not-found' };
      return withTransaction({ ...seen }, await world.chain.getTransaction(hash, options));
    },
    getTransaction: async (hash) => byHash.get(hash)?.body ?? null,
    getAddressNonce: async () => accountNonce,
    findTransferAtNonce: async () => slot,
  });
  return countReads(world.chain);
}

// A composed world with one saved purchase: a native payment with a reported transfer unless `reported` is null (then only
// the reserved write). `ask(extra)` calls the service's passive reader for its payment stage.
async function paidWorld(t, { reported = HASH, status = 'broadcast_reported', nonceSlotProof, seed = {}, ...options } = {}) {
  const world = await compositionWorld(t, { shippedAdapters: true, ...(nonceSlotProof ? { nonceSlotProof } : {}), ...options });
  if (reported === HASH && typeof options.native === 'function') reported = world.native.signed.hash;
  const { operation } = world.seed({ status, key: 'TEST-paid', protocolTerms: NATIVE_TERMS, ...(reported ? { reportedTxHash: reported } : { handoff: true }), ...seed });
  const request = { accountId: world.accountId, operationId: operation.id, stage: 'payment' };
  return { world, operation, request, ask: (extra = {}) => world.service.verifyDealPassive({ ...request, ...extra }) };
}
const assertNoEffects = (world) => assert.deepEqual({ broadcasts: world.chain.broadcasts, sellerLookups: world.counters.sellerLookups, challenges: world.counters.challengesIssued },
  { broadcasts: 0, sellerLookups: 0, challenges: 0 });
// The slot taker of the reserved nonce: a confirmed transfer from the buyer wallet to another payee.
const takerReads = (world, operation, overrides = {}, options = {}) => decisiveReads(world, [transfer(world, operation, { hash: TAKER, payee: OTHER_ADDRESS, amountOs: '1000000000', ...overrides })],
  { accountNonce: NONCE + 1, slot: { status: 'found', hash: TAKER }, ...options });

test('a foreign service, a malformed request and an unknown operation are refused before any chain read', async (t) => {
  admitted(t);
  const { world, operation, request } = await paidWorld(t);
  const { counts } = decisiveReads(world, [transfer(world, operation)]);
  let foreignCalls = 0;
  const foreign = { verifyDealPassive: async () => { foreignCalls++; return verified(operation); } };
  for (const service of [foreign, { ...world.service }, null, 'TEST-service', undefined]) {
    await assert.rejects(verifyDealPassive({ ...request, service }), typeError('passive_service_invalid'), String(service));
  }
  assert.equal(foreignCalls, 0);
  for (const malformed of [undefined, null, 'TEST-request', [request]]) await assert.rejects(verifyDealPassive(malformed), typeError('passive_request_invalid'));
  const service = world.service;
  // Shape and members first, then the ids, then the stage and signal.
  for (const malformed of [null, 'TEST-request', [request], { ...request, token: 'TEST-token' }, { stage: 'TEST-stage', txHash: HASH }]) {
    await assert.rejects(service.verifyDealPassive(malformed), typeError('passive_request_invalid'), JSON.stringify(malformed));
  }
  for (const ids of [{ accountId: undefined }, { accountId: '' }, { accountId: 7 }, { operationId: '' }, { operationId: null }]) {
    await assert.rejects(service.verifyDealPassive({ ...request, stage: 'TEST-stage', ...ids }), notFound, JSON.stringify(ids));
  }
  for (const stage of [undefined, '', 'Payment', 'settlement']) await assert.rejects(service.verifyDealPassive({ ...request, stage }), typeError('passive_request_invalid'), String(stage));
  for (const signal of [null, {}, 'TEST-signal']) await assert.rejects(service.verifyDealPassive({ ...request, signal }), typeError('passive_request_invalid'), String(signal));
  // A plugin-style purchase id is not the SDK operation id, and another account owns nothing here.
  for (const other of [{ operationId: 'TEST-plugin-purchase-1' }, { accountId: `local:${OTHER_ADDRESS}` }]) {
    await assert.rejects(verifyDealPassive({ service, ...request, ...other }), notFound, JSON.stringify(other));
  }
  assert.deepEqual(counts, NO_READS);
  assert.deepEqual(await verifyDealPassive({ service, ...request }), verified(operation), 'the same request through the real service is decisive');
});

test('passive payment verification authenticates the reserved write and the pinned included transfer without an effect', async (t) => {
  admitted(t);
  // The real source reader over a retained signed transfer of this purchase's own payer, payee, price, nonce and hash.
  const sourced = await paidWorld(t, { native: ({ signer, payee }) => passiveNativeWorld({ signer, payee, amount: PRICE_OS }) });
  const { native } = sourced.world;
  t.after(() => native.source.close());
  await native.seed();
  const reader = native.source.chainReader();
  assert.equal((await reader.observePassiveTransfer(native.signed.hash, {})).sourceDisposition, 'included');
  for (const name of READS) sourced.world.chain[name] = reader[name].bind(reader);
  // The source's purchase and plain observers record what they read; the passive reader must never call them.
  const recordingReads = { observePurchaseTransfer: 0, observeTransfer: 0 };
  for (const name of Object.keys(recordingReads)) sourced.world.chain[name] = (...args) => { recordingReads[name]++; return reader[name](...args); };
  const { counts } = countReads(sourced.world.chain);
  let steps = 0;
  native.source.onPurchaseStep(() => { steps++; });
  const records = JSON.stringify([...native.records]), callsBefore = native.calls.length;
  assert.deepEqual(await sourced.ask(), verified(sourced.operation, native.signed.hash));
  assert.deepEqual(counts, { networkIdentity: 1, observePassiveTransfer: 1, getTransaction: 1, getAddressNonce: 0, findTransferAtNonce: 0 });
  // The source reads the body inside the observation that authenticated it, and once more to corroborate the retained transfer.
  assert.equal(native.calls.slice(callsBefore).filter(message => message === 'getTxByHash').length, 2);
  assert.deepEqual(recordingReads, { observePurchaseTransfer: 0, observeTransfer: 0 });
  assert.deepEqual(native.writes, []);
  assert.equal(JSON.stringify([...native.records]), records);
  assert.equal(steps, 0);
  assert.equal(native.calls.slice(callsBefore).filter(message => message === 'getNetworkInfo').length, 1);
  assert.ok(native.calls.slice(callsBefore).every((message) => ['getBlockByNumber', 'getTransactionStatus', 'getTxByHash', 'getNetworkInfo'].includes(message)), native.calls.join());
  assertNoEffects(sourced.world);

  // The source refuses a body that differs from the retained signed transfer, and a native hash with no retained intent.
  for (const retained of [true, false]) {
    const refused = await paidWorld(t, { native: ({ signer, payee }) => passiveNativeWorld({ signer, payee, amount: PRICE_OS }) });
    t.after(() => refused.world.native.source.close());
    if (retained) { await refused.world.native.seed(); refused.world.native.transaction.content = { ...refused.world.native.transaction.content, timestamp: 1 }; }
    const source = refused.world.native.source.chainReader();
    for (const name of READS) refused.world.chain[name] = source[name].bind(source);
    assert.deepEqual(await refused.ask(), unavailable(refused.operation), retained ? 'a body that differs from the retained transfer' : 'no retained intent');
  }

  // Every other member agrees; one disagreement each answers unavailable.
  const cases = [
    ['a body paying another address under the same hash, payer and nonce', { content: { to: OTHER_ADDRESS } }],
    ['a native observation with no source disposition', { omit: ['sourceDisposition'] }],
    ['a native observation whose source disposition is failed', { observation: { sourceDisposition: 'failed' } }],
  ];
  for (const [label, overrides] of [['the agreeing control', {}], ...cases]) {
    const { world, operation, ask } = await paidWorld(t);
    const { counts: reads } = decisiveReads(world, [transfer(world, operation, overrides)]);
    assert.deepEqual(await ask(), label === 'the agreeing control' ? verified(operation) : unavailable(operation), label);
    assert.deepEqual([reads.observePassiveTransfer, reads.getTransaction], [1, 2], label);
  }
  const unread = await paidWorld(t);
  decisiveReads(unread.world, [transfer(unread.world, unread.operation)]);
  delete unread.world.chain.observePassiveTransfer;
  assert.deepEqual(await unread.ask(), unavailable(unread.operation), 'a chain with no passive reader');
});

test('passive verification leaves operation rows, coordinates, suspensions and expiry bytes unchanged', async (t) => {
  admitted(t);
  const suspended = { protocol: { sellerSuspension: { suspensionId: 'TEST-suspension', reason: 'writes_stopped' } } };
  const cases = [
    ['verified', {}, (world, operation) => decisiveReads(world, [transfer(world, operation)]), verified],
    ['verified while suspended', { seed: { state: suspended } }, (world, operation) => decisiveReads(world, [transfer(world, operation)]), verified],
    ['another transaction at the reserved nonce', { reported: null, nonceSlotProof: 'account' }, (world, operation) => takerReads(world, operation), unavailable],
    ['unavailable', {}, () => {}, unavailable],
    ['an expired approval', { reported: null, status: 'awaiting_approval', seed: { expiresAt: new Date(Date.now() - 60_000).toISOString() } }, () => {}, unavailable],
  ];
  for (const [label, options, reads, expected] of cases) {
    const { world, operation, ask } = await paidWorld(t, options);
    reads(world, operation);
    const before = world.rows();
    for (let repeat = 0; repeat < 2; repeat++) assert.deepEqual(await ask(), expected(operation), label);
    assert.equal(world.rows(), before, label);
    assertNoEffects(world);
  }
});

test('a diagnostic projection, a foreign stage proof and a mismatched chain identity are unavailable', async (t) => {
  admitted(t);
  const otherIdentity = await paidWorld(t);
  decisiveReads(otherIdentity.world, [transfer(otherIdentity.world, otherIdentity.operation)]);
  otherIdentity.world.chain.networkIdentity = async () => ({ identity: 'e'.repeat(64), mode: 'public-chain-read' });
  assert.deepEqual(await otherIdentity.ask(), unavailable(otherIdentity.operation), 'another chain identity');
  const coarse = [
    ['an observation of another purchase\'s hash', {}, { observation: { txHash: OTHER_HASH } }],
    ['a stored settled status with a mismatched canonical body', { status: 'settled_verified' }, { body: { hash: OTHER_HASH } }],
    ['an included flag with a body from another payer', {}, { content: { from: OTHER_ADDRESS, from_ed25519_address: OTHER_ADDRESS } }],
  ];
  for (const [label, options, overrides] of coarse) {
    const { world, operation, ask } = await paidWorld(t, options);
    decisiveReads(world, [transfer(world, operation, overrides)]);
    assert.deepEqual(await ask(), unavailable(operation), label);
  }
  // Each proof member changed alone, from a set that alone answers verified, so the verifier's own comparison answers.
  const members = [
    ['the agreeing control', {}],
    ['the agreeing body amount as an OS number', { content: { amount: Number(PRICE_OS) } }],
    ['the agreeing send argument amount', { content: { data: ['native', { nativeOperation: 'send', args: ['TEST-payee', PRICE_OS] }] } }],
    ['the observed payer', { observation: { payer: OTHER_ADDRESS } }],
    ['the body nonce', { content: { nonce: NONCE + 1 } }],
    ['the observed amount', { observation: { amountOs: '2500000001' } }],
    ['the observed and body payee', { payee: OTHER_ADDRESS }],
    ['the body amount', { content: { amount: '1000000000' } }],
    ['the body amount as an OS number', { content: { amount: 1000000000 } }],
    ['the body send argument amount', { content: { data: ['native', { nativeOperation: 'send', args: ['TEST-payee', '1000000000'] }] } }],
    ['the body send argument amount as a number', { content: { data: ['native', { nativeOperation: 'send', args: ['TEST-payee', Number(PRICE_OS)] }] } }],
    ['the body hash', { body: { hash: OTHER_HASH } }],
    ['the body status', { body: { status: 'pending' } }],
    ['the body block', { body: { blockNumber: BLOCK + 1 } }],
  ];
  for (const [label, overrides] of members) {
    const { world, operation, ask } = await paidWorld(t);
    const { counts } = decisiveReads(world, [transfer(world, operation, overrides)]);
    assert.deepEqual(await ask(), label.startsWith('the agreeing') ? verified(operation) : unavailable(operation), label);
    assert.deepEqual([counts.observePassiveTransfer, counts.getTransaction], [1, 2], label);
  }
});

test('a confirmed other transaction at the reserved nonce leaves the payment stage unavailable, also with account nonce-slot proof, and the nonce is not read', async (t) => {
  admitted(t);
  const proven = { reported: null, nonceSlotProof: 'account' };
  const taken = await paidWorld(t, proven);
  const { counts } = takerReads(taken.world, taken.operation);
  assert.deepEqual(await taken.ask(), unavailable(taken.operation));
  assert.deepEqual([counts.getAddressNonce, counts.findTransferAtNonce, counts.observePassiveTransfer, counts.getTransaction], [0, 0, 0, 0]);
  const sendOf = (amount) => ['native', { nativeOperation: 'send', args: ['TEST-payee', amount] }];
  const wholeDem = await paidWorld(t, proven);
  takerReads(wholeDem.world, wholeDem.operation, { content: { amount: 1, data: sendOf('1000000000') } });
  assert.deepEqual(await wholeDem.ask(), unavailable(wholeDem.operation), 'content.amount as a whole number of DEM names the send\'s own amount');
  const cases = [
    ['the purchase\'s own payment under another hash', proven, (world, operation) => takerReads(world, operation, { payee: operation.terms.seller.payee, amountOs: PRICE_OS })],
    ['an unreadable taker', proven, (world, operation) => takerReads(world, operation, { observation: { status: 'unavailable', reason: 'TEST-unreadable' } })],
    ['a taker whose read rejects', proven, (world, operation) => { takerReads(world, operation); world.chain.observePassiveTransfer = async () => { throw new Error('TEST-read-failed'); }; }],
    ['a taker whose body did not execute', proven, (world, operation) => takerReads(world, operation, { body: { status: 'failed' } })],
    ['a taker whose body amount differs from its observation', proven, (world, operation) => takerReads(world, operation, { content: { amount: PRICE_OS } })],
    ['a taker whose send gives its amount as a number of OS', proven, (world, operation) => takerReads(world, operation, { content: { data: sendOf(1000000000) } })],
    ['a taker whose send gives its amount as a whole number of DEM', proven, (world, operation) => takerReads(world, operation, { content: { data: sendOf(1) } })],
    ['a taker whose body pays another address than its observation', proven, (world, operation) => takerReads(world, operation, { content: { to: world.wallet.address } })],
    ['a merely advanced nonce', proven, (world, operation) => takerReads(world, operation, {}, { slot: { status: 'not-found' } })],
    ['the default setting', { reported: null }, (world, operation) => takerReads(world, operation)],
  ];
  for (const [label, options, reads] of cases) {
    const { world, operation, ask } = await paidWorld(t, options);
    reads(world, operation);
    assert.deepEqual(await ask(), unavailable(operation), label);
  }
});

test('the native source reader leaves the payment stage unavailable when another retained transfer took the reserved nonce', async (t) => {
  admitted(t);
  const taken = await paidWorld(t, { reported: null, nonceSlotProof: 'account', native: ({ signer }) => passiveNativeWorld({ signer, payee: OTHER_ADDRESS, amount: '1000000000' }) });
  const { native } = taken.world;
  t.after(() => native.source.close());
  await native.seed();
  const reader = native.source.chainReader();
  for (const name of READS) taken.world.chain[name] = reader[name].bind(reader);
  const { counts } = countReads(taken.world.chain);
  assert.deepEqual(await taken.ask(), unavailable(taken.operation));
  assert.deepEqual([counts.getAddressNonce, counts.findTransferAtNonce], [0, 0]);
  assert.deepEqual(native.writes, []);
  assertNoEffects(taken.world);
});

test('the anchor stage answers unavailable after authentication with no chain read', async (t) => {
  admitted(t);
  const { world, operation, request } = await paidWorld(t, { nonceSlotProof: 'account' });
  // The payment would be decisive: the reported transfer verifies and a confirmed other transaction took the reserved nonce.
  const { counts } = decisiveReads(world, [transfer(world, operation), transfer(world, operation, { hash: TAKER, payee: OTHER_ADDRESS, amountOs: '1000000000' })],
    { accountNonce: NONCE + 1, slot: { status: 'found', hash: TAKER } });
  const before = world.rows(), calls = world.native.calls.length;
  await assert.rejects(verifyDealPassive({ ...request, stage: 'anchor', service: { verifyDealPassive: world.service.verifyDealPassive } }), typeError('passive_service_invalid'));
  await assert.rejects(world.service.verifyDealPassive({ ...request, stage: 'anchor', accountId: `local:${OTHER_ADDRESS}` }), notFound);
  for (const ask of [() => world.service.verifyDealPassive({ ...request, stage: 'anchor' }), () => verifyDealPassive({ service: world.service, ...request, stage: 'anchor' })]) {
    assert.deepEqual(await ask(), unavailable(operation, 'anchor'));
  }
  assert.deepEqual(counts, NO_READS);
  assert.equal(world.native.calls.length, calls, 'no retained-anchor read reaches the source');
  assert.equal(world.rows(), before);
  assert.equal((await world.service.verifyDealPassive(request)).status, 'verified', 'the payment stage of the same purchase is decisive');
});

test('a read failure, an abort and a changed retained row cannot produce a decisive answer', async (t) => {
  admitted(t);
  // Each read rejecting. The two nonce reads are not made, also with account nonce-slot proof and a reported transfer that does not verify.
  for (const name of READS) {
    const nonceRead = name === 'getAddressNonce' || name === 'findTransferAtNonce';
    const { world, operation, ask } = await paidWorld(t, nonceRead ? { nonceSlotProof: 'account' } : {});
    const reads = nonceRead ? takerReads(world, operation) : decisiveReads(world, [transfer(world, operation)]);
    const read = world.chain[name];
    world.chain[name] = async (...args) => { await read(...args); throw new Error(`TEST-${name}-failed`); };
    assert.deepEqual(await ask(), unavailable(operation), name);
    assert.equal(reads.counts[name], nonceRead ? 0 : 1, `${name} ${nonceRead ? 'is not made' : 'was reached'}`);
  }

  // A read that never settles: the caller's abort and the deadline each abort the signal it received.
  const hanging = (world, name) => {
    let reached;
    const called = new Promise((resolve) => { reached = resolve; });
    world.chain[name] = (...args) => { reached(args.at(-1)?.signal); return new Promise(() => {}); };
    return called;
  };
  for (const name of ['getAddressNonce', 'findTransferAtNonce']) {
    const { world, operation, ask } = await paidWorld(t, { nonceSlotProof: 'account', reported: null });
    takerReads(world, operation);
    let made = false;
    hanging(world, name).then(() => { made = true; });
    assert.deepEqual(await ask(), unavailable(operation), `${name} would never settle`);
    assert.equal(made, false, `${name} is not made`);
  }
  for (const name of ['observePassiveTransfer', 'getTransaction']) {
    for (const ending of ['abort', 'deadline']) {
      const { world, operation, ask } = await paidWorld(t);
      decisiveReads(world, [transfer(world, operation)]);
      const signalOf = hanging(world, name);
      if (ending === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
      const controller = new AbortController();
      const answer = ask({ signal: controller.signal });
      const signal = await signalOf;
      assert.ok(signal instanceof AbortSignal && !signal.aborted, `${name} received a live signal`);
      if (ending === 'abort') controller.abort(new Error('TEST-caller-abort')); else t.mock.timers.tick(8000);
      assert.deepEqual(await answer, unavailable(operation), `${name} ${ending}`);
      assert.equal(signal.aborted, true, `${name} ${ending} aborted the read's signal`);
      if (ending === 'deadline') t.mock.timers.reset();
    }
  }

  // Waits for the read under test and ends at once when the look-up settles before it.
  const untilRead = async (reached, answer) => {
    let settled = false;
    const mark = () => { settled = true; };
    answer.then(mark, mark);
    while (!reached()) {
      assert.equal(settled, false, 'the look-up settled before the read under test');
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  // Late answers from chain doubles that ignore the signal start no further read.
  const late = await paidWorld(t, { nonceSlotProof: 'account' });
  const lateReads = takerReads(late.world, late.operation);
  let settle;
  late.world.chain.observePassiveTransfer = () => new Promise((resolve) => { settle = resolve; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lateAnswer = late.ask();
  await untilRead(() => settle, lateAnswer);
  t.mock.timers.tick(8000);
  assert.deepEqual(await lateAnswer, unavailable(late.operation), 'the deadline');
  t.mock.timers.reset();
  settle({ status: 'not-found' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([lateReads.counts.getTransaction, lateReads.counts.getAddressNonce, lateReads.counts.findTransferAtNonce], [0, 0, 0], 'a late observation starts no further read');

  const lateSlot = await paidWorld(t, { reported: null, nonceSlotProof: 'account' });
  const lateSlotReads = takerReads(lateSlot.world, lateSlot.operation);
  let settleSlot;
  lateSlot.world.chain.findTransferAtNonce = () => new Promise((resolve) => { settleSlot = resolve; });
  assert.deepEqual(await lateSlot.ask(), unavailable(lateSlot.operation), 'no reported transfer');
  assert.equal(settleSlot, undefined, 'no slot read is made');
  assert.equal(lateSlotReads.counts.observePassiveTransfer, 0, 'no passive transfer read is made');

  const lateTx = await paidWorld(t, { nonceSlotProof: 'account' });
  const lateTxReads = decisiveReads(lateTx.world, [transfer(lateTx.world, lateTx.operation), transfer(lateTx.world, lateTx.operation, { hash: TAKER, payee: OTHER_ADDRESS, amountOs: '1000000000' })],
    { accountNonce: NONCE + 1, slot: { status: 'found', hash: TAKER } });
  let settleTx;
  lateTx.world.chain.getTransaction = () => new Promise((resolve) => { settleTx = resolve; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lateTxAnswer = lateTx.ask();
  await untilRead(() => settleTx, lateTxAnswer);
  t.mock.timers.tick(8000);
  assert.deepEqual(await lateTxAnswer, unavailable(lateTx.operation), 'late transaction deadline');
  t.mock.timers.reset();
  settleTx(null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lateTxReads.counts.getAddressNonce, 0, 'a late non-matching transaction answer starts no nonce read');

  // A row moved, a coordinate changed or the hold landing while a read is in flight.
  const changes = [
    ['a status move', (world, operation) => world.ops.transition(operation.id, operation.status, 'payment_uncertain', { data: { reason: 'TEST-moved' } }), true],
    ['a coordinate change', (world, operation) => world.coordinates.recordObservation(operation.id, { status: 'pending', txHash: HASH }, false, HASH), true],
    ['a hold landing', () => setPurchaseAdmission('held'), false],
  ];
  for (const [label, change, rowChanged] of changes) {
    const { world, operation, ask } = await paidWorld(t);
    decisiveReads(world, [transfer(world, operation)]);
    const read = world.chain.getTransaction, before = world.rows();
    let changed = false;
    world.chain.getTransaction = async (...args) => { change(world, operation); changed = true; return read(...args); };
    assert.deepEqual(await ask(), unavailable(operation), label);
    assert.equal(changed, true, `${label} landed during the read`);
    assert.equal(world.rows() !== before, rowChanged, `${label} ${rowChanged ? 'changed' : 'left'} the retained rows`);
    setPurchaseAdmission('testnet-tp1');
  }
});

test('a per-call timeoutMs bounds only its own payment read, refuses malformed values with zero reads and yields to signal', async (t) => {
  admitted(t);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const track = (promise) => { let done = false; promise.finally(() => { done = true; }); return async () => { await flush(); return done; }; };

  // Scripted observePassiveTransfer: each call records its signal and waits on its own resolver.
  const scriptedWorld = async () => {
    const w = await paidWorld(t);
    const tx = transfer(w.world, w.operation);
    const reads = decisiveReads(w.world, [tx]);
    const calls = [], waiters = [];
    const notify = () => { while (waiters.length && calls.length >= waiters[0].count) waiters.shift().resolve(); };
    w.world.chain.observePassiveTransfer = (_hash, options) => {
      let resolve;
      const promise = new Promise((res) => { resolve = res; });
      calls.push({ signal: options?.signal, resolve: () => resolve(tx.observation) });
      notify();
      return promise;
    };
    const awaitCalls = (count, pending) => {
      if (calls.length >= count) return Promise.resolve();
      const reached = new Promise((resolve) => { waiters.push({ count, resolve }); });
      return Promise.race([reached, ...pending.map((p) => p.then((value) => { throw new Error(`call settled before reaching chain read: ${JSON.stringify(value)}`); }))]);
    };
    return { ...w, reads, calls, awaitCalls };
  };

  await t.test('malformed timeoutMs values and accessors are refused with zero chain reads', async () => {
    const { world, operation, request } = await paidWorld(t);
    const { counts } = decisiveReads(world, [transfer(world, operation)]);
    const { service } = world;
    const badValues = [0, -0, -1, -100, 0.5, 1.5, 59999.9, '1000', '60000', '', 60001, 120000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, true, false, {}, [1000], 1000n];
    for (const timeoutMs of badValues) {
      await assert.rejects(service.verifyDealPassive({ ...request, timeoutMs }), typeError('passive_request_invalid'), `service ${String(timeoutMs)}`);
      await assert.rejects(verifyDealPassive({ service, ...request, timeoutMs }), typeError('passive_request_invalid'), `root ${String(timeoutMs)}`);
    }
    let getterCalls = 0;
    const accessors = [
      ['own getter', (base) => ({ ...base, get timeoutMs() { getterCalls++; return 5000; } })],
      ['own non-enumerable getter', (base) => Object.defineProperty({ ...base }, 'timeoutMs', { get() { getterCalls++; return 5000; }, enumerable: false })],
      ['own non-enumerable data', (base) => Object.defineProperty({ ...base }, 'timeoutMs', { value: 5000, enumerable: false })],
      ['own setter', (base) => ({ ...base, set timeoutMs(_) {} })],
      ['inherited getter', (base) => Object.assign(Object.create({ get timeoutMs() { getterCalls++; return 5000; } }), base)],
      ['inherited data', (base) => Object.assign(Object.create({ timeoutMs: 5000 }), base)],
    ];
    for (const [label, build] of accessors) {
      await assert.rejects(service.verifyDealPassive(build(request)), typeError('passive_request_invalid'), `service ${label}`);
      await assert.rejects(verifyDealPassive(build({ service, ...request })), typeError('passive_request_invalid'), `root ${label}`);
    }
    assert.equal(getterCalls, 0, 'refused timeoutMs accessors are never invoked');
    assert.deepEqual(counts, NO_READS, 'refused timeoutMs makes zero chain reads');
    for (const timeoutMs of [1, 60000, undefined]) {
      assert.deepEqual(await verifyDealPassive({ service, ...request, timeoutMs }), verified(operation), `valid ${String(timeoutMs)}`);
    }
  });

  await t.test('a shorter timeoutMs ends at its own limit and starts no further node call', async (st) => {
    const w = await scriptedWorld();
    const beforeRows = w.world.rows();
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const answer = w.ask({ timeoutMs: 500 });
    const done = track(answer);
    await w.awaitCalls(1, [answer]);
    st.mock.timers.tick(499);
    assert.equal(await done(), false, 'still waiting before shorter timeoutMs');
    assert.equal(w.calls[0].signal.aborted, false);
    st.mock.timers.tick(1);
    assert.equal(await done(), true, 'ends at shorter timeoutMs');
    assert.deepEqual(await answer, unavailable(w.operation), 'ends at shorter timeoutMs');
    assert.equal(w.calls[0].signal.aborted, true);
    assert.equal(w.world.rows(), beforeRows);
    w.calls[0].resolve();
    await flush();
    assert.equal(w.reads.counts.getTransaction, 0, 'no further node call starts after shorter deadline');
  });

  await t.test('a longer timeoutMs waits past the service limit and the next call without it ends at the service limit', async (st) => {
    const w = await scriptedWorld();
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const longer = verifyDealPassive({ service: w.world.service, ...w.request, timeoutMs: 60000 });
    const longerDone = track(longer);
    await w.awaitCalls(1, [longer]);
    st.mock.timers.tick(8000);
    assert.equal(await longerDone(), false, 'longer timeoutMs still waits past service chainReadTimeoutMs');
    assert.equal(w.calls[0].signal.aborted, false);
    st.mock.timers.tick(51999);
    assert.equal(await longerDone(), false, 'longer timeoutMs still waits at 59,999 ms');
    w.calls[0].resolve();
    assert.deepEqual(await longer, verified(w.operation), 'longer call verifies after service limit');

    const longExpiry = w.ask({ timeoutMs: 60000 });
    const longExpiryDone = track(longExpiry);
    await w.awaitCalls(2, [longExpiry]);
    st.mock.timers.tick(59999);
    assert.equal(await longExpiryDone(), false, '60,000 ms call still waits at 59,999 ms');
    st.mock.timers.tick(1);
    assert.equal(await longExpiryDone(), true, '60,000 ms call ends at 60,000 ms');
    assert.deepEqual(await longExpiry, unavailable(w.operation), '60,000 ms call ends at 60,000 ms');
    assert.equal(w.calls[1].signal.aborted, true);

    const nextDefault = w.ask();
    const nextDone = track(nextDefault);
    await w.awaitCalls(3, [nextDefault]);
    st.mock.timers.tick(7999);
    assert.equal(await nextDone(), false, 'next call without timeoutMs still waits at 7,999 ms');
    st.mock.timers.tick(1);
    assert.equal(await nextDone(), true, 'next call without timeoutMs ends at service limit');
    assert.deepEqual(await nextDefault, unavailable(w.operation), 'next call without timeoutMs ends at service limit');
    assert.equal(w.calls[2].signal.aborted, true);
  });

  await t.test('concurrent calls on the same service keep their own limits', async (st) => {
    const w = await scriptedWorld();
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const concurrentLong = w.ask({ timeoutMs: 60000 });
    const concurrentDefault = w.ask();
    const concurrentShort = w.ask({ timeoutMs: 500 });
    const longDone = track(concurrentLong), defDone = track(concurrentDefault), shortDone = track(concurrentShort);
    await w.awaitCalls(3, [concurrentLong, concurrentDefault, concurrentShort]);
    const [callLong, callDef, callShort] = w.calls;
    st.mock.timers.tick(500);
    assert.deepEqual([await shortDone(), await defDone(), await longDone()], [true, false, false]);
    assert.deepEqual(await concurrentShort, unavailable(w.operation), 'concurrent short call ends at 500 ms');
    assert.deepEqual([callShort.signal.aborted, callDef.signal.aborted, callLong.signal.aborted], [true, false, false]);
    st.mock.timers.tick(7500);
    assert.equal(await defDone(), true, 'concurrent default call ends at 8,000 ms');
    assert.deepEqual(await concurrentDefault, unavailable(w.operation), 'concurrent default call ends at 8,000 ms');
    assert.deepEqual([callDef.signal.aborted, callLong.signal.aborted], [true, false]);
    assert.equal(await longDone(), false, 'concurrent long call still waits past 8,000 ms');
    callLong.resolve();
    assert.deepEqual(await concurrentLong, verified(w.operation), 'concurrent long call still verifies');
  });

  await t.test('the caller signal ends a long call at once and starts no further node call', async (st) => {
    const w = await scriptedWorld();
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const signalled = w.ask({ timeoutMs: 60000, signal: controller.signal });
    const sigDone = track(signalled);
    await w.awaitCalls(1, [signalled]);
    st.mock.timers.tick(10000);
    assert.equal(await sigDone(), false, 'signalled long call still waits past service limit');
    controller.abort(new Error('TEST-caller-abort'));
    assert.equal(await sigDone(), true, 'caller signal ends long call at once');
    assert.deepEqual(await signalled, unavailable(w.operation), 'caller signal ends long call at once');
    assert.equal(w.calls[0].signal.aborted, true);
    w.calls[0].resolve();
    await flush();
    assert.equal(w.reads.counts.getTransaction, 0, 'no further node call starts after caller abort');
  });

  await t.test('root verifyDealPassive accepts getter, hidden and inherited service while still refusing malformed timeoutMs before any chain read', async () => {
    const { world, operation, request } = await paidWorld(t);
    const { counts } = decisiveReads(world, [transfer(world, operation)]);
    const { service } = world;
    class ServiceRequest { get service() { return service; } }
    const shapes = [
      ['own getter service', () => ({ get service() { return service; }, ...request })],
      ['class getter service', () => Object.assign(new ServiceRequest(), request)],
      ['hidden service', () => Object.defineProperty({ ...request }, 'service', { value: service, enumerable: false })],
      ['inherited service', () => Object.assign(Object.create({ service }), request)],
    ];
    let badTimeoutGetters = 0;
    for (const [label, build] of shapes) {
      await assert.rejects(verifyDealPassive(Object.defineProperty(build(), 'timeoutMs', { get() { badTimeoutGetters++; return 5000; }, enumerable: true })),
        typeError('passive_request_invalid'), `${label} with timeoutMs getter`);
      await assert.rejects(verifyDealPassive(Object.assign(build(), { timeoutMs: 0 })),
        typeError('passive_request_invalid'), `${label} with out-of-range timeoutMs`);
    }
    assert.equal(badTimeoutGetters, 0, 'timeoutMs getter is never invoked');
    assert.deepEqual(counts, NO_READS, 'refused timeoutMs makes zero chain reads');
    for (const [label, build] of shapes) {
      assert.deepEqual(await verifyDealPassive(build()), verified(operation), label);
    }
  });
});

test('a deadline during the nonce read network check aborts it, starts no getAddressNonce and frees the connection', async (t) => {
  admitted(t);
  let inNonceRead = false, blockSignal, release, reached, heldGate = false;
  const arrived = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const taken = await paidWorld(t, {
    reported: null,
    nonceSlotProof: 'account',
    native: ({ signer }) => passiveNativeWorld({
      signer,
      payee: OTHER_ADDRESS,
      amount: '1000000000',
      onFetch: (message, signal) => {
        if (inNonceRead && message === 'getBlockByNumber' && !heldGate) {
          heldGate = true;
          blockSignal = signal;
          reached();
          return gate;
        }
        return undefined;
      },
    }),
  });
  const { native } = taken.world;
  t.after(() => { release(); return native.source.close(); });
  await native.seed();
  const reader = native.source.chainReader();
  for (const name of READS) taken.world.chain[name] = reader[name].bind(reader);
  taken.world.chain.getAddressNonce = (...args) => { inNonceRead = true; return reader.getAddressNonce(...args); };

  assert.deepEqual(await taken.ask(), unavailable(taken.operation));
  assert.equal(inNonceRead, false, 'the look-up makes no nonce read');
  const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(new Error('TEST-nonce-deadline')), 400);
  try {
    const answer = taken.world.chain.getAddressNonce(taken.world.wallet.address, { signal: deadline.signal });
    await Promise.race([arrived, answer.then((value) => { throw new Error(`settled before nonce network check: ${JSON.stringify(value)}`); })]);
    await assert.rejects(answer, error => error === deadline.signal.reason && error.message === 'TEST-nonce-deadline',
      'deadline ends the nonce read while it checks the network');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(blockSignal?.aborted, true, 'nonce read network check signal is aborted');
    assert.equal(native.held(), false, 'connection fence is released');
    assert.equal(native.fences.acquired, native.fences.released, 'every acquired connection fence was released');
    assert.equal(native.source.isWalletIdle(taken.world.wallet.address), true, 'wallet is idle after aborted nonce read');
    inNonceRead = false;
    await native.source.observeBinding();
  } finally {
    clearTimeout(timer);
    inNonceRead = false;
    release();
  }
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(native.calls.filter((name) => name === 'getAddressNonce').length, 0, 'no getAddressNonce starts after deadline');
  assert.equal(await reader.getAddressNonce(taken.world.wallet.address), NONCE + 1, 'getAddressNonce without options still works');
  assert.deepEqual(await taken.ask(), unavailable(taken.operation));

  // The public chain reader forwards signal on getAddressNonce too and still works without options.
  const pubCalls = [];
  let holdPubBlock = true, pubBlockSignal, pubBlockRelease, pubBlockReached;
  let holdPubNonce = false, pubNonceSignal, pubNonceRelease, pubNonceReached;
  const pubBlockArrived = new Promise((resolve) => { pubBlockReached = resolve; });
  const pubBlockGate = new Promise((resolve) => { pubBlockRelease = resolve; });
  const pubNonceArrived = new Promise((resolve) => { pubNonceReached = resolve; });
  const pubNonceGate = new Promise((resolve) => { pubNonceRelease = resolve; });
  const abortableFetch = (_url, options) => new Promise((resolve, reject) => {
    const { signal } = options;
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const { message } = JSON.parse(options.body).params[0];
    pubCalls.push(message);
    const finish = (response) => {
      signal.removeEventListener('abort', onAbort);
      resolve(new Response(JSON.stringify({ result: 200, response }), { headers: { 'content-type': 'application/json' } }));
    };
    if (message === 'getBlockByNumber' && holdPubBlock) {
      holdPubBlock = false;
      pubBlockSignal = signal;
      pubBlockReached();
      pubBlockGate.then(() => finish({ number: 0, status: 'confirmed', hash: IDENTITY }));
      return;
    }
    if (message === 'getAddressNonce' && holdPubNonce) {
      holdPubNonce = false;
      pubNonceSignal = signal;
      pubNonceReached();
      pubNonceGate.then(() => finish(NONCE + 1));
      return;
    }
    finish(message === 'getBlockByNumber' ? { number: 0, status: 'confirmed', hash: IDENTITY } : NONCE + 1);
  });
  t.after(() => { pubBlockRelease(); pubNonceRelease(); });
  const publicReader = createDemosPublicChainReader({ rpcUrl: 'https://rpc.invalid/', network: 'testnet', pinnedIdentity: IDENTITY, fetchImpl: abortableFetch });
  const firstController = new AbortController();
  const abortedDuringIdentity = publicReader.getAddressNonce(taken.world.wallet.address, { signal: firstController.signal });
  abortedDuringIdentity.catch(() => {});
  await pubBlockArrived;
  firstController.abort(new Error('TEST-public-nonce-identity-abort'));
  assert.equal(pubBlockSignal?.aborted, true, 'public reader aborted pinned identity check for getAddressNonce');
  await assert.rejects(abortedDuringIdentity, { message: 'TEST-public-nonce-identity-abort' });
  pubBlockRelease();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(pubCalls.filter((name) => name === 'getAddressNonce').length, 0, 'public reader starts no getAddressNonce after abort');
  assert.equal(await publicReader.getAddressNonce(taken.world.wallet.address), NONCE + 1, 'public reader getAddressNonce without options still works');
  holdPubNonce = true;
  const secondController = new AbortController();
  const abortedDuringNonce = publicReader.getAddressNonce(taken.world.wallet.address, { signal: secondController.signal });
  abortedDuringNonce.catch(() => {});
  await pubNonceArrived;
  secondController.abort(new Error('TEST-public-nonce-abort'));
  assert.equal(pubNonceSignal?.aborted, true, 'public reader aborted in-flight getAddressNonce');
  await assert.rejects(abortedDuringNonce, { message: 'TEST-public-nonce-abort' });
  pubNonceRelease();
});

test('a provider that mimics the local account answers is refused for a package-created service', async (t) => {
  admitted(t);
  let provider = 'mimic';
  const accountsFor = (accounts) => ({ mimic: { accountId: accounts.accountId, listWallets: (id) => accounts.listWallets(id) }, spread: { ...accounts }, real: accounts })[provider];
  const { world, operation, request } = await paidWorld(t, { accountsFor });
  const { counts } = decisiveReads(world, [transfer(world, operation)]);
  await assert.rejects(world.service.verifyDealPassive(request), notFound, 'a provider with the same answers');
  provider = 'spread';
  await assert.rejects(world.rebuild().service.verifyDealPassive(request), notFound, 'a spread copy of the real account');
  assert.deepEqual(counts, NO_READS);
  provider = 'real';
  assert.deepEqual(await world.rebuild().service.verifyDealPassive(request), verified(operation), 'the same purchase through the real local account');
});

test('held, passive-only and admitted services answer unavailable, unavailable and decisive after authentication', async (t) => {
  t.after(() => setPurchaseAdmission('held'));
  const answers = async (world, operation, request) => {
    await assert.rejects(world.service.verifyDealPassive({ ...request, accountId: `local:${OTHER_ADDRESS}` }), notFound);
    return [await world.service.verifyDealPassive(request), await verifyDealPassive({ service: world.service, ...request })];
  };
  for (const stopped of [undefined, () => true]) {
    const label = stopped ? 'stopped' : 'running';
    const held = await paidWorld(t, { stopped }), passiveOnly = await paidWorld(t, { stopped, passiveOnly: true });
    const heldReads = decisiveReads(held.world, [transfer(held.world, held.operation)]), passiveReads = decisiveReads(passiveOnly.world, [transfer(passiveOnly.world, passiveOnly.operation)]);
    assert.deepEqual(await answers(held.world, held.operation, held.request), [unavailable(held.operation), unavailable(held.operation)], `held ${label}`);
    assert.deepEqual(await answers(passiveOnly.world, passiveOnly.operation, passiveOnly.request), [unavailable(passiveOnly.operation), unavailable(passiveOnly.operation)], `passive-only ${label}`);
    setPurchaseAdmission('testnet-tp1');
    const open = await paidWorld(t, { stopped });
    decisiveReads(open.world, [transfer(open.world, open.operation)]);
    assert.deepEqual(await answers(open.world, open.operation, open.request), [verified(open.operation), verified(open.operation)], `admitted ${label}`);
    assert.deepEqual(await passiveOnly.world.service.verifyDealPassive(passiveOnly.request), unavailable(passiveOnly.operation), `passive-only stays unavailable once admitted, ${label}`);
    setPurchaseAdmission('held');
    assert.deepEqual([heldReads.counts, passiveReads.counts], [NO_READS, NO_READS], label);
  }

  // The protocol's buyer-access refusal is the answer, before any read.
  admitted(t);
  const refusal = new OperationError('buyer_access_closed', 'TEST buyer access refused');
  let refusing = true;
  const { world, operation, request } = await paidWorld(t, { buyerAccess: { assertWallet() { if (refusing) throw refusal; } } });
  const { counts } = decisiveReads(world, [transfer(world, operation)]);
  const rows = world.rows(), tables = world.tableCounts();
  await assert.rejects(world.service.verifyDealPassive(request), (error) => error === refusal);
  assert.deepEqual(counts, NO_READS);
  assert.equal(world.rows(), rows);
  assert.deepEqual(world.tableCounts(), tables);
  refusing = false;
  assert.deepEqual(await world.service.verifyDealPassive(request), verified(operation), 'the same world without the refusal');
});

test('the installed package binds the passive stage reader to a held service', (t) => {
  // The held service is the packed client re-held: a copy whose purchase hold constant is 'held'.
  const { app, run } = installPackedPair(t, { clientDir: copyWithAdmission(t, 'held'), installedDependencyGraph: true });
  writeFileSync(join(app, 'passive.mjs'), `
    import { DatabaseSync } from 'node:sqlite';
    import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
    const client = await import('@kynesyslabs/dacs-client');
    const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-authority', connectionId: 'TEST-connection' };
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => ({ local: { ...scope.local },
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-authority', sessionId: scope.sessionId, participants: [] }) });
    const admission = { binding, currentLocal: () => ({ ...local }) };
    const db = new DatabaseSync(':memory:');
    db.exec(client.PURCHASE_STATE_SCHEMA);
    const store = client.createSqlitePurchaseStore(), identity = 'f'.repeat(64);
    const accounts = client.createLocalPurchaseAccount({ db, store, wallet: '0x' + 'b'.repeat(64) });
    const wallet = accounts.listWallets(accounts.accountId)[0].address, payee = '0x' + 'c'.repeat(64);
    const ops = client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86400000 });
    const coordinates = client.createCoordinateStore({ db });
    const domain = { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: identity };
    const { operation } = ops.createIdempotent({ accountId: accounts.accountId, kind: 'purchase', idempotencyKey: 'TEST-paid', request: {}, status: 'broadcast_reported',
      terms: { buyer: { accountId: accounts.accountId, wallet }, seller: { claim: 'TEST-seller', payee }, price: { amount: '2.5', amountOs: '2500000000' }, network: 'testnet',
        rail: 'demos-native:DEM', listing: { listingId: 'TEST-listing', version: 1, contentHash: identity }, domain },
      termsHash: identity, state: { protocol: {} }, expiresAt: new Date(Date.now() + 3600000).toISOString() });
    coordinates.save({ operationId: operation.id, kind: 'native-dem-transfer', network: 'testnet', from: wallet, nonceFence: 6, expectedNonce: 7, target: payee, amountOs: '2500000000', payload: {} });
    coordinates.reportHash(operation.id, 'a'.repeat(64));
    let reads = 0;
    const read = async () => { reads++; throw new Error('TEST no chain read'); };
    const chain = { network: 'testnet', pinnedIdentity: identity, getTransactionFees: async () => 1n, networkIdentity: read, observePassiveTransfer: read, getTransaction: read, getAddressNonce: read, findTransferAtNonce: read };
    const request = { accountId: accounts.accountId, operationId: operation.id, stage: 'payment' };
    const answers = {};
    for (const stopped of [undefined, () => true]) {
      for (const passiveOnly of [false, true]) {
        const service = client.createPurchaseService({ db, ops, coordinates, accounts, chain, store, config: {}, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, admission,
          feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, ...(stopped ? { stopped } : {}), ...(passiveOnly ? { passiveOnly } : {}) });
        const label = (passiveOnly ? 'passive-only' : 'held') + (stopped ? ' stopped' : '');
        answers[label] = [await client.verifyDealPassive({ service, ...request }), await service.verifyDealPassive(request)];
      }
    }
    const foreign = await client.verifyDealPassive({ service: { verifyDealPassive: async () => ({ status: 'verified' }) }, ...request }).catch((error) => error.constructor.name + ':' + error.message);
    console.log(JSON.stringify({ answers, foreign, reads, operationId: operation.id }));
  `);
  const { answers, foreign, reads, operationId } = JSON.parse(run(process.execPath, ['passive.mjs'], app));
  const held = { status: 'unavailable', stage: 'payment', operationId };
  assert.deepEqual(answers, { held: [held, held], 'passive-only': [held, held], 'held stopped': [held, held], 'passive-only stopped': [held, held] });
  assert.equal(foreign, 'TypeError:passive_service_invalid');
  assert.equal(reads, 0);
});
