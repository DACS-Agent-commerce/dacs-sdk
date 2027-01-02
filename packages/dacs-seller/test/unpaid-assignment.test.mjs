// One buyer transfer and two orders, over the production seller host. The transfer pays the order whose
// settlement it is; only while that order keeps it can the other order be proven unpaid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { copyFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, inspectWireOperation, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { nativePaymentContent, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { withoutBytes } from './helpers/filed-order-rows.mjs';
import { resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';

// Loaded after the world, whose purchase switch the product must see.
const { networkInfo, recordedReads } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { agreementTerms, deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { sweepCommitments } = await import('../src/devnet-demo/commitment-close.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const HOUR = 3_600_000, COMMITTED = 2, PAID = 20, MARK = 200, SELLER_BLOCK = 1000;
const sign = text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex');
const response = value => jsonResponse(ok(value));

// The buyer's account in full: an Agreement CREATE for each order, then the transfer.
// The fields a later read of a finalized write may change: the receipt's observedAt, and inside its write proof
// nativeRead.observedAt with the finalityProofHash over that read.
function withoutObservationTime(saved) {
  const row = withoutBytes(saved);
  return row.facts.receipt === undefined ? row : { ...row, facts: { ...row.facts,
    receipt: JSON.parse(JSON.stringify(row.facts.receipt), function (key, value) {
      if (key === 'observedAt') return undefined;
      if (key !== 'value' || this.kind !== 'demos-bft-write-proof-v1') return value;
      const proof = JSON.parse(Buffer.from(value, 'base64url'));
      delete proof.finalityProofHash;
      delete proof.nativeRead.observedAt;
      return proof;
    }) } };
}

async function twoOrders(t, { priceDem, startHost } = {}) {
  const agreements = new Map(), wallet = [];
  let artifacts, journal, room, pins, tick, paidAt, markTime, sellerAt;
  const every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    // The test runs each pass itself. One of the host's own, on a slow machine, would meet half of the node's answers and delay the next by minutes.
    if (ms === 60_000) tick = callback;
    return every(ms === 60_000 ? () => {} : callback, ms, ...args);
  });
  const r = await resumeHostWorld(t, {
    priceDem, startHost, deadlineSecAfterCommit: 1800,
    afterFinalize({ session }, members) {
      artifacts = session.artifactJournal;
      journal = session.transport.journal;
      room = session.journalRoom;
      pins = session.transport.pins;
      const anchor = members.agreementAnchor;
      return { ...members, agreementAnchor: { ...anchor, async readAgreement(query) {
        const answer = await anchor.readAgreement(query), { logicalAddress } = query;
        if (answer.disposition !== 'present') return answer;
        if (!agreements.has(logicalAddress)) {
          const nonce = wallet.length + 1, programName = logicalToStorageProgramName(logicalAddress);
          const storageAddress = deriveStorageAddress(buyer.address, programName, nonce, '');
          const { content } = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName, logicalAddress,
            signedListing: answer.artifact, nonce, timestamp: r.clock.now() });
          const tx = signedTransaction(signedCreateContent({ ...content, network: pins.network, chainIdentity: pins.chainIdentity },
            { referenceBlock: 1, addressLast: true }), sign);
          agreements.set(logicalAddress, tx);
          wallet.push(nodeTransactionAnswer(tx, { blockNumber: 1 }));
        }
        const tx = agreements.get(logicalAddress);
        answer.native.nativeAddress = tx.content.to;
        answer.native.txRef = { kind: 'storage-program', address: tx.content.to, writeTxHash: tx.hash };
        return answer;
      } } };
    },
  });
  let { blockOf } = r.node;
  Object.defineProperty(r.node, 'blockOf', { get: () => tx => Math.max(COMMITTED, blockOf(tx)), set: value => { blockOf = value; } });
  r.node.head = COMMITTED;
  const db = new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'));
  t.after(() => db.close());
  const [paid, other] = [resumeJob(231), resumeJob(232)];
  r.node.blockAt = r.clock.now();
  for (const job of [paid, other]) {
    const { status, body } = await r.commit(job);
    assert.equal(status, 200, JSON.stringify(body));
  }
  const terms = agreementTerms(r.world.driver.state(paid).agreement);
  assert.equal(agreementTerms(r.world.driver.state(other).agreement).price.amountOs, terms.price.amountOs);
  markTime = terms.deadline;
  r.clock.advance(terms.deadline - 1000 - r.clock.now());
  // The driver adds each order's commitment evidence to its payment requests here. Its own transfer has no account
  // number edit, so the orders report the complete signed send below instead.
  await r.world.payShared([{ jobId: paid }, { jobId: other }]);
  paidAt = r.clock.now();
  const amount = priceDem === '1' ? String(2n * BigInt(terms.price.amountOs)) : terms.price.amountOs;
  const send = signedTransaction(nativePaymentContent({ from: buyer.address, to: terms.payee, amount,
    nonce: wallet.length + 1, timestamp: paidAt }), sign);
  wallet.push(nodeTransactionAnswer(send, { blockNumber: PAID }));

  // The node's answers for the buyer's account; `all` adds its number, its history and every block of the proof.
  const reads = all => r.world.addReply(({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    const own = wallet.find(tx => tx.hash === data?.hash);
    if (own && message === 'getTransactionStatus') return response({ state: 'included', blockNumber: own.blockNumber });
    if (own && message === 'getTxByHash') return response(own);
    if (all && message === 'getNetworkInfo') return jsonResponse(networkInfo({ version: '1.0.0-rc.35', room10: true, reportedHeight: r.node.head }));
    if (all && message === 'getAddressNonce' && data.address === buyer.address) return response(wallet.length);
    if (all && message === 'getTransactionHistory' && data.address === buyer.address) return response([...wallet].reverse().slice(data.start, data.start + data.limit));
    if (message !== 'getBlockByNumber' || !(data.blockNumber > 0)) return undefined;
    const number = data.blockNumber;
    if (number === SELLER_BLOCK) {
      // The seller's later writes, in the form of the recorded node block.
      const { response: block } = JSON.parse(recordedReads.reads.find(read => read.message === 'getBlockByNumber').rawAnswer);
      const written = [...r.node.applied.values()].filter(tx => r.node.blockOf(tx) === number).map(tx => tx.hash);
      sellerAt ??= r.clock.now();
      return response({ ...block, number, hash: r.node.blockHash(number), content: { ...block.content, timestamp: Math.floor(sellerAt / 1000),
        previousHash: r.node.blockHash(number - 1), ordered_transactions: written } });
    }
    if (!all && number !== PAID) return undefined;
    const listed = wallet.filter(tx => tx.blockNumber === number).map(tx => tx.hash);
    if (number === COMMITTED) listed.push(...[...r.node.applied.values()].filter(tx => r.node.blockOf(tx) === number).map(tx => tx.hash));
    const time = number < COMMITTED ? r.node.blockAt - 1000 : number === COMMITTED ? r.node.blockAt : number <= PAID ? paidAt : markTime;
    return response({ number, status: 'confirmed', hash: r.node.blockHash(number), validation_data: { simulated: true }, content: {
      timestamp: Math.floor(time / 1000), previousHash: number === 1 ? pins.chainIdentity : r.node.blockHash(number - 1), ordered_transactions: listed } });
  });
  const commitment = async job => (await artifacts.entries()).find(([key, row]) => key.startsWith('demo/artifact/')
    && row.input?.artifactKind === 'FinalityCommitmentRecord' && row.input.artifact.jobId === job)[1];
  const proof = async job => (await commitment(job)).unpaidClose;
  const admittedAt = job => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(job).record).admittedAt;
  return {
    r, paid, other, txHash: send.hash, reads, proof,
    get journal() { return journal; },
    commitment, db, markTime, file: () => room.report(),
    retired: job => db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').pluck().get(job) ?? 0,
    live: job => db.prepare("SELECT count(*) FROM kit_allocations WHERE jobId = ? AND state = 'live'").pluck().get(job),
    delivered: job => r.broadcasts(job, deliverableAddress(job)).length,
    report: job => r.send(paths.payments, job, { jobId: job, txHash: send.hash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }),
    sweep: () => sweepCommitments(artifacts),
    // The closing mark after the deadline, then its whole window.
    async mark() {
      r.clock.advance(markTime - r.clock.now());
      r.node.head = MARK;
      await sweepCommitments(artifacts);
      assert.equal((await proof(other))?.closingBlock?.number, MARK);
      r.node.head += 16;
    },
    // The passes of a running seller once the orders may give back their places.
    async afterHour(readAgain = () => {}) {
      r.clock.advance(Math.max(admittedAt(paid), admittedAt(other)) + HOUR - r.clock.now());
      // The delivered order is read again, so the node is past the seller's writes for it.
      r.node.head = SELLER_BLOCK + 16;
      await sweepCommitments(artifacts);
      readAgain();
      await tick();
      await tick();
    },
  };
}

// Use the host's agent and transport database. Stand in for the expired capability gate,
// the delegated lease and the response signer, as in late-payment-command.
async function lateOrders(t) {
  const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
  const { createDelegatedCommand } = await import('../src/dacs/seller-delegated-command.mjs');
  const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');
  let agent, wire;
  const host = await seamedSellerHost(t, { handlerOptions(current, handler) {
    agent = current;
    wire = handler.wire;
    return handler;
  } });
  const f = await twoOrders(t, { startHost: host.startSellerHost });
  const { r, paid: jobId, txHash, db, markTime: expiresAt } = f;
  const remove = f.reads(true);
  await f.mark();
  remove();
  r.clock.advance(1);
  const route = paths.payments, seller = r.world.signer.claim, endpoint = 'https://seller.invalid';
  const parties = { jobId, buyer: buyer.claim, seller, listingPin: agent.listingPin, expiresAt };
  const scope = { ...parties, route, contextScopeHash: 'ab'.repeat(32), agreementHash: r.world.driver.state(jobId).agreementHash };
  const payload = { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const delegation = { payload: { ...parties, version: '1', kind: 'TEST', sessionPublicKey: 'TEST',
    notBefore: 0, profile: wire.binding.profile }, signature: 'TEST' };
  const body = { capability: 'TEST-expired', requestId: 'TEST-late', scope, delegation, body: { route, jobId, payload } };
  body.bodyHash = sha256Hex(canonicalize(body));
  const { command } = createDelegatedCommand({
    handle: { transaction: work => db.transaction(() => work({ db, assertLease() {} }))() },
    sessions: { state: () => ({ expiresAt }) }, listing: { seller: { publicEndpoint: endpoint } }, now: r.clock.now,
    capabilities: {
      requireDelegatedCapability() { throw new SellerTransportError('seller_session_capability_expired', 408); },
      requirePaymentReadback: () => ({ jobId, scope: { ...scope, endpoint } }),
    },
    endpointProof: { current() {}, signEnvelope() {} }, rows: {},
  });
  const report = async () => {
    const remove = f.reads(false);
    let work;
    const watched = { ...agent, submitLatePayment: (...input) => (work = agent.submitLatePayment(...input)) };
    const answer = await command({ body, rawBody: Buffer.from(canonicalize(body)), explicitResumeScope: null, agent: watched,
      wire: { signer: wire.signer, readSigner: async () => ({ sign: async () => Buffer.alloc(64, 1) }) } });
    assert.equal(answer.status, 200);
    // The command can answer "in progress" while its work continues. The result is then what that work ends with.
    let result = JSON.parse(answer.text).result.answer;
    if (result.reason === 'payment_in_progress') result = await work;
    remove();
    assert.deepEqual(inspectWireOperation(wire.journal, { jobId, seller, path: route }), { state: 'none' });
    return result;
  };
  return { ...f, report };
}

for (const restart of [true, false]) {
  test(`a first report after expiry delivers once and frees the other unpaid place ${restart ? 'after restart' : 'while running'}`, async t => {
    const f = await lateOrders(t), { r, paid, other } = f;
    const answer = await f.report();
    assert.equal(answer.delivery?.status, 'delivered', JSON.stringify(answer));
    assert.equal(answer.settlementId, 'demos:' + f.txHash);
    assert.deepEqual([f.retired(other), f.live(other)], [0, 1]);
    if (restart) await r.restart();
    f.reads(true);
    const effects = r.effects(), approvals = r.approvals();
    await f.afterHour();
    assert.match((await f.proof(other)).digest ?? 'held', /^[0-9a-f]{64}$/);
    assert.deepEqual([f.retired(other), f.live(other)], [1, 0]);
    assert.deepEqual([f.delivered(paid), f.delivered(other)], [1, 0]);
    assert.deepEqual([r.effects(), r.approvals()], [effects, approvals]);
  });
}

test('one payment for two orders at the same price delivers once and returns the unpaid place after its own proof', async t => {
  const f = await twoOrders(t), { r, paid, other } = f;
  let remove = f.reads(true);
  await f.mark();
  // No order has the transfer yet, so it can still pay either one.
  await f.sweep();
  for (const job of [paid, other]) {
    assert.equal((await f.proof(job)).digest, undefined);
    assert.deepEqual([f.retired(job), f.live(job)], [0, 1]);
  }
  remove();
  remove = f.reads(false);
  const answer = await f.report(paid);
  assert.deepEqual([answer.status, answer.body.delivery?.status], [200, 'delivered'], JSON.stringify(answer.body));
  assert.equal(answer.body.settlementId, 'demos:' + f.txHash);
  remove();
  assert.equal((await f.proof(other)).digest, undefined);
  assert.deepEqual([f.retired(other), f.live(other)], [0, 1]);

  await r.restart();
  remove = f.reads(true);
  const effects = r.effects(), approvals = r.approvals();
  await f.afterHour();
  assert.match((await f.proof(other)).digest ?? 'held', /^[0-9a-f]{64}$/);
  assert.deepEqual([f.retired(other), f.live(other)], [1, 0]);
  assert.equal((await f.proof(paid)).digest, undefined);
  assert.deepEqual([r.effects(), r.approvals()], [effects, approvals], 'the proof signs and sends nothing');
  remove();

  // The transfer stays with the first order, also for a report after the place was given back.
  f.reads(false);
  const late = await f.report(other);
  assert.notEqual(late.body.delivery?.status, 'delivered');
  assert.notEqual(late.body.status, 'payment-evidenced');
  assert.deepEqual([f.delivered(paid), f.delivered(other), r.effects()], [1, 0, effects]);
});

test('a contested settlement of the other order keeps the unpaid place at the same price', async t => {
  const f = await twoOrders(t), { r, paid, other } = f;
  let remove = f.reads(false);
  assert.equal((await f.report(paid)).status, 200);
  remove();
  remove = f.reads(true);
  await r.world.contestSettlement(paid);
  await f.mark();
  await f.afterHour();
  assert.equal((await f.proof(other)).digest, undefined);
  assert.deepEqual([f.retired(other), f.live(other)], [0, 1]);
  remove();
  assert.deepEqual([f.delivered(paid), f.delivered(other)], [1, 0]);
});

test('a wrong block hash in the observed commitment is repaired and the paid order delivers once across restart', async t => {
  const f = await twoOrders(t), { r, paid } = f;
  const key = 'devnet/native-transfer/' + (await f.commitment(paid)).hash;
  const row = await f.journal.get(key);
  const wrong = 'a'.repeat(64);
  assert.notEqual(row.receipt.blockHash, wrong);
  await f.journal.put(key, { ...row, receipt: { ...row.receipt, blockHash: wrong } });
  for (let attempt = 0; attempt < 2; attempt++) {
    await r.restart();
    const remove = f.reads(false);
    const answer = await f.report(paid);
    remove();
    assert.deepEqual([answer.status, answer.body.delivery?.status], [200, 'delivered'], JSON.stringify(answer.body));
    assert.deepEqual((await f.journal.get(key)).receipt, row.receipt);
    assert.equal(f.delivered(paid), 1);
  }
});

// A host pins one fixed-price listing. Carry the exact signed transfer and its refused report between
// the two listing fixtures. Each host checks its own Agreement binding and keeps its original claim.
test('a late amount mismatch holds until the exact transfer pays the second order', async t => {
  const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
  const { seedSettlement } = await import('./helpers/settlement-contest.mjs');
  const { startLateReport, recordLateRefusal } = await import('../src/dacs/refused-payment-reports.mjs');
  const begin = ({ r, db, other: jobId, txHash }) => {
    const seller = r.world.signer.claim, path = paths.payments, report = { jobId, txHash };
    const binding = wireOperationBinding({ profile: r.world.driver.wire.binding.profile, buyer: buyer.claim,
      agreementHash: r.world.driver.state(jobId).agreementHash });
    assert.ok(startLateReport(db, report, binding));
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, wireOperationId({ jobId, seller, path }));
    return report;
  };
  const claims = f => f.db.prepare('SELECT * FROM kit_payment_transactions').all();
  let refused, original;
  await t.test('price 1, no settlement and then a settlement before verification', async t => {
    let agent;
    const host = await seamedSellerHost(t, { handlerOptions(current, options) { agent = current; return options; } });
    const f = await twoOrders(t, { priceDem: '1', startHost: host.startSellerHost });
    let remove = f.reads(true);
    await f.mark();
    remove();
    remove = f.reads(false);
    const input = { jobId: f.other, txHash: f.txHash };
    await assert.rejects(agent.submitLatePayment({ ...input, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
      includedBefore: f.markTime, claimable: () => true, startReport: () => begin(f) }), error => {
      refused = error.cause;
      return refused?.reason === 'payment-amount-mismatch';
    });
    remove();
    recordLateRefusal(f.db, input, refused);
    original = claims(f);
    assert.deepEqual(original.map(row => [row.tx, row.jobId]), [[f.txHash, f.other]]);
    f.reads(true);
    await f.afterHour();
    assert.equal((await f.proof(f.other)).digest, undefined);
    assert.deepEqual([f.retired(f.other), f.live(f.other)], [0, 1]);
    seedSettlement(f.r, f.paid, f.txHash);
    assert.equal(agent.settlementJob('demos:' + f.txHash), f.paid);
    await f.sweep();
    assert.equal((await f.proof(f.other)).digest, undefined);
    assert.deepEqual([f.retired(f.other), f.live(f.other)], [0, 1]);
    assert.deepEqual(claims(f), original);
  });

  await t.test('price 2, verified delivery, retirement and filing', async t => {
    const { APPROVAL_LEDGER } = await import('./helpers/seller-wallet-session-world.mjs');
    const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
    const { orderRows, checkFiledRows } = await import('./helpers/filed-order-rows.mjs');
    const { fetchAsHost } = await import('./helpers/listener-host.mjs');
    const f = await twoOrders(t, { priceDem: '2' }), { r, paid, other } = f;
    const { dataDirectory } = r.files;
    recordLateRefusal(f.db, begin(f), refused);
    assert.deepEqual(claims(f), original);
    let remove = f.reads(true);
    await f.mark();
    remove();
    remove = f.reads(false);
    const answer = await f.report(paid);
    assert.equal(answer.body.delivery?.status, 'delivered', JSON.stringify(answer.body));
    assert.equal(answer.body.settlementId, 'demos:' + f.txHash);
    remove();
    const earlier = orderRows(dataDirectory, [paid]);
    copyFileSync(join(dataDirectory, APPROVAL_LEDGER), join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
    await r.restart();
    f.reads(true);
    // The delivered order is read again first, which records a later observation. Filing then changes nothing but the archive mark.
    let saved;
    await f.afterHour(() => { saved = orderRows(dataDirectory, [paid]); });
    assert.ok(saved.length > 0 && saved.every(row => !row.archived));
    assert.notDeepEqual(saved, earlier);
    assert.deepEqual(saved.map(withoutObservationTime), earlier.map(withoutObservationTime));
    assert.ok(saved.every(({ facts: { receipt } }, i) => {
      const before = earlier[i].facts.receipt;
      if (before?.observedAt === undefined) return true;
      const observed = row => JSON.parse(Buffer.from(row.evidence.value, 'base64url')).nativeRead.observedAt;
      return receipt.observedAt >= before.observedAt && (before.evidence?.kind !== 'demos-bft-write-proof-v1' || observed(receipt) >= observed(before));
    }), 'a reread cannot move the observation back');
    assert.ok((await f.proof(other)).digest);
    assert.deepEqual([f.retired(other), f.live(other)], [1, 0]);
    r.clock.advance(HOUR);
    const ready = await fetchAsHost()(r.world.url + '/ready');
    await ready.text();
    assert.equal(ready.status, 200);
    f.file();
    checkFiledRows(dataDirectory, [paid], saved);
    assert.deepEqual(claims(f), original);
    assert.deepEqual([f.delivered(paid), f.delivered(other)], [1, 0]);
  });
});
