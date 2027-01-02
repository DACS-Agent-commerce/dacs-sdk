// Proof 2: a saved unpaid proof without saved blocks is proven again in full unless the place was already returned.
// Set-up follows packages/dacs-seller/test/unpaid-payment-blocks.test.mjs (real watcher, proof and seller transport DB).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { nativePaymentContent, nodeInclusionAnswer, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { scriptedChain } from './helpers/asked-line-world.mjs';
import { buyer, seller, testWallet } from './helpers/protocol-fixture.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { watchUnpaidCommitments } from '../src/devnet-demo/unpaid-commitment.mjs';

const jobId = '01M5YKPJG0248H248H248H248H', stranger = testWallet(33);
const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: sha256Hex('listing') };
const routes = [paths.context, paths.proposals, paths.commitments], profile = {}, now = () => 10_000_000;
const AGREED = 1, COMMITTED = 2, MARK = 200, DEADLINE = 100_000, PRICE = '1000000000';
const digest = value => sha256Hex(canonicalize(value));
const signed = (wallet, content) => signedTransaction(content, text => '0x' + wallet.signBytes(Buffer.from(text)).toString('hex'));

test('proof saved without blocks, place returned, restart, second turn: the same place is not returned a second time', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-unpaid-returned-')), node = scriptedChain({ head: MARK }), chain = new Map();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: node.identity };
  const create = (wallet, nonce, data, to = `stor-${sha256Hex(wallet.address + nonce).slice(0, 40)}`) => signed(wallet, signedCreateContent({
    type: 'storageProgram', from: wallet.address, to, nonce, timestamp: 1, data: ['storageProgram', { storageAddress: to, ...data }],
    network: pins.network, chainIdentity: pins.chainIdentity }, { referenceBlock: 1, addressLast: wallet === buyer }));
  const put = (tx, block) => { chain.set(tx.hash, { tx, block }); return tx; };
  const pay = ({ from = buyer, to = seller.address, amount = PRICE, nonce = 2, block }) =>
    put(signed(from, nativePaymentContent({ from: from.address, to, amount, nonce, timestamp: 50 })), block);

  const price = { amount: '1', currency: 'DEM' };
  const agreement = { jobId, listingRef: listingPin, parties: [{ role: 'buyer', primaryClaim: buyer.claim }, { role: 'seller', primaryClaim: seller.claim }],
    terms: { payoutBindings: [{ payeeAddress: seller.address }], price, deadline: DEADLINE } };
  const agreementHash = contentHash(agreement), record = { jobId, agreementHash }, logicalAddress = 'TEST-commitment';
  const agreed = put(create(buyer, 1, { programName: 'TEST-agreement' }), AGREED);
  const committed = put(create(seller, 1, { programName: 'TEST-commitment', data: record, metadata: { logicalAddress, artifactBinding: { writer: seller.claim } } }), COMMITTED);
  const agreementAnchor = { nativeAddress: agreed.content.to, txRef: { kind: 'storage-program', address: agreed.content.to, writeTxHash: agreed.hash } };
  const receipt = { writer: seller.claim, contentHash: contentHash(record), logicalAddress, nativeAddress: committed.content.to,
    transactionRef: { value: committed.hash }, blockRef: { id: node.blockHash(COMMITTED), height: String(COMMITTED) } };
  const commitment = { logicalAddress, committedAt: 1, record, agreementHash, anchorReceipt: receipt,
    anchorTxRef: { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: committed.hash } };
  const sessions = new Map([[jobId, { jobId, stage: 'committed', settlementBound: false, agreement, agreementHash, agreementAnchor,
    buyerBundle: { presentedBy: buyer.claim }, commitment }]]);
  const agent = { durableSessionOf: job => sessions.get(job), retainsPaymentWork: () => false, holdsRecordedPayment: () => false, keepPaymentToCheck: async () => true,
    settlementJob: () => undefined, retainsPaymentClaim: () => true, revalidateCompletedAnswer: async () => {} };
  const binding = wireOperationBinding({ profile, buyer: buyer.claim, agreementHash });
  const answer = { state: 'completed', binding, outcome: { status: 200, text: JSON.stringify({ status: 'committed', address: logicalAddress }) } };
  const inspectOperation = ({ path }) => routes.includes(path) ? answer : { state: 'none' };

  const content = committed.content, key = commitmentKey(content), input = { writer: seller.claim, logicalAddress, artifact: record, artifactKind: 'FinalityCommitmentRecord' };
  const journal = { row: { stage: 'verified', input, inputHash: digest(input), hash: committed.hash, receipt, signedProjection: { hash: committed.hash, content }, transaction: { content } } };
  let tail = Promise.resolve();
  const artifacts = {
    get: async () => structuredClone(journal.row),
    withWalletLock: (_, work) => { const result = tail.then(work); tail = result.catch(() => {}); return result; },
    put: async (_, value) => { journal.row = JSON.parse(JSON.stringify(value)); },
    usage: describe => ({ rows: [{ key, facts: describe(key, structuredClone(journal.row)) }] }),
  };
  const turn = { signal: t.signal, check() {}, read: async work => await work(), progress() {} };
  // Supply a transport whose dispatch history is not yet marked observed so check() enters review(input, turn, true) after return.
  const transport = { pins, journal: { get: async () => undefined, inspectLocks: () => [] } };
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

  const blockReads = [];
  const account = () => [...chain.values()].filter(({ block }) => block <= node.head && true);
  node.answer = (message, data) => {
    const own = chain.get(data?.hash);
    if (message === 'getBlockByNumber' && data.blockNumber > 0) {
      blockReads.push(data.blockNumber);
      const number = data.blockNumber;
      return number > node.head ? null : { number, status: 'confirmed', hash: node.blockHash(number), content: { timestamp: number < MARK ? 50 : DEADLINE / 1000,
        previousHash: node.blockHash(number - 1), ordered_transactions: [...chain.values()].filter(({ block }) => block === number).map(({ tx }) => tx.hash) } };
    }
    if (own && message === 'getTransactionStatus') return nodeInclusionAnswer({ blockNumber: own.block });
    if (own && message === 'getTxByHash') return nodeTransactionAnswer(own.tx, { blockNumber: own.block });
    if (message === 'getAddressNonce') return Math.max(0, ...account().filter(({ tx }) => tx.content.from === buyer.address).map(({ tx }) => tx.content.nonce));
    if (message === 'getTransactionHistory') {
      return account().filter(({ tx }) => tx.content.from === buyer.address).sort((left, right) => right.tx.content.nonce - left.tx.content.nonce)
        .map(({ tx, block }) => nodeTransactionAnswer(tx, { blockNumber: block })).slice(data.start, data.start + data.limit);
    }
    return undefined;
  };
  const count = sql => db.prepare(sql).pluck().get();
  const place = () => [store.jobSlotReleased(jobId), count("SELECT count(*) FROM kit_allocations WHERE state = 'live'"), count('SELECT count(*) FROM kit_unpaid_order_lines')];
  const sweep = async () => {
    await watch.check({ key, row: structuredClone(journal.row), artifacts, pins, transport, chain: { ...node.proof, checkRoute: async () => node.connectionId } }, turn);
    sellerStoreInternals(store).closeUnpaidOrder(watch.lineFor);
    sellerStoreInternals(store).retireSlots(now(), jobId, { capacity: true, jobs: [] });
  };

  // Mark closing block, pass window, and return the place once.
  await sweep();
  assert.equal(journal.row.unpaidClose?.closingBlock.number, MARK);
  node.head += 16;
  await sweep();
  assert.deepEqual(place(), [true, 0, 1]);
  assert.equal(count('SELECT count(*) FROM kit_slot_retirements WHERE job = \'' + jobId + '\' AND job_retired = 1'), 1);

  // Replace the saved unpaidClose with the pre-blocks form (no `blocks` property), then restart.
  const { scope, closingBlock } = journal.row.unpaidClose;
  const legacyProof = { scope, closingBlock, head: MARK + 16, first: 1, last: 1 };
  const savedWithoutBlocks = { ...legacyProof, digest: digest(legacyProof) };
  journal.row.unpaidClose = structuredClone(savedWithoutBlocks);
  const retirementsBefore = db.prepare('SELECT * FROM kit_slot_retirements WHERE job = ?').all(jobId);
  const allocationsBefore = db.prepare('SELECT * FROM kit_allocations WHERE jobId = ?').all(jobId);
  const linesBefore = db.prepare('SELECT * FROM kit_unpaid_order_lines WHERE jobId = ?').all(jobId);

  // Even with a payment present in the window, an already-returned place is not proven again in full or returned twice.
  pay({ from: stranger, nonce: 7, block: 90 });
  store.close();
  open();
  blockReads.length = 0;

  // Second turn after restart.
  await sweep();
  assert.deepEqual(place(), [true, 0, 1]);
  assert.equal(watch.ended(jobId), false);
  assert.equal(watch.lineFor(jobId), undefined);
  assert.deepEqual(blockReads, [MARK], 'only the saved closing block is rechecked; the payment window is not scanned again');
  assert.deepEqual(journal.row.unpaidClose, savedWithoutBlocks, 'saved proof without blocks stays untouched');
  assert.deepEqual(db.prepare('SELECT * FROM kit_slot_retirements WHERE job = ?').all(jobId), retirementsBefore);
  assert.deepEqual(db.prepare('SELECT * FROM kit_allocations WHERE jobId = ?').all(jobId), allocationsBefore);
  assert.deepEqual(db.prepare('SELECT * FROM kit_unpaid_order_lines WHERE jobId = ?').all(jobId), linesBefore);
});
