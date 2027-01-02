// The end of a payment is proven completely once, with two fork facts of the node, and then stays proven. The purchase service, protocol,
// stores, wallet journal and native transport are the real ones. The node is a stand-in of the clean rc.35 build. No network, chain or funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { endedAtNumber } from '../src/wallet/failed-payment.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

const active = { activated: true, activationHeight: 0 }, off = { activated: false, activationHeight: null };
const FACTS = { l2psSettlement: 0, referenceBlockRoom10: true };
const clean = () => ({ version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false });
const network = (used = true) => ({ chainId: 1, nodeVersion: clean(), forks: { l2psSettlement: active, l2psGate: active, referenceBlockRoom10: active,
  nonceEnforcement: active, nonceIntegrity: used ? active : off, osDenomination: { activated: true }, signatureDomain: off } });
const json = (response, result = 200, extra = null) => Response.json({ result, response, require_reply: false, extra });
const MISSING = {
  missing: info => { delete info.forks.l2psSettlement; },
  'not active': info => { info.forks.l2psSettlement = { ...off }; },
  'active only from the signed height on': (info, signed) => { info.forks.l2psSettlement = { activated: true, activationHeight: signed }; },
};
let connections = 0;

// What both worlds share: the rows of the payment, its readback and the calls that name it or read a block.
function around(w, p, hash, asked) {
  const { from } = w.coordinates.get(p.operationId), lane = nativeWalletLaneKey(w.native.source.pins, from), intent = 'devnet/native-transfer/' + hash;
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent)]);
  return { w, p, hash, lane, intent, asked, rows, from,
    text: async () => JSON.stringify(await rows()),
    read: (more = {}) => w.native.source.binding({ phase: 'readback', address: from, hash, ...more }),
    cancel: () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId }),
    about: () => asked.filter(({ message, data }) => data?.hash === hash || (message === 'getBlockByNumber' && data.blockNumber > 0)),
    async strip(build) {
      for (const key of [lane, intent]) {
        const row = structuredClone(await w.durable.get(key));
        if (row?.hash !== hash) continue;
        delete row.closing.forks;
        if (build) row.closing.build = build;
        await w.durable.put(key, row);
      }
    } };
}

// A payment that the node lists as failed in block 7.
async function failed(t, { used = true } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true }), p = await w.handOff('TEST-failed', { createNonce: 1 });
  const signed = w.signedTransfer(p, { reference_block: 5 }), asked = [];
  w.info = network(used);
  await w.sendRecorded(p, signed);
  w.node.set(p, { ...signed, mode: 'failed' });
  w.readNode = (message, data) => {
    asked.push({ message, data });
    if (w.forget && data?.hash === signed.hash) return message === 'getTransactionStatus' ? json({ state: 'unknown', checkedThroughBlock: 40 }, 404, { reason: 'not_found' })
      : json(null, 404, { reason: 'not_found', checkedThroughBlock: 40 });
    if (message === 'getNetworkInfo') return json(w.info);
    if (message === 'getLastBlockNumber') return json(40);
    if (message === 'getAddressNonce') return json(w.chainNonce);
  };
  assert.equal((await w.reportPortal(p, signed.hash)).verification.outcome, 'execution_failed');
  const world = around(w, p, signed.hash, asked);
  // The wallet saves the end by itself. The purchase still has to learn of it.
  return { ...world, signedAt: 5, save: () => world.read({ failedNonceFence: 1 }) };
}

// A payment that the node took and never ran: every block of its window is read before its end is saved.
async function neverRan(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  w.native.context.connectionId = 'TEST-saved-end-' + ++connections;
  const p = await w.issue('TEST-never-ran', { createNonce: 1, deadline: NOW + 1_800_000 });
  const chain = createReferenceBlockNode({ address: w.wallet.address, signHex: w.wallet.signHex, notFoundMode: '404', reviewed: true }), asked = [];
  chain.number = 1;
  w.info = network();
  const request = await signPayment(w, p, { change: { reference_block: 100 } });
  const relay = openPaymentRelay(w.durable, { nonce: () => 1, broadcastReply: () => json(null) });
  try { await sendPayment(relay, request); } finally { await relay.transport.close(); }
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    asked.push({ message, data });
    if (w.says && data?.hash === request.hash) {
      const answer = w.says(message);
      if (answer !== undefined) return answer;
    }
    if (message === 'getNetworkInfo') return json(w.info);
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) {
      answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      if (w.says && !w.unlisted && data.blockNumber === 105) answer.response.content.ordered_transactions = [request.hash];
    }
    return Response.json(answer);
  };
  const world = around(w, p, request.hash, asked);
  return { ...world, chain, request, signedAt: 100, save: async () => {
    chain.later(11);
    await w.recheck(p);
    chain.later(16);
    return w.recheck(p);
  } };
}

const WORLDS = { 'a failed payment': failed, 'a payment that never ran': neverRan };
const ended = ([lane, intent]) => [lane, intent].every(row => row.stage === 'failed' && row.failure.blockNumber === row.closing.block.number);

for (const [name, open] of Object.entries(WORLDS)) {
  for (const [label, change] of Object.entries(MISSING)) {
    test(`case a: no end of ${name} is saved while l2psGate is active and l2psSettlement is ${label}`, async t => {
      const world = await open(t), { w, p } = world;
      change(w.info, world.signedAt);
      await world.save().catch(() => {});
      const rows = await world.rows();
      assert.ok(rows.every(row => row.stage !== 'failed' && !row.closing?.forks && !row.closing?.block), JSON.stringify(rows.map(row => [row.stage, row.closing])));
      assert.notEqual((await world.cancel().catch(() => ({ cancelled: false }))).cancelled, true);
      assert.notEqual(w.operation(p).status, 'cancelled');
      await assert.rejects(w.handOff('TEST-next', { createNonce: w.chainNonce }), { code: 'unresolved_payment' });
      assert.equal(w.sends(), 0);
    });
  }

  test(`case b and c: the saved end of ${name} names both facts, and the next purchase asks nothing about it, also on an unknown version`, async t => {
    const world = await open(t), { w } = world;
    await world.save();
    assert.equal((await world.cancel()).cancelled, true);
    const rows = await world.rows(), text = await world.text();
    assert.ok(ended(rows));
    for (const row of rows) assert.deepEqual(row.closing.forks, FACTS);
    world.asked.length = 0;
    w.price = { amount: '3.5', amountOs: '3500000000' }; // the cancelled terms themselves can never be paid again
    const next = await w.issue('TEST-next', { createNonce: w.chainNonce + (name === 'a failed payment' ? 1 : 0) });
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.deepEqual(world.about(), []);
    const { source } = w.native, { signedTransaction: signed, nonce } = rows[1];
    for (const nodeVersion of [clean(), { version: '1.0.0-rc.99', commit: 'f'.repeat(40), dirty: false }, { version: 'TEST-unknown' }]) {
      w.info.nodeVersion = nodeVersion;
      world.asked.length = 0;
      assert.equal(await endedAtNumber({ journal: w.durable, pins: source.pins, readRpc: source.readRpc, checkRoute: source.checkRoute }, nonce, signed), true, nodeVersion.version);
      assert.deepEqual(world.asked, []);
      const answer = await world.read();
      assert.deepEqual([answer.disposition, answer.resolved], ['failed', true], nodeVersion.version);
      assert.equal(await world.text(), text);
    }
  });

  test(`case d: an end of ${name} that was saved without the facts is held and frees nothing`, async t => {
    const world = await open(t), { w, p } = world;
    await world.save();
    await world.strip();
    const text = await world.text(), [, { signedTransaction: signed, nonce }] = await world.rows();
    const { source } = w.native;
    assert.equal(await endedAtNumber({ journal: w.durable, pins: source.pins, readRpc: source.readRpc, checkRoute: source.checkRoute }, nonce, signed), false);
    for (const again of [false, true]) {
      if (again) await w.restart();
      assert.notEqual((await world.read()).resolved, true);
      assert.equal(await world.text(), text);
      await assert.rejects(w.handOff('TEST-next', { createNonce: w.chainNonce }), { code: 'unresolved_payment' });
    }
    assert.notEqual(w.operation(p).status, 'cancelled');
    assert.equal(w.sends(), 0);
  });
}

for (const used of [true, false]) {
  test(`case e: a payment saved as failed in a block (number used: ${used}) is held when the node does not know it any more`, async t => {
    const world = await failed(t, { used }), { w, p } = world;
    assert.equal((await world.save()).resolved, true);
    const text = await world.text();
    assert.equal(JSON.parse(text)[1].failure.usedByFailure, used);
    w.forget = true;
    for (const again of [false, true]) {
      if (again) await w.restart();
      const answer = await world.read();
      assert.deepEqual([answer.disposition, answer.resolved, answer.noResend], ['pending', undefined, true]);
      assert.notEqual((await world.cancel().catch(() => ({ cancelled: false }))).cancelled, true);
      assert.equal(await world.text(), text);
      assert.equal(w.operation(p).status, 'payment_uncertain');
      await assert.rejects(w.handOff('TEST-next', { createNonce: w.chainNonce }), { code: 'unresolved_payment' });
    }
    assert.equal(w.sends(), 0);
    // The same block names it again: the saved end counts as before.
    w.forget = false;
    assert.equal((await world.read()).resolved, true);
    assert.equal(await world.text(), text);
  });
}

const body = (request, status) => ({ ...structuredClone(request.tx ?? request), status, blockNumber: 105 });
for (const [label, says] of Object.entries({
  'dropped with a confirmed body': request => message => json(message === 'getTransactionStatus' ? { state: 'dropped' } : body(request, 'confirmed')),
  'dropped with a block': () => message => (message === 'getTransactionStatus' ? json({ state: 'dropped', blockNumber: 105 }) : undefined),
  pending: () => message => (message === 'getTransactionStatus' ? json({ state: 'pending' }) : undefined),
  'failed without a block': () => message => (message === 'getTransactionStatus' ? json({ state: 'failed' }) : undefined),
  'failed in a block': request => message => (message === 'getTransactionStatus'
    ? json({ state: 'failed', blockNumber: 105, checkedThroughBlock: 127, resultCommittedInBlock: 106 }) : json(body(request, 'failed'))),
  'included in a block with a failed body': request => message => (message === 'getTransactionStatus'
    ? json({ state: 'included', blockNumber: 105, checkedThroughBlock: 127, resultCommittedInBlock: 106 }) : json(body(request, 'failed'))),
})) test(`case f: a saved end of a payment that never ran is held while the node says ${label}`, async t => {
  const world = await neverRan(t), { w } = world;
  await world.save();
  const text = await world.text();
  assert.ok(ended(JSON.parse(text)));
  w.says = says(world.request);
  const signer = t.mock.method(w.wallet, 'signHex');
  for (const again of [false, true]) {
    if (again) await w.restart();
    const answer = await world.read();
    assert.deepEqual([answer.disposition, answer.resolved], ['pending', undefined]);
    assert.equal(await world.text(), text);
    assert.equal(signer.mock.callCount(), 0);
    await staysHeld(world, text);
    signer.mock.resetCalls();
  }
  assert.equal(w.sends(), 0);
  w.says = undefined;
  assert.equal((await world.read()).resolved, true);
  assert.equal(await world.text(), text);
});

test('case f: a saved end of a payment that never ran stays while the node says dropped and its hash lookup fails', async t => {
  const world = await neverRan(t), { w } = world;
  await world.save();
  const text = await world.text();
  let lookups = 0;
  w.unlisted = true;
  w.says = message => (message === 'getTransactionStatus' ? json({ state: 'dropped' }) : (lookups++, json(null, 500)));
  const answer = await world.read();
  assert.deepEqual([answer.disposition, answer.resolved, answer.noResend, lookups], ['failed', true, true, 1]);
  assert.equal(await world.text(), text);
  assert.equal(w.sends(), 0);
});

// A drop agrees with the saved end only in one of the two forms that the node really sends, in the exact envelope.
const whole = { result: 200, response: { state: 'dropped' }, require_reply: false, extra: null };
for (const [label, answer, counts] of [
  ['only the state', () => whole, true],
  ['the full rc.35 drop', head => ({ ...whole, response: nodeDrop(head) }), true],
  ['a confirmed status and a block hash', () => ({ ...whole, response: { state: 'dropped', status: 'confirmed', blockHash: 'ab'.repeat(32) } }), false],
  ['a confirmed status', () => ({ ...whole, response: { state: 'dropped', status: 'confirmed' } }), false],
  ['the block of its result', () => ({ ...whole, response: { state: 'dropped', resultCommittedInBlock: 106 } }), false],
  ['a block number', () => ({ ...whole, response: { state: 'dropped', blockNumber: 105 } }), false],
  ['an envelope that asks for a reply', () => ({ ...whole, require_reply: true }), false],
  ['an envelope with an error', () => ({ ...whole, extra: { error: 'TEST-error' } }), false],
  ['an envelope of result and response only', () => ({ result: whole.result, response: whole.response }), false],
]) test(`case i: a saved end of a payment that never ran ${counts ? 'counts' : 'is held'} while the node says dropped with ${label}`, async t => {
  const world = await neverRan(t), { w, p } = world;
  await world.save();
  const text = await world.text();
  assert.ok(ended(JSON.parse(text)));
  const signer = t.mock.method(w.wallet, 'signHex');
  let answered = 0;
  w.unlisted = true;
  w.says = message => {
    if (message !== 'getTransactionStatus') return;
    answered++;
    return Response.json(answer(world.chain.head));
  };
  for (const again of [false, true]) {
    if (again) await w.restart();
    const before = answered, read = await world.read();
    assert.equal(answered, before + 1);
    assert.deepEqual([read.disposition, read.resolved, read.noResend], counts ? ['failed', true, true] : ['pending', undefined, true]);
    assert.equal(await world.text(), text);
    assert.equal(signer.mock.callCount(), 0);
    if (!counts) await staysHeld(world, text);
    signer.mock.resetCalls();
  }
  assert.equal(w.sends(), 0);
  if (!counts) return;
  assert.equal((await world.cancel()).cancelled, true);
  w.price = { amount: '3.5', amountOs: '3500000000' };
  assert.equal(w.operation(await w.issue('TEST-next', { createNonce: w.chainNonce })).status, 'payment_handoff');
  assert.equal(w.operation(p).status, 'cancelled');
  assert.equal(w.sends(), 0);
});

// An end of a payment that never ran, as rc.33 saved it in block 111: without the fork facts. The node is the clean rc.35 build now.
async function endedOnRc33(t) {
  const world = await neverRan(t);
  await world.save();
  await world.strip('1.0.0-rc.33');
  for (const row of await world.rows()) {
    assert.deepEqual([row.stage, row.failure.blockNumber, row.closing.block.number, row.closing.build, row.closing.forks], ['failed', 111, 111, '1.0.0-rc.33', undefined]);
  }
  return world;
}

async function staysHeld({ w, p, read, cancel, text }, saved) {
  const answer = await read();
  assert.deepEqual([answer.disposition, answer.resolved, answer.noResend], ['pending', undefined, true]);
  assert.equal(await text(), saved);
  assert.notEqual((await cancel().catch(() => ({ cancelled: false }))).cancelled, true);
  assert.notEqual(w.operation(p).status, 'cancelled');
  await assert.rejects(w.handOff('TEST-next', { createNonce: w.chainNonce }), { code: 'unresolved_payment' });
  assert.equal(await text(), saved);
  assert.equal(w.sends(), 0);
}

test('case g: an end that rc.33 saved without the facts is held while the head of rc.35 is its own closing block', async t => {
  const world = await endedOnRc33(t), text = await world.text();
  world.chain.head = 111;
  await staysHeld(world, text);
  await world.w.restart();
  await staysHeld(world, text);
});

test('case h: an end that rc.33 saved without the facts ends again only after every block of its new window was read', async t => {
  const world = await endedOnRc33(t), { w, chain, asked } = world, build = '1.0.0-rc.35@' + clean().commit;
  chain.later(3);
  // The first read only marks the later block.
  assert.notEqual((await world.read()).resolved, true);
  for (const row of await world.rows()) {
    assert.deepEqual([row.stage, row.failure.blockNumber, row.closing.block.number, row.closing.build, row.closing.forks], ['failed', 111, 130, build, FACTS]);
  }
  const text = await world.text();
  await staysHeld(world, text);
  await w.restart();
  chain.later(15);
  await staysHeld(world, text);
  asked.length = 0;
  chain.later(1);
  assert.equal((await world.read()).resolved, true);
  const blocks = new Set(asked.filter(({ message }) => message === 'getBlockByNumber').map(({ data }) => data.blockNumber));
  t.diagnostic('blocks read before the end: ' + [...blocks].sort((a, b) => a - b).join(' '));
  for (let height = 100; height <= 146; height++) assert.ok(blocks.has(height), `missing block ${height}`);
  const rows = await world.rows();
  assert.ok(ended(rows));
  for (const row of rows) assert.deepEqual([row.closing.block.number, row.closing.build, row.closing.forks], [130, build, FACTS]);
  assert.equal((await world.cancel()).cancelled, true);
  assert.equal(w.sends(), 0);
});
