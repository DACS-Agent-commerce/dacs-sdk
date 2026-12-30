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




test('a confirmed other transaction at the reserved nonce cannot prove the outcome of this purchase\'s own payment', async (t) => {
  admitted(t);
  const proven = { reported: null, nonceSlotProof: 'account' };
  const taken = await paidWorld(t, proven);
  const { counts } = takerReads(taken.world, taken.operation);
  assert.deepEqual(await taken.ask(), unavailable(taken.operation));
  assert.deepEqual(counts, { networkIdentity: 1, observePassiveTransfer: 0, getTransaction: 0, getAddressNonce: 0, findTransferAtNonce: 0 });
  const sendOf = (amount) => ['native', { nativeOperation: 'send', args: ['TEST-payee', amount] }];
  const wholeDem = await paidWorld(t, proven);
  takerReads(wholeDem.world, wholeDem.operation, { content: { amount: 1, data: sendOf('1000000000') } });
  assert.equal((await wholeDem.ask()).status, 'unavailable', 'content.amount as a whole number of DEM names the send\'s own amount');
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

test('the native source answers unavailable when another retained transfer took the reserved nonce', async (t) => {
  admitted(t);
  const taken = await paidWorld(t, { reported: null, nonceSlotProof: 'account', native: ({ signer }) => passiveNativeWorld({ signer, payee: OTHER_ADDRESS, amount: '1000000000' }) });
  const { native } = taken.world;
  t.after(() => native.source.close());
  await native.seed();
  const reader = native.source.chainReader();
  for (const name of READS) taken.world.chain[name] = reader[name].bind(reader);
  assert.deepEqual(await taken.ask(), unavailable(taken.operation));
  assert.deepEqual(native.writes, []);
  assertNoEffects(taken.world);
});
