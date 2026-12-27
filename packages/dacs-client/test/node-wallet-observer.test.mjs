import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { AUTHORITY_READ_DEADLINE_MS } from '../src/public-admission.mjs';
import { runFreshChild } from './helpers/fresh-node-child.mjs';
import { installNoEgress } from './helpers/no-egress.mjs';
import { queuedOwner } from './helpers/queued-owner.mjs';
import { api, scriptedNode, T0 } from './helpers/tp1-node-fixture.mjs';
import { deferred, jsonResponse, MIB, ok, sizedReply } from './helpers/source-read-world.mjs';

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const egress = installNoEgress();
test.after(() => { egress.restore(); assert.deepEqual(egress.attempts, []); });
const OTHER_CHAIN = 'e'.repeat(64);
const NODE_PATH = new URL('../src/wallet/node-wallet-session.mjs', import.meta.url).href;
const WIRE_PATH = import.meta.resolve('@kynesyslabs/dacs/wire');
const heightOf = row => row.body.params[0].data.blockNumber;
const blockZero = hash => ({ number: 0, status: 'confirmed', hash, content: {} });
// The node's recorded answers: block zero is its four-field error, then block one, block two and its string "0" genesis.
const recorded = ['tp1-node-observations/block0-2026-10-20.json', 'tp1-node-observations/block1-2026-10-20.json', 'tp1-node-observations-2026-11-08/block2-2026-11-08.json',
  'tp1-node-observations/genesis-string-zero-2026-10-20.json']
  .map(file => JSON.parse(JSON.parse(readFileSync(new URL(`../../../conformance/${file}`, import.meta.url))).body));
const literalError = () => jsonResponse(JSON.stringify(recorded[0]));
const recordedBlock = (index, change = body => body) => () => jsonResponse(JSON.stringify(change(structuredClone(recorded[index]))));
const recordedAnswers = { 0: literalError, 1: recordedBlock(1), 2: recordedBlock(2) };
const flushLateWork = () => new Promise(resolve => setImmediate(resolve));

// An observer over a queued owner and the scripted node; `signals` has each request's AbortSignal.
function observerWorld(options = {}) {
  const node = scriptedNode(), signals = [];
  const owner = queuedOwner({ fetchImpl: (url, init) => { signals.push(init.signal); return node.fetch(url, init); } });
  const observer = api.createNodeObserver({ owner, clock: { now: () => T0 }, reviewedNodeReplies: true, ...options });
  return { node, owner, observer, signals };
}
// Numeric 0 and string "0" share an object key, so string zero is answered with a genesis projection before the table:
// a minimal one by default, or the node's recorded string "0" genesis when given.
const syntheticGenesis = () => jsonResponse(JSON.stringify({ result: 200, response: { number: 0, hash: CHAIN }, require_reply: false, extra: '' }));
const recordedGenesis = recordedBlock(3);
const answerWith = (w, byHeight, genesis = syntheticGenesis) => { w.node.intercept = row => heightOf(row) === '0'
  ? genesis()
  : byHeight[heightOf(row)]?.(row); };

test('the observer is built from an unopened transport owner and bindTp1Profile completes with it while custody, SQLite and journal opens stay 0', async t => {
  const child = runFreshChild(t, `
    import { writeFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    const [nodeUrl, wireUrl] = process.argv.slice(2);
    const node = await import(nodeUrl), wire = await import(wireUrl);
    let opens = 0, requests = 0;
    registerHooks({ resolve(specifier, context, next) { if (/sqlite|demosdk|durable-journal|custody|secret/.test(specifier)) opens++; return next(specifier, context); } });
    const record = wire.TP1_APPROVED_IDENTITY_RECORD;
    const fetchImpl = async () => { requests++; return new Response(JSON.stringify({ result: 200, response: { number: 0, status: 'confirmed', hash: record.chainIdentity, content: {} }, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } }); };
    const owner = node.createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', fetchImpl });
    const observer = node.createNodeObserver({ owner, clock: { now: () => Date.now() } });
    const binding = await wire.bindTp1Profile({ record, local: owner.currentLocal(), readAuthority: async scope => ({ ...(await observer.observe({})), sessionId: scope.sessionId, participants: [] }) });
    writeFileSync('result.json', JSON.stringify({ opens, requests, chainIdentity: binding.profile.chainIdentity }));
  `, [NODE_PATH, WIRE_PATH]);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.result, { opens: 0, requests: 1, chainIdentity: CHAIN });
});

test('with a non-reentrant queued owner whose fence is held, a full observation completes with zero fence acquisitions', async t => {
  const w = observerWorld(), lease = await w.owner.acquireConnectionFence(), acquired = w.owner.acquisitions();
  t.after(() => lease.release());
  for (const answers of [{}, recordedAnswers]) {
    answerWith(w, answers);
    const decision = await w.observer.observe({});
    assert.equal(decision.chainIdentity, CHAIN);
    assert.deepEqual(decision.local, w.owner.local);
  }
  assert.equal(w.owner.acquisitions(), acquired, 'the observer acquired the fence');
  assert.equal(w.owner.held(), true);
  assert.deepEqual(w.node.calls.map(heightOf), [0, 0, '0', 1, 2], 'numeric block zero, then numeric zero, string zero, block one and block two');
});

test('a connection replacement during an observation refuses; provenance is stable across observations on one generation and changes with it', async () => {
  const w = observerWorld(), first = w.observer.provenance();
  assert.deepEqual(await w.observer.observe({}), { local: w.owner.local, chainIdentity: CHAIN, provenance: first });
  assert.equal((await w.observer.observe({})).provenance, first);
  assert.equal(w.observer.provenance(), first);
  w.node.intercept = () => { w.owner.replaceConnection(); };
  await assert.rejects(w.observer.observe({}), { code: 'connection_changed' });
  w.node.intercept = null;
  const next = w.observer.provenance();
  assert.notEqual(next, first);
  assert.deepEqual(await w.observer.observe({}), { local: w.owner.local, chainIdentity: CHAIN, provenance: next });
});

test('an observer refuses a node whose reviewed blocks change between two observations', async () => {
  const w = observerWorld();
  answerWith(w, recordedAnswers);
  await w.observer.observe({});
  await w.observer.observe({});
  answerWith(w, { ...recordedAnswers, 2: recordedBlock(2, body => { body.response.content.timestamp += 1; return body; }) });
  await assert.rejects(w.observer.observe({}), ({ code, cause }) => code === 'unavailable' && cause.message.endsWith('the reviewed Node2 blocks changed between identity reads'));
});

test('one aggregate deadline covers every read of an observation; past it the observation refuses tp1_authority_timeout and a late answer authorizes nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = observerWorld(), blockZeroStalled = deferred(), blockOneStalled = deferred(), blockOneStarted = deferred();
  answerWith(w, { 0: () => blockZeroStalled.promise, 1: () => { blockOneStarted.resolve(); return blockOneStalled.promise; } });
  const observation = w.observer.observe({});
  const outcome = observation.then(() => 'authorized', error => error);
  t.mock.timers.tick(AUTHORITY_READ_DEADLINE_MS - 4000);
  blockZeroStalled.resolve(literalError());
  await blockOneStarted.promise;
  t.mock.timers.tick(4000);
  const error = await outcome;
  assert.equal(error.code, 'tp1_authority_timeout');
  assert.equal(error.cause.kind, 'timeout');
  blockOneStalled.resolve(recordedBlock(1)());
  await flushLateWork();
  assert.deepEqual(w.node.calls.map(heightOf), [0, '0', 1], 'the late answer started nothing');
});

test('a cancelled observation aborts its in-flight read, starts no queued read and returns no late decision', async () => {
  const w = observerWorld(), late = deferred(), started = deferred(), reason = new Error('TEST-observation-cancelled'), controller = new AbortController();
  answerWith(w, { 0: () => { started.resolve(); return late.promise; } });
  const observation = w.observer.observe({ signal: controller.signal });
  await started.promise;
  controller.abort(reason);
  await assert.rejects(observation, error => error === reason);
  assert.equal(w.signals[0].aborted, true, 'the in-flight read was aborted');
  late.resolve(jsonResponse(JSON.stringify(ok(blockZero(CHAIN)))));
  await flushLateWork();
  assert.equal(w.node.calls.length, 1, 'no later read started');
  await assert.rejects(w.observer.observe({ signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.equal(w.node.calls.length, 1, 'an already cancelled observation starts no read');
});

test('the expected identity and block-one fallback come from TP1_APPROVED_IDENTITY_RECORD; a node answering another chain or an oversized block is refused with its cause', async () => {
  const refusals = [
    [{ 0: () => jsonResponse(JSON.stringify(ok(blockZero(OTHER_CHAIN)))) }, error => error.code === 'identity_mismatch'],
    [{ ...recordedAnswers, 1: recordedBlock(1, body => { body.response.content.previousHash = OTHER_CHAIN; return body; }) }, error => error.code === 'unavailable' && error.cause.code === 'identity_mismatch'],
    ...[true, false].map(declared => [{ 0: () => sizedReply(4 * MIB + 1, { declared }) }, error => error.code === 'unavailable' && error.cause.kind === 'invalid' && /exceeds byte limit/.test(error.cause.message)]),
  ];
  for (const [answers, refused] of refusals) {
    const w = observerWorld();
    answerWith(w, answers);
    await assert.rejects(w.observer.observe({}), refused);
  }
  const fallback = observerWorld();
  answerWith(fallback, recordedAnswers);
  assert.equal((await fallback.observer.observe({})).chainIdentity, CHAIN, 'the record supplies the block-one fallback');
  const supplied = observerWorld({ record: { ...TP1_APPROVED_IDENTITY_RECORD, chainIdentity: OTHER_CHAIN }, expected: { chainIdentity: OTHER_CHAIN } });
  answerWith(supplied, { 0: () => jsonResponse(JSON.stringify(ok(blockZero(OTHER_CHAIN)))) });
  await assert.rejects(supplied.observer.observe({}), { code: 'identity_mismatch' }, 'a caller-supplied identity is ignored');
});

test('with reviewedNodeReplies the observer reads the approved node from its four-field block-zero error and the reviewed blocks one and two, and refuses the two-field error', async () => {
  const reviewed = observerWorld({ reviewedNodeReplies: true });
  answerWith(reviewed, recordedAnswers, recordedGenesis);
  assert.equal((await reviewed.observer.observe({})).chainIdentity, CHAIN, 'the recorded answers give the approved chain');
  const older = observerWorld({ reviewedNodeReplies: false });
  answerWith(older, recordedAnswers, recordedGenesis);
  await assert.rejects(older.observer.observe({}), 'without the option the four-field error is not read as the block-zero error');
  const twoField = observerWorld({ reviewedNodeReplies: true });
  answerWith(twoField, { ...recordedAnswers, 0: () => jsonResponse(JSON.stringify({ result: 400, response: 'error' })) }, recordedGenesis);
  await assert.rejects(twoField.observer.observe({}), error => error.code === 'unavailable' && error.cause?.code === 'malformed_observation',
    'the reviewed policy refuses the two-field error');
});

test('without reviewedNodeReplies the observer applies no Node2 reply policy: a two-field block-zero error and a block one on the approved chain are accepted; with it they are refused', async () => {
  const twoField = { 0: () => jsonResponse(JSON.stringify({ result: 400, response: 'error' })),
    1: () => jsonResponse(JSON.stringify(ok({ number: 1, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: CHAIN } }))) };
  const plain = observerWorld({ reviewedNodeReplies: false });
  answerWith(plain, twoField);
  assert.equal((await plain.observer.observe({})).chainIdentity, CHAIN);
  assert.deepEqual(plain.node.calls.map(heightOf), [0, '0', 1], 'no block-two read without the policy');
  const reviewed = observerWorld();
  answerWith(reviewed, twoField);
  await assert.rejects(reviewed.observer.observe({}), error => error.code === 'malformed_observation' || error.cause?.code === 'malformed_observation');
});

test('readNodeInfo admits only getNetworkInfo and getNetworkParameters, bounded the same way', async () => {
  const w = observerWorld();
  assert.deepEqual(await w.observer.readNodeInfo('getNetworkInfo', {}), { forks: { osDenomination: { activated: true, currentHeight: 7 }, signatureDomain: { activated: false, currentHeight: 7 } },
    chainId: 1, nodeVersion: { version: '0.9.8' } });
  assert.deepEqual(await w.observer.readNodeInfo('getNetworkParameters'), { networkFee: 1, rpcFee: 0, additionalFee: 0 });
  const answered = w.node.calls.length;
  for (const message of ['getTxByHash', 'getAddressNonce', 'broadcastTx', 'constructor', undefined]) {
    await assert.rejects(w.observer.readNodeInfo(message), { code: 'readonly_only' }, String(message));
  }
  assert.equal(w.node.calls.length, answered, 'a refused message sends nothing');
  w.node.intercept = () => sizedReply(4 * MIB + 1, { declared: false });
  await assert.rejects(w.observer.readNodeInfo('getNetworkInfo'), error => error.kind === 'invalid' && /exceeds byte limit/.test(error.message));
  const reason = new Error('TEST-node-info-cancelled');
  await assert.rejects(w.observer.readNodeInfo('getNetworkInfo', { signal: AbortSignal.abort(reason) }), error => error === reason);
});

test('createNodeObserver observe and readNodeInfo keep working when getChainIdentity answers 404', async () => {
  const w = observerWorld({ reviewedNodeReplies: true });
  const prev = w.node.intercept;
  w.node.intercept = (row) => {
    const msg = row.body?.params?.[0]?.message;
    if (msg === 'getChainIdentity') return new Response(JSON.stringify({ result: 404, response: 'Not Found', require_reply: false, extra: null }), { status: 404, headers: { 'content-type': 'application/json' } });
    if (msg === 'getBlockByNumber') return heightOf(row) === '0' ? recordedGenesis() : recordedAnswers[heightOf(row)]?.(row);
    if (msg === 'getNetworkInfo') return Response.json({ result: 200, response: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 }, require_reply: false, extra: null });
    return prev?.(row);
  };
  const observed = await w.observer.observe({});
  assert.equal(observed.chainIdentity, CHAIN);
  assert.deepEqual(await w.observer.readNodeInfo('getNetworkInfo', {}), { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 });
  assert.deepEqual(await w.observer.readNodeInfo('getNetworkParameters', {}), { networkFee: 1, rpcFee: 0, additionalFee: 0 });
  assert.equal(w.node.calls.some(row => row.body?.params?.[0]?.message === 'getChainIdentity'), false, 'observe and readNodeInfo do not depend on getChainIdentity');
});
