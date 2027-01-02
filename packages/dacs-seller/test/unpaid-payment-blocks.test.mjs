// An unpaid order gives its place back only when every block of its payment window was read and none can hold its payment. The watcher,
// the proof and the seller's database are the product's. The node answers in the forms of the clean build 1.0.0-rc.35: its block, status
// and body forms come from test/helpers/node-transaction-answer.mjs, its version and fork states from helpers/asked-line-world.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { nativePaymentContent, nodeInclusionAnswer, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { scriptedChain, windowNetworkInfo } from './helpers/asked-line-world.mjs';
import { buyer, seller, testWallet } from './helpers/protocol-fixture.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { watchUnpaidCommitments } from '../src/devnet-demo/unpaid-commitment.mjs';

const jobId = '01M5YKPJG0248H248H248H248H', otherJob = '01M5YKPJG048H248H248H248H2', stranger = testWallet(33);
const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: sha256Hex('listing') };
const routes = [paths.context, paths.proposals, paths.commitments], profile = {}, now = () => 10_000_000;
const AGREED = 1, COMMITTED = 2, MARK = 200, DEADLINE = 100_000, PRICE = '1000000000';
const digest = value => sha256Hex(canonicalize(value));
const signed = (wallet, content) => signedTransaction(content, text => '0x' + wallet.signBytes(Buffer.from(text)).toString('hex'));

// One order whose payment window ends at block `mark`. `put(tx, block, hidden)` lists a transaction in a block; a hidden one is in no
// account history and uses no number that the node names. `sweep()` is one turn of the watcher, `restart()` another program over the same
// journal and database.
function unpaidOrder(t, { mark = MARK } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-unpaid-blocks-')), node = scriptedChain({ head: mark }), chain = new Map();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: node.identity };
  const create = (wallet, nonce, data, to = `stor-${sha256Hex(wallet.address + nonce).slice(0, 40)}`) => signed(wallet, signedCreateContent({
    type: 'storageProgram', from: wallet.address, to, nonce, timestamp: 1, data: ['storageProgram', { storageAddress: to, ...data }],
    network: pins.network, chainIdentity: pins.chainIdentity }, { referenceBlock: 1, addressLast: wallet === buyer }));
  const put = (tx, block, hidden = false) => { chain.set(tx.hash, { tx, block, hidden }); return tx; };
  const pay = ({ from = buyer, to = seller.address, amount = PRICE, nonce = 2, block, hidden }) =>
    put(signed(from, nativePaymentContent({ from: from.address, to, amount, nonce, timestamp: 50 })), block, hidden);

  const price = { amount: '1', currency: 'DEM' };
  const agreementOf = (job, payer) => ({ jobId: job, listingRef: listingPin, parties: [{ role: 'buyer', primaryClaim: payer.claim }, { role: 'seller', primaryClaim: seller.claim }],
    terms: { payoutBindings: [{ payeeAddress: seller.address }], price, deadline: DEADLINE } });
  const agreement = agreementOf(jobId, buyer), agreementHash = contentHash(agreement), record = { jobId, agreementHash }, logicalAddress = 'TEST-commitment';
  const agreed = put(create(buyer, 1, { programName: 'TEST-agreement' }), AGREED);
  const committed = put(create(seller, 1, { programName: 'TEST-commitment', data: record, metadata: { logicalAddress, artifactBinding: { writer: seller.claim } } }), COMMITTED);
  const agreementAnchor = { nativeAddress: agreed.content.to, txRef: { kind: 'storage-program', address: agreed.content.to, writeTxHash: agreed.hash } };
  const receipt = { writer: seller.claim, contentHash: contentHash(record), logicalAddress, nativeAddress: committed.content.to,
    transactionRef: { value: committed.hash }, blockRef: { id: node.blockHash(COMMITTED), height: String(COMMITTED) } };
  const commitment = { logicalAddress, committedAt: 1, record, agreementHash, anchorReceipt: receipt,
    anchorTxRef: { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: committed.hash } };
  const sessions = new Map([[jobId, { jobId, stage: 'committed', settlementBound: false, agreement, agreementHash, agreementAnchor,
    buyerBundle: { presentedBy: buyer.claim }, commitment }]]), settled = new Map();
  const agent = { durableSessionOf: job => sessions.get(job), retainsPaymentWork: () => false, holdsRecordedPayment: () => false, keepPaymentToCheck: async () => true,
    settlementJob: id => settled.get(id), retainsPaymentClaim: () => true, revalidateCompletedAnswer: async () => {} };
  const binding = wireOperationBinding({ profile, buyer: buyer.claim, agreementHash }), payments = new Map();
  const answer = { state: 'completed', binding, outcome: { status: 200, text: JSON.stringify({ status: 'committed', address: logicalAddress }) } };
  const inspectOperation = ({ jobId: job, path }) => path === paths.payments ? payments.get(job) ?? { state: 'none' } : routes.includes(path) ? answer : { state: 'none' };

  const content = committed.content, key = commitmentKey(content), input = { writer: seller.claim, logicalAddress, artifact: record, artifactKind: 'FinalityCommitmentRecord' };
  const journal = { row: { stage: 'verified', input, inputHash: digest(input), hash: committed.hash, receipt, signedProjection: { hash: committed.hash, content }, transaction: { content } } };
  let tail = Promise.resolve();
  const artifacts = {
    get: async () => structuredClone(journal.row),
    withWalletLock: (_, work) => { const result = tail.then(work); tail = result.catch(() => {}); return result; },
    put: async (_, value) => { journal.row = JSON.parse(JSON.stringify(value)); },
    usage: describe => ({ rows: [{ key, facts: describe(key, structuredClone(journal.row)) }] }),
  };
  const turn = { signal: t.signal, check() {}, read: async work => { order.result = await work(); return order.result; }, progress() {} };
  let store, db, watch, capacity;
  const open = () => {
    store = createSellerTransportStore({ path: join(dir, 'transport.sqlite'), now, contextSessionState: () => 'aborted-by-self',
      wireOperationView: target => ({ ...inspectOperation(target), closed: target.path === paths.commitments && watch?.ended(target.jobId) === true }),
      keepsPurchase: () => true, retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true });
    ({ db } = sellerStoreInternals(store));
    capacity = createPurchaseCapacity({ store, sessionState: sellerStoreInternals(store).sessionState, now });
    watch = watchUnpaidCommitments({ agent, db, admissionRecord: () => ({ jobId, seller: seller.claim, buyer: buyer.claim, state: 'settled', admittedAt: 1, contextOutcome: 'success' }),
      inspectOperation, profile, seller: seller.claim, now, held: () => true });
  };
  open();
  t.after(() => store.close());
  const pin = JSON.stringify(listingPin), run = (sql, ...args) => db.prepare(sql).run(...args), { transaction } = sellerStoreInternals(store);
  transaction(() => {
    run('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)', jobId, buyer.claim, seller.claim, pin);
    run('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)', jobId, buyer.claim, seller.claim, pin, agreementHash);
    run('INSERT INTO peer_jobs VALUES (?, ?)', jobId, JSON.stringify({ jobId, buyer: buyer.claim, seller: seller.claim, listingPin, agreementHash }));
    run("INSERT INTO kit_purchase_profiles VALUES (?, '{}', 1)", jobId);
    run("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)", jobId, buyer.claim,
      JSON.stringify({ jobId, seller: seller.claim, buyer: buyer.claim, listingPin, cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
    capacity.allocateWithin({ jobId, buyer: buyer.claim, seller: seller.claim, listingPin });
    for (const path of routes) {
      run("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, 1, 'new', NULL, 1)",
        sha256Hex(path), buyer.claim, jobId, wireOperationId({ jobId, seller: seller.claim, path }), path, sha256Hex('request ' + path));
      run("INSERT INTO kit_reservation_results VALUES (?, '{}')", sha256Hex(path));
    }
  });

  const order = { node, chain, journal, pay, put, create, override: () => undefined, get closing() { return journal.row.unpaidClose; } };
  // What the node names for the buyer's account: a hidden transaction is missing here and stays in its block.
  const account = () => [...chain.values()].filter(({ tx, hidden, block }) => !hidden && block <= node.head && tx.content.from === buyer.address);
  node.answer = (message, data) => {
    const other = order.override(message, data);
    if (other !== undefined) return other;
    const own = chain.get(data?.hash);
    if (message === 'getBlockByNumber' && data.blockNumber > 0) {
      const number = data.blockNumber;
      return number > node.head ? null : { number, status: 'confirmed', hash: node.blockHash(number), content: { timestamp: number < mark ? 50 : DEADLINE / 1000,
        previousHash: node.blockHash(number - 1), ordered_transactions: [...chain.values()].filter(({ block }) => block === number).map(({ tx }) => tx.hash) } };
    }
    if (own && message === 'getTransactionStatus') return nodeInclusionAnswer({ blockNumber: own.block });
    if (own && message === 'getTxByHash') return nodeTransactionAnswer(own.tx, { blockNumber: own.block });
    if (message === 'getAddressNonce') return Math.max(0, ...account().map(({ tx }) => tx.content.nonce));
    if (message === 'getTransactionHistory') {
      return account().sort((left, right) => right.tx.content.nonce - left.tx.content.nonce)
        .map(({ tx, block }) => nodeTransactionAnswer(tx, { blockNumber: block })).slice(data.start, data.start + data.limit);
    }
    return undefined;
  };
  const count = sql => db.prepare(sql).pluck().get();
  return Object.assign(order, {
    // The transfer `tx` is the settled payment of another order by `payer`.
    settle(tx, payer, block) {
      const other = agreementOf(otherJob, payer), otherHash = contentHash(other);
      run('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)', tx.hash, otherJob, wireOperationId({ jobId: otherJob, seller: seller.claim, path: paths.payments }));
      settled.set('demos:' + tx.hash, otherJob);
      sessions.set(otherJob, { jobId: otherJob, settlementBound: true, agreement: other, agreementHash: otherHash, nativeEvidenceWork: { txHash: tx.hash,
        intake: { disposition: 'verified', fulfilment: 'claim', settlementId: 'demos:' + tx.hash, settlementIdentity: { txHash: tx.hash, blockNumber: block } } } });
      payments.set(otherJob, { state: 'completed', binding: wireOperationBinding({ profile, buyer: payer.claim, agreementHash: otherHash }), outcome: { status: 200, text: '{}' } });
    },
    async sweep() {
      await watch.check({ key, row: structuredClone(journal.row), artifacts, pins, chain: { ...node.proof, checkRoute: async () => node.connectionId } }, turn).catch(error => { order.stopped = error; });
      sellerStoreInternals(store).closeUnpaidOrder(watch.lineFor);
      sellerStoreInternals(store).retireSlots(now(), jobId, { capacity: true, jobs: [] });
    },
    restart() { store.close(); open(); },
    // The closing mark, then its whole window.
    async mark() {
      await order.sweep();
      assert.equal(order.closing?.closingBlock.number, mark, `${JSON.stringify(order.result)} ${String(order.stopped?.stack)}`);
      node.head += 16;
    },
    // [the place is back, live units, lines of closed orders]
    place: () => [store.jobSlotReleased(jobId), count("SELECT count(*) FROM kit_allocations WHERE state = 'live'"), count('SELECT count(*) FROM kit_unpaid_order_lines')],
    // What recognises the order and lets a later payment be served.
    kept: () => ['kit_job_holds', 'kit_job_owners', 'kit_context_admissions', 'kit_purchase_profiles'].map(table => count(`SELECT count(*) FROM ${table}`)),
  });
}
const HELD = [false, 1, 0], RETURNED = [true, 0, 1];

// Nothing is freed while `held`, over further turns and a restart. `clear`, if given, makes the answer clear, and the place comes back once.
async function heldThenOnce(order, { restart, clear }) {
  for (let turn = 0; turn < 3; turn++) {
    await order.sweep();
    assert.deepEqual(order.place(), HELD);
    assert.equal(order.closing.digest, undefined);
    if (restart) order.restart();
  }
  if (!clear) return;
  clear();
  await freedOnce(order, { restart });
}
async function freedOnce(order, { restart, turns = 1 } = {}) {
  for (let turn = 1; turn < turns; turn++) {
    await order.sweep();
    assert.deepEqual(order.place(), HELD);
    if (restart) order.restart();
  }
  await order.sweep();
  assert.deepEqual(order.place(), RETURNED, `${JSON.stringify(order.result)} ${String(order.stopped?.stack)} ${JSON.stringify(order.closing)}`);
  const { closing } = order;
  assert.deepEqual(closing.blocks.forks, { l2psSettlement: 0, referenceBlockRoom10: true });
  assert.deepEqual([closing.blocks.number, closing.blocks.hash], [closing.closingBlock.number, closing.closingBlock.hash]);
  if (restart) order.restart();
  await order.sweep();
  assert.deepEqual(order.place(), RETURNED);
  assert.deepEqual(order.closing, closing);
  assert.deepEqual(order.kept(), [1, 1, 1, 1]);
}

const forksOf = change => ({ ...windowNetworkInfo().forks, ...change });
const GATE = { l2psGate: { activated: true, activationHeight: 0 } }, OFF = { activated: false, activationHeight: null };
// A changed fork answer belongs to another node, so each change of it comes over another connection.
const shows = (order, forks, nodeVersion) => { order.node.forks = forks; order.node.connectionId += '+'; order.override = message => message === 'getNetworkInfo' && nodeVersion ? { ...windowNetworkInfo(), forks, nodeVersion } : undefined; };

for (const restart of [false, true]) {
  const when = restart ? 'across restart' : 'while running';
  test(`no payment in the window: the place comes back once, ${when}`, async t => {
    const order = unpaidOrder(t);
    await order.mark();
    await freedOnce(order, { restart });
  });

  // The seller never delivers for another wallet's transfer, but it has the money: a person has to look at it.
  for (const [label, payment] of Object.entries({
    'another wallet paid the exact price': { from: stranger, nonce: 7, block: 90 },
    'another wallet paid the exact price in the last block': { from: stranger, nonce: 7, block: MARK },
    'the buyer paid in the last block': { block: MARK },
    'the buyer paid another amount': { block: 90, amount: '5' },
    'the number is unused but a block lists the payment': { block: 90, hidden: true },
    'the number is unused but the last block lists the payment': { block: MARK, hidden: true },
  })) {
    test(`${label}: the place stays held, ${when}`, async t => {
      const order = unpaidOrder(t);
      order.pay(payment);
      await order.mark();
      await heldThenOnce(order, { restart });
    });
  }

  for (const [label, arrange] of Object.entries({
    'another wallet sent the seller another amount': order => order.pay({ from: stranger, nonce: 7, block: 90, amount: '5' }),
    'another wallet paid someone else the same price': order => order.pay({ from: stranger, to: buyer.address, nonce: 7, block: 90 }),
    'the buyer used the number to pay someone else': order => order.pay({ to: stranger.address, block: 90 }),
    'the buyer used the number for a storage write': order => order.put(order.create(buyer, 2, { programName: 'TEST-other' }), 90),
    'another order settled the other wallet\'s payment': order => order.settle(order.pay({ from: stranger, nonce: 7, block: 90 }), stranger, 90),
  })) {
    test(`${label}: the place comes back once, ${when}`, async t => {
      const order = unpaidOrder(t);
      arrange(order);
      await order.mark();
      await freedOnce(order, { restart });
    });
  }

  for (const [label, fault] of Object.entries({
    'a block is missing': (message, data) => message === 'getBlockByNumber' && data.blockNumber === 77 ? null : undefined,
    'a block names another predecessor': (message, data) => message === 'getBlockByNumber' && data.blockNumber === 77
      ? { number: 77, status: 'confirmed', hash: 'c'.repeat(64), content: { timestamp: 50, previousHash: 'd'.repeat(64), ordered_transactions: [] } } : undefined,
    'a listed transaction cannot be read': (message, data, hash) => message === 'getTxByHash' && data.hash === hash ? null : undefined,
  })) {
    test(`${label}: held, then the place comes back once, ${when}`, async t => {
      const order = unpaidOrder(t), { hash } = order.pay({ from: stranger, to: buyer.address, nonce: 7, block: 90 });
      await order.mark();
      order.override = (message, data) => fault(message, data, hash);
      await heldThenOnce(order, { restart, clear: () => { order.override = () => undefined; } });
    });
  }

  for (const [label, forks, version] of [
    ['only l2psGate is active', forksOf({ l2psSettlement: OFF, ...GATE })],
    ['neither fork is active', forksOf({ l2psSettlement: OFF, l2psGate: OFF })],
    ['the settlement started after block 0', forksOf({ l2psSettlement: { activated: true, activationHeight: 1 } })],
    ['the settlement fact is missing', Object.fromEntries(Object.entries(forksOf({})).filter(([name]) => name !== 'l2psSettlement'))],
    ['the node is an unknown build', forksOf({}), { version: '9.9.9', commit: 'e'.repeat(40), dirty: false }],
    ['the node is a modified copy of the known build', forksOf({}), { ...windowNetworkInfo().nodeVersion, dirty: true }],
  ]) {
    test(`${label}: held, then the place comes back once, ${when}`, async t => {
      const order = unpaidOrder(t);
      await order.mark();
      shows(order, forks, version);
      await heldThenOnce(order, { restart, clear: () => shows(order, forksOf({})) });
    });
  }

  test(`the settlement fact is missing and the buyer used the number to pay someone else: held, then the place comes back once, ${when}`, async t => {
    const order = unpaidOrder(t), forks = forksOf(GATE);
    delete forks.l2psSettlement;
    order.pay({ to: stranger.address, block: 90 });
    await order.mark();
    shows(order, forks);
    await heldThenOnce(order, { restart, clear: () => shows(order, forksOf({})) });
  });

  test(`a window of more than 200 blocks is read over turns, each block once, ${when}`, async t => {
    const order = unpaidOrder(t, { mark: 450 }), read = [];
    await order.mark();
    order.override = (message, data) => { if (message === 'getBlockByNumber') read.push(data.blockNumber); };
    await order.sweep();
    assert.equal(order.closing.blocks.number, 200);
    assert.deepEqual(order.place(), HELD);
    if (restart) order.restart();
    read.length = 0;
    await order.sweep();
    assert.equal(order.closing.blocks.number, 400);
    assert.deepEqual(read.filter(number => number > 20 && number < 200), []);
    if (restart) order.restart();
    await freedOnce(order, { restart });
  });

  test(`a fork fact that changes between two turns of a long window holds it, ${when}`, async t => {
    const order = unpaidOrder(t, { mark: 450 });
    await order.mark();
    await order.sweep();
    assert.equal(order.closing.blocks.number, 200);
    if (restart) order.restart();
    shows(order, forksOf({ referenceBlockRoom10: { activated: false, activationHeight: null } }));
    await order.sweep();
    assert.equal(order.closing.blocks?.number ?? 200, 200);
    assert.deepEqual(order.place(), HELD);
  });

  test(`a closing finished without the blocks is proven again in full before the place comes back, ${when}`, async t => {
    const order = unpaidOrder(t);
    await order.mark();
    // What the version before this one saved: the finished proof of the buyer's account, and no block that was read for the payment.
    const { scope, closingBlock } = order.closing, proof = { scope, closingBlock, head: MARK + 16, first: 1, last: 1 };
    order.journal.row.unpaidClose = { ...proof, digest: digest(proof) };
    const { pay } = order, { hash } = pay({ from: stranger, nonce: 7, block: 90 });
    await order.sweep();
    assert.deepEqual(order.place(), HELD);
    if (restart) order.restart();
    order.chain.delete(hash);
    await freedOnce(order, { restart });
  });

  test(`a closing finished under 1.0.0-rc.33 needs a new mark and its whole window, ${when}`, async t => {
    const order = unpaidOrder(t);
    await order.mark();
    const { scope, closingBlock } = order.closing, proof = { scope, closingBlock: { ...closingBlock, build: '1.0.0-rc.33 [[true,null],[null,null]]' }, head: MARK + 16, first: 1, last: 1 };
    order.journal.row.unpaidClose = { ...proof, digest: digest(proof) };
    await order.sweep();
    assert.deepEqual(order.place(), HELD);
    assert.equal(order.closing.closingBlock.number, MARK + 16);
    assert.equal(order.closing.digest, undefined);
    if (restart) order.restart();
    order.node.head += 15;
    await order.sweep();
    assert.deepEqual(order.place(), HELD);
    order.node.head += 1;
    await freedOnce(order, { restart, turns: 2 });
  });

  test(`a payment after the closing leaves the closed order found, and nothing is returned twice, ${when}`, async t => {
    const order = unpaidOrder(t);
    await order.mark();
    await freedOnce(order, { restart });
    order.node.head += 20;
    order.pay({ block: order.node.head });
    if (restart) order.restart();
    await order.sweep();
    assert.deepEqual(order.place(), RETURNED);
    assert.deepEqual(order.kept(), [1, 1, 1, 1]);
  });
}
