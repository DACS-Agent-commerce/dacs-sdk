import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, completeWireEffect, openWireRequestJournal, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { nativePaymentContent, nodeTransactionAnswer, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { buyer, testWallet } from './helpers/protocol-fixture.mjs';

// Loaded after the worlds, whose purchase switch the product must see.
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { agreementTerms, deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
const { sweepCommitments } = await import('../src/devnet-demo/commitment-close.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const HOUR = 3_600_000, MARK = 200;
// The block of the seller's commitment. The buyer's Agreement stands in block 1 unless a test names another.
const COMMITTED = 2;
const sign = text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex');
const response = value => jsonResponse(ok(value));

// Add the buyer's actual account sequence to the two-party host fixture. The
// Agreement reader and the node name the same signed storage transaction.
// The blocks before the commitment's are `earlier` ms older.
async function shop(t, { agreementBlock = 1, earlier = 1000 } = {}) {
  let artifacts, pins;
  const agreements = new Map(), wallet = [];
  let tick;
  const every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === 60_000) tick = callback;
    return every(callback, ms, ...args);
  });
  const r = await resumeHostWorld(t, {
    deadlineSecAfterCommit: 1800,
    afterFinalize({ session }, members) {
      artifacts = session.artifactJournal;
      pins = session.transport.pins;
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
  const db = new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'));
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
    r, changeProgress, wallet, db, places, refresh, entry, proof, locks: () => artifacts.inspectLocks(), sweep: () => sweepCommitments(artifacts),
    admitted: job => JSON.parse(state(job).record).admittedAt,
    advanceTo: time => r.clock.advance(time - r.clock.now()),
    review: async (watch, job, turn) => {
      const [key, row] = await entry(job);
      const source = { currentLocal: () => ({ connectionId: 'fixture' }), observeIdentity: async () => pins.chainIdentity, fetchImpl: r.node.fetch };
      // The qualified build that a running seller reads for this node.
      const readQualifiedBuild = async () => ({ commit: 'e6af8f4023fa4e77f482503dae97f1ca00834bf9', connectionGeneration: 'fixture' });
      await watch.check({ key, row, artifacts, chain: { source, readQualifiedBuild }, pins }, turn);
    },
    transfer(to, amount = '1', blockNumber = MARK - 1) {
      const content = nativePaymentContent({ from: buyer.address, to, amount, nonce: wallet.length + 1, timestamp: r.clock.now() });
      wallet.push(nodeTransactionAnswer(signedTransaction(content, sign), { blockNumber }));
    },
    override: () => undefined,
    chainIdentity: () => pins.chainIdentity,
  };
  const install = () => r.world.addReply(({ body }) => {
    const { message, data } = body?.params?.[0] ?? {};
    const replacement = fixture.override(message, data);
    if (replacement !== undefined) return replacement;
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
  await r.restart();
  f.reads();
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
  const mark = await f.proof(job);
  r.node.head += 16;
  const before = r.effects(), lines = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (line, ...args) => {
    if (!String(line).startsWith('Seller places held')) return write(line, ...args);
    lines.push(line);
    return true;
  });
  const commitment = (await f.entry(job))[1].hash;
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

for (const [label, stamp] of [['null', null], ['an empty text', ''], ['false', false], ['an empty list', []], ['zero', 0], ['a negative number', -1],
  ['a number as text', '1793102415'], ['a fraction', 1793102415.5], ['missing', undefined]]) {
  test(`a payment stays counted while the time of its block is ${label}, and no place is freed until every time can be read`, async t => {
    const f = await shop(t, { agreementBlock: COMMITTED, earlier: 0 }), { r } = f, job = resumeJob(214);
    r.node.blockAt = r.clock.now();
    f.transfer(buyer.address, '1', COMMITTED - 1);
    await f.begin(job);
    f.reads();
    let time = performance.now(), asked = 0;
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
    time += 900_000;
    await f.sweep();
    assert.ok(asked > 0, 'the block without a readable time was read');
    assert.equal((await f.proof(job)).digest, undefined);
    await f.refresh();
    assert.equal(f.places(), 1);
    f.override = () => undefined;
    time += 900_000;
    await f.sweep();
    await f.refresh();
    assert.equal(f.places(), 0);
  });
}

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
  f.override = (message, data) => {
    if (message === 'getTxByHash' && data.hash === f.wallet[2].hash) {
      deadline.abort(new DOMException('proof deadline', 'TimeoutError'));
      return Promise.reject(deadline.signal.reason);
    }
    return undefined;
  };
  await f.sweep();
  clock.mock.restore();
  const partial = await f.proof(job);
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
    r.world.addReply(({ body }) => {
      const call = body?.params?.[0];
      if (call?.message !== 'getBlockByNumber' || call.data.blockNumber !== 1000) return undefined;
      return response({ number: 1000, status: 'confirmed', hash: r.node.blockHash(1000), validation_data: { simulated: true },
        content: { timestamp: Math.floor(r.clock.now() / 1000), previousHash: r.node.blockHash(999), ordered_transactions: [...r.node.applied.keys()] } });
    });
    const result = await r.send(paths.payments, job, { jobId: job, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(r.broadcasts(job, deliverableAddress(job)).length, 1);
    await f.sweep();
    assert.equal((await f.proof(job)).digest, undefined);
  });
}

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
  ['pending', false, false],
  ['bound to another buyer', false, false],
  ['unverifiable', false, true],
]) {
  test(`a seller transfer with a payment answer ${answer} ${returnsPlace ? 'returns' : 'holds'} the unpaid place`, async t => {
    const f = await shop(t), { r, db } = f, job = resumeJob(220), paidJob = resumeJob(221);
    await f.begin(job);
    const seller = r.world.signer.claim, profile = r.world.driver.wire.binding.profile;
    const state = new Database(join(r.files.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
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
      nativeEvidenceWork: { txHash, payerPayingKey: buyer.claim, intake: { settlementIdentity: { blockNumber } } } };
    const target = { jobId: paidJob, seller, path: paths.payments };
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, paidJob, wireOperationId(target));
    const journal = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { clock: r.clock.now });
    const payer = answer === 'bound to another buyer' ? testWallet(19).claim : buyer.claim;
    const binding = wireOperationBinding({ profile, buyer: payer, agreementHash: paid.agreementHash });
    const effect = reserveEffect(journalStore(journal), { ...target, key: sha256Hex(paidJob), binding, requestHash: sha256Hex(txHash) });
    const outcome = { status: 200, text: JSON.stringify({ status: 'delivered', jobId: paidJob }) };
    if (answer !== 'pending') completeWireEffect(journal, effect, outcome);

    const claims = [], checked = [];
    const agent = {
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
    r.node.head += 16;
    await f.review(watch, job, { signal: t.signal, check: () => 30_000, read: work => work(), progress() {} });
    assert.deepEqual(claims, [[paidJob, { txHash, payerPayingKey: buyer.claim }]]);
    assert.deepEqual(checked, verifies ? [{ jobId: paidJob, path: paths.payments, outcome }] : []);
    assert.equal(watch.ended(job), returnsPlace);
    assert.equal(Boolean((await f.proof(job)).digest), returnsPlace);
    f.advanceTo(f.admitted(job) + HOUR);
    await f.sweep();
    await f.refresh();
    assert.equal(f.places(), returnsPlace ? 0 : 1);
  });
}
