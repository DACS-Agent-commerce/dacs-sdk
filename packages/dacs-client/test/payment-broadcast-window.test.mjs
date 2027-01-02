import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import { BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { nodeInclusionAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { checkEndedPayment, checkEndedPaymentCopyTable } from './helpers/ended-payment-cancel.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { makeRigFixture, withOperator } from '../../../test/rig/client-profile.mjs';

const standIns = installRetainedReadbackStandIns();
const { IDENTITY, retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { readIssuedRows } = await import('../src/devnet-demo/payment-attribution.mjs');
const { sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');

let connections = 0;
async function preparePayment(t, options) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ...options });
  // Each reference chain has its own confirmed block history, shared across restarts.
  const connectionId = `TEST-reference-${++connections}`, restart = w.restart;
  w.native.context.connectionId = connectionId;
  w.restart = async () => {
    await restart();
    w.native.context.connectionId = connectionId;
    return w;
  };
  const p = await w.issue('TEST-reply', { createNonce: 1, deadline: NOW + 1_800_000 });
  const chain = createReferenceBlockNode({ address: w.wallet.address, signHex: w.wallet.signHex, notFoundMode: '404', reviewed: true });
  chain.number = 1;
  const request = await signPayment(w, p, { change: { reference_block: 100 } });
  return { w, p, chain, request };
}

function readReferenceChain(w, chain) {
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    return Response.json(answer);
  };
}

// `before({ w, p, relay })` runs right before the wallet sends the payment.
async function issued(t, stage, options = {}, before = async () => {}) {
  const { w, p, chain, request } = await preparePayment(t, options);
  const { address, hash } = request;
  const relay = openPaymentRelay(w.durable, { nonce: () => 1, broadcastReply() {
    if (stage === 'broadcast-started') throw new Error('TEST-no-reply');
    return Response.json({ result: 200, response: null, require_reply: false, extra: null });
  } });
  try {
    await before({ w, p, relay });
    if (stage === 'broadcast-started') await assert.rejects(sendPayment(relay, request), /request failed/);
    else await sendPayment(relay, request);
    assert.deepEqual(relay.broadcasts, [hash]);
  } finally { await relay.transport.close(); }
  readReferenceChain(w, chain);
  const lane = nativeWalletLaneKey(w.native.source.pins, address), intent = `devnet/native-transfer/${hash}`;
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
  assert.deepEqual((await rows()).map(row => row.stage), [stage, stage]);
  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane });
  assert.equal(records.at(-1).state, stage === 'broadcast-started' ? 'dispatch-unknown' : 'dispatch-acknowledged');
  const scope = { operationId: records.at(-1).operationId, lane, hash };
  return { w, p, request, chain, rows, scope, intent, relay, read: () => w.native.source.binding({ phase: 'readback', address, hash }),
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId }) };
}

async function recheckWorld(t, interrupt, readback = (source, req) => source.binding(req)) {
  const wallet = createEphemeralWallet(), readbacks = [];
  let signs = 0, stopped = false;
  const { w, p, chain, request } = await preparePayment(t, {
    buyerWallet: { ...wallet, signHex(message) { signs++; return wallet.signHex(message); } },
    ownRpc: false, sourceMembers: source => ({ binding(req) {
      if (req.phase !== 'readback') return source.binding(req);
      readbacks.push(req.hash);
      return readback(source, req);
    } }),
  });
  const { address, hash } = request;
  const lane = nativeWalletLaneKey(w.native.source.pins, address), intent = `devnet/native-transfer/${hash}`;
  const relay = openPaymentRelay({ ...w.durable, async putPaymentPair(wallet, key, value, expected, beforePublish) {
    // Reproduce a legacy journal stop after committing the withheld intent.
    if (stopped && key === intent && value.stage === 'failed') {
      await w.durable.put(key, value);
      throw new Error('TEST-interrupted-lane-save');
    }
    await w.durable.putPaymentPair(wallet, key, value, expected, beforePublish);
  } }, { nonce: () => 1, stopped: () => stopped, onWrite(key, value) {
    if (interrupt && key === intent && value.stage === 'broadcast-started') stopped = true;
  } });
  try {
    if (interrupt) await assert.rejects(sendPayment(relay, request), { code: 'writes_stopped' });
    else await sendPayment(relay, request);
  } finally { await relay.transport.close(); }
  readReferenceChain(w, chain);
  chain.later(10);
  const counts = () => ({ signs, confirms: relay.confirms.length, sends: relay.broadcasts.length + w.counters.broadcasts });
  const stages = async () => [(await w.durable.get(lane)).stage, (await w.durable.get(intent)).stage];
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
  return { w, p, hash, lane, stages, counts, readbacks, chain, rows,
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId }) };
}

test('a normal accepted payment keeps the same read, signature and send counts through recheck', async t => {
  const { w, p, hash, counts, readbacks } = await recheckWorld(t, false);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  assert.deepEqual(readbacks, [hash]);
  assert.deepEqual([w.native.calls.length, w.counters.entries], [6, 8]);
  assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 1 });
});

for (const restart of [false, true]) {
  test(`recheck reads back an interrupted withheld payment once ${restart ? 'after restart' : 'in place'} without sending`, async t => {
    const { w, p, hash, counts, readbacks, stages } = await recheckWorld(t, true);
    assert.deepEqual(await stages(), ['broadcast-started', 'failed']);
    if (restart) await w.restart();
    assert.deepEqual(readbacks, []);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    assert.deepEqual(await stages(), ['failed', 'failed']);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
    assert.deepEqual(readbacks, [hash]);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    assert.deepEqual(readbacks, [hash]);
    assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 0 });
  });
}

test('a repaired withheld payment finishes by its reported hash after restart and can be cancelled', async t => {
  const { w, p, hash, stages, counts, readbacks, chain, rows, cancel } = await recheckWorld(t, true);
  assert.deepEqual(await stages(), ['broadcast-started', 'failed']);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  assert.deepEqual(await stages(), ['failed', 'failed']);
  assert.deepEqual(readbacks, [hash]);
  assert.equal(w.sends(), 0);
  await w.restart();
  chain.later(1);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.deepEqual((await rows()).map(row => row.closing.block.number), [111, 111]);
  chain.later(16);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.deepEqual(readbacks, [hash, hash, hash]);
  assert.ok((await rows()).every(row => row.hash === hash && row.failure.blockNumber === 111 && row.failure.nonceFence === 1));
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.operation(p).status, 'cancelled');
  assert.equal(w.history(p).at(-1).data.txHash, hash);
  assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 0 });
  assert.equal(w.sends(), 0);
});

test('a late withheld repair stays held one block short and with a missing block at the deadline', async t => {
  const { w, p, hash, counts, readbacks, chain, rows, cancel } = await recheckWorld(t, true);
  chain.later(16);
  assert.equal(chain.head, 126);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  assert.equal(w.operation(p).status, 'broadcast_reported');
  const held = await rows();
  assert.ok(held.every(row => row.hash === hash && row.failure.withheld && row.closing.block.number === 111));
  await assert.rejects(cancel(), { code: 'invalid_state' });
  chain.later(1);
  const readNode = w.readNode;
  let missing = false;
  w.readNode = (message, data) => {
    if (message !== 'getBlockByNumber' || data.blockNumber !== 105) return readNode(message, data);
    missing = true;
    return Response.json({ result: 200, response: null, require_reply: false, extra: null });
  };
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.equal(missing, true);
  assert.deepEqual(await rows(), held);
  await assert.rejects(cancel(), { code: 'invalid_state' });
  w.readNode = readNode;
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.ok(readbacks.every(value => value === hash));
  assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 0 });
  assert.equal(w.sends(), 0);
});

test('one readback without a saved repair leaves the payment on hold', async t => {
  const { w, p, hash, counts, readbacks, stages } = await recheckWorld(t, true,
    async (_, req) => ({ hash: req.hash, disposition: 'failed', resolved: true, neverExecuted: true }));
  await assert.rejects(w.recheck(p), { code: 'payment_recovery_uncertain' });
  assert.deepEqual(readbacks, [hash]);
  assert.deepEqual(await stages(), ['broadcast-started', 'failed']);
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
  assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 0 });
});

test('recheck leaves a different lane or an uncertain dispatch history on hold', async t => {
  const { w, p, lane, counts, readbacks } = await recheckWorld(t, true);
  const original = await w.durable.get(lane);
  const held = async () => {
    await assert.rejects(w.recheck(p), { code: 'payment_recovery_uncertain' });
    assert.deepEqual(readbacks, []);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, null);
    assert.deepEqual(counts(), { signs: 8, confirms: 1, sends: 0 });
  };
  await w.durable.put(lane, { ...original, nonce: original.nonce + 1 });
  await held();
  await w.durable.put(lane, original);
  const [key, record] = (await w.durable.entries()).find(([key, row]) => key.startsWith('eb/') && row.state === 'dispatch-withheld');
  await w.durable.put(key, { ...record, state: 'dispatch-unknown' });
  await held();
});

function reportDrop({ chain, request }) {
  const blocks = new Set();
  chain.reply = (message, data) => {
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    if (message === 'getTransactionStatus' && data.hash === request.hash)
      return { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false };
  };
  return blocks;
}

test('a permanently dropped payment waits through restart and every window block before the next signature', async t => {
  const world = await issued(t, 'broadcast-answered'), { w, p, chain, rows, cancel, request } = world;
  const blocks = reportDrop(world);
  const held = async () => {
    const { verification } = await w.recheck(p);
    assert.equal(verification.outcome, 'awaiting_inclusion');
    assert.match(verification.nextStep, /may have been sent.*do not pay again/i);
    assert.ok((await rows()).every(row => row.stage === 'broadcast-answered'));
    await staysLocal(world);
  };
  chain.later(10);
  await held();
  assert.ok((await rows()).every(row => row.closing === undefined));
  chain.later(1);
  await held();
  for (const row of await rows()) {
    assert.equal(row.closing.block.number, 111);
    assert.equal(row.closing.build, '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a');
  }
  await w.restart();
  chain.later(15);
  await held();
  blocks.clear();
  chain.later(1);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height), `missing block ${height}`);
  assert.ok((await rows()).every(row => row.stage === 'failed' && row.hash === request.hash));
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
  assert.equal(w.sends(), 0);
  const next = await w.issue('TEST-next', { createNonce: 2 });
  const signed = await signPayment(w, next, { change: { reference_block: chain.head } });
  assert.notEqual(signed.hash, request.hash);
  const relay = openPaymentRelay(w.durable, { nonce: () => 2 });
  try {
    const lease = await leasePayment(relay, signed);
    await releasePayment(relay, signed, lease);
    assert.deepEqual([relay.confirms, relay.broadcasts], [[], []]);
  } finally { await relay.transport.close(); }
});

test('a dropped payment keeps both journal rows through a slow search and closes on faster reads', async t => {
  const world = await issued(t, 'broadcast-answered'), { w, p, chain, rows, request } = world;
  const blocks = reportDrop(world), read = w.readNode, saved = await rows();
  chain.later(11);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let drops = 0, expired = 0;
  w.readNode = async (message, data, signal) => {
    t.mock.timers.tick(2_100);
    if (signal.aborted) expired++;
    signal.throwIfAborted();
    if (message === 'getTransactionStatus' && data.hash === request.hash) drops++;
    return read(message, data, signal);
  };
  await w.recheck(p);
  assert.ok(drops > 0 && expired > 0);
  assert.deepEqual(await rows(), saved);
  assert.equal(w.sends(), 0);
  w.readNode = read;
  t.mock.timers.reset();
  await w.restart();
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.deepEqual((await rows()).map(row => row.closing.block.number), [111, 111]);
  chain.later(16);
  blocks.clear();
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height));
  assert.deepEqual((await rows()).map(row => [row.hash, row.stage]), [[request.hash, 'failed'], [request.hash, 'failed']]);
  assert.equal(w.sends(), 0);
});

// The node keeps reporting the drop. `node.version` is its build now, and `node.failing` lists the reads it refuses.
async function dropAcrossBuilds(world) {
  reportDrop(world);
  const { chain } = world, { reply } = chain, node = { version: undefined, failing: [], asked: [] };
  const info = await chain.handle({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
  chain.reply = (message, data) => {
    node.asked.push(message);
    if (node.failing.includes(message)) return { result: 500, response: null, extra: null, require_reply: false };
    if (message === 'getNetworkInfo' && node.version) return { ...info, response: { ...info.response, nodeVersion: { version: node.version } } };
    return reply(message, data);
  };
  return node;
}

async function endedByDrop(t, options) {
  const world = await issued(t, 'broadcast-answered', options), { w, p, chain, rows } = world, node = await dropAcrossBuilds(world);
  chain.later(11);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  chain.later(16);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.ok((await rows()).every(row => row.stage === 'failed' && row.closing.build === '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a'));
  return { ...world, node };
}

test('a node change inside the closing window frees no payment, and the new node ends it and takes the next one', async t => {
  const world = await issued(t, 'broadcast-answered'), { w, p, chain, rows, cancel, request } = world;
  const blocks = reportDrop(world), { reply } = chain, commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  const info = await chain.handle({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] });
  let nodeVersion = { version: '1.0.0-rc.33' };
  chain.reply = (message, data) => message === 'getNetworkInfo' ? { ...info, response: { ...info.response, nodeVersion } } : reply(message, data);
  const held = async (number, build) => {
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    for (const row of await rows()) {
      assert.deepEqual([row.stage, row.closing.block.number, row.closing.build], ['broadcast-answered', number, build]);
    }
    await assert.rejects(cancel(), { code: 'invalid_state' });
    await staysLocal(world);
  };
  chain.later(11);
  await held(111, '1.0.0-rc.33');
  // The same node comes back as another known build before the old window ends.
  chain.later(8);
  nodeVersion = { version: '1.0.0-rc.35', commit, dirty: false };
  await held(119, '1.0.0-rc.35@' + commit);
  await w.restart();
  // Block 127 would have ended the window of the old build.
  chain.later(15);
  await held(119, '1.0.0-rc.35@' + commit);
  blocks.clear();
  chain.later(1);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  for (let height = 100; height <= 135; height++) assert.ok(blocks.has(height), `missing block ${height}`);
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.sends(), 0);

  const next = await signPayment(w, await w.issue('TEST-next', { createNonce: 2 }), { change: { reference_block: chain.head } });
  assert.notEqual(next.hash, request.hash);
  const relay = openPaymentRelay(w.durable, { nonce: () => 2 });
  try {
    await sendPayment(relay, next);
    assert.deepEqual(relay.broadcasts, [next.hash]);
  } finally { await relay.transport.close(); }
  assert.equal((await w.durable.get(`devnet/native-transfer/${request.hash}`)).stage, 'failed');
});

for (const version of ['0.9.8', 'TEST-unknown']) {
  test(`a payment ended by its proof is still cancelled when the node moves to build ${version} and repeats the drop`, async t => {
    const { w, p, node, rows, cancel } = await endedByDrop(t), saved = await rows();
    node.version = version;
    await w.restart();
    const { operation, verification } = await w.recheck(p);
    assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'never_executed']);
    assert.match(verification.nextStep, /cannot run/);
    assert.deepEqual(await rows(), saved);
    assert.equal((await cancel()).cancelled, true);
    assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
    assert.equal(w.sends(), 0);
    assert.equal(w.operation(await w.issue('TEST-next', { createNonce: 2 })).status, 'payment_handoff');
  });
}

test('a repeated drop after proof cannot cancel against a conflicting answer for the payment hash', async t => {
  const { w, p, request, chain, rows, cancel } = await endedByDrop(t), saved = await rows();
  const { reply } = chain, lookups = [];
  let body = { result: 200, response: nodeTransactionAnswer(request.tx, { blockNumber: 108 }), extra: null, require_reply: false };
  let drop;
  chain.reply = (message, data) => {
    if (message === 'getTxByHash') {
      lookups.push(data.hash);
      return body;
    }
    if (message === 'getTransactionStatus' && data.hash === request.hash && drop) return drop;
    return reply(message, data);
  };
  const held = async () => {
    assert.equal((await cancel()).cancelled, false);
    assert.deepEqual(lookups.splice(0), [request.hash]);
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.deepEqual(await rows(), saved);
  };
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.deepEqual(lookups.splice(0), [request.hash]);
  await held();
  body = { result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: chain.head }, require_reply: false };
  chain.later(1);
  await held();
  body = undefined;
  drop = { result: 200, response: { state: 'dropped', blockNumber: 108 }, extra: null, require_reply: false };
  await held();
  drop = undefined;
  assert.equal((await cancel()).cancelled, true);
  assert.deepEqual(lookups, [request.hash]);
  assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
  assert.equal(w.sends(), 0);
});

test('after the saved end only a drop without a block leaves the payment cancellable, and nothing is signed or sent', async t => {
  const wallet = createEphemeralWallet();
  let signs = 0;
  const { w, p, request, chain, rows, cancel, relay } = await endedByDrop(t, { ownRpc: false, buyerWallet: { ...wallet, signHex(message) { signs++; return wallet.signHex(message); } } });
  const saved = await rows(), { reply } = chain;
  const counts = () => ({ signs, confirms: relay.confirms.length + chain.confirms.length, broadcasts: relay.broadcasts.length + chain.broadcasts.length, transfers: w.sends() });
  const before = counts();
  assert.deepEqual([before.confirms, before.broadcasts, before.transfers], [1, 1, 0]);
  let status;
  chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === request.hash ? { extra: null, require_reply: false, ...status } : reply(message, data);
  for (const answer of [{ state: 'dropped', blockNumber: 108 }, { state: 'dropped', blockNumber: null }, { state: 'included', blockNumber: 108 },
    { state: 'failed', blockNumber: 108 }, { state: 'pending' }, { state: 'TEST-other' }, null]) {
    status = { result: 200, response: answer };
    assert.notEqual((await w.recheck(p).catch(({ code }) => ({ verification: { outcome: code } }))).verification.outcome, 'never_executed', JSON.stringify(answer));
    assert.notEqual((await cancel().catch(({ code }) => ({ refused: code }))).cancelled, true, JSON.stringify(answer));
    assert.equal(w.operation(p).status, 'payment_uncertain', JSON.stringify(answer));
    assert.deepEqual(await rows(), saved, JSON.stringify(answer));
  }
  assert.deepEqual(counts(), before);
  status = { result: 200, response: { state: 'dropped' } };
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
  assert.deepEqual(counts(), before);
});

test('a proof saved only on the intent still reaches the lane after a build change with the drop repeated', async t => {
  const { w, p, node, rows, scope, cancel } = await endedByDrop(t), [lane, saved] = await rows();
  const open = { ...lane, stage: 'broadcast-answered' };
  delete open.failure;
  await w.durable.put(scope.lane, open);
  node.version = '0.9.8';
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.deepEqual(await rows(), [lane, saved]);
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.sends(), 0);
});

test('after a build change a repeated drop holds a payment whose proof is unfinished or not its own', async t => {
  const open = await issued(t, 'broadcast-answered'), moved = await dropAcrossBuilds(open);
  open.chain.later(11);
  assert.equal((await open.w.recheck(open.p)).verification.outcome, 'awaiting_inclusion');
  moved.version = '0.9.8';
  open.chain.later(40);
  assert.equal((await open.w.recheck(open.p)).verification.outcome, 'awaiting_inclusion');
  assert.ok((await open.rows()).every(row => row.stage === 'broadcast-answered' && row.closing.block.number === 111));
  await assert.rejects(open.cancel(), { code: 'invalid_state' });

  const { w, p, node, rows, scope, intent, cancel } = await endedByDrop(t), [lane, saved] = await rows();
  node.version = '0.9.8';
  const { build, ...unnamed } = saved.closing;
  for (const [outcome, change] of [['chain_unavailable', { failure: { ...saved.failure, blockNumber: saved.failure.blockNumber + 1 } }],
    ['awaiting_inclusion', { failure: { ...saved.failure, nonceFence: saved.failure.nonceFence + 1 } }], ['chain_unavailable', { closing: unnamed }],
    ['chain_unavailable', { closing: { build, block: null } }], ['chain_unavailable', { networkBinding: { ...saved.networkBinding, pinVersion: 'other' } }]]) {
    const damaged = { ...saved, ...change };
    await w.durable.put(intent, damaged);
    await w.durable.put(scope.lane, damaged);
    assert.equal((await w.recheck(p)).verification.outcome, outcome, JSON.stringify(change));
    assert.equal((await cancel()).cancelled, false);
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.deepEqual(await rows(), [damaged, damaged]);
  }
  await w.durable.put(intent, saved);
  await w.durable.put(scope.lane, lane);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.equal(w.sends() + open.w.sends(), 0);
});

test('a five-member drop on a buyer payment leaves reservation, purchase, and signature unchanged without full proof', async t => {
  const { w, p, request, chain, rows, cancel } = await issued(t, 'broadcast-answered');
  const saved = await rows();
  chain.reply = (message, data) => {
    if (message === 'getTransactionStatus' && data.hash === request.hash)
      return { result: 200, response: nodeDrop(chain.head), extra: null, require_reply: false };
    if (message === 'getTxByHash' && data.hash === request.hash)
      return { result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: chain.head }, require_reply: false };
  };
  for (let i = 0; i < 2; i++) {
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    await assert.rejects(cancel(), { code: 'invalid_state' });
    assert.equal(w.operation(p).status, 'broadcast_reported');
    assert.deepEqual(await rows(), saved);
    assert.equal(w.sends(), 0);
  }
});

test('a five-member drop carried through the whole never-executed proof holds at every earlier step and frees only at the end', async t => {
  const world = await issued(t, 'broadcast-answered'), { w, p, chain, rows, cancel, request } = world;
  const blocks = new Set();
  let drops = 0, missingBlock = null;
  chain.reply = (message, data) => {
    if (message === 'getBlockByNumber') {
      if (data.blockNumber === missingBlock) return { result: 200, response: null, extra: null, require_reply: false };
      blocks.add(data.blockNumber);
    }
    if (message === 'getTransactionStatus' && data.hash === request.hash) {
      drops++;
      return { result: 200, response: nodeDrop(chain.head), extra: null, require_reply: false };
    }
    if (message === 'getTxByHash' && data.hash === request.hash)
      return { result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: chain.head }, require_reply: false };
  };
  const held = async () => {
    const { verification } = await w.recheck(p);
    assert.equal(verification.outcome, 'awaiting_inclusion');
    assert.match(verification.nextStep, /may have been sent.*do not pay again/i);
    assert.ok((await rows()).every(row => row.stage === 'broadcast-answered'));
    await assert.rejects(cancel(), { code: 'invalid_state' });
    await staysLocal(world);
  };
  chain.later(10);
  await held();
  assert.ok((await rows()).every(row => row.closing === undefined));
  chain.later(1);
  await held();
  for (const row of await rows()) {
    assert.equal(row.closing.block.number, 111);
    assert.equal(row.closing.build, '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a');
  }
  await w.restart();
  chain.later(15);
  await held();
  blocks.clear();
  chain.later(1);
  missingBlock = 105;
  await held();
  missingBlock = null;
  blocks.clear();
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  assert.ok(drops > 0);
  for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height), `missing block ${height}`);
  assert.ok((await rows()).every(row => row.stage === 'failed' && row.hash === request.hash));
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
  assert.equal(w.sends(), 0);
  const next = await w.issue('TEST-next', { createNonce: 2 });
  assert.equal(w.operation(next).status, 'payment_handoff');
});

test('reading back an ended payment asks for no head, build or body when the drop is repeated', async t => {
  const { node, read, rows, request } = await endedByDrop(t), saved = await rows();
  node.failing = ['getLastBlockNumber', 'getNetworkInfo', 'getTxByHash'];
  node.asked.length = 0;
  const { hash, disposition, resolved, neverExecuted, noResend } = await read();
  assert.deepEqual([hash, disposition, resolved, neverExecuted, noResend], [request.hash, 'failed', true, true, true]);
  assert.ok(node.asked.includes('getTransactionStatus'));
  assert.deepEqual(node.failing.filter(message => node.asked.includes(message)), []);
  assert.deepEqual(await rows(), saved);
});

// Take the relay's actual records before broadcast. The buyer reopens that
// snapshot even though the relay subsequently sent the signed transaction.
test('a broadcast included after restoring the pre-broadcast store settles once', async t => {
  const { w, p, request, chain } = await preparePayment(t);
  const store = openDurableWalletJournal({ path: w.directory + '/relay.sqlite', mode: 'create' });
  const relay = openPaymentRelay(store, { nonce: () => 1 });
  const { address, hash, tx } = request;
  try {
    const leaseId = await leasePayment(relay, request);
    const confirmation = await confirmPayment(relay, request);
    const before = await store.entries();
    await relay.transport.binding({ phase: 'broadcast', address, leaseId, hash });
    await relay.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, request.headers.shift());
    await releasePayment(relay, request, leaseId);
    assert.deepEqual(relay.broadcasts, [hash]);
    for (const [key, value] of before) await w.durable.put(key, value);
  } finally { await relay.transport.close(); store.close(); }
  await w.reportWalletError(p);
  await w.restart();
  assert.equal(await w.durable.get(paymentLane(w)), undefined);
  assert.equal(await w.durable.get(intentKey(request)), undefined);
  readReferenceChain(w, chain);
  chain.later(27);
  chain.record(tx, 'confirmed', 108);
  chain.number = w.chainNonce = 2;
  const account = { accountId: w.accountId, operationId: p.operationId };
  assert.equal((await w.recheck(p)).verification.txHash, hash);
  assert.equal(w.operation(p).status, 'settled_verified');
  await w.restart();
  assert.equal((await w.service.settleRetainedPayment(account)).verification.txHash, hash);
  await assert.rejects(w.service.cancel(account), { code: 'invalid_state' });
  assert.deepEqual(w.history(p).filter(e => ['settled_verified', 'cancelled'].includes(e.type)).map(e => e.type), ['settled_verified']);
  assert.deepEqual([relay.confirms, relay.broadcasts, w.sends()], [[hash], [hash], 0]);
});

for (const missing of ['lane', 'intent']) {
  test('a completed broadcast proof stays held if the buyer loses its ' + missing, async t => {
    let lost;
    const { w, p, chain, rows, scope, intent, cancel } = await issued(t, 'broadcast-answered', {
      ownRpc: false, sourceMembers: source => ({ journal: { ...source.journal,
        get: key => key === lost ? undefined : source.journal.get(key),
        entries: async () => (await source.journal.entries()).filter(([key]) => key !== lost),
      } }),
    });
    chain.later(11);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    chain.later(16);
    assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
    assert.ok((await rows()).every(row => row.stage === 'failed'));
    lost = missing === 'lane' ? scope.lane : intent;
    await w.restart();
    assert.equal((await cancel()).cancelled, false);
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.equal(w.history(p).some(e => e.type === 'cancelled'), false);
  });
}

for (const change of ['none', 'expired claim', 'dispatch', 'inclusion']) {
  test('confirmed payment checks the locked history again before cancellation with ' + change, async t => {
    const wallet = createEphemeralWallet(), signatures = [];
    let checks = 0;
    const { w, p, request, chain } = await preparePayment(t, {
      buyerWallet: { ...wallet, signHex(message) { signatures.push(message); return wallet.signHex(message); } },
      ownRpc: false, sourceMembers: source => ({ rpc: source.rpc, cancelNativeTransfer(input) {
        return source.cancelNativeTransfer({ ...input, async unissued() {
          checks++;
          const locks = w.durable.inspectLocks().map(row => row.key);
          assert.ok(locks.includes(paymentLane(w)) && locks.includes('sr2/wallet/' + p.key));
          assert.ok(locks.some(key => key.startsWith('plugin/native-payment/')));
          if (change === 'expired claim') await w.claimRow(p, { expiresInMs: -1 });
          if (change === 'dispatch') await w.recordPasses(request.tx, [['late', 'signed'], ['late', 'dispatch-started']]);
          if (change === 'inclusion') {
            chain.record(request.tx, 'confirmed', 108);
            chain.number = w.chainNonce = 2;
          }
          return input.unissued();
        } });
      } }),
    });
    const relay = openPaymentRelay(w.durable, { nonce: () => 1 });
    try {
      const lease = await leasePayment(relay, request);
      await confirmPayment(relay, request);
      await releasePayment(relay, request, lease);
    } finally { await relay.transport.close(); }
    readReferenceChain(w, chain);
    await w.reportWalletError(p);
    chain.later(11);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    await w.restart();
    chain.later(16);
    for (let attempt = 0; attempt < 2; attempt++) assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
    const account = { accountId: w.accountId, operationId: p.operationId };
    const ended = await w.service.cancel(account);
    assert.equal(checks, 1);
    assert.equal(ended.cancelled, change === 'none');
    assert.equal(w.operation(p).status, change === 'inclusion' ? 'settled_verified' : change === 'none' ? 'cancelled' : 'payment_uncertain');
    if (change === 'inclusion') assert.equal((await w.service.settleRetainedPayment(account)).verification.txHash, request.hash);
    assert.equal(w.history(p).filter(e => e.type === 'settled_verified').length, Number(change === 'inclusion'));
    assert.equal(w.history(p).filter(e => e.type === 'cancelled').length, Number(change === 'none'));
    assert.deepEqual(signatures.filter(message => message === request.hash), [request.hash]);
    assert.deepEqual([relay.confirms, relay.broadcasts, w.sends()], [[request.hash], [], 0]);
  });
}

test('a dropped payment later found in a window block settles the original handoff once', async t => {
  const world = await issued(t, 'broadcast-started'), { w, p, chain, request, rows } = world;
  reportDrop(world);
  chain.later(11);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  assert.ok((await rows()).every(row => row.closing.block.number === 111));
  chain.reply = () => undefined;
  chain.record(request.tx, 'confirmed', 108);
  chain.number = w.chainNonce = 2;
  const { operation, verification } = await w.recheck(p);
  assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', request.hash]);
  assert.ok((await rows()).every(row => row.stage === 'observed'));
  for (const type of ['payment_handoff', 'settled_verified']) assert.equal(w.history(p).filter(event => event.type === type).length, 1);
  assert.equal(w.sends(), 0);
});

test('a drop for the reported handoff cannot clear another signature that may have been sent', async t => {
  const world = await signedTwice(t, 'held'), { w, first, chain, outcome, cancel } = world;
  reportDrop(world);
  await w.recordPasses(first.tx, [['p9', 'signed'], ['p9', 'dispatch-started'], ['p9', 'dispatch-unknown']], { operationId: 'TEST-sent' });
  for (const blocks of [11, 16, 40]) {
    chain.later(blocks);
    assert.equal(await outcome(), 'awaiting_inclusion');
  }
  await assert.rejects(cancel(), { code: 'invalid_state' });
  await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), { code: 'unresolved_payment' });
  assert.equal(w.sends(), 0);
});

async function staysLocal({ w, scope, request }) {
  const grants = createReopenGrants();
  const relay = openPaymentRelay(w.durable, { nonce: () => 1, reopenGrants: { consume: grants.consume } });
  try {
    const { transport } = relay;
    assert.equal((await transport.reopenEligibility(scope)).status, 'earlier-possible');
    await assert.rejects(transport.reopenWithheldBroadcast({ capability: grants.register(scope), signRpc: w.wallet.signHex }), { code: 'outcome_unknown' });
    await assert.rejects(sendPayment(relay, request), { code: 'outcome_unknown' });
    assert.deepEqual([relay.confirms, relay.broadcasts], [[], []]);
  } finally { await relay.transport.close(); }
}

for (const stage of ['broadcast-started', 'broadcast-answered']) {
  test(`a ${stage} payment closes before the window, stays local and ends on the buyer's recheck`, async t => {
    const world = await issued(t, stage), { w, p, chain, rows, cancel, request } = world;
    const pending = async () => {
      const result = await w.recheck(p);
      assert.equal(result.verification.outcome, 'awaiting_inclusion');
      assert.match(result.verification.nextStep, /may have been sent/);
    };
    chain.later(10);
    await pending();
    assert.ok((await rows()).every(row => row.closing === undefined));
    const readNode = w.readNode, marks = [];
    w.readNode = async (message, data) => {
      if (message === 'getBlockByNumber' && data.blockNumber === 111) marks.push((await rows()).map(row => row.closing?.block));
      return readNode(message, data);
    };
    chain.later(1);
    await pending();
    assert.deepEqual(marks.at(-1), [null, null]);
    w.readNode = readNode;
    assert.deepEqual((await rows()).map(row => row.closing.block.number), [111, 111]);
    await w.restart();
    await staysLocal(world);
    chain.later(15);
    await pending();
    chain.later(1);
    const end = await w.recheck(p);
    assert.equal(end.verification.outcome, 'never_executed');
    assert.match(end.verification.nextStep, /cancel_wallet_handoff/);
    await staysLocal(world);
    chain.head = 126;
    assert.equal((await cancel()).cancelled, false);
    chain.head = 127;
    assert.equal((await cancel()).cancelled, true);
    assert.equal(w.operation(p).status, 'cancelled');
    assert.equal(w.history(p).find(({ type }) => type === 'cancelled')?.data?.reason, 'payment proven never executed');
    assert.ok((await rows()).every(row => row.stage === 'failed' && row.failure.nonceFence === 1));
    assert.equal((await w.durable.get(world.intent)).hash, request.hash);
    const [checked, cancelled] = w.history(p).slice(-2);
    assert.deepEqual([checked.type, checked.data, cancelled.data.txHash, cancelled.data.nonceFence],
      ['payment_failure_checked', { txHash: request.hash, nonceFence: 1 }, request.hash, 1]);
    const next = await w.issue('TEST-next', { createNonce: 2 });
    assert.equal(w.operation(next).status, 'payment_handoff');
  });

  test(`a ${stage} payment included during closure continues as paid`, async t => {
    const { w, p, chain, rows, request, read } = await issued(t, stage);
    chain.later(11);
    await w.recheck(p);
    assert.ok((await rows()).every(row => row.closing.block.number === 111));
    const [prior] = await rows();
    chain.includeOnNewBranch(request.tx);
    w.chainNonce = 2;
    const result = await w.recheck(p);
    assert.equal(result.operation.status, 'settled_verified');
    assert.equal(result.verification.outcome, 'verified');
    assert.ok((await rows()).every(row => row.stage === 'observed'));
    const [observed, intent] = await rows();
    assert.deepEqual(observed.closing, prior.closing);
    assert.deepEqual(observed, intent);
    assert.equal(observed.receipt.hash, request.hash);
    assert.equal((await read()).disposition, 'included');
    assert.deepEqual(await rows(), [observed, intent]);
    assert.equal(w.sends(), 0);
  });

  test(`a ${stage} payment needs both matching rows and all blocks even at a used number`, async t => {
    const { w, p, chain, rows, scope, read } = await issued(t, stage);
    chain.spend();
    chain.later(10);
    const [row] = await rows();
    await w.durable.put(scope.lane, { ...row, nonce: row.nonce + 1 });
    assert.equal((await read()).disposition, 'pending');
    assert.ok((await rows()).every(value => value.closing === undefined));
    await w.durable.put(scope.lane, row);
    assert.equal((await read()).disposition, 'pending');
    assert.ok((await rows()).every(value => value.closing.block.number === 111));
    chain.later(15);
    assert.equal((await read()).disposition, 'pending');
    chain.later(1);
    const readNode = w.readNode;
    for (const height of [105, 121]) {
      w.readNode = (message, data) => message === 'getBlockByNumber' && data.blockNumber === height
        ? Response.json({ result: 200, response: null, require_reply: false, extra: null }) : readNode(message, data);
      assert.equal((await read()).disposition, 'pending');
    }
    w.readNode = readNode;
    const end = await read();
    assert.deepEqual([end.disposition, end.resolved, end.neverExecuted, end.consumedByHash], ['failed', true, true, undefined]);
    w.chainNonce = 2;
    const { verification } = await w.recheck(p);
    assert.deepEqual([verification.outcome, verification.consumedByHash], ['never_executed', undefined]);
    assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true);
    assert.equal(w.history(p).find(({ type }) => type === 'cancelled')?.data?.reason, 'payment proven never executed');
  });
}

for (const mode of ['400', '404']) {
  test(`a ${mode} transaction lookup without a searched height keeps the payment held`, async t => {
    const world = await issued(t, 'broadcast-answered'), { w, p, request, chain, rows, cancel } = world;
    chain.later(11);
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    const held = await rows();
    assert.deepEqual(held.map(row => row.closing.block.number), [111, 111]);
    chain.later(16);
    chain.notFoundMode = mode;
    const { readNode } = w;
    let lookups = 0;
    w.readNode = (message, data) => {
      if (message === 'getTxByHash' && data.hash === request.hash) {
        lookups++;
        if (mode === '404') return Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found' } });
      }
      return readNode(message, data);
    };
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    assert.ok(lookups > 0);
    await assert.rejects(cancel(), { code: 'invalid_state' });
    assert.deepEqual(await rows(), held);
    await staysLocal(world);
    await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), { code: 'unresolved_payment' });
    assert.equal(w.sends(), 0);
  });
}

test('a payment stopped between a pass start and its end closes only when no earlier dispatch lacked an end', async t => {
  const cases = [
    ['earlier confirm missing end, broadcast-started unknown', 'broadcast-started', 'confirm-missing', 'dispatch-unknown', true],
    ['earlier confirm missing end, broadcast-started missing end', 'broadcast-started', 'confirm-missing', null, true],
    ['earlier confirm missing end, broadcast-started acknowledged', 'broadcast-started', 'confirm-missing', 'dispatch-acknowledged', true],
    ['earlier confirm missing end, broadcast-answered acknowledged', 'broadcast-answered', 'confirm-missing', 'dispatch-acknowledged', true],
    ['earlier dispatch missing end, broadcast-started unknown', 'broadcast-started', 'dispatch-missing', 'dispatch-unknown', false],
    ['earlier dispatch missing end, broadcast-answered acknowledged', 'broadcast-answered', 'dispatch-missing', 'dispatch-acknowledged', false],
    ['final dispatch missing end, broadcast-started', 'broadcast-started', null, null, true],
    ['final dispatch acknowledged, broadcast-started', 'broadcast-started', null, 'dispatch-acknowledged', true],
  ];
  for (const [label, stage, gap, finalEnd, shouldClose] of cases) {
    const world = await issued(t, stage), { w, p, chain, rows } = world;
    const records = (await w.durable.entries()).filter(([key]) => key.startsWith('eb/'));
    const [signedKey, signed] = records.find(([, row]) => row.state === 'signed');
    const confirmAck = records.find(([, row]) => row.state === 'confirm-acknowledged')[1];
    const base = { ...signed };
    delete base.bytes;
    const next = [];
    if (gap === 'confirm-missing') {
      next.push(['p1', 'signed', signed.bytes], ['p1', 'confirm-started']);
      next.push(['p2', 'signed', signed.bytes], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged', undefined, confirmAck.confirmation]);
      next.push(['p3', 'signed', signed.bytes], ['p3', 'dispatch-started'], ...(finalEnd ? [['p3', finalEnd]] : []));
    } else if (gap === 'dispatch-missing') {
      next.push(['p1', 'signed', signed.bytes], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged', undefined, confirmAck.confirmation]);
      next.push(['p2', 'signed', signed.bytes], ['p2', 'dispatch-started']);
      next.push(['p3', 'signed', signed.bytes], ['p3', 'dispatch-started'], ...(finalEnd ? [['p3', finalEnd]] : []));
    } else {
      next.push(['p1', 'signed', signed.bytes], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged', undefined, confirmAck.confirmation]);
      next.push(['p2', 'signed', signed.bytes], ['p2', 'dispatch-started'], ...(finalEnd ? [['p2', finalEnd]] : []));
    }
    const prefix = signedKey.split('/').slice(0, 3).join('/');
    const nextEntries = next.map(([passId, state, bytes, confirmation]) => [
      `${prefix}/${passId}/${state}`,
      { ...base, passId, state, ...(bytes ? { bytes } : {}), ...(confirmation ? { confirmation } : {}) },
    ]);
    const original = w.durable.entries.bind(w.durable);
    w.durable.entries = async () => [...(await original()).filter(([key]) => !key.startsWith('eb/')), ...nextEntries];
    chain.later(11);
    const first = await w.recheck(p);
    assert.equal(first.verification.outcome, 'awaiting_inclusion', label);
    assert.equal((await rows()).every(row => row.closing?.block?.number === 111), shouldClose, label);
    chain.later(16);
    const last = await w.recheck(p);
    assert.equal(last.verification.outcome, shouldClose ? 'never_executed' : 'awaiting_inclusion', label);
  }
});

// The payment of `issued`, which the wallet also signed once before, with another reference block, and never sent. `state` says how far that first one came.
async function signedTwice(t, state) {
  let first;
  const world = await issued(t, 'broadcast-answered', {}, async ({ w, p, relay }) => {
    const { amountOs } = w.coordinates.get(p.operationId), to = `0x${'6'.repeat(64)}`;
    first = await signPayment(w, p, { change: { reference_block: 99, ...(state === 'held, for another payee' ? { to, data: ['native', { nativeOperation: 'send', args: [to, amountOs] }] } : {}) } });
    if (state === 'confirmed on retry') {
      const silent = openPaymentRelay(w.durable, { nonce: () => 1, confirm: 'silent' });
      try {
        const lease = await leasePayment(silent, first);
        try { await assert.rejects(confirmPayment(silent, first)); }
        finally { await releasePayment(silent, first, lease); }
        assert.deepEqual([silent.confirms, silent.broadcasts], [[first.hash], []]);
      } finally { await silent.transport.close(); }
    } else if (state !== 'confirmed') return w.recordPasses(first.tx, [['p1', 'signed'], ['p1', 'signed-held']], { operationId: 'TEST-first' });
    const leaseId = await leasePayment(relay, first);
    await confirmPayment(relay, first);
    assert.deepEqual([relay.confirms, relay.broadcasts], [[first.hash], []]);
    return releasePayment(relay, first, leaseId);
  });
  const { w, p, request } = world;
  assert.notEqual(first.hash, request.hash);
  assert.deepEqual([first.tx.hash, request.tx.hash], [first.hash, request.hash]);
  const outcome = async () => (await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: request.hash })).verification.outcome;
  return { ...world, first, outcome, firstRow: () => w.durable.get(`devnet/native-transfer/${first.hash}`) };
}

test('a later payment signed after the first payment ended leaves its cancellation proof intact', async t => {
  const { w, p, request, chain, rows, cancel } = await endedByDrop(t);
  const ended = await rows();
  const later = await signPayment(w, p, { change: { nonce: p.expectedNonce + 1, reference_block: chain.head } });
  assert.equal(later.address, request.address);
  assert.equal(later.tx.content.nonce, request.tx.content.nonce + 1);
  await w.recordPasses(later.tx, [['p1', 'signed'], ['p1', 'signed-held']], { operationId: 'TEST-later' });
  await w.restart();
  assert.equal((await cancel()).cancelled, true);
  assert.equal(w.operation(p).status, 'cancelled');
  assert.deepEqual(await rows(), ended);
  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane: paymentLane(w) });
  assert.deepEqual(records.filter(r => r.operationId === 'TEST-later').map(r => r.state), ['signed', 'signed-held']);
  assert.equal(w.sends(), 0);
});

test('a copy confirmed on retry and another at its number both need proof before cancellation', async t => {
  const { w, p, chain, first, request, firstRow, rows, cancel, outcome } = await signedTwice(t, 'confirmed on retry');
  assert.equal(first.tx.content.nonce, request.tx.content.nonce);
  const records = await createEffectHistory({ journal: w.durable }).readLane({ lane: paymentLane(w) });
  assert.deepEqual(records.slice(0, 6).map(r => [r.passId, r.state]), [
    ['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-unknown'],
    ['p2', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged'],
  ]);
  chain.later(11);
  assert.equal(await outcome(), 'awaiting_inclusion');
  chain.later(16);
  assert.equal(await outcome(), 'awaiting_inclusion');
  assert.equal((await firstRow())?.failure.nonceFence, 1);
  await assert.rejects(cancel(), { code: 'invalid_state' });
  await w.restart();
  chain.later(15);
  assert.equal(await outcome(), 'awaiting_inclusion');
  chain.later(1);
  assert.equal(await outcome(), 'never_executed');
  for (const row of [await firstRow(), ...await rows()]) assert.deepEqual([row.stage, row.failure.nonceFence], ['failed', 1]);
  assert.deepEqual([(await cancel()).cancelled, w.operation(p).status, w.sends()], [true, 'cancelled', 0]);
});

test('a payment that the wallet signed twice ends once each signed transfer has its own proof that it never ran', async t => {
  // A first signature of the same payment is proven before the payment's own proof begins; one for another payee at the same time.
  for (const [state, together] of [['confirmed', false], ['held', false], ['held, for another payee', true]]) {
    const { w, p, chain, rows, cancel, outcome, first, firstRow } = await signedTwice(t, state);
    chain.later(11);
    assert.equal(await outcome(), 'awaiting_inclusion', state);
    if (!together) {
      chain.later(16);
      assert.equal(await outcome(), 'awaiting_inclusion', `${state}: only one of the two has its proof`);
      assert.deepEqual([(await firstRow())?.failure.nonceFence, ...(await rows()).map(row => row.stage)], [1, 'broadcast-answered', 'broadcast-answered'], state);
    }
    assert.deepEqual((await rows()).map(row => row.closing.block.number), [chain.head, chain.head], state);
    await assert.rejects(cancel(), { code: 'invalid_state' }, state);
    await w.restart();
    w.clock += 24 * 60 * 60 * 1000;
    chain.later(15);
    assert.equal(await outcome(), 'awaiting_inclusion', `${state}: one block short`);
    chain.later(1);
    assert.equal(await outcome(), 'never_executed', state);
    for (const row of [await firstRow(), ...await rows()]) assert.deepEqual([row?.stage, row?.failure.nonceFence], ['failed', 1], state);
    assert.equal((await firstRow()).hash, first.hash, state);
    assert.deepEqual([(await cancel()).cancelled, w.operation(p).status, w.sends()], [true, 'cancelled', 0], state);
  }
});

test('a payment with two signatures waits for both proofs even after another transaction is confirmed', async t => {
  for (const why of ['before any proof', 'after the first proof has begun', 'first signature unreadable']) {
    const { w, p, chain, rows, cancel, outcome, first, firstRow } = await signedTwice(t, 'confirmed');
    if (why === 'after the first proof has begun') {
      chain.later(11);
      assert.equal(await outcome(), 'awaiting_inclusion', why);
      assert.deepEqual([(await firstRow())?.failure, (await firstRow())?.closing.block.number], [{ unsent: true }, 111], why);
    }
    chain.spend();
    const readNode = w.readNode;
    w.chainNonce = 2;
    if (why === 'first signature unreadable') {
      w.readNode = (message, data) => { if (data?.hash === first.hash) throw new Error('TEST no answer'); return readNode(message, data); };
    }
    chain.later(11);
    assert.equal(await outcome(), 'awaiting_inclusion', why);
    chain.later(16);
    assert.equal(await outcome(), 'awaiting_inclusion', why);
    await assert.rejects(cancel(), { code: 'invalid_state' }, why);
    if (why === 'first signature unreadable') {
      // No unsent mark until the first signature's status can be read.
      assert.equal(await firstRow(), undefined, why);
      w.readNode = readNode;
      assert.equal(await outcome(), 'awaiting_inclusion', why);
      assert.deepEqual([(await firstRow()).failure, (await firstRow()).closing.block.number], [{ unsent: true }, chain.head], why);
      await assert.rejects(cancel(), { code: 'invalid_state' }, why);
      chain.later(16);
      assert.equal(await outcome(), 'awaiting_inclusion', why);
    }
    assert.equal((await firstRow()).failure.nonceFence, 1, why);
    assert.ok((await rows()).every(row => row.closing.block.number === chain.head), why);
    chain.later(15);
    assert.equal(await outcome(), 'awaiting_inclusion', why);
    chain.later(1);
    assert.equal(await outcome(), 'never_executed', why);
    for (const row of [await firstRow(), ...await rows()]) {
      assert.deepEqual([row.stage, row.failure.nonceFence, row.failure.supersededByHash], ['failed', 1, undefined], why);
    }
    assert.deepEqual([(await cancel()).cancelled, w.operation(p).status, w.sends()], [true, 'cancelled', 0], why);
    assert.equal(w.history(p).find(({ type }) => type === 'cancelled').data.reason, 'payment proven never executed', why);
  }
});

test('a payment stays held while another signed transfer at its number has no proof, and a first signature that runs after all is the payment', async t => {
  for (const [why, arrange] of [
    ['the node does not answer about the first signature', ({ w, first }) => {
      const { readNode } = w;
      w.readNode = (message, data) => { if (data?.hash === first.hash) throw new Error('TEST no answer'); return readNode(message, data); };
      return () => { w.readNode = readNode; };
    }],
    ['the history of the wallet cannot be read', async ({ w }) => { await w.recordPasses('TEST-unreadable', [['p1', 'signed']]); }],
    ['the first signature may have been sent', async ({ w, first }) => { await w.recordPasses(first.tx, [['p9', 'signed'], ['p9', 'dispatch-started'], ['p9', 'dispatch-unknown']], { operationId: 'TEST-sent' }); }],
  ]) {
    const world = await signedTwice(t, 'held'), { w, p, chain, outcome, cancel } = world, undo = await arrange(world);
    for (const blocks of [11, 16, 16, 40]) {
      chain.later(blocks);
      assert.equal(await outcome(), 'awaiting_inclusion', why);
    }
    await assert.rejects(cancel(), { code: 'invalid_state' }, why);
    await assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: 1 }), { code: 'unresolved_payment' }, why);
    if (!undo) continue;
    undo();
    for (const blocks of [0, 16, 16]) {
      chain.later(blocks);
      await outcome();
    }
    assert.deepEqual([(await cancel()).cancelled, w.operation(p).status], [true, 'cancelled'], why);
  }
  const { w, p, chain, first, request, rows, outcome } = await signedTwice(t, 'confirmed');
  chain.later(11);
  assert.equal(await outcome(), 'awaiting_inclusion');
  chain.includeOnNewBranch(first.tx);
  w.chainNonce = 2;
  for (const blocks of [0, 11, 16]) {
    chain.later(blocks);
    assert.equal(await outcome(), 'awaiting_inclusion');
  }
  for (const row of await rows()) assert.deepEqual([row.hash, row.signedTransaction.hash, row.failure.nonceFence], [request.hash, request.hash, 1]);
  const paid = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: first.hash });
  assert.equal(paid.verification.txHash, first.hash);
  assert.deepEqual([paid.verification.outcome, paid.operation.status, w.sends()], ['verified', 'settled_verified', 0]);
});

const prepareNeverExecuted = async (t, options, used) => {
  const { w, p, chain } = await issued(t, 'broadcast-answered', options);
  let consumerHash;
  if (used) {
    consumerHash = chain.spend();
    w.chainNonce = 2;
  }
  chain.later(used ? 10 : 11);
  assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
  chain.later(16);
  assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
  return { w, p, consumerHash };
};
checkEndedPayment('Never-executed payment', prepareNeverExecuted, 'a second copy needs its own proof after another transaction is confirmed');
checkEndedPaymentCopyTable('Never-executed payment', prepareNeverExecuted, 'number used by a proven other', { usedWithoutEndFrees: false });

test('cancelling a never-executed payment checks its closing block before the lane lock and holds if the row changes before the lock', async (t) => {
  for (const changeRow of [false, true]) {
    let inLock = false, readsBeforeLock = 0, readsUnderLock = 0;
    const { w, p, consumerHash } = await prepareNeverExecuted(t, { ownRpc: false, sourceMembers: source => ({
      readRpc: (...args) => { if (inLock) readsUnderLock++; else readsBeforeLock++; return source.readRpc(...args); },
      async cancelNativeTransfer(input) {
        if (changeRow) {
          const hash = w.coordinates.get(p.operationId).reportedTxHash;
          const key = `devnet/native-transfer/${hash}`, current = await w.durable.get(key);
          const changed = { ...current, failure: { ...current.failure, supersededByHash: 'e'.repeat(64) } };
          await w.durable.put(key, changed);
          await w.durable.put(nativeWalletLaneKey(source.pins, input.address), changed);
        }
        return source.cancelNativeTransfer({ ...input, async unissued() {
          inLock = true;
          try { return await input.unissued(); } finally { inLock = false; }
        } });
      },
    }) }, true);
    assert.ok(consumerHash);
    readsBeforeLock = 0;
    const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
    assert.ok(readsBeforeLock > 0);
    assert.equal(readsUnderLock, 0);
    if (changeRow) {
      assert.equal(result.cancelled, false);
      assert.equal(w.operation(p).status, 'payment_uncertain');
    } else {
      assert.equal(result.cancelled, true);
      assert.equal(w.operation(p).status, 'cancelled');
    }
  }
});

const sending = [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged'], ['p2', 'signed'], ['p2', 'dispatch-started']];
const withheld = [...sending, ['p2', 'dispatch-withheld']];
const intentKey = row => `devnet/native-transfer/${row.hash}`;
const paymentLane = w => nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
const coordinates = (w, p) => w.coordinates.get(p.operationId);

async function paymentRow(w, p, reference) {
  const { hash, tx } = await signPayment(w, p, { change: { reference_block: reference } });
  return { hash, nonce: p.expectedNonce, signedTransaction: tx, stage: 'broadcast-accepted', networkBinding: await w.native.source.observeBinding() };
}

function includedPayment(w, p, row) {
  w.node.set(p, row.signedTransaction);
  w.chainNonce = p.expectedNonce;
}

async function paidOrder(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const first = await w.issue('TEST-first', { deadline: NOW + 1_800_000 });
  const paid = await paymentRow(w, first, 6);
  await w.durable.put(intentKey(paid), paid);
  await w.durable.put(paymentLane(w), paid);
  includedPayment(w, first, paid);
  assert.equal((await w.recheck(first)).verification.outcome, 'verified');
  assert.deepEqual([w.operation(first).status, coordinates(w, first).reportedTxHash, w.sends()], ['settled_verified', paid.hash, 0]);
  return { w, first, paid };
}

async function paymentPair(t, reverse = false) {
  const { w, first, paid } = await paidOrder(t);
  const p = await w.issue('TEST-next', { createNonce: first.expectedNonce + 1, deadline: NOW + 1_800_000 }, first);
  const own = await paymentRow(w, p, 6);
  const other = { ...await paymentRow(w, p, 5), stage: 'failed', failure: { withheld: true } };
  for (const row of reverse ? [own, other] : [other, own]) await w.durable.put(intentKey(row), row);
  await w.durable.put(paymentLane(w), own);
  includedPayment(w, p, own);
  const answer = nodeTransactionAnswer(own.signedTransaction, { blockNumber: 7 });
  w.readNode = (message, { hash } = {}) => {
    if (message === 'getTransactionStatus' && hash === other.hash) return Response.json({ result: 200, response: { state: 'unknown' }, extra: null });
    if (message === 'getTransactionStatus' && hash === own.hash) return Response.json({ result: 200, response: nodeInclusionAnswer(answer) });
    if (message === 'getTxByHash' && hash === own.hash) return Response.json({ result: 200, response: answer });
  };
  return { w, first, paid, p, own, other };
}

const waitsForRecords = (own, other) => error => {
  assert.equal(error.code, 'payment_recovery_uncertain');
  assert.match(error.message, /do not pay again/i);
  assert.ok(error.message.includes(own.hash) && error.message.includes(other.hash));
  return true;
};

test('one included payment verifies on the first read', async t => {
  await paidOrder(t);
});

test('each purchase keeps its own payment when the wallet history agrees', async t => {
  const { w, first, paid, p, own, other } = await paymentPair(t);
  await w.recordPasses(paid.signedTransaction, [...sending, ['p2', 'dispatch-acknowledged']], { operationId: first.operationId });
  await w.recordPasses(other.signedTransaction, withheld);
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
  assert.deepEqual([coordinates(w, first).reportedTxHash, coordinates(w, p).reportedTxHash, w.sends()], [paid.hash, own.hash, 0]);
});

test('payment selection waits for a consistent wallet history across a restart', async t => {
  for (const reverse of [false, true]) {
    for (const entry of ['unreadable key', 'unreadable bytes', 'transaction', 'signature', 'open operation', 'answered operation']) {
      const { w, first, paid, p, own, other } = await paymentPair(t, reverse);
      const append = async () => {
        const prefix = `eb/${encodeURIComponent(paymentLane(w))}/`;
        if (entry === 'unreadable key') return w.durable.put(prefix + 'TEST-not-a-record', {});
        const tx = other.signedTransaction;
        const sameOperation = entry.endsWith('operation');
        let alternate = { hash: tx.hash, ...tx };
        if (sameOperation) alternate = own.signedTransaction;
        if (entry === 'signature') alternate = { ...tx, signature: paid.signedTransaction.signature };
        if (entry === 'unreadable bytes') alternate = paid.signedTransaction;
        const open = entry === 'signature' || entry === 'open operation';
        await w.recordPasses(alternate, open ? sending : [...sending, ['p2', 'dispatch-acknowledged']],
          { operationId: sameOperation ? p.operationId : 'TEST-record' });
        if (entry === 'unreadable bytes') {
          const [key, record] = (await w.durable.entries()).find(([, r]) => r.operationId === 'TEST-record' && r.state === 'signed');
          await w.durable.put(key, { ...record, bytes: 'TEST' });
        }
      };
      if (reverse) await append();
      await w.recordPasses(other.signedTransaction, withheld, { operationId: p.operationId });
      if (!reverse) await append();
      const saved = await w.durable.entries(), waits = waitsForRecords(own, other);
      for (const restart of [false, true]) {
        if (restart) await w.restart();
        await assert.rejects(w.recheck(p), waits, entry);
        assert.deepEqual([w.operation(p).status, coordinates(w, p).reportedTxHash, coordinates(w, p).verifiedAt], ['payment_handoff', null, null]);
        assert.deepEqual([w.operation(first).status, coordinates(w, first).reportedTxHash, w.sends()], ['settled_verified', paid.hash, 0]);
        assert.deepEqual(await w.durable.entries(), saved);
      }
      await assert.rejects(w.reportPortal(p, own.hash), waits, entry);
      assert.deepEqual([coordinates(w, p).verifiedAt, w.sends()], [null, 0]);
    }
  }
});

for (const [kind, stage, end] of [['a withheld', 'broadcast-started', 'dispatch-withheld'], ['an acknowledged', 'broadcast-started', 'dispatch-acknowledged'],
  ['an answered', 'broadcast-answered', 'dispatch-acknowledged'], ['an unknown', 'broadcast-started', 'dispatch-unknown'], ['an open', 'broadcast-started', null],
]) test(`${kind} broadcast competes until its closing covers the signed and highest confirmed references`, async t => {
  for (const [references, last] of [[[5], 16], [[10, 5], 21], [[null, 5], null]]) {
    const { w, p, own, other } = await paymentPair(t);
    const transaction = other.signedTransaction;
    const passes = references.flatMap((reference, index) => {
      const id = 'p' + (index + 1);
      const data = { valid: true, transaction };
      if (reference !== null) data.reference_block = reference;
      return [[id, 'signed'], [id, 'confirm-started'], [id, 'confirm-acknowledged', { result: 200, response: { data } }]];
    });
    const dispatch = 'p' + (references.length + 1);
    await w.recordPasses(transaction, [...passes, [dispatch, 'signed'], [dispatch, 'dispatch-started'], ...(end ? [[dispatch, end]] : [])]);
    const close = async number => {
      const closing = { stage, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number, hash: 'e'.repeat(64) } };
      const row = { ...other, closing, failure: { blockNumber: number, nonceFence: other.nonce - 1 } };
      await w.durable.put(intentKey(other), row);
      await w.durable.put(paymentLane(w), row);
    };
    for (const number of last === null ? [100] : [4, last - 1]) {
      await close(number);
      const saved = await w.durable.entries();
      await assert.rejects(w.recheck(p), waitsForRecords(own, other));
      assert.deepEqual([w.operation(p).status, coordinates(w, p).reportedTxHash, coordinates(w, p).verifiedAt, w.sends()],
        ['payment_handoff', null, null, 0]);
      assert.deepEqual(await w.durable.entries(), saved);
    }
    if (last !== null) {
      await close(last);
      if (end === 'dispatch-withheld') {
        await assert.rejects(w.recheck(p), waitsForRecords(own, other));
        assert.deepEqual([coordinates(w, p).reportedTxHash, w.sends()], [null, 0]);
        continue;
      }
      assert.equal((await w.recheck(p)).verification.outcome, 'verified');
      assert.deepEqual([w.operation(p).status, coordinates(w, p).reportedTxHash, w.sends()], ['settled_verified', own.hash, 0]);
    }
  }
});

test('a completed closing and its withheld dispatch passes confirm the remaining payment', async t => {
  const { w, p, own, other } = await paymentPair(t);
  const block = { number: 100, hash: 'e'.repeat(64) };
  const failure = { blockNumber: block.number, nonceFence: other.nonce - 1 };
  const closed = { ...other, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block }, failure };
  const hold = async row => {
    await w.durable.put(intentKey(other), row);
    await assert.rejects(w.recheck(p), waitsForRecords(own, other));
    assert.deepEqual([coordinates(w, p).reportedTxHash, coordinates(w, p).verifiedAt, w.sends()], [null, null, 0]);
  };
  await hold(closed);
  await w.recordPasses(other.signedTransaction, withheld);
  await hold({ ...closed, closing: { block: null } });
  await hold({ ...closed, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { ...block, hash: '' } } });
  await hold({ ...closed, failure: other.failure });
  await hold({ ...closed, failure: { ...failure, blockNumber: block.number + 1 } });
  await hold({ ...closed, failure: { ...failure, nonceFence: other.nonce } });
  await hold({ ...closed, failure: { ...failure, usedByFailure: true } });
  await w.durable.put(intentKey(other), closed);
  await w.restart();
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
  assert.deepEqual([coordinates(w, p).reportedTxHash, await w.durable.get(intentKey(other)), w.sends()], [own.hash, closed, 0]);
});

test('the lane and intent agree on closing and failure details through the last payment read', async t => {
  const { w, p, own, other } = await paymentPair(t);
  await w.recordPasses(other.signedTransaction, withheld);
  const read = () => readIssuedRows(w.native.source, w.operation(p), coordinates(w, p), w.history(p));
  const { match } = await (await read()).verify();
  assert.equal(match.issued.hash, own.hash);
  for (const change of [{ closing: { block: null } }, { failure: { withheld: true } }]) {
    await w.durable.put(paymentLane(w), { ...own, ...change });
    await assert.rejects((await read()).verify(), waitsForRecords(own, other));
    await assert.rejects(match.check(), waitsForRecords(own, other));
  }
  assert.deepEqual([coordinates(w, p).reportedTxHash, coordinates(w, p).verifiedAt, w.sends()], [null, null, 0]);
});

test('one reported payment waits for matching records and readable network bindings', async t => {
  const { w, p, own } = await paymentPair(t);
  const report = async (before, after = before) => {
    let count = 0;
    const journal = { entries: async () => [[intentKey(own), own], [paymentLane(w), count++ ? after : before]] };
    const retained = await readIssuedRows({ ...w.native.source, journal }, w.operation(p), coordinates(w, p), w.history(p));
    return retained.reportedMatch();
  };
  assert.equal(await report(own), null);
  for (const change of [{ closing: { block: null } }, { failure: { withheld: true } },
    { networkBinding: { ...own.networkBinding, extra: NaN } }, { networkBinding: { ...own.networkBinding, pinVersion: 1n } }]) {
    const lane = { ...own, ...change };
    await assert.rejects(report(lane), { code: 'payment_recovery_uncertain' });
    await assert.rejects(report(own, lane), { code: 'payment_recovery_uncertain' });
  }
});

test('withheld passes name their operation and the retained payment pin', async t => {
  const { w, p, own, other } = await paymentPair(t);
  await w.recordPasses(other.signedTransaction, withheld);
  const saved = await w.durable.entries();
  const read = async change => {
    const rows = structuredClone(saved);
    for (const [key, record] of rows) if (key.startsWith('eb/')) change(record);
    const source = { ...w.native.source, journal: { entries: async () => rows } };
    return (await readIssuedRows(source, w.operation(p), coordinates(w, p), w.history(p))).verify();
  };
  for (const change of [
    record => { delete record.operationId; },
    record => { record.operationId = ''; },
    record => { delete record.pinVersion; },
    record => { record.pinVersion = 'TEST-earlier-pin'; },
  ]) await assert.rejects(read(change), waitsForRecords(own, other));
  assert.equal((await read(() => {})).match.issued.hash, own.hash);
});

test('zoned commitment times accept offsets through fourteen hours in either direction', async t => {
  const { w, p, own, other } = await paymentPair(t);
  await w.recordPasses(other.signedTransaction, withheld);
  const operation = structuredClone(w.operation(p)), events = structuredClone(w.history(p));
  const { commitment } = operation.state.protocol, instant = Date.parse(commitment.committedAt);
  const read = async (direction, minutes, suffix) => {
    const local = new Date(instant + direction * minutes * 60_000).toISOString().slice(0, -1);
    commitment.committedAt = local + (direction > 0 ? '+' : '-') + suffix;
    events.find(event => event.type === 'payment_handoff').data.sellerCommitmentWitness = sellerCommitmentWitness(commitment);
    return (await readIssuedRows(w.native.source, operation, coordinates(w, p), events)).verify();
  };
  for (const direction of [1, -1]) {
    for (const suffix of ['14:00', '1400']) assert.equal((await read(direction, 840, suffix)).match.issued.hash, own.hash);
    for (const [minutes, suffix] of [[841, '14:01'], [841, '1401'], [1439, '23:59']]) {
      await assert.rejects(read(direction, minutes, suffix), error => {
        assert.match(error.message, /saved handoff and payment time/);
        return waitsForRecords(own, other)(error);
      });
    }
  }
});

test('cancellation reports an unreadable payment history when the observer has no answer', async t => {
  const { w, p } = await prepareNeverExecuted(t, {}, false);
  const saved = w.coordinates.get(p.operationId);
  w.chain.observePurchaseTransfer = async () => ({ status: 'unavailable' });
  w.failEntries();
  const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
  assert.equal(result.cancelled, false);
  assert.match(result.message, /payment history could not be read/i);
  assert.doesNotMatch(result.message, /failed on the chain/i);
  assert.deepEqual(w.coordinates.get(p.operationId), saved);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  assert.equal(w.sends(), 0);
});

test('a connection change during history read prevents copying a saved closing block to the lane', async t => {
  const { w, chain, rows, scope, read } = await issued(t, 'broadcast-answered');
  chain.later(11);
  assert.equal((await read()).disposition, 'pending');
  const [, saved] = await rows();
  assert.equal(saved.closing.block.number, 111);
  const original = { ...saved, closing: { block: null, stage: saved.stage } };
  await w.durable.put(scope.lane, original);
  const { context, journal, writes } = w.native;
  const { connectionId } = context, { entries } = journal;
  const before = writes.length;
  journal.entries = async () => {
    const history = await entries();
    context.connectionId = 'TEST-replaced';
    return history;
  };
  assert.equal((await read()).disposition, 'pending');
  assert.equal(context.connectionId, 'TEST-replaced');
  assert.equal(writes.length, before);
  assert.deepEqual(await rows(), [original, saved]);
  journal.entries = entries;
  context.connectionId = connectionId;
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await rows(), [saved, saved]);
});

for (const repair of [false, true]) {
  test(`a changed connection stops the atomic payment ${repair ? 'withheld repair' : 'closing mark'} at publication`, async t => {
    const { w, p, request, chain } = await preparePayment(t);
    const { hash, tx, address } = request, lane = paymentLane(w), intent = intentKey(request);
    const row = { hash, stage: 'broadcast-started', nonce: p.expectedNonce, signedTransaction: tx,
      networkBinding: await w.native.source.observeBinding() };
    const kept = repair ? { ...row, stage: 'failed', failure: { withheld: true } } : row;
    await w.durable.put(lane, row);
    await w.durable.put(intent, kept);
    const confirmation = { result: 200, response: { data: { valid: true, transaction: tx, reference_block: 100 } } };
    await w.recordPasses(tx, sending.map(([pass, state]) => [pass, state, state === 'confirm-acknowledged' ? confirmation : undefined]));
    readReferenceChain(w, chain);
    chain.later(11);
    const { journal, context, source } = w.native;
    const { putPaymentPair } = journal;
    let attempts = 0;
    journal.putPaymentPair = (...args) => {
      attempts++;
      context.connectionId = 'TEST-changed-at-publish';
      return putPaymentPair(...args);
    };
    const result = source.binding({ phase: 'readback', address, hash });
    if (repair) await assert.rejects(result, { code: 'readback_unverified' });
    else assert.equal((await result).disposition, 'pending');
    assert.equal(attempts, 1);
    assert.deepEqual(await w.durable.get(lane), row);
    assert.deepEqual(await w.durable.get(intent), kept);
  });
}

for (const included of [false, true]) {
  test(`a rule that becomes active after a payment was sent refuses that connection, and the payment is ${included ? 'read as paid' : 'closed by its proof'} over a new one`, async t => {
    const rig = await makeRigFixture(t, { rpc: 'https://127.0.0.1:53570', genesisHash: IDENTITY, reportedVersion: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a' });
    await withOperator(rig.operatorKey, () => withRigProfile(rig.path, async profile => {
      const { w, p, request, chain } = await preparePayment(t, { profile, pinVersion: profile.record.pinVersion });
      const { hash, tx, address } = request, lane = paymentLane(w), intent = intentKey(request);
      tx.signature.data = w.wallet.signHex(`demos-tx:v1:${profile.signatureChainId}:${hash}`);
      const { commit, dirty, endpoint } = profile.deployment.payload, activationHeight = 118;
      const rule = (height, activated = true) => ({ activationHeight: height, activated, currentHeight: chain.head });
      const info = () => ({ chainId: profile.signatureChainId, nodeVersion: { version: '1.0.0-rc.35', commit, dirty }, forks: {
        l2psSettlement: rule(0),
        osDenomination: rule(0), nonceEnforcement: rule(0), nonceIntegrity: rule(0), referenceBlockRoom10: rule(0),
        signatureDomain: rule(profile.signatureDomainActivationHeight), laterRule: rule(activationHeight, chain.head >= activationHeight) } });
      const connect = connectionId => {
        const local = { endpoint, connectionId };
        w.native.context.connectionId = connectionId;
        w.native.checkRoute = bindProofRoute(() => local, IDENTITY, async () => info()).checkRoute;
      };
      const envelope = response => ({ result: 200, response, extra: '', require_reply: false });
      let listed = false;
      readReferenceChain(w, chain);
      const { readNode } = w;
      w.readNode = async (message, data) => {
        if (message === 'getBlockByNumber' && data.blockNumber === 0) return Response.json(envelope({ number: 0, status: 'confirmed', hash: IDENTITY }));
        const answer = await (await readNode(message, data)).json();
        return Response.json(answer.result === 200 ? { ...answer, extra: '' } : answer);
      };
      chain.reply = (message, data) => {
        if (message === 'getNetworkInfo') return envelope(info());
        if (message === 'getChainIdentity') return envelope(profile.chain);
        if (message === 'getTransactionStatus' && data.hash === hash) return envelope(!listed ? { state: 'dropped' }
          : { state: 'included', blockNumber: 108, resultCommittedInBlock: 109, checkedThroughBlock: chain.head });
      };
      connect('TEST-before-the-rule');
      const row = { hash, stage: 'broadcast-accepted', nonce: p.expectedNonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() };
      await w.durable.put(lane, row);
      await w.durable.put(intent, row);
      const confirmation = envelope({ data: { valid: true, transaction: tx, reference_block: 100 } });
      await w.recordPasses(tx, [...sending, ['p2', 'dispatch-acknowledged']].map(([pass, state]) => [pass, state, state === 'confirm-acknowledged' ? confirmation : undefined]));
      const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
      const read = () => w.native.source.binding({ phase: 'readback', address, hash });
      chain.later(11);
      assert.equal((await read()).disposition, 'pending');
      const saved = await rows();
      assert.ok(saved.every(one => one.closing.block.number === 111));
      chain.later(6);
      assert.equal((await read()).disposition, 'pending', 'only the height moved');
      chain.later(10);
      if (included) { listed = true; chain.record(tx, 'confirmed', 108); chain.number = 2; }
      for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(read(), /signed route changed|proof connection changed/);
      assert.deepEqual(await rows(), saved);
      await w.restart();
      connect('TEST-after-the-rule');
      const answer = await read();
      assert.equal(answer.disposition, included ? 'included' : 'failed');
      if (!included) assert.equal(answer.resolved, true);
      for (const one of await rows()) {
        assert.equal(one.stage, included ? 'observed' : 'failed');
        assert.deepEqual(one.signedTransaction, tx);
        if (!included) assert.deepEqual(one.failure, { blockNumber: 111, nonceFence: p.expectedNonce - 1 });
      }
      assert.equal(w.sends(), 0);
    }, { write() {} }));
  });
}

for (const cut of ['mark', 'block', 'failure']) {
  test(`purchase recheck finishes a retained intent after a stop before the lane save at ${cut}`, async t => {
    const { w, p, request, chain, rows, intent, cancel } = await issued(t, 'broadcast-answered');
    assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, request.hash);
    chain.later(11);
    if (cut === 'failure') {
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      chain.later(16);
    }
    const { put, putPaymentPair } = w.native.journal;
    let stopped = false;
    w.native.journal.putPaymentPair = async (wallet, key, row, expected, beforePublish) => {
      // Reproduce a legacy journal that persisted only the intent at this cut.
      if (!stopped && key === intent && (cut === 'mark' ? row.closing?.block === null : cut === 'block' ? row.closing?.block?.number === 111 : row.stage === 'failed')) {
        await put(key, row);
        stopped = true;
      }
      if (stopped) throw new Error('TEST-stop-after-intent');
      return putPaymentPair(wallet, key, row, expected, beforePublish);
    };
    const interrupted = await w.recheck(p);
    assert.equal(interrupted.verification.outcome, 'awaiting_inclusion');
    assert.equal(stopped, true);
    await w.restart();
    const [lane, saved] = await rows();
    assert.notDeepEqual(lane, saved);
    assert.deepEqual(lane.signedTransaction, saved.signedTransaction);
    assert.equal(saved.storageWriteReferenceBlock, 100);
    if (cut === 'mark') {
      assert.equal(Object.hasOwn(lane, 'storageWriteReferenceBlock'), false);
      for (const storageWriteReferenceBlock of [-1, Number.MAX_SAFE_INTEGER + 1]) {
        const invalid = { ...saved, storageWriteReferenceBlock };
        await w.durable.put(intent, invalid);
        assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
        assert.deepEqual(await rows(), [lane, invalid]);
      }
      await w.durable.put(intent, saved);
    }
    for (const change of [{ nonce: lane.nonce + 1 }, { networkBinding: { ...lane.networkBinding, pinVersion: 'other' } },
      { storageWriteReferenceBlock: 99 },
      { signedTransaction: { ...lane.signedTransaction, signature: null } }, { failure: { withheld: true } }]) {
      const other = { ...lane, ...change };
      const laneKey = nativeWalletLaneKey(w.native.source.pins, request.address);
      await w.durable.put(laneKey, other);
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      assert.deepEqual(await rows(), [other, saved]);
      await w.durable.put(laneKey, lane);
    }
    if (cut !== 'failure') {
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      assert.deepEqual((await rows()).map(row => row.closing?.block?.number), [111, 111]);
      await assert.rejects(cancel(), { code: 'invalid_state' });
      chain.later(16);
    }
    assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
    const [closed, ended] = await rows();
    assert.deepEqual(closed, ended);
    assert.deepEqual([closed.hash, closed.stage, closed.failure.nonceFence], [request.hash, 'failed', 1]);
    assert.equal((await cancel()).cancelled, true);
    assert.equal(w.operation(p).status, 'cancelled');
    const { next } = w.service.status(w.accountId, p.operationId, p.token);
    assert.equal(next, 'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.');
    assert.equal(w.sends(), 0);
    const following = await w.issue('TEST-next', { createNonce: 2 });
    assert.equal(w.operation(following).status, 'payment_handoff');
  });
}

for (const [form, passes] of [
  ['before the refusal was recorded', () => sending],
  ['after a second withheld dispatch', () => [...withheld, ['p3', 'signed'], ['p3', 'dispatch-started'], ['p3', 'dispatch-withheld']]],
]) {
  for (const restart of [false, true]) {
    test(`an ordinary payment stopped between its two saves ${form} is repaired ${restart ? 'by a new process on a new connection' : 'on its first connection'}`, async t => {
      const { w, p, chain, request } = await preparePayment(t);
      const { hash, tx, address } = request, lane = paymentLane(w), intent = intentKey(request);
      const row = { hash, stage: 'broadcast-started', nonce: p.expectedNonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() };
      await w.durable.put(lane, row);
      await w.durable.put(intent, { ...row, stage: 'failed', failure: { withheld: true } });
      const confirmation = { result: 200, response: { data: { valid: true, transaction: tx, reference_block: 100 } } };
      await w.recordPasses(tx, passes().map(([pass, state]) => [pass, state, state === 'confirm-acknowledged' ? confirmation : undefined]));
      const reconnect = async () => {
        if (!restart) return;
        const before = w.native.source;
        await w.restart();
        assert.notEqual(w.native.source, before);
        w.native.context.connectionId = `TEST-new-process-${++connections}`;
      };
      const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
      await reconnect();
      assert.equal(w.native.context.connectionId === row.networkBinding.connectionId, !restart);
      readReferenceChain(w, chain);
      // No block of the window is confirmed yet, so this read only repairs the pair.
      assert.equal((await w.native.source.binding({ phase: 'readback', address, hash })).disposition, 'pending');
      assert.deepEqual(await rows(), [row, row]);
      await reconnect();
      chain.later(11);
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      assert.deepEqual((await rows()).map(saved => saved.closing.block.number), [111, 111]);
      await reconnect();
      chain.later(16);
      assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
      assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true);
      assert.equal(w.sends(), 0);
    });
  }
}

for (const [intentStage, laneStage, cut] of [
  ['broadcast-accepted', 'broadcast-started'],
  ['broadcast-answered', 'broadcast-answered'],
  ['failed', 'broadcast-started'],
  ['broadcast-started', 'broadcast-started', 'closing mark'],
  ['broadcast-started', 'broadcast-started', 'closing block'],
  ['failed', 'broadcast-started', 'second dispatch open'],
  ['failed', 'broadcast-started', 'second dispatch withheld'],
]) {
  for (const included of [false, true]) {
    test(`buyer restarts with ${intentStage}/${laneStage} ${cut ?? 'before acknowledgement'} and proves ${included ? 'inclusion' : 'absence'}`, async t => {
      const wallet = createEphemeralWallet();
      let signs = 0;
      const { w, p, chain, request } = await preparePayment(t, {
        buyerWallet: { ...wallet, signHex(message) { signs++; return wallet.signHex(message); } },
      });
      const { hash, tx } = request, lane = paymentLane(w), intent = intentKey(request);
      const row = { hash, stage: laneStage, nonce: p.expectedNonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() };
      await w.durable.put(lane, row);
      await w.durable.put(intent, { ...row, stage: intentStage, ...(intentStage === 'failed' ? { failure: { withheld: true } } : {}) });
      const confirmation = { result: 200, response: { data: { valid: true, transaction: tx, reference_block: 100 } } };
      const passes = cut?.startsWith('second') ? [...withheld, ['p3', 'signed'], ['p3', 'dispatch-started']] : sending;
      if (cut === 'second dispatch withheld') passes.push(['p3', 'dispatch-withheld']);
      await w.recordPasses(tx, passes.map(([pass, state]) => [pass, state, state === 'confirm-acknowledged' ? confirmation : undefined]));
      const before = signs;
      if (cut?.startsWith('closing')) {
        readReferenceChain(w, chain);
        assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
        assert.equal(coordinates(w, p).reportedTxHash, hash);
        const marked = { ...row, networkBinding: await w.native.source.observeBinding(), storageWriteReferenceBlock: 100,
          closing: { block: null, stage: laneStage } };
        if (cut === 'closing block') await w.durable.put(lane, marked);
        const closing = cut === 'closing mark' ? marked.closing
          : { block: { number: 111, hash: chain.blockHash(111) }, stage: laneStage, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true } };
        await w.durable.put(intent, { ...marked, closing });
      }
      await w.restart();
      readReferenceChain(w, chain);
      chain.later(11);
      assert.equal((await w.recheck(p)).verification.outcome, 'awaiting_inclusion');
      assert.equal(coordinates(w, p).reportedTxHash, hash);
      assert.equal(coordinates(w, p).amountOs, w.price.amountOs);
      assert.equal(w.coordinates.unresolvedForSender(wallet.address, '', ['broadcast_reported']).length, 1);
      assert.equal((await w.durable.get(lane)).closing.block.number, 111);
      await w.restart();
      chain.later(16);
      if (included) {
        chain.record(tx, 'confirmed', 108);
        chain.number = w.chainNonce = p.expectedNonce;
        const { operation, verification } = await w.recheck(p);
        assert.deepEqual([operation.status, verification.outcome, verification.txHash], ['settled_verified', 'verified', hash]);
      } else {
        assert.equal((await w.recheck(p)).verification.outcome, 'never_executed');
        assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true);
      }
      assert.equal((await w.durable.get(intent)).stage, included ? 'observed' : 'failed');
      assert.deepEqual(await w.durable.get(intent), await w.durable.get(lane));
      assert.deepEqual([signs - before, w.sends()], [0, 0]);
      if (!included) assert.notEqual((await w.issue('TEST-next', { createNonce: 2 })).operationId, p.operationId);
    });
  }
}
