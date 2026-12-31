import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { domainLinkNotices, unprovenDomainLink } from '@kynesyslabs/dacs';
import { EXPECTED_KIT_VET_MODE, KIT_TP1_VET_MODE } from './helpers/seller-vet-mode.mjs';
import { endedVetWrite } from '../src/dacs/two-sided-host.mjs';
import { createSellerDirectedVet } from '../src/dacs/seller-directed-vet.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { block, buyer, day, genesisHash, jobId, link, metadata, readDomain, record, savedBlock, seller, time, txHash, world } from './helpers/seller-checks-world.mjs';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'seller-checks-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function open(t, options, path = directory(t)) {
  const w = world(path, options);
  t.after(w.close);
  return w;
}

async function restart(path, action) {
  const child = fork(new URL('./helpers/seller-checks-child.mjs', import.meta.url), [path, action]);
  const exit = once(child, 'exit');
  const message = await Promise.race([once(child, 'message'), exit.then(([code]) => { throw new Error('child exited ' + code); })]);
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  return message[0];
}

test('the seller host and the session both select seller orchestration', () => {
  assert.equal(KIT_TP1_VET_MODE, EXPECTED_KIT_VET_MODE);
  const session = readFileSync(new URL('../src/devnet-demo/seller-wallet-session.mjs', import.meta.url), 'utf8');
  assert.match(session, /^import\s*\{(?:[^}]*,)?\s*KIT_TP1_VET_MODE\s*(?:,[^}]*)?\}\s*from\s*['"]\.\.\/host\.mjs['"];?$/m);
  assert.doesNotMatch(session, /\b(?:VET_MODE|SELLER_FULFILMENT_VET_MODES|tp1G3Orchestrator)\b|tp1-g3-orchestrator|\bvetMode\s*:(?!\s*KIT_TP1_VET_MODE\b)|(?<!KIT_TP1_VET_MODE === )['"`]counterparty['"`]/);
});

test('admission reads the current list at the challenge, the answer and each signature', t => {
  const { wire, ownList, route, addBuyer, db, state } = open(t);
  const closed = { code: 'buyer_access_closed', status: 403 };
  assert.throws(() => wire.buyerAdmission.expected(jobId, buyer), closed);
  addBuyer();
  assert.equal(wire.buyerAdmission.expected(jobId, buyer).party, buyer);
  assert.equal(route.directedVet.buyerListed(jobId), true);
  const { allowed } = createSellerDirectedVet({ ...route.directedVet, createOwnRecord: (_, ports) => ports });
  allowed(jobId);
  wire.agent.beforeSigning(jobId);
  ownList.remove(buyer);
  assert.throws(() => allowed(jobId), { code: 'ADMISSION-NOT-LISTED' });
  assert.throws(() => wire.buyerAdmission.admitted(jobId, buyer, time), closed);
  assert.throws(() => route.directedVet.buyerListed(jobId), { code: 'ADMISSION-NOT-LISTED' });
  assert.throws(() => wire.agent.beforeSigning(jobId), closed);
  db.exec('DROP TABLE own_list');
  assert.throws(() => wire.buyerAdmission.expected(jobId, buyer), { code: 'PROFILE-JOB-HELD' });
  assert.equal(state.ended, undefined);
});

test('an expired demand ends the unpaid reservation and an unknown answer holds it', t => {
  const { state, wire, addBuyer } = open(t, { parts: { requiredStanding: (_, read, at) => !read ? 'unknown' : at <= read.countsUntil ? 'current' : 'ended' } });
  addBuyer();
  assert.throws(() => wire.agent.beforeSigning(jobId), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.equal(state.ended, undefined);
  const bundleHash = 'e'.repeat(64);
  state.read = { jobId, bundleHash, countsUntil: time };
  wire.agent.beforeSigning(jobId, bundleHash);
  state.now++;
  assert.throws(() => wire.agent.beforeSigning(jobId, bundleHash), { code: 'PROFILE-JOB-MISSING', status: 409 });
  assert.deepEqual(state.ended, [jobId, { sign: false }]);
});

test('only an ended unpaid job permits its exact signed failure during publication', async t => {
  const artifact = { jobId, signature: { signer: seller }, evaluatedParty: buyer, overallDecision: 'fail' };
  const writes = [];
  const anchor = { readRetained: async () => provenUnsignedAbsence('no intent'), publish: async () => {
    writes.push(endedVetWrite(artifact), endedVetWrite({ ...artifact, jobId: 'other' }));
    return { status: 'indeterminate' };
  } };
  const { route, state, wire } = open(t, { provider: { anchor } });
  const write = () => route.directedVet.write({ logicalAddress: 'vet', record: artifact, lastCheck() {} });
  await assert.rejects(write(), /closing/);
  state.status = 'aborted';
  for (const key of ['payment', 'attempt', 'commitment']) {
    state.facts[key] = 'unknown';
    assert.equal(wire.admission.paymentExposed(jobId), true);
    await assert.rejects(write(), /closing/);
    state.facts[key] = 'none';
  }
  assert.equal(await write(), null);
  assert.deepEqual(writes, [true, false]);
  assert.equal(endedVetWrite(artifact), false);
});

test('a stopped walk resumes with the saved block and refresh history after process death', async t => {
  const path = directory(t);
  assert.deepEqual(await restart(path, 'walk'), { height: 0 });
  assert.deepEqual(await restart(path, 'walk'), { height: 720, refresh: [block(720)] });
  const started = Promise.withResolvers();
  let stopped = false;
  const w = open(t, { parts: { catchUp: async ({ start, signal }) => {
    started.resolve(start.checkpoint);
    await once(signal, 'abort');
    stopped = true;
  } } }, path);
  await w.wire.recover();
  assert.deepEqual(await started.promise, block(1440));
  assert.equal(stopped, false);
  w.stop.abort();
  await w.work.drain();
  assert.equal(stopped, true);
});

test('a saved domain pass survives a stop and applies only to the same link', async t => {
  const path = directory(t);
  let reads = 0;
  const options = { parts: { provenLink: async () => { reads++; return unprovenDomainLink(); } } };
  const first = world(path, options);
  await readDomain(first.route.credentials);
  assert.equal(reads, 1);
  await first.close();
  assert.equal(await restart(path, 'pass'), 'pass');
  const { route } = open(t, options, path);
  const answer = await readDomain(route.credentials);
  assert.equal(answer.reused.length, 1);
  assert.equal(reads, 1);
  await readDomain(route.credentials, { ...metadata, recordedAt: time });
  assert.equal(reads, 2);
});

test('startup waits for the first own links before serving a bundle', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { wire, state } = open(t, { provider: { readIdentity: () => pending } });
  let ready = false;
  const recovery = wire.recover().then(() => { ready = true; });
  await new Promise(resolve => setImmediate(resolve));
  release(record([link(time)]));
  assert.equal(ready, false);
  await recovery;
  assert.deepEqual(state.provider.ownCredentialClaims().map(claim => claim.ref), ['domain:one.example']);
});

test('the daily check warns at the age boundary, uses the newest link and keeps the file on read failure', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const path = directory(t);
  await restart(path, 'links');
  const readFile = () => JSON.parse(readFileSync(join(path, 'domain-links.json'), 'utf8'));
  assert.deepEqual(readFile(), [{ host: 'one.example', recordedAt: time }]);
  const unavailable = world(path, { provider: { readIdentity: async () => { throw new Error('unavailable'); } } });
  try {
    await unavailable.wire.recover();
    assert.deepEqual(unavailable.state.provider.ownCredentialClaims(), []);
    assert.deepEqual(readFile(), [{ host: 'one.example', recordedAt: time }]);
  } finally { await unavailable.close(); }
  const { state, log, wire, work } = open(t, { provider: { readIdentity: async () => {
    if (!state.record) throw new Error('unavailable');
    return state.record;
  } } }, path);
  const names = ['one.example', 'two.example', 'three.example', 'four.example'];
  const domain = [75, 76, 90, 91].map((age, i) => link(time - age * day, names[i]));
  state.record = record(domain);
  await wire.recover();
  await work.drain();
  assert.deepEqual(log, domainLinkNotices(readFile(), time));
  assert.equal(log.length, 3);
  const advance = async () => {
    log.length = 0;
    state.now += day;
    t.mock.timers.tick(day);
    await work.drain();
  };
  await advance();
  assert.equal(log.length, 4);
  state.record = record([link(time), domain[0]]);
  await advance();
  assert.equal(log.length, 0);
  assert.equal(state.provider.ownCredentialClaims()[0].metadata.demosGcrDomain.recordedAt, time);
  state.record = null;
  await advance();
  assert.deepEqual(readFile(), [{ host: 'one.example', recordedAt: time }]);
  assert.equal(state.provider.ownCredentialClaims().length, 1);
});

test('the commitment start and the last checked payment block survive separate stops', async t => {
  const path = directory(t);
  const first = world(path);
  first.addBuyer();
  assert.throws(() => first.wire.agent.commitmentStart(jobId), { code: 'PROFILE-JOB-HELD', status: 503 });
  assert.equal(first.state.ended, undefined);
  await first.close();
  await restart(path, 'walk');
  assert.equal(await restart(path, 'commit'), 720);
  await restart(path, 'walk');
  assert.equal(await restart(path, 'progress'), 720);
  const starts = [];
  const { db, wire } = open(t, { parts: { provePayment: async ({ start }) => {
    starts.push([start.checkpoint.height, start.refreshBlocks]);
    return { state: 'listed', txHash, block: block(10_301) };
  } } }, path);
  const row = db.prepare('SELECT * FROM claims').get();
  const { proofStart } = JSON.parse(row.commitment);
  assert.deepEqual(proofStart, savedBlock(720));
  assert.deepEqual(JSON.parse(row.reached), savedBlock(10_300));
  assert.equal(await wire.agent.listed({ jobId, txHash, proofStart, reached: JSON.parse(row.reached), blockNumber: 10_301 }), true);
  assert.deepEqual(starts, [[10_300, [block(10_080)]]]);
});

test('a mixed row or damaged start holds the commitment and payment lookup', async t => {
  const { db, wire, addBuyer } = open(t, { parts: { provePayment: async () => ({ state: 'listed', txHash, block: block(900) }) } });
  addBuyer();
  const start = savedBlock(800);
  const put = db.prepare('INSERT OR REPLACE INTO checked_blocks VALUES (?, ?, ?, ?, ?)');
  for (const bad of [{ ...start, digest: '0'.repeat(64) }, { ...start, refreshBlocks: [] }, { ...start, genesisHash: txHash }]) {
    put.run(genesisHash, start.height, start.hash, time, JSON.stringify(bad));
    assert.throws(() => wire.agent.commitmentStart(jobId), { code: 'PROFILE-JOB-HELD' });
    assert.equal(await wire.agent.listed({ jobId, txHash, proofStart: bad, blockNumber: 900 }), false);
  }
  put.run(genesisHash, 801, start.hash, time, JSON.stringify(start));
  assert.throws(() => wire.agent.commitmentStart(jobId), { code: 'PROFILE-JOB-HELD' });
});

test('each walk reads the refresh blocks of its latest saved advance', async t => {
  const reads = [];
  const validators = [];
  const nodeSource = { async fetch({ ask, from, height }) {
    if (ask === 'validators') validators.push(height);
    else { assert.equal(ask, 'blocks'); reads.push(from); }
    const response = ask === 'validators' ? { validators: [] } : {
      headers: [{ number: from, contentBytes: JSON.stringify({ validator_set_hash: 'a'.repeat(64) }) }],
    };
    return { complete: true, reachedTip: false, replies: [{ bytes: Buffer.from(JSON.stringify({ response })) }] };
  } };
  const { wire, work, addBuyer } = open(t, { provider: { nodeSource }, parts: {
    catchUp: async ({ save, read }) => { await save(savedBlock(800)); await read(800, 2); },
    provePayment: async ({ onReached, read }) => {
      onReached(savedBlock(1500));
      await read(1500, 2);
      return { state: 'not-checked' };
    },
  } });
  addBuyer();
  await wire.recover();
  await work.drain();
  const proofStart = wire.agent.commitmentStart(jobId);
  assert.deepEqual(proofStart, savedBlock(800));
  const progress = [];
  assert.equal(await wire.agent.listed({ jobId, txHash, blockNumber: 1600, proofStart, onReached: b => progress.push(b) }), false);
  assert.deepEqual(progress, [savedBlock(1500)]);
  assert.deepEqual(reads, [800, 720, 1500, 1440]);
  assert.deepEqual(validators, [801, 1501]);
});

test('only the requested hash in its signed block counts and an unanswered lookup is shared for fifteen seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = Promise.withResolvers();
  let calls = 0;
  const { wire } = open(t, { parts: { provePayment: async () => {
    calls++;
    if (calls === 1) return { state: 'not-checked' };
    if (calls === 2) return { state: 'listed', txHash: 'wrong', block: block(2) };
    return result.promise;
  } } });
  const ask = () => wire.agent.listed({ jobId, txHash, proofStart: { ...block(1), genesisHash }, blockNumber: 2 });
  assert.equal(await ask(), false);
  assert.equal(await ask(), false);
  const a = ask(), b = ask();
  t.mock.timers.tick(15_000);
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  const joined = ask();
  result.resolve({ state: 'listed', txHash, block: block(2) });
  assert.equal(await joined, true);
  assert.equal(calls, 3);
});

test('the background walk reports a starting node and ends its wait before the next hour', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asks = 0, ended = null;
  const nodeSource = { async fetch() { asks++; return { complete: false, decision: { reason: 'evidence-unavailable' }, replies: [{ httpStatus: 503 }] }; } };
  const catchUp = async ({ read }) => { try { await read(1, 2); } catch (error) { ended = error.message; return { stopped: { reason: 'evidence-unavailable' } }; } };
  const { wire, log } = open(t, { provider: { nodeSource }, parts: { catchUp } });
  await wire.recover();
  const pass = async minutes => { for (let i = 0; i < minutes; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(60_000); } };
  await pass(5);
  assert.deepEqual(log, ['Seller background reading waits for the node to start.']);
  await pass(55);
  assert.equal(ended, 'block evidence unavailable');
  assert.equal(log.at(-1), 'Seller background reading stopped: evidence-unavailable');
  const total = asks;
  await pass(10);
  assert.equal(asks, total);
});

test('one walk halves only oversized ranges and returns the validator list with the headers', async t => {
  const requests = [];
  const headers = [1, 2].map(number => ({ number, contentBytes: '{}' }));
  const nodeSource = { async fetch(input) {
    requests.push(input);
    if (input.count > 2) return { complete: false, decision: { reason: 'input-too-large' } };
    const response = input.ask === 'blocks' ? { headers } : { validators: ['one'] };
    return { complete: true, reachedTip: true, replies: [{ bytes: Buffer.from(JSON.stringify({ response })) }] };
  } };
  let batch;
  const { wire, work } = open(t, { provider: { nodeSource }, parts: { catchUp: async ({ read }) => { batch = await read(1, 5); } } });
  await wire.recover();
  await work.drain();
  assert.deepEqual(requests.map(r => r.count ?? r.height), [5, 2, 2]);
  assert.deepEqual(batch, { blocks: headers, validatorLists: [['one']], refreshBlocks: [], reachedTip: true });
});
