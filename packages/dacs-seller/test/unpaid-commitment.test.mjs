import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, completeWireEffect, inspectWireOperation, openWireRequestJournal, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { nativePaymentContent, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { setJournalLimits } from './helpers/wallet-journal-room-world.mjs';
import { PAST_LEASE_MS, forkResumeChild, resumeHostWorld, resumeJob, sharedFiles } from './helpers/seller-resume-host-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { buyer, testWallet } from './helpers/protocol-fixture.mjs';

// Loaded after the worlds, whose purchase switch the product must see.
const { WINDOW_BUILD, knownVersion, scriptedChain, windowNetworkInfo } = await import('./helpers/asked-line-world.mjs');
const { networkInfo, recordedReads } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');
const { closedCommitmentProof } = await import('../src/devnet-demo/never-signed-line.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { agreementTerms, deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
const { contestSettlement, seedSettlement } = await import('./helpers/settlement-contest.mjs');
const { sweepCommitments } = await import('../src/devnet-demo/commitment-close.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

// One pass reads at most 200 blocks for a payment. The mark and its replacement 32 blocks later stay within one pass from block 1;
// unpaid-payment-blocks.test.mjs reads a longer window over several.
const HOUR = 3_600_000, MARK = 160;
// The reviewed node build, the only one that proves the end of a write, and an older one with a window.
const REVIEWED = '1.0.0-rc.35', OLDER = '1.0.0-rc.33';
// The build the seller saves of each of them: the host's node has both window forks active from block 0.
const HOST_BUILD = WINDOW_BUILD.replace(/ .*$/, ' [[true,0],[true,0]]'), onVersion = (build, version) => build.replace(/^\S+/, version);
const FROM_BLOCK_0 = { activated: true, activationHeight: 0 };
// The block of the seller's commitment. The buyer's Agreement stands in block 1 unless a test names another.
const COMMITTED = 2;
const sign = text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex');
const response = value => jsonResponse(ok(value));

// Add the buyer's actual account sequence to the two-party host fixture. The
// Agreement reader and the node name the same signed storage transaction.
// The blocks before the commitment's are `earlier` ms older.
async function shop(t, { agreementBlock = 1, earlier = 1000, files = null, stateFile = undefined, kept = null, agreements = new Map(), wallet = [], contextSessionState = undefined } = {}) {
  let artifacts, pins, room, transport;
  let tick;
  const every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    // The test runs each pass itself. One of the host's own, on a slow machine, would meet half of the node's answers and delay the next by minutes.
    if (ms === 60_000) tick = callback;
    return every(ms === 60_000 ? () => {} : callback, ms, ...args);
  });
  const r = await resumeHostWorld(t, {
    deadlineSecAfterCommit: 1800, files, stateFile, kept, contextSessionState,
    afterFinalize({ session }, members) {
      artifacts = session.artifactJournal;
      transport = session.transport;
      pins = transport.pins;
      room = session.journalRoom;
      const anchor = members.agreementAnchor;
      return { ...members, agreementAnchor: { ...anchor, async readAgreement(query) {
        const answer = await anchor.readAgreement(query);
        if (answer.disposition !== 'present') return answer;
        const { logicalAddress } = query;
        if (!agreements.has(logicalAddress)) {
          const nonce = wallet.length + 1, programName = logicalToStorageProgramName(logicalAddress);
          const storageAddress = deriveStorageAddress(buyer.address, programName, nonce, '');
          const { content } = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName, logicalAddress,
            signedListing: answer.artifact, nonce, timestamp: r.clock.now() });
          const tx = signedTransaction(signedCreateContent({ ...content, network: pins.network, chainIdentity: pins.chainIdentity },
            { referenceBlock: 1, addressLast: true }), sign);
          agreements.set(logicalAddress, tx);
          wallet.push(nodeTransactionAnswer(tx, { blockNumber: agreementBlock }));
        }
        const tx = agreements.get(logicalAddress);
        answer.native.nativeAddress = tx.content.to;
        answer.native.txRef = { kind: 'storage-program', address: tx.content.to, writeTxHash: tx.hash };
        return answer;
      } } };
    },
  });
  // Each start of the world sets its own `blockOf`. Its first block becomes the commitment's.
  let { blockOf } = r.node;
  Object.defineProperty(r.node, 'blockOf', { get: () => tx => Math.max(COMMITTED, blockOf(tx)), set: value => { blockOf = value; } });
  r.node.head = COMMITTED;
  const openStore = () => new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'));
  let db = openStore();
  t.after(() => db.close());
  const state = job => db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(job);
  const places = () => db.prepare(`SELECT count(*) n FROM kit_job_holds h WHERE NOT EXISTS
    (SELECT 1 FROM kit_slot_retirements r WHERE r.job=h.jobId AND r.job_retired=1)`).get().n;
  // One timed pass of the running seller gives back the places whose proof was saved before it.
  const refresh = async () => {
    await tick();
    const reply = await fetchAsHost({ authority: new URL(r.world.listing.seller.publicEndpoint).host })(`${r.world.url}/ready`);
    await reply.text();
    assert.equal(reply.status, 200);
  };
  const entry = async job => (await artifacts.entries()).find(([key, row]) =>
    key.startsWith('demo/artifact/') && row.input?.artifactKind === 'FinalityCommitmentRecord' && row.input.artifact.jobId === job);
  const proof = async job => (await entry(job))[1].unpaidClose;
  // JSON leaves out a field that is changed to undefined.
  const changeProgress = async (job, change) => {
    const [key, row] = await entry(job), { unpaidClose } = row;
    await artifacts.put(key, JSON.parse(JSON.stringify({ ...row, unpaidClose: { ...unpaidClose, progress: { ...unpaidClose.progress, ...change } } })));
  };
  const fixture = {
    async setBuild(job, build) {
      const [key, row] = await entry(job);
      row.unpaidClose.closingBlock.build = build;
      await artifacts.put(key, row);
    },
    r, changeProgress, wallet, get db() { return db; }, places, refresh, entry, proof, locks: () => artifacts.inspectLocks(), sweep: () => sweepCommitments(artifacts),
    admitted: job => JSON.parse(state(job).record).admittedAt,
    advanceTo: time => r.clock.advance(time - r.clock.now()),
    get transport() { return transport; },
    review: async (watch, job, turn, transport) => {
      const [key, row] = await entry(job);
      const source = { currentLocal: () => ({ connectionId: 'fixture' }), observeIdentity: async () => pins.chainIdentity, fetchImpl: r.node.fetch };
      // The qualified build that a running seller reads for this node.
      const readQualifiedBuild = async () => ({ commit: 'e6af8f4023fa4e77f482503dae97f1ca00834bf9', connectionGeneration: 'fixture' });
      const checkRoute = async () => source.currentLocal().connectionId;
      await watch.check({ key, row, artifacts, chain: { source, readQualifiedBuild, checkRoute }, pins, transport }, turn);
    },
    transfer(to, amount = '1', blockNumber = MARK - 1) {
      const content = nativePaymentContent({ from: buyer.address, to, amount, nonce: wallet.length + 1, timestamp: r.clock.now() });
      wallet.push(nodeTransactionAnswer(signedTransaction(content, sign), { blockNumber }));
    },
    override: () => undefined,
    version: REVIEWED,
    // Every version the node names has the window forks of the reviewed build.
    networkInfo: () => jsonResponse(networkInfo({ version: fixture.version, room10: r.node.room10 ?? true, reportedHeight: r.node.head },
      { nonceEnforcement: FROM_BLOCK_0, ...(r.node.room10 === false ? {} : { referenceBlockRoom10: FROM_BLOCK_0 }) })),
    tick: () => tick(),
    close: async () => { db.close(); await r.world.close(); },
    ordersFit: () => room.report().ordersFit,
    // The seller's own account of its wallet journals: how many whole orders still fit, and the dispatch history's rows and limits.
    room: () => { const { ordersFit, stores } = room.report(); return { ordersFit, ...stores.find(({ store }) => store === 'history') }; },
    // Accepted orders of other buyers that go on beside the test's own; each keeps the room of a whole order.
    openOthers(count) {
      const insert = db.prepare("INSERT INTO kit_allocations (jobId, allocationId, state, rev, record) VALUES (?, ?, 'live', 1, ?)");
      for (let n = 0; n < count; n++) {
        const jobId = resumeJob(500 + n), allocationId = `TEST-other-${n}`;
        insert.run(jobId, allocationId, JSON.stringify({ allocationId, jobId, buyer: 'TEST-other-buyer', seller: r.world.listing.seller.claim, listingPin: { listingId: 'TEST-other', version: 1, contentHash: 'c'.repeat(64) },
          slots: Object.fromEntries([paths.context, paths.proposals, paths.commitments, paths.payments].map(route => [route, 'open'])) }));
      }
    },
    chainIdentity: () => pins.chainIdentity,
  };
  const install = () => r.world.addReply(({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    const replacement = fixture.override(message, data);
    if (replacement !== undefined) return replacement;
    if (message === 'getNetworkInfo') return fixture.networkInfo();
    if (message === 'getAddressNonce' && data.address === buyer.address) return response(wallet.length);
    if (message === 'getTransactionHistory' && data.address === buyer.address) return response([...wallet].reverse().slice(data.start, data.start + data.limit));
    const own = wallet.find(tx => tx.hash === data?.hash);
    if (own && message === 'getTransactionStatus') return response({ state: 'included', blockNumber: own.blockNumber });
    if (own && message === 'getTxByHash') return response(own);
    if (message === 'getBlockByNumber' && data.blockNumber > 0) {
      const number = data.blockNumber;
      const transactions = wallet.filter(tx => tx.blockNumber === number).map(tx => tx.hash);
      if (number === COMMITTED) transactions.push(...r.node.applied.keys());
      return response({ number, status: 'confirmed', hash: r.node.blockHash(number), validation_data: { simulated: true },
        content: { timestamp: Math.floor((number > COMMITTED ? fixture.markTime : r.node.blockAt - (number < COMMITTED ? earlier : 0)) / 1000),
          previousHash: number === 1 ? pins.chainIdentity : r.node.blockHash(number - 1), ordered_transactions: transactions } });
    }
    return undefined;
  });
  fixture.reads = install;
  fixture.nextBatch = job => {
    if (r.node.head >= MARK) {
      // Each batch starts its sample block sequence at the same height.
      const hash = r.node.blockHash;
      r.node.blockHash = number => number > COMMITTED ? sha256Hex(job + hash(number)) : hash(number);
      r.node.head = COMMITTED;
    }
  };
  fixture.begin = async job => {
    r.node.blockAt = r.clock.now();
    const result = await r.commit(job);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { deadline } = r.world.driver.state(job).agreement.terms;
    assert.equal(deadline - fixture.admitted(job), HOUR / 2);
    fixture.markTime = deadline;
    return deadline;
  };
  fixture.mark = async job => {
    fixture.advanceTo(fixture.markTime);
    r.node.head = MARK;
    await fixture.sweep();
    assert.equal((await proof(job))?.closingBlock?.number, MARK);
    assert.equal((await proof(job)).digest, undefined);
  };
  return fixture;
}

const jobRows = ({ db }, job) => ({ job: db.prepare('SELECT count(*) FROM peer_jobs WHERE job = ?').pluck().get(job),
  retired: db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').pluck().get(job) ?? 0,
  closed: db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').pluck().get(job) });
const reportPayment = ({ r }, job, txHash) => r.send(paths.payments, job, { jobId: job, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
async function askChallenge({ r }, job) {
  await r.world.renewBuyer();
  assert.equal((await r.world.driver.http.challenge(job)).status, 200);
}
// Saves the proof while the node shows no transfer. `early` proves it in one pass after the hour, before any pass could give the place back.
async function proveUnpaid(f, job, early) {
  const remove = f.reads();
  await f.mark(job);
  f.r.node.head += 16;
  if (!early) await f.sweep();
  f.advanceTo(f.admitted(job) + HOUR);
  await (early ? f.tick() : f.refresh());
  assert.ok((await f.proof(job))?.digest);
  if (!early) assert.equal(f.places(), 0);
  remove();
}
// The seller's writes follow the buyer's transfer. The wallet checks the full block
// when it reads the payment evidence back before broadcasting the Deliverable.
function showSellerBlock({ r }) {
  const { response: block } = JSON.parse(recordedReads.reads.find(read => read.message === 'getBlockByNumber').rawAnswer);
  const timestamp = Math.floor(r.clock.now() / 1000);
  return r.world.addReply(({ body }) => {
    const call = body?.params?.[0];
    if (call?.message !== 'getBlockByNumber' || call.data.blockNumber !== 1000) return undefined;
    const included = [...r.node.applied.values()].filter(tx => r.node.blockOf(tx) === 1000).map(tx => tx.hash);
    return response({ ...block, number: 1000, hash: r.node.blockHash(1000),
      content: { ...block.content, timestamp, previousHash: r.node.blockHash(999), ordered_transactions: included } });
  });
}

test('unpaid commitments from one buyer return their places after an hour, batch after batch, and the next order gets its goods', async t => {
  const f = await shop(t), { r } = f;
  // One buyer may start five orders an hour.
  for (let batch = 0; batch < 3; batch++) {
    const jobs = Array.from({ length: 5 }, (_, n) => resumeJob(100 + batch * 5 + n));
    for (const job of jobs) await f.begin(job);
    assert.equal(f.places(), 5);
    const remove = f.reads(), before = r.effects(), nonce = r.node.nonce, approvals = r.approvals();
    await f.mark(jobs[0]);
    r.node.head = MARK + 16;
    await f.sweep();
    for (const job of jobs) assert.ok((await f.proof(job))?.digest, job);
    f.advanceTo(f.admitted(jobs[0]) + HOUR - 1);
    await f.refresh();
    assert.equal(f.places(), 5);
    r.clock.advance(1);
    await f.refresh();
    assert.equal(f.places(), 0);
    assert.equal(f.db.prepare("SELECT count(*) n FROM kit_allocations WHERE state='live'").get().n, 0);
    assert.equal(r.node.nonce, nonce);
    assert.deepEqual(r.effects(), before);
    assert.deepEqual(r.approvals(), approvals);
    remove();
  }
  const paid = resumeJob(171);
  r.node.blockAt = r.clock.now();
  assert.equal((await r.pay(paid)).status, 200);
  assert.equal(r.broadcasts(paid, deliverableAddress(paid)).length, 1);
});

test('with the shipped limits, batches of unpaid commitments past the room of the wallet journals are all accepted, and only the rows they wrote stay', async t => {
  // Dispatch history rows of a committed order: what its three writes left, and what it keeps for its delivery.
  const SIZE = 5, WRITTEN = 18, RETAINED = 6, KEPT = 36;
  const f = await shop(t), { r } = f;
  // nextBatch changes the hashes at the same heights. The first proof can reject a
  // remembered block, so let its retry delay elapse as the order clock advances.
  const steady = performance.now.bind(performance), start = r.clock.now();
  t.mock.method(performance, 'now', () => steady() + (r.clock.now() - start));
  assert.equal(f.room().rowsLimit, 4096);
  // Other orders leave room for one batch and one order more.
  f.openOthers(f.room().ordersFit - SIZE - 1);
  const others = f.room().rowsSetAside;
  const taken = () => { const { rowsUsed, rowsSetAside } = f.room(); return { places: f.places(), written: rowsUsed, kept: rowsSetAside - others }; };
  for (let batch = 1; batch <= 2; batch++) {
    const jobs = Array.from({ length: SIZE }, (_, n) => resumeJob(100 + batch * SIZE + n)), written = (batch - 1) * SIZE * RETAINED + SIZE * WRITTEN;
    f.nextBatch(jobs[0]);
    for (const job of jobs) await f.begin(job);
    assert.deepEqual(taken(), { places: SIZE, written, kept: SIZE * KEPT });
    assert.ok(f.room().ordersFit < SIZE, 'no room for another batch beside this one');
    const remove = f.reads();
    await f.mark(jobs[0]);
    r.node.head = MARK + 16;
    await f.sweep();
    // A refused first proof is tried again after its delay and saved before the hour ends.
    r.clock.advance(120_000);
    await f.sweep();
    for (const job of jobs) assert.ok((await f.proof(job))?.digest, job);
    f.advanceTo(f.admitted(jobs[0]) + HOUR);
    await f.refresh();
    assert.deepEqual(taken(), { places: 0, written: batch * SIZE * RETAINED, kept: 0 });
    assert.ok(f.room().ordersFit >= SIZE, 'room for another batch');
    remove();
  }
});
await import('./helpers/unpaid-dispatch-cases.mjs');

test('an unpaid deadline block needs one stable node build on both sides of the read', async t => {
  knownVersion(t, '1.0.0-rc.34');
  const saved = [], pins = { endpoint: 'https://node.invalid', chainIdentity: scriptedChain().identity };
  const read = async (closingBlock, changeAt = Infinity) => {
    const node = scriptedChain({ head: MARK, number: 2 });
    node.answer = (message, data, count) => {
      if (message === 'getNetworkInfo' && count >= changeAt) return { ...windowNetworkInfo(), nodeVersion: { version: '1.0.0-rc.34' } };
      if (message === 'getBlockByNumber') return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
        content: { timestamp: 100, ordered_transactions: [] } };
    };
    return closedCommitmentProof({ chain: node.proof, pins, address: buyer.address, closingBlock, save: mark => saved.push(mark),
      tx: { content: { reference_block: 1, data: [] } }, unpaid: { deadline: 100_000, tx: { blockNumber: COMMITTED } } });
  };
  assert.match((await read(undefined, 2)).reason, /another build/);
  assert.equal(saved.length, 0);
  await read();
  const [mark] = saved;
  assert.equal(mark.build, WINDOW_BUILD);
  assert.deepEqual(await read({ ...mark, build: mark.build.split(' ')[1] }), {});
  assert.deepEqual(saved[1], mark);
  assert.deepEqual(await read(mark, 1), {});
  assert.deepEqual(saved[2], { ...mark, build: onVersion(WINDOW_BUILD, '1.0.0-rc.34') });
  assert.match((await read(mark, 2)).reason, /another build/);
  assert.deepEqual(await read(mark), {});
  assert.equal(saved.length, 3);
});

test('an unpaid mark frees nothing on another build: an unknown one or another connection starts no mark, and a known one starts a new mark each time', async () => {
  const commit = '6efbaae1d337adc89009955b59585dc25bee568a', next = { version: '1.0.0-rc.35', commit, dirty: false };
  const node = scriptedChain({ head: MARK + 16, number: 2 }), saved = [], pins = { endpoint: 'https://node.invalid', chainIdentity: node.identity };
  let nodeVersion = next;
  node.answer = (message, data) => {
    if (message === 'getNetworkInfo') return { ...windowNetworkInfo(), nodeVersion };
    if (message === 'getBlockByNumber') return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber), content: { timestamp: 100, ordered_transactions: [] } };
  };
  const read = closingBlock => closedCommitmentProof({ chain: node.proof, pins, address: buyer.address, closingBlock, save: mark => saved.push(mark),
    tx: { content: { reference_block: 1, data: [] } }, unpaid: { deadline: 100_000, tx: { blockNumber: COMMITTED } } });
  const old = { number: MARK, hash: node.blockHash(MARK), time: 100_000, account: 2, build: onVersion(WINDOW_BUILD, OLDER) };
  for (nodeVersion of [{ ...next, version: '1.0.0-rc.36' }, { ...next, commit: 'a'.repeat(40) }, { ...next, dirty: true }, { version: next.version }]) {
    assert.equal((await read(old)).proven, undefined, JSON.stringify(nodeVersion));
  }
  nodeVersion = next;
  node.route = 'TEST-other-connection';
  for (const mark of [old, undefined]) assert.equal((await read(mark)).proven, undefined);
  assert.deepEqual(saved, []);
  node.route = undefined;
  // The whole window of the old mark has passed here, and its replacement starts at this head.
  assert.deepEqual(await read(old), {});
  const renewed = { ...old, number: MARK + 16, hash: node.blockHash(MARK + 16), build: onVersion(WINDOW_BUILD, `1.0.0-rc.35@${commit}`) };
  assert.deepEqual(saved, [renewed]);
  node.head = MARK + 31;
  assert.deepEqual(await read(renewed), {}, 'one block before the end of the new window');
  assert.equal(saved.length, 1);
  // The build of the first mark has to start again too.
  nodeVersion = { version: '1.0.0-rc.33' };
  node.head = MARK + 32;
  assert.deepEqual(await read(renewed), {});
  assert.deepEqual(saved[1], { ...old, number: MARK + 32, hash: node.blockHash(MARK + 32) });
});

test('a replacement waits for a stable connection, a window, the deadline and the old account number', async () => {
  const node = scriptedChain({ head: MARK + 16, number: 1 }), saved = [];
  const pins = { endpoint: 'https://node.invalid', chainIdentity: node.identity };
  const old = { number: MARK, hash: node.blockHash(MARK), account: 2, time: 100_000 };
  let stamp = 99, status = 'confirmed', reconnect = false;
  node.answer = (message, data) => {
    if (message === 'getBlockByNumber') {
      if (reconnect) node.connectionId += 'x';
      return { number: data.blockNumber, status, hash: node.blockHash(data.blockNumber), content: { timestamp: stamp, ordered_transactions: [] } };
    }
  };
  const read = (closingBlock = old, complete) => closedCommitmentProof({ chain: node.proof, pins, address: buyer.address,
    closingBlock, save: mark => saved.push(mark), tx: { content: { reference_block: 1, data: [] } },
    unpaid: { deadline: 100_000, tx: { blockNumber: COMMITTED }, complete } });
  await read();
  stamp = 100;
  await read();
  node.number = 2;
  status = 'pending';
  await read();
  status = 'confirmed';
  reconnect = true;
  await read();
  reconnect = false;
  const fork = node.forks.referenceBlockRoom10;
  delete node.forks.referenceBlockRoom10;
  node.build = { commit: 'e6af8f4023fa4e77f482503dae97f1ca00834bf9', connectionGeneration: node.connectionId };
  assert.match((await read()).reason, /no last block/);
  node.forks.referenceBlockRoom10 = fork;
  for (const mark of [old, { ...old, build: 'another' }, { ...old, build: WINDOW_BUILD, hash: 'b'.repeat(64) }]) {
    assert.equal((await read(mark, { head: node.head })).verifiedBuild, undefined);
  }
  assert.deepEqual(saved, []);
  await read();
  assert.deepEqual(saved, [{ ...old, number: node.head, hash: node.blockHash(node.head), build: WINDOW_BUILD }]);
});

for (const legacy of [false, true]) {
  test(`an unpaid mark ${legacy ? 'without a node version' : 'on another version with the same forks'} starts a full window after restart`, async t => {
    const f = await shop(t), { r } = f, job = resumeJob(214);
    await f.begin(job);
    f.reads();
    if (!legacy) f.version = OLDER;
    await f.mark(job);
    const { build } = (await f.proof(job)).closingBlock;
    assert.equal(build, legacy ? HOST_BUILD : onVersion(HOST_BUILD, OLDER));
    if (legacy) await f.setBuild(job, build.split(' ')[1]);
    f.version = REVIEWED;
    const original = await f.proof(job);
    await r.restart();
    f.reads();
    assert.deepEqual(await f.proof(job), original);
    r.node.head = MARK + 32;
    f.advanceTo(f.admitted(job) + HOUR);
    let time = performance.now();
    t.mock.method(performance, 'now', () => time);
    await Promise.all([f.sweep(), f.sweep()]);
    const again = await f.proof(job);
    assert.equal(again.closingBlock.number, MARK + 32);
    assert.equal(again.closingBlock.build, HOST_BUILD);
    assert.equal(again.digest, undefined);
    assert.equal(again.progress, undefined);
    r.node.head += 15;
    time += 900_000;
    await f.refresh();
    assert.deepEqual(await f.proof(job), again);
    assert.equal(f.places(), 1);
    r.node.head++;
    time += 900_000;
    await f.sweep();
    assert.ok((await f.proof(job)).digest);
    await f.refresh();
    assert.equal(f.places(), 0);
  });
}

test('a node change inside the closing window keeps the unpaid place, the new node ends it, and the next order waits for a node of the recorded build', async t => {
  const f = await shop(t), { r } = f, job = resumeJob(215);
  await f.begin(job);
  const remove = f.reads();
  f.version = OLDER;
  await f.mark(job);
  assert.equal((await f.proof(job)).closingBlock.build, onVersion(HOST_BUILD, OLDER));
  // The same node comes back as another known build before the old window ends.
  f.version = REVIEWED;
  const changed = message => message === 'getNetworkInfo' ? f.networkInfo() : undefined;
  r.node.head = MARK + 8;
  f.advanceTo(f.admitted(job) + HOUR);
  let time = performance.now();
  const steady = t.mock.method(performance, 'now', () => time);
  await f.sweep();
  const renewed = await f.proof(job);
  assert.equal(renewed.closingBlock.number, MARK + 8);
  assert.equal(renewed.closingBlock.build, HOST_BUILD);
  // Block MARK + 16 would have ended the window of the old build.
  r.node.head += 15;
  time += 900_000;
  await f.sweep();
  await f.refresh();
  assert.equal((await f.proof(job)).digest, undefined);
  assert.equal(f.places(), 1);
  r.node.head++;
  time += 900_000;
  await f.sweep();
  assert.ok((await f.proof(job)).digest);
  await f.refresh();
  assert.equal(f.places(), 0);
  remove();
  // The new order runs on a clock that moves.
  steady.mock.restore();
  r.node.blockAt = r.clock.now();
  // The seller's deployment record still names the old build, so on the new node it writes nothing for a new order.
  const back = r.world.addReply(({ body }) => changed(body?.params?.[0]?.message)), refused = resumeJob(216), sent = r.effects();
  await assert.rejects(r.pay(refused), error => error.answer?.status === 503 && error.answer.body.error === 'operation_uncertain');
  assert.deepEqual(r.effects(), sent);
  assert.equal(r.broadcasts(refused, deliverableAddress(refused)).length, 0);
  // On a node of the build in the record it takes the next order.
  back();
  const paid = resumeJob(217);
  assert.equal((await r.pay(paid)).status, 200);
  assert.equal(r.broadcasts(paid, deliverableAddress(paid)).length, 1);
});

test('the closing mark, proof and slot retirement survive separate restarts and concurrent sweeps', async t => {
  const f = await shop(t), { r } = f, job = resumeJob(201);
  await f.begin(job);
  const lock = new URL('../src/devnet-demo/seller-state-lock.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireSellerStateLock } from '${lock.href}';
    try { const held = await acquireSellerStateLock(process.argv[1]); await held.release(); process.exitCode = 1; }
    catch (error) { if (error.code !== 'seller_state_locked' || error.reason !== 'held') throw error; }
  `, r.files.dataDirectory], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  f.reads();
  await f.mark(job);
  const mark = (await f.proof(job)).closingBlock;
  assert.equal(mark.build, HOST_BUILD);
  await r.restart();
  f.reads();
  assert.deepEqual((await f.proof(job)).closingBlock, mark);
  r.node.head = MARK + 15;
  await f.sweep();
  assert.equal((await f.proof(job)).digest, undefined);
  r.node.head++;
  const at = performance.now();
  const steady = t.mock.method(performance, 'now', () => at + 120_000);
  await Promise.all([f.sweep(), f.sweep()]);
  steady.mock.restore();
  const proof = await f.proof(job);
  assert.ok(proof.digest);
  await r.restart();
  f.reads();
  assert.equal(f.places(), 1);
  f.advanceTo(f.admitted(job) + HOUR);
  await f.sweep(); // The running seller reads the saved proof on its first timed sweep.
  await f.refresh();
  assert.equal(f.places(), 0);
  await r.restart();
  await f.sweep();
  assert.deepEqual(await f.proof(job), proof);
  assert.equal(f.db.prepare('SELECT count(*) n FROM kit_terminal_closures').get().n, 1);
  assert.equal(f.places(), 0);
});

test('a fresh unpaid watcher finds the filed commitment after restart without a chain read', async t => {
  const f = await shop(t), job = resumeJob(231);
  await f.begin(job);
  await proveUnpaid(f, job);
  await f.r.restart();
  assert.equal(jobRows(f, job).retired, 1);
  const found = [];
  const { pins, journal } = f.transport;
  const transport = { pins, journal: { async get(key) {
    const record = await journal.get(key);
    found.push([key, record?.operationId, record?.state]);
    return record;
  } } };
  const watch = watchUnpaidCommitments({ db: f.db, seller: f.r.world.signer.claim,
    held: () => assert.fail('an observed dispatch needs no order review') });
  const turn = { read: () => assert.fail('a filed order took a chain read') };
  for (let i = 0; i < 2; i++) {
    watch.begin();
    await f.review(watch, job, turn, transport);
  }
  assert.equal(found.length, 1);
  assert.match(found[0][0], /\/p1\/observed$/);
  assert.deepEqual(found[0].slice(1), [(await f.entry(job))[0], 'observed']);
  assert.equal(watch.ended(job), false);
});

test('a returned order on a different build gets one filing attempt after 16 open reads and no held-place warning', async t => {
  const { commitmentSweep } = await import('../src/devnet-demo/commitment-sweep.mjs');
  const f = await shop(t), { r, db } = f, job = resumeJob(232);
  await f.begin(job);
  const seller = r.world.signer.claim, profile = r.world.driver.wire.binding.profile;
  const state = new Database(join(r.files.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
  const stored = state.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(job);
  state.close();
  const session = { ...JSON.parse(stored.value).payload.body.session, settlementBound: false };
  const admission = JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(job).record);
  await proveUnpaid(f, job);
  assert.equal(jobRows(f, job).retired, 1);
  const journal = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { clock: r.clock.now });
  const agent = { durableSessionOf: () => session, holdsRecordedPayment: () => false, retainsPaymentWork: () => false };
  const watch = watchUnpaidCommitments({ agent, admissionRecord: () => admission, db, journal, seller, profile, now: r.clock.now, held: () => true });
  // An older seller returned the place but left the full dispatch history.
  const transport = { pins: f.transport.pins, journal: { get: async () => null } };
  knownVersion(t, '1.0.0-rc.34');
  f.version = '1.0.0-rc.34';
  f.reads();
  const log = [], lines = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (line, ...args) => {
    if (!String(line).startsWith('Seller places held')) return write(line, ...args);
    lines.push(line);
    return true;
  });
  const [key, row] = await f.entry(job);
  const open = Array.from({ length: 16 }, (_, i) => ['demo/artifact/open-' + i,
    { stage: 'verified', input: { artifactKind: 'FinalityCommitmentRecord', artifact: { jobId: resumeJob(240 + i) } } }]);
  const sweep = commitmentSweep({ entries: async () => [[key, row], ...open] }, async (name, value, turn) => {
    if (name !== key) return turn.read(() => log.push(name));
    await f.review(watch, job, { ...turn, async read(...args) {
      const result = await turn.read(...args);
      log.push(result.reason);
      return result;
    } }, transport);
  }, new Map());
  await sweep(false);
  watch.report();
  const { OTHER_BUILD } = await import('../src/devnet-demo/never-signed-line.mjs');
  assert.deepEqual(log, [...open.map(([name]) => name), OTHER_BUILD]);
  await sweep(false);
  watch.report();
  assert.equal(log.filter(entry => entry === OTHER_BUILD).length, 1);
  assert.deepEqual(lines, []);
  assert.equal(f.places(), 0);
});

for (const stop of [false, true]) {
  test(`the first timed sweep after listening ${stop ? 'stops with the host' : 'returns a proven unpaid place'}`, async t => {
    const f = await shop(t), { r } = f, job = resumeJob(212);
    await f.begin(job);
    f.reads();
    await f.mark(job);
    r.node.head += 16;
    f.advanceTo(f.admitted(job) + HOUR);
    const every = globalThis.setInterval, timers = [];
    t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
      if (ms === 60_000) timers.push(callback);
      return every(callback, ms, ...args);
    });
    let marks = 0;
    const fetch = r.node.fetch;
    t.mock.method(r.node, 'fetch', (url, init) => {
      const call = JSON.parse(init?.body ?? 'null')?.params?.[0];
      if (call?.message === 'getBlockByNumber' && call.data.blockNumber === MARK) marks++;
      return fetch(url, init);
    });
    await r.restart();
    assert.equal(marks, 0);
    assert.equal(f.places(), 1);
    f.reads();
    const entered = Promise.withResolvers(), answer = Promise.withResolvers();
    let attempts = 0;
    r.world.addReply(({ body, signal }) => {
      const call = body?.params?.[0];
      if (call?.message !== 'getAddressNonce' || call.data.address !== buyer.address || ++attempts > 1) return undefined;
      entered.resolve(signal);
      signal.addEventListener('abort', () => answer.reject(signal.reason), { once: true });
      return answer.promise;
    });
    const tick = timers.at(-1), running = tick();
    const signal = await entered.promise;
    assert.equal(tick(), running);
    assert.equal(marks, 1);
    if (stop) {
      await r.world.stopHost();
      assert.equal(signal.aborted, true);
      assert.equal(f.places(), 1);
    } else {
      answer.resolve(response(f.wallet.length));
      await running;
      assert.ok((await f.proof(job)).digest);
      await tick(); // The next pass gives the proven place back.
      assert.equal(f.places(), 0);
    }
  });
}

test('a late or changing node, an unconfirmed block and incomplete wallet history keep the place', async t => {
  const f = await shop(t), { r } = f, job = resumeJob(202);
  const deadline = await f.begin(job);
  f.transfer(buyer.address);
  f.reads();
  f.advanceTo(deadline);
  r.node.head = MARK;
  let time = performance.now();
  const steady = t.mock.method(performance, 'now', () => time);
  f.markTime = deadline - 1000;
  await f.sweep();
  assert.equal(await f.proof(job), undefined);
  f.markTime = deadline;
  time += 120_000;
  await f.mark(job);
  let mark = await f.proof(job);
  r.node.head += 16;
  const before = r.effects(), lines = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (line, ...args) => {
    if (!String(line).startsWith('Seller places held')) return write(line, ...args);
    lines.push(line);
    return true;
  });
  const commitment = (await f.entry(job))[1].hash;
  // The first pass that reaches the blocks between the Agreement and the mark saves that it read them, and its last status read holds the
  // place. It runs after the faults below that come before those blocks. The later faults then change nothing in the saved row either.
  const readBlocks = async () => {
    let finals = 0;
    time += 900_000;
    f.override = (message, data) => message === 'getTransactionStatus' && data.hash === commitment && ++finals === 2
      ? response({ state: 'included', blockNumber: COMMITTED + 1 }) : undefined;
    await f.sweep();
    assert.equal(finals, 2);
    const { blocks, ...kept } = await f.proof(job);
    assert.deepEqual(kept, mark);
    assert.deepEqual([blocks.number, blocks.hash], [MARK, mark.closingBlock.hash]);
    mark = { ...kept, blocks };
  };
  let statuses = 0, accounts = 0;
  for (const [label, fault] of [
    ['no answer', message => message === 'getLastBlockNumber' ? Promise.reject(new Error('TEST no reply')) : undefined],
    ['behind', message => message === 'getLastBlockNumber' ? response(MARK - 1) : undefined],
    ['unknown build', message => message === 'getNetworkInfo' ? response({ forks: { referenceBlockRoom20: {} } }) : undefined],
    ['gap', (message, data) => message === 'getBlockByNumber' && data.blockNumber === MARK + 9 ? response(null) : undefined],
    ['no status', (message, data) => message === 'getTransactionStatus' && data.hash === commitment ? response({ state: 'unknown' }) : undefined],
    ['pending result', (message, data) => message === 'getTransactionStatus' && data.hash === commitment
      ? response({ state: 'included', blockNumber: COMMITTED, checkedThroughBlock: COMMITTED, resultCommittedInBlock: null }) : undefined],
    ['changed status', (message, data) => message === 'getTransactionStatus' && data.hash === commitment && ++statuses === 2
      ? response({ state: 'included', blockNumber: COMMITTED + 1 }) : undefined],
    ['number changed', (message, data) => message === 'getAddressNonce' && data.address === buyer.address && ++accounts === 2 ? response(1) : undefined],
    ['missing number', message => message === 'getTransactionHistory' ? response([]) : undefined],
    ['wrong signature', (message, data) => message === 'getTxByHash' && data.hash === f.wallet[1].hash
      ? response({ ...f.wallet[1], signature: f.wallet[0].signature }) : undefined],
    ['wrong bytes', (message, data) => message === 'getTxByHash' && data.hash === f.wallet[1].hash
      ? response({ ...f.wallet[1], content: { ...f.wallet[1].content, to: '0x' + 'c'.repeat(64) } }) : undefined],
  ]) {
    if (label === 'changed status') await readBlocks();
    time += 900_000;
    f.override = fault;
    await f.sweep();
    assert.deepEqual(await f.proof(job), mark, label);
  }
  time += 900_000;
  assert.equal(statuses, 2);
  assert.equal(accounts, 2);
  assert.deepEqual(lines, ["Seller places held because the node no longer shows the buyer's wallet transactions: 1\n"]);
  f.override = () => undefined;
  f.advanceTo(f.admitted(job) + HOUR);
  await f.refresh();
  assert.equal(f.places(), 1);
  await f.sweep();
  await f.refresh();
  assert.equal(f.places(), 0);
  steady.mock.restore();
  assert.match(lines.at(-1), /transactions: 0\n$/);
  assert.deepEqual(r.effects(), before);
});

for (const [label, fault] of [
  ['block', deadline => (message, data) => message === 'getBlockByNumber' && data.blockNumber === MARK
    ? response({ number: MARK, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: deadline, ordered_transactions: [] } }) : undefined],
  ['node build', (_, node) => { node.room10 = false; return () => undefined; }],
]) {
  test(`an unpaid mark whose ${label} no longer matches is taken again and proven over a whole new window`, async t => {
    const f = await shop(t), { r } = f, job = resumeJob(203);
    const deadline = await f.begin(job);
    f.reads();
    let time = performance.now();
    t.mock.method(performance, 'now', () => time);
    f.override = fault(deadline, r.node);
    await f.mark(job);
    f.override = () => undefined;
    r.node.room10 = null;
    const sweepAt = async head => {
      r.node.head = head;
      time += 900_000;
      await f.sweep();
      return f.proof(job);
    };
    const again = await sweepAt(MARK + 16);
    assert.equal(again.closingBlock.number, MARK + 16);
    assert.equal(again.digest, undefined);
    assert.deepEqual(await sweepAt(MARK + 31), again);
    f.advanceTo(f.admitted(job) + HOUR);
    await f.refresh();
    assert.equal(f.places(), 1);
    assert.ok((await sweepAt(MARK + 32)).digest);
    await f.refresh();
    assert.equal(f.places(), 0);
  });
}

for (const [label, offset, payment, missing = false] of [
  ['another recipient just after the sampled head', 1, false],
  ['seller payment before the sampled head', -1, true],
  ['seller payment at the sampled head', 0, true],
  ['seller payment just after the sampled head', 1, true],
  ['missing buyer number', 1, false, true],
]) {
  test(`the closing account covers ${label}`, async t => {
    const held = payment || missing;
    const f = await shop(t), { r } = f, job = resumeJob(210);
    await f.begin(job);
    const payee = r.world.driver.state(job).agreement.terms.payoutBindings[0].payeeAddress;
    f.reads();
    let advanced = false;
    f.override = (message, data) => {
      if (!advanced && message === 'getBlockByNumber' && data.blockNumber === MARK) {
        advanced = true;
        f.transfer(payment ? payee : buyer.address);
        f.wallet.at(-1).blockNumber = MARK + offset;
        r.node.head++;
      }
      if (missing && message === 'getTransactionHistory') return response([]);
      return undefined;
    };
    await f.mark(job);
    assert.equal((await f.proof(job)).closingBlock.account, 2);
    r.node.head = MARK + 16;
    await f.sweep();
    assert.equal(Boolean((await f.proof(job)).digest), !held);
    f.advanceTo(f.admitted(job) + HOUR);
    await f.refresh();
    assert.equal(f.places(), held ? 1 : 0);
  });
}

// A failed transaction leaves its number unexplained for these ordinary orders, whatever the node says about it.
for (const [label, forks, change, held] of [
  ['keeps the place of an ordinary order where the node says that it used its number', ['nonceEnforcement', 'nonceIntegrity'], {}, true],
  ['keeps the place where the node does not say that it used its number', ['nonceEnforcement'], {}, true],
  ['keeps the place where the node may still apply it', ['nonceIntegrity'], {}, true],
  ['keeps the place while its result is not final', ['nonceEnforcement', 'nonceIntegrity'], { resultCommittedInBlock: null }, true],
]) {
  test(`a failed payment of the buyer ${label}`, async t => {
    const f = await shop(t), { r } = f, job = resumeJob(215);
    await f.begin(job);
    const payee = r.world.driver.state(job).agreement.terms.payoutBindings[0].payeeAddress;
    f.reads();
    f.transfer(payee);
    Object.assign(f.wallet.at(-1), { status: 'failed', blockNumber: MARK - 1 });
    const { hash } = f.wallet.at(-1);
    f.override = (message, data) => {
      if (message === 'getNetworkInfo') return jsonResponse(networkInfo({ version: '1.0.0-rc.33', room10: true, reportedHeight: r.node.head },
        Object.fromEntries(forks.map(name => [name, { activated: true, activationHeight: 0 }]))));
      if (message === 'getTransactionStatus' && data.hash === hash) return response({ state: 'failed', blockNumber: MARK - 1, checkedThroughBlock: MARK,
        resultCommittedInBlock: MARK, code: 'TEST', message: 'TEST failed', ...change });
      return undefined;
    };
    await f.mark(job);
    assert.equal((await f.proof(job)).closingBlock.account, 2);
    r.node.head = MARK + 16;
    await f.sweep();
    assert.equal(Boolean((await f.proof(job)).digest), !held);
    f.advanceTo(f.admitted(job) + HOUR);
    await f.refresh();
    assert.equal(f.places(), held ? 1 : 0);
  });
}

// With commit-on-signature one block can hold the Agreement and its commitment, and a payment with a lower number than the Agreement.
for (const [label, payment, block, unreadable, earlier] of [
  ['a payment in it holds the place', true, COMMITTED, false],
  ['another transfer in it does not', false, COMMITTED, false],
  ['a transfer to the seller in an earlier block does not', true, COMMITTED - 1, false],
  ['a payment in an earlier block of the same second holds the place', true, COMMITTED - 1, false, 0],
  ['another transfer in an earlier block of the same second does not', false, COMMITTED - 1, false, 0],
  ['an unreadable number holds the place until it is read', false, COMMITTED, true],
]) {
  test(`below an Agreement in the commitment's own block: ${label}`, async t => {
    const f = await shop(t, { agreementBlock: COMMITTED, earlier }), { r } = f, job = resumeJob(213);
    r.node.blockAt = r.clock.now();
    f.transfer(buyer.address, '1', COMMITTED - 1);
    f.transfer(payment ? addressForClaim(r.world.signer.claim) : buyer.address, '1', block);
    f.transfer(buyer.address, '1', COMMITTED);
    await f.begin(job);
    assert.equal(f.wallet.length, 4);
    f.reads();
    let time = performance.now();
    t.mock.method(performance, 'now', () => time);
    if (unreadable) f.override = (message, data) => message === 'getTxByHash' && data.hash === f.wallet[1].hash
      ? response({ ...f.wallet[1], signature: f.wallet[0].signature }) : undefined;
    await f.mark(job);
    r.node.head = MARK + 16;
    f.advanceTo(f.admitted(job) + HOUR);
    time += 900_000;
    await f.sweep();
    const held = payment && (block === COMMITTED || earlier === 0);
    assert.equal(Boolean((await f.proof(job)).digest), !held && !unreadable);
    await f.refresh();
    assert.equal(f.places(), held || unreadable ? 1 : 0);
    if (!unreadable) return;
    f.override = () => undefined;
    time += 900_000;
    await f.sweep();
    await f.refresh();
    assert.equal(f.places(), 0);
  });
}

test('a block without a readable time frees no place, whatever stands there, until its time can be read', async t => {
  const f = await shop(t, { agreementBlock: COMMITTED, earlier: 0 }), { r } = f, job = resumeJob(214);
  r.node.blockAt = r.clock.now();
  f.transfer(buyer.address, '1', COMMITTED - 1);
  await f.begin(job);
  f.reads();
  let time = performance.now(), asked = 0, stamp;
  t.mock.method(performance, 'now', () => time);
  await f.mark(job);
  f.override = (message, data) => {
    if (message !== 'getBlockByNumber' || data.blockNumber !== COMMITTED - 1) return undefined;
    asked++;
    return response({ number: COMMITTED - 1, status: 'confirmed', hash: r.node.blockHash(COMMITTED - 1), validation_data: { simulated: true },
      content: { timestamp: stamp, previousHash: f.chainIdentity(), ordered_transactions: f.wallet.filter(tx => tx.blockNumber === COMMITTED - 1).map(tx => tx.hash) } });
  };
  r.node.head = MARK + 16;
  f.advanceTo(f.admitted(job) + HOUR);
  for (stamp of [null, '', false, [], 0, -1, '1793102415', 1793102415.5, undefined]) {
    const before = asked, label = JSON.stringify(stamp) ?? 'missing';
    time += 900_000;
    await f.sweep();
    assert.ok(asked > before, `the block was read with the time ${label}`);
    assert.equal((await f.proof(job)).digest, undefined, label);
    await f.refresh();
    assert.equal(f.places(), 1, label);
  }
  f.override = () => undefined;
  time += 900_000;
  await f.sweep();
  await f.refresh();
  assert.equal(f.places(), 0);
});

for (const [label, change, outcome] of [
  ['resumes after the last fully checked buyer number', null, 'resumed'],
  ['starts again from a checkpoint of an earlier release', { below: undefined, agreementBlock: undefined }, 'restarted'],
  ['holds the place on a checkpoint whose lower look was changed', { below: true }, 'held'],
  ['holds the place on a checkpoint whose Agreement block was changed', { agreementBlock: 0 }, 'held'],
]) test(`a timed sweep ${label} across restart`, async t => {
  const f = await shop(t), { r } = f, job = resumeJob(211);
  await f.begin(job);
  f.transfer(buyer.address);
  f.transfer(buyer.address);
  f.reads();
  await f.mark(job);
  r.node.head += 16;
  const lines = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (line, ...args) => {
    if (!String(line).startsWith('Seller places held')) return write(line, ...args);
    lines.push(line);
    return true;
  });
  const timeout = AbortSignal.timeout, deadline = new AbortController();
  const clock = t.mock.method(AbortSignal, 'timeout', ms => ms === 30_000 ? deadline.signal : timeout(ms));
  // The blocks are read for a payment first, each transfer in them once. The deadline passes as the buyer's numbers are checked after that.
  let bodies = 0;
  f.override = (message, data) => {
    if (message === 'getTxByHash' && data.hash === f.wallet[2].hash && ++bodies === 2) {
      deadline.abort(new DOMException('proof deadline', 'TimeoutError'));
      return Promise.reject(deadline.signal.reason);
    }
    return undefined;
  };
  await f.sweep();
  clock.mock.restore();
  const partial = await f.proof(job);
  assert.match(partial.progress.route, /^[a-f0-9]{64}$/);
  assert.deepEqual([partial.progress.through, partial.progress.agreementBlock, partial.progress.below], [2, 1, false]);
  assert.equal(partial.digest, undefined);
  assert.match(lines.at(-1), /timed out: 1\n$/);
  assert.equal(f.places(), 1);
  await r.restart();
  f.reads();
  if (change) await f.changeProgress(job, change);
  const seen = [];
  f.override = (message, data) => {
    if (message === 'getTxByHash') seen.push(data.hash);
    return undefined;
  };
  f.transfer(buyer.address);
  await f.sweep();
  if (outcome === 'held') {
    assert.ok(!seen.includes(f.wallet[2].hash));
    assert.equal((await f.proof(job)).digest, undefined);
    return assert.equal(f.places(), 1);
  }
  assert.equal(seen.includes(f.wallet[1].hash), outcome === 'restarted');
  assert.ok(seen.includes(f.wallet[2].hash));
  assert.ok(seen.includes(f.wallet[3].hash));
  const complete = await f.proof(job);
  assert.ok(complete.digest);
  assert.equal(complete.last, 4);
  assert.equal(complete.progress, undefined);
});

test('a transfer to the seller with no order stays held while another order returns its place', async t => {
  const f = await shop(t), { r } = f, first = resumeJob(203), second = resumeJob(204);
  await f.begin(first);
  f.transfer(r.world.driver.state(first).agreement.terms.payoutBindings[0].payeeAddress);
  await f.begin(second);
  f.reads();
  await f.mark(first);
  r.node.head += 16;
  await f.sweep();
  f.advanceTo(f.admitted(first) + HOUR);
  await f.refresh();
  assert.equal(f.places(), 1);
  assert.equal((await f.proof(first)).digest, undefined);
  assert.ok((await f.proof(second)).digest);
});

for (const restart of [false, true]) {
  test(`a transfer included before the deadline can be reported after the closing mark${restart ? ' across restart' : ''}`, async t => {
    const f = await shop(t), { r } = f, job = resumeJob(205);
    const deadline = await f.begin(job);
    f.advanceTo(deadline - 1000);
    const { txHash, includedAt } = await r.world.payShared([{ jobId: job }]);
    assert.ok(includedAt < deadline);
    // The transfer is on the node but the wallet history page is unavailable.
    f.override = (message, data) => {
      if (message === 'getNetworkInfo') return f.networkInfo();
      if (message === 'getAddressNonce' && data.address === buyer.address) return response(2);
      if (message === 'getTransactionHistory') return response([]);
      return undefined;
    };
    let remove = f.reads();
    await f.mark(job);
    if (restart) { await r.restart(); remove = f.reads(); }
    r.node.head += 16;
    f.advanceTo(f.admitted(job) + HOUR);
    await f.sweep();
    await f.refresh();
    assert.equal(f.places(), 1);
    remove();
    showSellerBlock(f);
    const result = await r.send(paths.payments, job, { jobId: job, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(r.broadcasts(job, deliverableAddress(job)).length, 1);
    await f.sweep();
    assert.equal((await f.proof(job)).digest, undefined);
  });
}

// The seller proves the order unpaid while its node doesn't show the transfer, and gives the place back.
// `next`: another order takes the place. `asks`: another order only asks for a challenge. `early`: before any later pass.
for (const [label, { stop = null, next = false, early = false, asks = false, passes = 0, reports = 1 }] of Object.entries({
  'the place is given back': {}, 'the place is given back, across restart': { stop: 'restart' },
  'another order holds that place': { next: true }, 'another order holds that place, across restart': { next: true, stop: 'restart' },
  'the next order started right after the proof': { next: true, early: true },
  'the next order started right after the proof, across restart': { next: true, early: true, stop: 'restart' },
  'only a challenge followed the proof': { early: true, asks: true },
  'only a challenge followed the proof, across restart': { early: true, asks: true, stop: 'restart' },
  'only a challenge followed the proof, two passes later': { early: true, asks: true, passes: 2 },
  'only a challenge followed the proof, twice at once': { early: true, asks: true, reports: 2 },
  'another order holds that place, twice at once': { next: true, reports: 2 },
})) test(`a transfer included before the deadline is delivered once when it is reported after ${label}`, async t => {
  const f = await shop(t), { r } = f, job = resumeJob(208), other = resumeJob(209);
  const deadline = await f.begin(job);
  // Room for no further order beside this one. Skip these rows for `early` so the tick that saves the proof leaves the job for the next call to retire.
  if (next && !early) f.openOthers(f.ordersFit());
  f.advanceTo(deadline - 1000);
  const { txHash, includedAt } = await r.world.payShared([{ jobId: job }]);
  assert.ok(includedAt < deadline);
  await proveUnpaid(f, job, early);
  if (next) {
    const { blockAt } = r.node;
    await f.begin(other);
    r.node.blockAt = blockAt; // The first order's commitment stays in the block it was read in.
    assert.equal(f.places(), 1);
  }
  if (asks) await askChallenge(f, other);
  // Whoever retires the order gives its whole place back in that same step.
  assert.deepEqual(jobRows(f, job), { job: 0, retired: 1, closed: 1 });
  for (let pass = 0; pass < passes; pass++) await f.tick();
  if (stop === 'restart') await r.restart();
  const live = () => f.db.prepare("SELECT jobId FROM kit_allocations WHERE state = 'live' ORDER BY jobId").pluck().all();
  const places = f.places(), allocations = live();
  assert.equal(places, next ? 1 : 0);
  assert.equal(allocations.includes(job), false);
  showSellerBlock(f);
  const address = deliverableAddress(job), signatures = () => r.world.trace.events().filter(event => event === 'sign').length;
  const signedBefore = signatures(), answers = await Promise.all(Array.from({ length: reports }, () => reportPayment(f, job, txHash)));
  const first = answers.find(answer => answer.status === 200);
  assert.ok(first, JSON.stringify(answers.map(answer => answer.body)));
  for (const otherAnswer of answers) {
    if (otherAnswer === first) continue;
    if (otherAnswer.status === 200) assert.deepEqual(otherAnswer.body, first.body);
    else assert.deepEqual([otherAnswer.status, otherAnswer.body], [503, { error: 'seller_effect_pending', message: 'seller_effect_pending' }]);
  }
  assert.equal(r.broadcasts(job, address).length, 1);
  assert.equal(r.confirms(job, address).length, 1);
  const effects = r.effects(), signed = signatures(), { nonce } = r.node;
  assert.ok(signed > signedBefore);
  const again = await reportPayment(f, job, txHash);
  assert.deepEqual([again.status, again.body], [200, first.body]);
  assert.deepEqual([r.broadcasts(job, address).length, r.effects(), signatures(), r.node.nonce], [1, effects, signed, nonce]);
  assert.deepEqual([f.places(), live()], [places, allocations], 'the late payment takes no place from another order');
});

test('a transfer included before the deadline is delivered once when it is reported after only a challenge followed the proof, across a kill', async t => {
  const shared = sharedFiles(t), agreements = new Map(), wallet = [];
  const f = await shop(t, { files: shared.files, stateFile: shared.stateFile, agreements, wallet });
  const { r } = f, job = resumeJob(208), other = resumeJob(209);
  const deadline = await f.begin(job);
  f.advanceTo(deadline - 1000);
  const { txHash, includedAt } = await r.world.payShared([{ jobId: job }]);
  assert.ok(includedAt < deadline);
  // Save the unpaid proof one millisecond before the hour so startup in the child leaves the job open until the challenge runs.
  const remove = f.reads();
  await f.mark(job);
  r.node.head += 16;
  f.advanceTo(f.admitted(job) + HOUR - 1);
  await f.tick();
  assert.ok((await f.proof(job))?.digest);
  assert.deepEqual(jobRows(f, job), { job: 1, retired: 0, closed: 0 });
  remove();
  const kept = r.snapshot();
  await f.close();
  const child = await forkResumeChild(t, 'challenge-then-die', shared, {
    kept, jobId: other, retiredJob: job, advanceMs: 1, deadlineSecAfterCommit: 1800,
    // The restarted node can still verify the block read by the first seller.
    deadlineBlock: { head: r.node.head, version: REVIEWED, room10: true, blockAt: f.markTime },
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(child.report?.status, 200, JSON.stringify(child.report));
  assert.deepEqual(child.report.before, { job: 1, retired: 0, closed: 0 });
  assert.deepEqual(child.report.after, { job: 0, retired: 1, closed: 1 });
  assert.equal(existsSync(join(shared.files.dataDirectory, 'seller-state.lock')), true);
  const raw = new Database(join(shared.files.dataDirectory, 'transport', 'transport.sqlite'));
  try { assert.deepEqual(jobRows({ db: raw }, job), { job: 0, retired: 1, closed: 1 }); }
  finally { raw.close(); }
  const after = await shop(t, { files: shared.files, stateFile: shared.stateFile, kept: child.report.kept, agreements, wallet });
  assert.deepEqual(jobRows(after, job), { job: 0, retired: 1, closed: 1 });
  const live = () => after.db.prepare("SELECT jobId FROM kit_allocations WHERE state = 'live' ORDER BY jobId").pluck().all();
  const places = after.places(), allocations = live();
  assert.equal(places, 0);
  assert.equal(allocations.includes(job), false);
  showSellerBlock(after);
  const address = deliverableAddress(job), signatures = () => after.r.world.trace.events().filter(event => event === 'sign').length;
  const signedBefore = signatures(), first = await reportPayment(after, job, txHash);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(after.r.broadcasts(job, address).length, 1);
  assert.equal(after.r.confirms(job, address).length, 1);
  const effects = after.r.effects(), signed = signatures(), { nonce } = after.r.node;
  assert.ok(signed > signedBefore);
  const again = await reportPayment(after, job, txHash);
  assert.deepEqual([again.status, again.body], [200, first.body]);
  assert.deepEqual([after.r.broadcasts(job, address).length, after.r.effects(), signatures(), after.r.node.nonce], [1, effects, signed, nonce]);
  assert.deepEqual([after.places(), live()], [places, allocations], 'the late payment takes no place from another order');
});

test('a transfer included before the deadline is delivered once when /ready retires the unpaid order through fitsNewPurchase', async t => {
  // A whole order reserves 90 history rows. Leave room for one beside the
  // committed order, and less than two even after retirement frees its slots.
  t.after(() => setJournalLimits());
  setJournalLimits({ maxRecords: 2 * 90 - 1 });
  const f = await shop(t), { r } = f, job = resumeJob(213);
  const deadline = await f.begin(job);
  f.advanceTo(deadline - 1000);
  const { txHash, includedAt } = await r.world.payShared([{ jobId: job }]);
  assert.ok(includedAt < deadline);
  // Save the unpaid proof one millisecond before the hour so the tick leaves the job open.
  const remove = f.reads();
  await f.mark(job);
  r.node.head += 16;
  f.advanceTo(f.admitted(job) + HOUR - 1);
  await f.tick();
  assert.ok((await f.proof(job))?.digest);
  assert.deepEqual(jobRows(f, job), { job: 1, retired: 0, closed: 0 });
  remove();
  // Fill the remaining room for another whole order, then advance past the hour without running any pass.
  assert.equal(f.ordersFit(), 1);
  f.openOthers(f.ordersFit());
  assert.equal(f.ordersFit(), 0);
  f.advanceTo(f.admitted(job) + HOUR);
  assert.deepEqual(jobRows(f, job), { job: 1, retired: 0, closed: 0 });
  assert.equal(f.places(), 1);
  // Other orders hold all the room, so the seller stays closed for a new one; asking still returns this order's place.
  const reply = await fetchAsHost({ authority: new URL(r.world.listing.seller.publicEndpoint).host })(`${r.world.url}/ready`), text = await reply.text();
  assert.equal(reply.status, 503, text);
  assert.deepEqual(JSON.parse(text).causes, ['kit_capacity_drain']);
  assert.deepEqual(jobRows(f, job), { job: 0, retired: 1, closed: 1 });
  assert.equal(f.ordersFit(), 0);
  const live = () => f.db.prepare("SELECT jobId FROM kit_allocations WHERE state = 'live' ORDER BY jobId").pluck().all();
  const places = f.places(), allocations = live();
  assert.equal(places, 0);
  assert.equal(allocations.includes(job), false);
  showSellerBlock(f);
  const address = deliverableAddress(job), signatures = () => r.world.trace.events().filter(event => event === 'sign').length;
  const signedBefore = signatures(), first = await reportPayment(f, job, txHash);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(r.broadcasts(job, address).length, 1);
  assert.equal(r.confirms(job, address).length, 1);
  const effects = r.effects(), signed = signatures(), { nonce } = r.node;
  assert.ok(signed > signedBefore);
  const again = await reportPayment(f, job, txHash);
  assert.deepEqual([again.status, again.body], [200, first.body]);
  assert.deepEqual([r.broadcasts(job, address).length, r.effects(), signatures(), r.node.nonce], [1, effects, signed, nonce]);
  assert.deepEqual([f.places(), live()], [places, allocations], 'the late payment takes no place from another order');
});

test('a delivered order whose payment wire attempt ended without an answer replays the recorded delivery after retirement', async t => {
  const job = resumeJob(215);
  // The same kind of order in a shop of its own, where nothing stops: its answer has the form that the buyer must get.
  const own = await shop(t);
  own.advanceTo(await own.begin(job) - 1000);
  const { txHash: ownTx } = await own.r.world.payShared([{ jobId: job }]);
  showSellerBlock(own);
  const control = await reportPayment(own, job, ownTx);
  assert.deepEqual([control.status, control.body.delivery?.status], [200, 'delivered'], JSON.stringify(control.body));
  await own.close();
  let sessionState = null, blockAfterDelivered = true;
  const f = await shop(t, { contextSessionState: ({ jobId }) => (jobId === job ? sessionState : null) });
  const { r } = f;
  const savedSession = (id) => {
    const path = join(r.files.dataDirectory, 'seller', 'seller-state.sqlite');
    if (!existsSync(path)) return null;
    const state = new Database(path, { readonly: true });
    try {
      const row = state.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(id);
      return row ? JSON.parse(row.value).payload.body.session : null;
    } finally { state.close(); }
  };
  const deadline = await f.begin(job);
  f.advanceTo(deadline - 1000);
  const { txHash, includedAt } = await r.world.payShared([{ jobId: job }]);
  assert.ok(includedAt < deadline);
  assert.equal(txHash, ownTx);
  showSellerBlock(f);
  // Fail only the Deliverable transaction readback once the delivered session is persisted:
  // the first request stops in revalidation (leaving the attempt pending), and the retry is held (ending it with no outcome).
  const stopReads = r.world.addReply(({ body }) => {
    const call = body?.params?.[0], session = blockAfterDelivered ? savedSession(job) : null;
    if (session?.stage !== 'delivered') return undefined;
    const deliverableHash = session.deliveryReady.anchorReceipt.transactionRef.value;
    if (['getTxByHash', 'getTransactionStatus'].includes(call?.message) && call.data?.hash === deliverableHash) {
      return new Response('TEST read unavailable', { status: 503 });
    }
    return undefined;
  });
  const halted = await reportPayment(f, job, txHash);
  assert.equal(halted.status, 503, JSON.stringify(halted.body));
  assert.equal(halted.body.error, 'seller_source_unavailable');
  const recorded = savedSession(job);
  assert.equal(recorded?.stage, 'delivered');
  assert.ok(recorded.deliveryReady && recorded.deliveryEvidenceWork?.receipt);
  const journal = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { clock: r.clock.now });
  const target = { seller: r.world.signer.claim, jobId: job, path: paths.payments };
  assert.equal(inspectWireOperation(journal, target).state, 'pending');

  blockAfterDelivered = false;
  stopReads();

  // For the retry the node shows another time for the block of the payment evidence, so the saved receipt is not confirmed.
  r.clock.advance(PAST_LEASE_MS);
  const otherTime = showSellerBlock(f);
  const held = await reportPayment(f, job, txHash);
  assert.deepEqual([held.status, held.body.status], [200, 'held'], JSON.stringify(held.body));
  assert.equal(inspectWireOperation(journal, target).state, 'ended');
  otherTime();

  // With the operator session reader reporting a terminal state, the delivered order returns its place after the hour.
  sessionState = 'finalised';
  f.advanceTo(f.admitted(job) + HOUR);
  await f.refresh();
  assert.deepEqual(jobRows(f, job), { job: 0, retired: 1, closed: 1 });
  const live = () => f.db.prepare("SELECT jobId FROM kit_allocations WHERE state = 'live' ORDER BY jobId").pluck().all();
  const places = f.places(), allocations = live();
  assert.equal(places, 0);
  assert.equal(allocations.includes(job), false);

  const deliverable = deliverableAddress(job), evidence = deliveryEvidenceAddress(job);
  const signatures = () => r.world.trace.events().filter(event => event === 'sign').length;
  const deliverables = r.broadcasts(job, deliverable).length, evidences = r.broadcasts(job, evidence).length;
  const effects = r.effects(), signed = signatures(), { nonce } = r.node;
  assert.deepEqual([deliverables, evidences], [1, 1]);

  const first = await reportPayment(f, job, txHash);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const form = value => (value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, form(item)])) : typeof value);
  assert.deepEqual(form(first.body), form(control.body));
  assert.deepEqual([first.body.status, first.body.delivery.status, first.body.delivery.evidencePublication],
    [control.body.status, control.body.delivery.status, control.body.delivery.evidencePublication]);
  // The Deliverable is read again for the answer, so its receipt has a new reading time and proof of that reading. The rest is as saved.
  const lasting = receipt => {
    const kept = structuredClone(receipt);
    delete kept.observedAt;
    delete kept.evidence.value;
    return kept;
  };
  assert.deepEqual(lasting(first.body.delivery.anchorReceipt), lasting(recorded.deliveryReady.anchorReceipt));
  assert.deepEqual([first.body.settlementId, first.body.evidenceAddress, first.body.evidenceHash],
    [recorded.nativeEvidenceWork.intake.settlementId, recorded.nativeEvidenceWork.address, recorded.nativeEvidenceWork.intake.evidenceHash]);
  assert.deepEqual([first.body.delivery.fulfilmentId, first.body.delivery.logicalAddress, first.body.delivery.contentHash,
    first.body.delivery.evidenceHash, first.body.delivery.deliveryBinding, first.body.delivery.evidenceReceipt],
  [recorded.deliveryReady.fulfilmentId, recorded.deliveryReady.logicalAddress, recorded.deliveryReady.contentHash,
    recorded.deliveryReady.evidenceHash, recorded.deliveryReady.deliveryBinding, recorded.deliveryEvidenceWork.receipt]);
  assert.deepEqual([r.broadcasts(job, deliverable).length, r.broadcasts(job, evidence).length, r.effects(), signatures(), r.node.nonce],
    [deliverables, evidences, effects, signed, nonce]);
  assert.deepEqual([f.places(), live()], [places, allocations], 'the replay takes no place or allocation');

  const again = await reportPayment(f, job, txHash);
  assert.deepEqual([again.status, again.body], [200, first.body]);
  assert.deepEqual([r.broadcasts(job, deliverable).length, r.broadcasts(job, evidence).length, r.effects(), signatures(), r.node.nonce],
    [deliverables, evidences, effects, signed, nonce]);
  assert.deepEqual([f.places(), live()], [places, allocations]);
});

for (const [label, { closed = false, late = false }] of Object.entries({
  'an order closed without the unpaid proof takes no payment report': { closed: true },
  'a transfer included after the deadline is not delivered once the place is given back': { late: true },
})) test(label, async t => {
  const f = await shop(t), { r } = f, job = resumeJob(210), other = resumeJob(211);
  const deadline = await f.begin(job);
  f.advanceTo(late ? deadline + 1000 : deadline - 1000);
  const { txHash } = await r.world.payShared([{ jobId: job }]);
  if (closed) {
    f.advanceTo(f.admitted(job) + HOUR);
    await askChallenge(f, other);
    assert.deepEqual(jobRows(f, job), { job: 1, retired: 0, closed: 0 });
    f.db.prepare('UPDATE kit_job_owners SET closed = 1 WHERE job = ?').run(job);
  } else {
    await proveUnpaid(f, job, true);
    await askChallenge(f, other);
    assert.deepEqual(jobRows(f, job), { job: 0, retired: 1, closed: 1 });
  }
  showSellerBlock(f);
  const effects = r.effects(), refused = await reportPayment(f, job, txHash);
  assert.deepEqual([refused.status, refused.body.error], closed ? [409, 'context_job_closed'] : [200, undefined]);
  if (late) assert.deepEqual(refused.body, { status: 'rejected', reason: 'payment-after-deadline' });
  assert.deepEqual([r.broadcasts(job, deliverableAddress(job)).length, r.effects()], [0, effects]);
});

test('a payment claim saved after the block proof keeps its job and its allocation', async t => {
  const f = await shop(t), { r } = f, job = resumeJob(206);
  await f.begin(job);
  f.reads();
  await f.mark(job);
  r.node.head += 16;
  await f.sweep();
  assert.ok((await f.proof(job)).digest);
  f.db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run('9'.repeat(64), job, 'a'.repeat(64));
  f.advanceTo(f.admitted(job) + HOUR);
  await f.refresh();
  assert.equal(f.places(), 1);
  assert.equal(f.db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(job).state, 'live');
  await r.restart();
  assert.equal(f.places(), 1);
});

test('a payment command that has not reached the wire keeps the commitment open', async t => {
  const f = await shop(t), { r } = f, job = resumeJob(207);
  await f.begin(job);
  f.reads();
  await f.mark(job);
  f.db.exec('CREATE TABLE delegated_command_requests (jobId TEXT, route TEXT, state TEXT, envelope TEXT)');
  f.db.prepare('INSERT INTO delegated_command_requests VALUES (?, ?, ?, ?)').run(job, paths.payments, 'pending', '{}');
  r.node.head += 16;
  f.advanceTo(f.admitted(job) + HOUR);
  await f.sweep();
  await f.refresh();
  assert.equal((await f.proof(job)).digest, undefined);
  assert.equal(f.places(), 1);
});

test('a new order commits, pays and takes delivery during an unanswered unpaid proof', async t => {
  const f = await shop(t), { r } = f, old = resumeJob(501), paid = resumeJob(502);
  await f.begin(old);
  const remove = f.reads();
  await f.mark(old);
  r.node.head += 16;
  const entered = Promise.withResolvers(), answer = Promise.withResolvers();
  f.override = (message, data) => {
    if (message !== 'getAddressNonce' || data.address !== buyer.address) return undefined;
    entered.resolve();
    return answer.promise;
  };
  const pass = f.sweep();
  await entered.promise;
  remove();
  try {
    const [key] = await f.entry(old);
    assert.equal(f.locks().some(lock => lock.key === key), false);
    r.node.blockAt = r.clock.now();
    assert.equal((await r.pay(paid)).status, 200);
    assert.equal(r.broadcasts(paid).length, 1);
    assert.equal(r.broadcasts(paid, deliverableAddress(paid)).length, 1);
    assert.equal((await f.proof(old)).digest, undefined);
  } finally {
    answer.reject(new Error('no reply'));
    await pass;
  }
  assert.equal((await f.proof(old)).digest, undefined);
});

// The host supplies the unpaid order and its confirmed history. Seed the other
// order's settlement and reserve its answer in the same wire journal.
for (const [answer, returnsPlace, verifies] of [
  ['completed at another price', true, true],
  ['completed at the same price', false, false],
  ['completed with a contested settlement', false, false],
  ['pending', false, false],
  ['bound to another buyer', false, false],
  ['unverifiable', false, true],
]) {
  test(`a seller transfer with a payment answer ${answer} ${returnsPlace ? 'returns' : 'holds'} the unpaid place`, async t => {
    const f = await shop(t), { r, db } = f, job = resumeJob(220), paidJob = resumeJob(221);
    await f.begin(job);
    const seller = r.world.signer.claim, profile = r.world.driver.wire.binding.profile;
    const contested = answer === 'completed with a contested settlement';
    const path = join(r.files.dataDirectory, 'seller', 'seller-state.sqlite');
    const state = new Database(path, { readonly: true });
    t.after(() => state.close());
    const stored = state.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(job);
    const unpaid = { ...JSON.parse(stored.value).payload.body.session, settlementBound: false };
    const agreement = structuredClone(unpaid.agreement);
    agreement.jobId = paidJob;
    if (answer !== 'completed at the same price') agreement.terms.price.amount = '1';
    const { payee, price } = agreementTerms(agreement);
    f.transfer(payee, price.amountOs);
    const { hash: txHash, blockNumber } = f.wallet.at(-1);
    const paid = { jobId: paidJob, agreement, agreementHash: contentHash(agreement), settlementBound: true,
      nativeEvidenceWork: { txHash, payerPayingKey: buyer.claim, intake: { disposition: 'verified', fulfilment: 'claim',
        settlementId: answer === 'completed at the same price' ? undefined : 'demos:' + txHash, settlementIdentity: { txHash, blockNumber } } } };
    seedSettlement(r, paidJob, txHash, job);
    if (contested) contestSettlement({ path, sign: r.world.signer.sign }, paidJob);
    const target = { jobId: paidJob, seller, path: paths.payments };
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, paidJob, wireOperationId(target));
    const journal = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { clock: r.clock.now });
    const payer = answer === 'bound to another buyer' ? testWallet(19).claim : buyer.claim;
    const binding = wireOperationBinding({ profile, buyer: payer, agreementHash: paid.agreementHash });
    const effect = reserveEffect(journalStore(journal), { ...target, key: sha256Hex(paidJob), binding, requestHash: sha256Hex(txHash) });
    const outcome = { status: 200, text: JSON.stringify({ status: 'delivered', jobId: paidJob }) };
    if (answer !== 'pending') completeWireEffect(journal, effect, outcome);

    const lookups = [], claims = [], checked = [];
    const agent = {
      settlementJob(id) {
        lookups.push(id);
        return !contested && id === 'demos:' + txHash ? paidJob : null;
      },
      durableSessionOf: id => id === job ? unpaid : id === paidJob ? paid : null,
      holdsRecordedPayment: id => id === paidJob, retainsPaymentWork: id => id === paidJob,
      retainsPaymentClaim(id, claim) {
        claims.push([id, claim]);
        return id === paidJob && claim.txHash === txHash && claim.payerPayingKey === buyer.claim;
      },
      async revalidateCompletedAnswer(input) {
        checked.push(input);
        if (answer === 'unverifiable') throw new Error('TEST payment source unavailable');
      },
    };
    const admissionRecord = id => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(id).record);
    const watch = watchUnpaidCommitments({ agent, admissionRecord, db, journal, seller, profile, now: r.clock.now, held: () => true });
    f.reads();
    await f.mark(job);
    const rows = () => ({ unpaid: jobRows(f, job), allocation: db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(job),
      payments: db.prepare('SELECT * FROM kit_payment_transactions').all(), settlements: state.prepare('SELECT * FROM seller_settlements').all() });
    const before = contested ? rows() : null;
    r.node.head += 16;
    await f.review(watch, job, { signal: t.signal, check: () => 30_000, read: work => work(), progress() {} });
    if (contested) assert.deepEqual(lookups, ['demos:' + txHash]);
    assert.deepEqual(claims, contested ? [] : [[paidJob, { txHash, payerPayingKey: buyer.claim }]]);
    assert.deepEqual(checked, verifies ? [{ jobId: paidJob, path: paths.payments, outcome }] : []);
    assert.equal(watch.ended(job), returnsPlace);
    assert.equal(Boolean((await f.proof(job)).digest), returnsPlace);
    f.advanceTo(f.admitted(job) + HOUR);
    await f.sweep();
    await f.refresh();
    assert.equal(f.places(), returnsPlace ? 0 : 1);
    if (contested) assert.deepEqual(rows(), before);
  });
}
