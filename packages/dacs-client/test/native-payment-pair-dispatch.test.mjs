// The scripted relay uses the real transport and effect boundary. These tests
// observe the calls into a wallet view without opening a file or contacting a node.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOW, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '../src/wallet/storage-write-fate.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { readIssuedRows } from '../src/devnet-demo/payment-attribution.mjs';
import { completePaymentPasses } from '../src/wallet/native-dispatch-history.mjs';
import { withheldPayments } from '../src/devnet-demo/payment-dispatch-proof.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { sender } from './helpers/signed-transfer.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

async function attempt(t, fault, cut) {
  const from = sender.address, target = '0x' + '7'.repeat(64), amountOs = '1000000000';
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 1, timestamp: NOW, encoding: 'os-string' });
  const coordinates = new Map([['TEST-payment', { from, target, amountOs, expectedNonce: 1, payload }]]);
  const interrupted = fault === 'after-refusal' || fault === 'pair-cut';
  let signs = 0;
  const wallet = { ...sender, signHex(message) { signs++; return sender.signHex(message); } };
  let request = await signPayment({ coordinates, wallet }, { operationId: 'TEST-payment' },
    interrupted || cut ? { change: { reference_block: 100 } } : undefined);
  const records = new Map(), locks = new Set(), calls = [];
  let stopped = false;
  const put = (key, row) => records.set(key, structuredClone(row));
  const history = () => [...records.values()].filter(r => r.state).map(r => r.state);
  const view = {
    get: key => structuredClone(records.get(key)), entries: () => structuredClone([...records]),
    async withWalletLock(key, work) {
      assert.equal(locks.has(key), false);
      locks.add(key);
      try { return await work(); } finally { locks.delete(key); }
    },
    withOwnedOrAcquiredLane: (key, work) => locks.has(key) ? work() : view.withWalletLock(key, work),
    appendUnderLock(_lane, key, row) {
      if (fault === 'history' && row.state === 'dispatch-withheld') throw new Error('TEST-history-cut');
      assert.equal(records.has(key), false);
      put(key, row);
      if (fault === 'after-refusal' && row.state === 'dispatch-withheld') throw new Error('TEST-stop-after-append');
    },
    put(key, row) {
      if (interrupted && key.startsWith('devnet/native-')) assert.fail('interrupted payment needs a paired write');
      // Model START's implicit two-row start and separate subsequent saves.
      if (row.stage === 'broadcast-started') {
        put([...locks].find(k => k.startsWith('devnet/native-wallet/')), row);
      }
      if (fault === 'answer' && key.startsWith('devnet/native-wallet/') && row.stage === 'broadcast-accepted') throw new Error('TEST-cut');
      put(key, row);
    },
    putPaymentPair(lane, key, row, expected) {
      assert.ok(locks.has(lane));
      assert.equal(key, 'devnet/native-transfer/' + request.hash);
      const started = { ...row, stage: 'broadcast-started' };
      const prior = expected ?? JSON.stringify({ lane: started, intent: started });
      assert.equal(prior, JSON.stringify({ lane: records.get(lane), intent: records.get(key) }));
      calls.push([row.stage, history().at(-1)]);
      if (fault === 'pair-cut' && row.failure?.withheld) throw new Error('TEST-withheld-pair-cut');
      if (fault === 'answer' && row.stage === 'broadcast-accepted') throw new Error('TEST-cut');
      put(lane, row);
      put(key, row);
    },
  };
  if (fault === 'unsupported') delete view.putPaymentPair;
  const relay = openPaymentRelay(view, {
    stopped: () => stopped,
    onWrite(key, row) {
      if (key.startsWith('devnet/native-transfer/') && row.stage === 'broadcast-started') stopped = interrupted || fault === 'history' || fault === 'stop';
    },
    broadcastReply: fault === 'unaccepted' ? () => Response.json({ result: 200, response: null, require_reply: false, extra: null }) : undefined,
  });
  t.after(() => relay.transport.close());
  if (cut?.repeat) {
    await assert.rejects(sendPayment(relay, request), { code: 'writes_stopped' });
    assert.equal(history().at(-1), 'dispatch-withheld');
    stopped = false;
  }
  const error = await sendPayment(relay, request).then(() => null, cause => cause);
  // Restore the prefix that would have survived the old separate writes.
  if (cut) {
    assert.equal(error?.code, fault === 'stop' ? 'writes_stopped' : undefined);
    const [key, end] = [...records].findLast(([, row]) => row.state === (fault === 'stop' ? 'dispatch-withheld' : 'dispatch-acknowledged'));
    if (!cut.durable) records.delete(key);
    if (cut.unknown) put(key.replace(end.state, 'dispatch-unknown'), { ...end, state: 'dispatch-unknown' });
    if (cut.uncertainFirst) {
      const [first] = [...records].find(([, row]) => row.state === 'dispatch-withheld');
      records.delete(first);
    }
    if (cut.split) {
      const [lane, row] = [...records].find(([key]) => key.startsWith('devnet/native-wallet/'));
      const started = { ...row, stage: 'broadcast-started' };
      delete started.failure;
      put(lane, started);
    }
  }
  const rows = [...records].filter(([key]) => key.startsWith('devnet/native-')).map(([, row]) => row);
  return { ...relay, hash: request.hash, rows, calls, error, last: history().at(-1), view, request, coordinates, signs: () => signs,
    async nextPayment(head) {
      const next = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 1, timestamp: NOW + 1, encoding: 'os-string' });
      coordinates.set('TEST-next', { from, target, amountOs, expectedNonce: 1, payload: next });
      request = await signPayment({ coordinates, wallet }, { operationId: 'TEST-next' }, { change: { reference_block: head } });
      return request;
    } };
}

test('a view without a pair writer receives no signed confirmation or broadcast', async t => {
  const w = await attempt(t, 'unsupported');
  assert.equal(w.error?.code, 'journal_error');
  assert.deepEqual(w.view.entries(), [], 'the signature lease did not save a transfer claim');
  assert.deepEqual(w.confirms, []);
  assert.deepEqual(w.broadcasts, []);
  assert.deepEqual(w.rows, []);
});

for (const [reply, stage] of [['accepted', 'broadcast-accepted'], ['unaccepted', 'broadcast-answered']]) {
  test('the relay commits two matching copies before acknowledging ' + stage, async t => {
    const w = await attempt(t, reply);
    assert.equal(w.error, null);
    assert.deepEqual(w.confirms, [w.hash]);
    assert.deepEqual(w.broadcasts, [w.hash]);
    assert.deepEqual(w.calls, [['broadcast-started', 'dispatch-started'], [stage, 'dispatch-started']]);
    assert.deepEqual(w.rows.map(row => row.stage), [stage, stage]);
    assert.deepEqual(w.rows[0], w.rows[1]);
    assert.equal(w.last, 'dispatch-acknowledged');
  });
}

test('both retained copies stay started when saving the answer fails after one request', async t => {
  const w = await attempt(t, 'answer');
  assert.equal(w.error?.message, 'TEST-cut');
  assert.deepEqual(w.broadcasts, [w.hash]);
  assert.equal(w.last, 'dispatch-unknown');
  assert.deepEqual(w.rows.map(row => row.stage), ['broadcast-started', 'broadcast-started']);
  assert.deepEqual(w.rows[0], w.rows[1]);
});

for (const fault of ['history', 'stop']) {
  test('a stop finishes exactly the pair backed by a durable refusal (' + fault + ')', async t => {
    const w = await attempt(t, fault);
    assert.equal(w.error?.code, 'writes_stopped');
    assert.deepEqual(w.broadcasts, []);
    const expected = [['broadcast-started', 'dispatch-started']];
    if (fault === 'stop') expected.push(['failed', 'dispatch-withheld']);
    assert.deepEqual(w.calls, expected);
    assert.deepEqual(w.rows.map(row => row.stage), Array(2).fill(expected.at(-1)[0]));
    assert.deepEqual(w.rows[0], w.rows[1]);
    assert.equal(w.last, expected.at(-1)[1]);
  });
}

for (const fault of ['after-refusal', 'pair-cut']) {
  test('an interrupted refusal needs the full payment window before a new purchase (' + fault + ')', async t => {
    const first = await attempt(t, fault);
    const { hash, view, calls } = first, address = sender.address;
    assert.equal(first.error?.code, 'writes_stopped');
    assert.equal(first.last, 'dispatch-withheld');
    assert.deepEqual(first.confirms, [hash]);
    assert.deepEqual(first.broadcasts, []);
    assert.deepEqual(calls.map(([stage]) => stage), fault === 'pair-cut' ? ['broadcast-started', 'failed'] : ['broadcast-started']);
    await first.transport.close();

    const lane = view.entries().find(([key]) => key.startsWith('devnet/native-wallet/'))[0];
    const intent = 'devnet/native-transfer/' + hash;
    const pair = () => {
      const row = view.get(intent);
      assert.deepEqual(view.get(lane), row);
      return row;
    };
    const start = pair();
    assert.equal(start.stage, 'broadcast-started');
    const chain = createReferenceBlockNode({ reviewed: true, address, notFoundMode: '404' });
    const queried = new Set(), blocks = new Set();
    let known = false;
    async function readNode(message, data) {
      if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
      if (message === 'getNetworkInfo' && !known) return;
      if (message === 'getTransactionStatus' || message === 'getTxByHash') queried.add(data.hash);
      if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
      const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
      if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      return Response.json(answer);
    }
    const relay = openPaymentRelay(view, { readNode });
    t.after(() => relay.transport.close());
    const read = () => relay.transport.binding({ phase: 'readback', address, hash });
    const pending = async () => {
      assert.equal((await read()).disposition, 'pending');
      assert.equal(pair().stage, 'broadcast-started');
      const { binding } = await relay.transport.binding({ phase: 'bind', address });
      await assert.rejects(relay.transport.binding({ phase: 'signature', address, binding }), { code: 'outcome_unknown' });
    };
    const writes = calls.length;
    chain.later(EXECUTION_WINDOW_BLOCKS - 1);
    known = true;
    const { get, put, entries, withWalletLock } = view;
    const old = openPaymentRelay({ get, put, entries, withWalletLock }, { readNode });
    t.after(() => old.transport.close());
    const recover = () => old.transport.binding({ phase: 'readback', address, hash });
    assert.equal((await recover()).disposition, 'pending');
    await pending();
    assert.deepEqual(pair(), start);
    chain.later(1);
    known = false;
    await pending();
    assert.deepEqual(pair(), start);
    known = true;
    await assert.rejects(recover(), { code: 'journal_error' });
    await assert.rejects(old.transport.nativeNonceConsumer(address, start.signedTransaction), { code: 'journal_error' });
    assert.deepEqual(pair(), start);
    assert.deepEqual([old.confirms, old.broadcasts], [[], []]);
    await pending();
    assert.equal(pair().closing?.block?.number, chain.head);
    chain.later(EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS - 1);
    await pending();
    chain.later(1);
    chain.notFoundMode = '400';
    await pending();
    chain.notFoundMode = '404';
    blocks.clear();
    assert.deepEqual(await read(), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
    assert.deepEqual([...queried], [hash]);
    for (let height = 100; height <= chain.head; height++) assert.ok(blocks.has(height), 'missing block ' + height);
    assert.deepEqual(calls.slice(writes), ['broadcast-started', 'broadcast-started', 'failed'].map(stage => [stage, 'dispatch-withheld']));
    const end = pair();
    assert.deepEqual(end.failure, { blockNumber: 100 + EXECUTION_WINDOW_BLOCKS, nonceFence: 0 });
    const proofs = await withheldPayments({ rows: view.entries(), intents: [[intent, end]], laneRow: end }, start.networkBinding, address);
    assert.ok(proofs.has(hash));
    assert.deepEqual([relay.confirms, relay.broadcasts], [[], []]);

    const next = await first.nextPayment(chain.head);
    assert.notEqual(next.hash, hash);
    assert.equal((await sendPayment(relay, next)).result, 200);
    assert.deepEqual([relay.confirms, relay.broadcasts], [[next.hash], [next.hash]]);
    assert.equal(view.get(lane).hash, next.hash);
    assert.equal(view.get(lane).stage, 'broadcast-accepted');
    assert.deepEqual(view.get(intent), end);
  });
}

for (const [stage, end] of [['broadcast-started', 'dispatch-withheld'], ['broadcast-started', 'dispatch-acknowledged'], ['broadcast-started', 'dispatch-unknown'],
  ['broadcast-started', null], ['broadcast-answered', 'dispatch-acknowledged']]) {
  test(`a closed payment at ${stage} with ${end ?? 'an open start'} is proven only by a block that covers its references`, async () => {
    const address = sender.address, pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'TEST-pin' };
    const terms = { from: address, target: '0x' + '7'.repeat(64), amountOs: '1000000000', expectedNonce: 1 };
    const payload = buildNativeTransferPayload({ from: address, to: terms.target, amountOs: terms.amountOs, nonce: 1, timestamp: NOW, encoding: 'os-string' });
    const { hash, tx } = await signPayment({ coordinates: new Map([['TEST-payment', { ...terms, payload }]]), wallet: sender },
      { operationId: 'TEST-payment' }, { change: { reference_block: 5 } });
    const lane = nativeWalletLaneKey(pins, address), intent = 'devnet/native-transfer/' + hash, text = JSON.stringify(tx);
    for (const [references, last] of [[[5], 16], [[10, 5], 21], [[null, 5], null]]) {
      const records = new Map();
      const history = createEffectHistory({ journal: { entries: () => [...records], withOwnedOrAcquiredLane: (_lane, work) => work(),
        appendUnderLock: (_lane, key, record) => { records.set(key, record); } } });
      const append = (passId, state, more = {}) => history.append({ lane, artifactHash: sha256Hex(text), passId, state,
        operationId: 'TEST-payment', pinVersion: pins.pinVersion, ...more });
      const signed = passId => append(passId, 'signed', { bytes: Buffer.from(text).toString('base64') });
      for (const [index, reference] of references.entries()) {
        const id = 'p' + (index + 1), data = { valid: true, transaction: tx, ...(reference === null ? {} : { reference_block: reference }) };
        await signed(id);
        await append(id, 'confirm-started');
        await append(id, 'confirm-acknowledged', { confirmation: { result: 200, response: { data } } });
      }
      const dispatch = 'p' + (references.length + 1);
      await signed(dispatch);
      await append(dispatch, 'dispatch-started');
      if (end) await append(dispatch, end);
      const proven = async number => {
        const row = { hash, nonce: 1, signedTransaction: tx, networkBinding: pins, stage: 'failed',
          closing: { stage, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true },
            block: { number, hash: 'e'.repeat(64) } }, failure: { blockNumber: number, nonceFence: 0 } };
        return (await withheldPayments({ rows: [...records], intents: [[intent, row]], laneRow: row }, pins, address)).has(hash);
      };
      for (const number of last === null ? [100] : [4, last - 1]) assert.equal(await proven(number), false, `${references} closed at ${number}`);
      if (last !== null) assert.equal(await proven(last), end !== 'dispatch-withheld', `${references} closed at ${last}`);
    }
  });
}

for (const [defect, damage] of [
  ['no binding', row => { delete row.networkBinding; }],
  ['another chain', row => { row.networkBinding.chainIdentity = 'e'.repeat(64); }],
  ['a different nonce', row => { row.nonce++; }],
]) {
  test('a reopen refuses two identical starts with ' + defect + ' before authentication or transmission', async t => {
    const { hash, view, transport, calls } = await attempt(t, 'pair-cut');
    await transport.close();
    const [, { operationId, lane }] = view.entries().find(([, row]) => row.state === 'dispatch-withheld');
    const key = 'devnet/native-transfer/' + hash;
    const original = view.get(key);
    const broken = structuredClone(original);
    damage(broken);
    const replace = (before, after) => view.withWalletLock(lane, () =>
      view.putPaymentPair(lane, key, after, JSON.stringify({ lane: before, intent: before })));
    await replace(original, broken);
    const writes = calls.length;
    const grants = createReopenGrants();
    const relay = openPaymentRelay(view, { reopenGrants: { consume: grants.consume } });
    t.after(() => relay.transport.close());
    let authenticated = 0;
    const scope = { operationId, lane, hash };
    const reopen = () => relay.transport.reopenWithheldBroadcast({ capability: grants.register(scope),
      signRpc: message => { authenticated++; return sender.signHex(message); } });
    const error = await reopen().then(() => null, cause => cause);
    assert.deepEqual([authenticated, relay.confirms, relay.broadcasts], [0, [], []]);
    assert.equal(error?.code, 'outcome_unknown');
    assert.equal((await relay.transport.reopenEligibility(scope)).status, 'unavailable');
    assert.equal(calls.length, writes);
    assert.deepEqual([view.get(lane), view.get(key)], [broken, broken]);

    await replace(broken, original);
    assert.equal((await reopen()).result, 200);
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.deepEqual([relay.confirms, relay.broadcasts], [[], [hash]]);
    assert.equal(view.get(key).stage, 'broadcast-accepted');
    assert.deepEqual(view.get(lane), view.get(key));
  });
}

// Confirmed blocks can be reused on one connection. Each scripted chain is independent.
let connection = 0;
const cuts = [
  { fault: 'accepted', split: true }, { fault: 'unaccepted', split: true, unknown: true },
  { fault: 'accepted', unknown: true }, { fault: 'unaccepted' },
  { fault: 'stop', split: true },
  { fault: 'stop', split: true, repeat: true }, { fault: 'stop', split: true, repeat: true, durable: true },
];
for (const cut of cuts) for (const outcome of ['full window', 'missing block', 'unknown build', 'different binding', 'late inclusion']) {
  const name = [cut.split ? 'split' : 'pair', cut.repeat ? 'second refusal' : cut.fault, cut.durable ? 'withheld' : cut.unknown ? 'unknown' : 'open'].join(' ');
  test('restart before acknowledgement, ' + outcome + ', ' + name, async t => {
    const first = await attempt(t, cut.fault, cut);
    const { hash, view, request, coordinates } = first, { address } = request;
    const signs = first.signs();
    await first.transport.close();
    assert.equal(first.last, cut.durable ? 'dispatch-withheld' : cut.unknown ? 'dispatch-unknown' : 'dispatch-started');
    if (cut.repeat) assert.deepEqual(first.confirms, [hash]);
    const lane = view.entries().find(([key]) => key.startsWith('devnet/native-wallet/'))[0];
    const intent = 'devnet/native-transfer/' + hash;
    const saved = view.get(intent), pins = saved.networkBinding;
    assert.equal(saved.stage, { stop: 'failed', accepted: 'broadcast-accepted', unaccepted: 'broadcast-answered' }[cut.fault]);
    assert.equal(view.get(lane).stage, cut.split ? 'broadcast-started' : saved.stage);
    const records = await createEffectHistory({ journal: view }).readLane({ lane });
    if (cut.repeat) assert.deepEqual(records.filter(r => r.state.startsWith('dispatch-')).map(r => r.state),
      ['dispatch-started', 'dispatch-withheld', 'dispatch-started', ...(cut.durable ? ['dispatch-withheld'] : [])]);
    if (cut.fault !== 'stop') assert.equal(completePaymentPasses(records, () => true, saved.stage), false);

    if (outcome === 'different binding') {
      const row = view.get(lane);
      row.networkBinding.connectionId = 'TEST-other';
      await view.withWalletLock(lane, () => view.put(lane, row));
    }
    const chain = createReferenceBlockNode({ reviewed: true, address, notFoundMode: '404' });
    const blocks = new Set(), queried = new Set();
    const relay = openPaymentRelay(view, { connectionId: `TEST-restart-${++connection}`, async readNode(message, data) {
      if (message === 'getBlockByNumber' && !data.blockNumber) return;
      if (message === 'getNetworkInfo' && outcome === 'unknown build') return;
      if (message === 'getTransactionStatus' || message === 'getTxByHash') queried.add(data.hash);
      if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
      const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
      if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      if (outcome === 'missing block' && message === 'getBlockByNumber' && data.blockNumber === 105) answer.response = null;
      return Response.json(answer);
    } });
    t.after(() => relay.transport.close());
    const source = { pins, journal: view, binding: relay.transport.binding };
    const read = () => source.binding({ phase: 'readback', address, hash });
    const unchanged = () => {
      assert.deepEqual([first.signs() - signs, relay.confirms, relay.broadcasts], [0, [], []]);
      assert.deepEqual(first.broadcasts, cut.fault === 'stop' ? [] : [hash]);
    };
    const held = async () => {
      assert.equal((await read()).disposition, 'pending');
      assert.equal(view.get(lane).hash, hash);
      assert.notEqual(view.get(lane).stage, 'failed');
      const { binding } = await source.binding({ phase: 'bind', address });
      await assert.rejects(source.binding({ phase: 'signature', address, binding }), { code: 'outcome_unknown' });
      unchanged();
    };
    chain.later(EXECUTION_WINDOW_BLOCKS - 1);
    if (cut.fault === 'stop' && outcome !== 'different binding') {
      const rows = await readIssuedRows(source, { id: 'TEST-payment' }, coordinates.get('TEST-payment'));
      await rows.forHandoff(true);
      assert.deepEqual([...queried], [hash]);
    }
    await held();
    assert.equal(view.get(lane).closing, undefined);
    chain.later(1);
    await held();
    if (outcome === 'unknown build' || outcome === 'different binding') {
      chain.later(100);
      await held();
      assert.equal(view.get(lane).closing, undefined);
      assert.equal(view.get(intent).closing, undefined);
      return;
    }
    assert.equal(view.get(lane).closing?.block?.number, 111);
    chain.later(EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
    blocks.clear();
    if (outcome === 'missing block') {
      await held();
      assert.ok(blocks.has(105));
      assert.equal(view.get(intent).failure, undefined);
      return;
    }
    if (outcome === 'late inclusion') {
      chain.record(request.tx, 'confirmed', 108);
      chain.number = 1;
      const result = await read();
      assert.equal(result.disposition, 'included');
      assert.equal(result.receipt.hash, hash);
      assert.equal(view.get(intent).stage, 'observed');
      assert.deepEqual(view.get(lane), view.get(intent));
      unchanged();
      return;
    }
    assert.deepEqual(await read(), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
    assert.deepEqual([...queried], [hash]);
    for (let height = 100; height <= chain.head; height++) assert.ok(blocks.has(height), 'missing block ' + height);
    const end = view.get(intent);
    assert.deepEqual(view.get(lane), end);
    assert.equal(end.stage, 'failed');
    assert.deepEqual(end.failure, { blockNumber: 111, nonceFence: 0 });
    unchanged();
    const next = await first.nextPayment(chain.head);
    assert.notEqual(next.hash, hash);
    assert.equal((await sendPayment(relay, next)).result, 200);
    assert.deepEqual([relay.confirms, relay.broadcasts], [[next.hash], [next.hash]]);
    assert.equal(view.get(lane).hash, next.hash);
    assert.deepEqual(view.get(intent), end);
  });
}

async function splitRestart(t, fault, cut) {
  const first = await attempt(t, fault, { split: true, ...cut });
  const { view, request, hash } = first, { address } = request;
  const signs = first.signs();
  await first.transport.close();
  const lane = view.entries().find(([key]) => key.startsWith('devnet/native-wallet/'))[0];
  const intent = 'devnet/native-transfer/' + hash;
  const chain = createReferenceBlockNode({ reviewed: true, address, notFoundMode: '404' });
  const blocks = new Set(), queried = new Set();
  const restart = (outcome, journal = view) => {
    const relay = openPaymentRelay(journal, { connectionId: `TEST-split-${++connection}`, async readNode(message, data) {
      if (message === 'getBlockByNumber' && !data.blockNumber) return;
      if (message === 'getNetworkInfo' && outcome === 'unknown build') return;
      if (message === 'getTransactionStatus' || message === 'getTxByHash') queried.add(data.hash);
      if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
      const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
      if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
      if (outcome === 'missing block' && message === 'getBlockByNumber' && data.blockNumber === 105) answer.response = null;
      return Response.json(answer);
    } });
    t.after(() => relay.transport.close());
    const bind = relay.transport.binding;
    const read = () => bind({ phase: 'readback', address, hash });
    const quiet = () => assert.deepEqual([first.signs() - signs, relay.confirms, relay.broadcasts], [0, [], []]);
    const held = async () => {
      assert.equal((await read()).disposition, 'pending');
      assert.equal(view.get(lane).stage.startsWith('broadcast-'), true);
      const { binding } = await bind({ phase: 'bind', address });
      await assert.rejects(bind({ phase: 'signature', address, binding }), { code: 'outcome_unknown' });
      quiet();
    };
    const include = async () => {
      chain.record(request.tx, 'confirmed', 108);
      chain.number = 1;
      const result = await read();
      assert.equal(result.disposition, 'included');
      assert.equal(result.receipt.hash, hash);
      assert.equal(view.get(intent).stage, 'observed');
      assert.deepEqual(view.get(lane), view.get(intent));
      quiet();
    };
    return { relay, read, quiet, held, include };
  };
  return { first, view, lane, intent, hash, chain, blocks, queried, restart };
}

for (const cut of ['mark', 'block']) {
  for (const outcome of ['full window', 'missing block', 'unknown build', 'different field', 'late inclusion']) {
    test(`restart with an open dispatch and only the intent's closing ${cut}, ${outcome}`, async t => {
      const { first, view, lane, intent, hash, chain, blocks, queried, restart } = await splitRestart(t, 'accepted');
      assert.equal(first.last, 'dispatch-started');
      const started = view.get(lane);
      await view.withWalletLock(lane, () => view.put(intent, started));
      chain.later(EXECUTION_WINDOW_BLOCKS);
      // Keep exactly the prefix of the old intent-then-lane writes, including the refreshed binding and height.
      const saved = [started];
      const old = restart('prepare', { ...view, putPaymentPair(...args) {
        saved.push(structuredClone(args[2]));
        return view.putPaymentPair(...args);
      } });
      await old.held();
      await old.relay.transport.close();
      assert.deepEqual(saved.map(row => row.closing?.block?.number ?? row.closing?.block), [undefined, null, 111]);
      assert.notEqual(saved[1].networkBinding.connectionId, started.networkBinding.connectionId);
      assert.equal(saved[1].storageWriteReferenceBlock, 100);
      const index = cut === 'mark' ? 1 : 2;
      const prior = structuredClone(saved[index - 1]);
      if (outcome === 'different field') prior.storageWriteReferenceBlock = 99;
      await view.withWalletLock(lane, () => {
        view.put(intent, saved[index]);
        view.put(lane, prior);
      });
      const { relay, read, quiet, held, include } = restart(outcome, { ...view, put(key, row) {
        assert.ok(!key.startsWith('devnet/native-') || row.stage === 'observed', 'the close compares both earlier rows');
        return view.put(key, row);
      } });
      await held();
      chain.later(EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
      blocks.clear();
      if (outcome === 'late inclusion') return include();
      if (outcome !== 'full window') {
        await held();
        if (outcome === 'missing block') assert.ok(blocks.has(105));
        if (outcome === 'different field') assert.deepEqual([view.get(lane), view.get(intent)], [prior, saved[index]]);
        return;
      }
      assert.deepEqual(await read(), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });
      assert.deepEqual([...queried], [hash]);
      for (let height = 100; height <= chain.head; height++) assert.ok(blocks.has(height), 'missing block ' + height);
      assert.deepEqual(view.get(lane), view.get(intent));
      assert.deepEqual(view.get(intent).failure, { blockNumber: 111, nonceFence: 0 });
      quiet();
      const next = await first.nextPayment(chain.head);
      assert.notEqual(next.hash, hash);
      assert.equal((await sendPayment(relay, next)).result, 200);
      assert.deepEqual([relay.confirms, relay.broadcasts], [[next.hash], [next.hash]]);
      assert.equal(view.get(lane).hash, next.hash);
    });
  }
}

for (const [reason, cut, stage = 'broadcast-started', failure = 'withheld'] of [
  ['different binding', { durable: true }], ['unknown', { unknown: true }], ['acknowledged', { durable: true }],
  ['earlier open', { repeat: true, uncertainFirst: true }], ['earlier open before refusal', { repeat: true, uncertainFirst: true, durable: true }],
  ['withheld beside answer', { durable: true }, 'broadcast-answered'],
  ['withheld beside acceptance', { durable: true }, 'broadcast-accepted'],
  ...['broadcast-started', 'broadcast-accepted', 'broadcast-answered'].map(stage => ['unsent beside ' + stage, { durable: true }, stage, 'unsent']),
]) {
  test(`restart holds a conflicting refusal until exact inclusion, ${reason}`, async t => {
    const { view, lane, intent, chain, restart } = await splitRestart(t, reason === 'acknowledged' ? 'accepted' : 'stop', cut);
    const started = view.get(lane);
    const kept = { ...started, stage: 'failed', failure: { [failure]: true } };
    const latest = { ...structuredClone(started), stage };
    if (reason === 'different binding') latest.networkBinding.connectionId = 'TEST-other';
    await view.withWalletLock(lane, () => {
      view.put(intent, kept);
      view.put(lane, latest);
    });
    const { held, include } = restart();
    chain.later(EXECUTION_WINDOW_BLOCKS);
    await held();
    chain.later(EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
    await held();
    assert.deepEqual([view.get(intent), view.get(lane)], [kept, latest]);
    await include();
  });
}
