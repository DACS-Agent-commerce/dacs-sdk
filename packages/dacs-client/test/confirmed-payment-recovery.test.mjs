import { BOUND_PIN_VERSION, NOW, confirmPayment, openPaymentRelay, releasePayment, signPayment } from './helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { walletPaymentContent } from './helpers/signed-transfer.mjs';
import { writingBoundary } from './helpers/transport-boundary.mjs';
import { walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { createDevnetAgreementTransport, cancelledPaymentsKey } from '../src/wallet/devnet-native-transport.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { ownCreateWorld } = await import('./helpers/own-create-world.mjs');
const { createNodeTransportOwner } = await import('../src/wallet/node-wallet-session.mjs');
const { armPayment, duringPayment, paymentKeyCall } = await import('../src/wallet/payment-key.mjs');
const { bindPaymentProof } = await import('../src/wallet/payment-proof.mjs');
const OTHER = 'a'.repeat(64), CLOCK = NOW - 30_000;
const intent = hash => 'devnet/native-transfer/' + hash;
const broadcast = (transport, request, confirmation) => transport.rpc({
  method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }],
}, request.headers.shift());

function barrier() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}

// Same relay code on a second SQLite connection, in this process or in a child.
// The child receives only a signed request and its authentication headers.
async function lateCall({ path, request, lane, pins, kind, afterNext }, notify, go, resume) {
  const db = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 30_000 });
  let clock = CLOCK, waiting = false, expiresAt;
  const acquire = lock => async (key, work, options) => {
    if (!waiting || key !== lane) return lock(key, work, options);
    waiting = false;
    assert.ok(clock < expiresAt);
    // For the long stop, pause the queued acquisition itself until a later order has paid.
    const queued = afterNext ? resume.then(() => lock(key, work, options)) : lock(key, work, options);
    clock = expiresAt;
    notify('waiting');
    return queued;
  };
  const relay = openPaymentRelay({ ...db, withWalletLock: acquire(db.withWalletLock), withOwnedOrAcquiredLane: acquire(db.withOwnedOrAcquiredLane) },
    { now: () => clock, nonce: () => request.transfer.nonce - 1 });
  const { address, transfer, hash } = request, { transport } = relay;
  try {
    const { binding } = await transport.binding({ phase: 'bind', address });
    const lease = await transport.binding({ phase: 'signature', address, binding, transfer });
    expiresAt = lease.expiresAt;
    const confirmation = await confirmPayment(relay, request);
    assert.equal(confirmation.response.data.valid, true);
    let extraSigns = 0;
    await assert.rejects(paymentKeyCall({ pins, journal: db }, request.tx.content, () => {}, () => { extraSigns++; }),
      { code: 'paid_approval_used' });
    assert.equal(extraSigns, 0);
    if (kind === 'send') await transport.binding({ phase: 'broadcast', address, leaseId: lease.leaseId, hash });
    notify('confirmed');
    await go;
    waiting = true;
    const pending = kind === 'send' ? broadcast(transport, request, confirmation) : confirmPayment(relay, request);
    await assert.rejects(pending, { code: afterNext && kind === 'confirm' ? 'payment_cancelled' : 'outcome_unknown' });
    assert.equal(waiting, false);
    assert.deepEqual([relay.confirms, relay.broadcasts], [[hash], []]);
    return { confirms: relay.confirms, broadcasts: relay.broadcasts };
  } finally { await transport.close(); db.close(); }
}

function startLate(t, input, child) {
  const confirmed = barrier(), waiting = barrier(), go = barrier(), resume = barrier();
  const notify = phase => ({ confirmed, waiting })[phase].release();
  let task;
  if (!child) task = lateCall(input, notify, go.wait, resume.wait);
  else {
    const proc = fork(fileURLToPath(import.meta.url), ['late'], { execArgv: [] });
    task = new Promise((resolve, reject) => {
      let result;
      proc.on('message', data => {
        if (typeof data === 'string') notify(data);
        else result = data;
      });
      proc.once('error', reject);
      proc.once('exit', code => code === 0 && result ? resolve(result) : reject(new Error(result?.error ?? 'relay exit ' + code)));
    });
    proc.send(input);
    go.wait.then(() => { if (proc.connected) proc.send('go'); });
    if (input.afterNext) resume.wait.then(() => { if (proc.connected) proc.send('resume'); });
  }
  t.after(async () => { go.release(); resume.release(); await task.catch(() => {}); });
  const stopped = task.then(() => { throw new Error('call finished before waiting'); });
  stopped.catch(() => {});
  return { confirmed: Promise.race([confirmed.wait, stopped]), start: () => { go.release(); return Promise.race([waiting.wait, stopped]); },
    finish: () => { resume.release(); return task; } };
}

if (process.argv[2] === 'late') {
  const go = barrier(), resume = barrier();
  process.on('message', async data => {
    if (data === 'go') go.release();
    else if (data === 'resume') resume.release();
    else {
      try { process.send(await lateCall(data, phase => process.send(phase), go.wait, resume.wait)); }
      catch (error) { process.send({ error: error.stack }); process.exitCode = 1; }
      process.disconnect();
    }
  });
} else if (process.argv[2] === 'change-intent') {
  const db = openDurableWalletJournal({ path: process.argv[3], mode: 'open' });
  process.once('message', async ({ old, changed }) => {
    try { await db.compareAndPut(intent(old.hash), old, changed); }
    finally { db.close(); process.disconnect(); }
  });
  process.send('ready');
} else registerCases();

// The ordinary purchase stores and a reference chain shared across restarts.
// Hooks stop at the actual wallet refusal, claim write or passive observation.
async function world(t, hooks = {}) {
  const keys = createEphemeralWallet(), messages = [], relays = [], reads = [];
  const connectionId = 'TEST-confirmed-' + randomUUID();
  const chain = createReferenceBlockNode({ reviewed: true, address: keys.address, signHex: keys.signHex, head: 100, notFoundMode: '404' });
  const w = await retainedLaneWorld(t, standIns, {
    fileBacked: true, pinVersion: BOUND_PIN_VERSION, ownRpc: false,
    buyerWallet: { ...keys, signHex(message) { messages.push(message); return keys.signHex(message); } },
    sourceMembers: source => ({
      rpc: source.rpc,
      binding: request => (hooks.source ?? source).binding(request),
      readRpc: (...args) => (hooks.source ?? source).readRpc(...args),
      chainReader() {
        const reader = (hooks.source ?? source).chainReader();
        return { ...reader, async observePassiveTransfer(hash, options) {
          await hooks.beforeRead?.(hash, options);
          return reader.observePassiveTransfer(hash, options);
        } };
      },
      async cancelNativeTransfer(input) {
        await hooks.beforeSave?.();
        return (hooks.source ?? source).cancelNativeTransfer(input);
      },
    }),
  });
  const address = w.wallet.address, pins = w.native.source.pins, lane = nativeWalletLaneKey(pins, address);
  const claims = 'devnet/transfer-claims/' + JSON.stringify([pins.network, pins.chainIdentity, address]);
  const refused = cancelledPaymentsKey(pins, address);
  w.native.context.connectionId = connectionId;
  async function restart() {
    await w.restart();
    w.native.context.connectionId = connectionId;
  }
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    reads.push({ message, ...data });
    await hooks.node?.(message, data);
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    if (message === 'getNetworkInfo') answer.response.nodeVersion.dirty = false;
    return Response.json(answer);
  };
  const effects = (signed, sent = []) => {
    assert.deepEqual(messages.filter(hash => signed.includes(hash)), signed);
    assert.deepEqual(relays.flatMap(r => r.confirms), signed);
    assert.deepEqual(relays.flatMap(r => r.broadcasts), sent);
    assert.equal(w.sends(), 0);
  };
  const history = () => createEffectHistory({ journal: w.durable }).readLane({ lane });
  const receipt = p => ({ accountId: w.accountId, operationId: p.operationId });
  const cancel = p => w.service.cancel(receipt(p));
  const read = hash => w.native.source.binding({ phase: 'readback', address, hash });
  const coords = p => w.coordinates.get(p.operationId);
  const outcome = async p => (await w.recheck(p)).verification?.outcome;
  const held = p => {
    assert.ok(['payment_uncertain', 'broadcast_reported'].includes(w.operation(p).status), w.operation(p).status);
    assert.equal(coords(p).verifiedAt, null);
    assert.equal(coords(p).amountOs, w.operation(p).terms.price.amountOs);
    assert.ok(!w.history(p).some(e => ['cancelled', 'settled_verified'].includes(e.type)));
  };
  async function order(createNonce, earlier) {
    const p = await w.handOff('TEST-order-' + createNonce, { createNonce, deadline: NOW + 1_800_000 }, earlier);
    chain.number = w.chainNonce;
    return p;
  }
  const sign = (p, clock) => signPayment(w, p, { clock, change: { reference_block: chain.head } });
  async function pay(p, cut, crash = false) {
    await w.service.nativePaymentLane(p);
    const { target: to, amountOs, expectedNonce: nonce, payload } = coords(p);
    const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
    let clock = crash ? CLOCK : NOW, refuse = false;
    const relay = openPaymentRelay(w.durable, {
      now: () => clock, nonce: () => w.chainNonce,
      readNode(message, data) {
        if (refuse && message === 'getBlockByNumber' && data.blockNumber === 0)
          return Response.json({ result: 200, response: { number: 0, hash: OTHER, status: 'confirmed', content: {} }, require_reply: false, extra: null });
      },
      ...(cut === 'answered' && { broadcastReply: () => Response.json({ result: 200, response: null, require_reply: false, extra: null }) }),
    });
    relays.push(relay);
    const { transport } = relay;
    try {
      const { binding } = await transport.binding({ phase: 'bind', address });
      const { leaseId, expiresAt } = await transport.binding({ phase: 'signature', address, binding, transfer });
      const request = await sign(p, clock);
      const confirmation = await confirmPayment(relay, request);
      assert.equal(confirmation.response.data.valid, true);
      refuse = cut === 'refused';
      if (cut === 'expired') clock = expiresAt;
      const permit = transport.binding({ phase: 'broadcast', address, leaseId, hash: request.hash });
      if (refuse || cut === 'expired') await assert.rejects(permit, { code: refuse ? 'identity_mismatch' : 'network_binding_required' });
      else {
        await permit;
        assert.equal((await broadcast(transport, request, confirmation)).result, 200);
      }
      if (!crash) await releasePayment(relay, request, leaseId);
      return request;
    } finally { await transport.close(); }
  }
  async function stopped(cut = 'refused', crash = false, nonce = 1, earlier) {
    const p = await order(nonce, earlier), request = await pay(p, cut, crash);
    await w.reportWalletError(p);
    held(p);
    return { p, ...request };
  }
  async function full({ p, hash }) {
    const first = chain.head;
    chain.later(11);
    assert.notEqual(await outcome(p), 'never_executed');
    const mark = await w.durable.get(intent(hash));
    assert.equal(mark.closing.block.number, first + 11);
    held(p);
    chain.later(16);
    assert.equal(await outcome(p), 'never_executed');
    const blocks = new Set(reads.filter(r => r.message === 'getBlockByNumber').map(r => r.blockNumber));
    for (let height = first; height <= chain.head; height++) assert.ok(blocks.has(height), 'missing block ' + height);
    held(p);
  }
  async function end({ p, hash }) {
    assert.equal((await cancel(p)).cancelled, true);
    assert.deepEqual(w.history(p).filter(e => e.type === 'cancelled').map(e => e.data.txHash), [hash]);
    assert.equal(w.operation(p).status, 'cancelled');
  }
  function include(tx) {
    chain.record(tx, 'confirmed', tx.content.reference_block + 8);
    chain.number = w.chainNonce = tx.content.nonce;
  }
  return { w, address, lane, pins, claims, refused, chain, reads, restart, effects, history, receipt, cancel, read,
    coords, outcome, held, order, sign, pay, stopped, full, end, include, relays };
}

async function previous(x, how) {
  if (how === 'included') {
    const p = await x.order(1), sent = await x.pay(p);
    x.chain.later(9);
    x.include(sent.tx);
    assert.equal((await x.read(sent.hash)).disposition, 'included');
    assert.equal((await x.w.reportPortal(p, sent.hash)).verification.outcome, 'verified');
    assert.equal(x.w.operation(p).status, 'settled_verified');
    return { p, ...sent };
  }
  const sent = await x.stopped('answered');
  await x.full(sent);
  await x.end(sent);
  return sent;
}

async function heldWithoutProof(x, row) {
  x.chain.later(27);
  for (let i = 0; i < 2; i++) {
    try { assert.notEqual(await x.outcome(row.p), 'never_executed'); }
    catch (error) { if (error.code !== 'payment_recovery_uncertain') throw error; }
  }
  x.held(row.p);
  assert.equal(await x.w.durable.get(x.refused), undefined);
}

async function interruptedPayment(t, mode = 'interrupted') {
  const x = await ownCreateWorld(t, standIns), { w, chain, lane } = x;
  const payment = await x.stopped(mode), { p, hash, tx } = payment;
  const signatures = x.signatureCount();
  const effects = () => {
    x.effects([hash, true]);
    assert.equal(x.signatureCount(), signatures);
  };
  const rows = () => Promise.all([w.durable.get(lane), w.durable.get(intent(hash))]);
  const read = () => x.read(p);
  const stage = mode === 'lost acknowledgement' ? 'broadcast-answered' : 'broadcast-started';
  await x.restart();
  const history = await createEffectHistory({ journal: w.durable }).readLane({ lane });
  const records = history.filter(r => r.artifactHash === history.at(-1).artifactHash);
  const states = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started'];
  if (mode !== 'interrupted') states.push('dispatch-unknown');
  assert.deepEqual(records.map(r => r.state), states);
  assert.deepEqual(records[2].confirmation.response.data.transaction, tx);
  const [start, copy] = await rows();
  assert.equal(start.stage, stage);
  assert.deepEqual(start.signedTransaction, tx);
  assert.deepEqual(copy, start);
  effects();

  await x.full(payment);
  const [old, ended] = await rows();
  const height = tx.content.reference_block + 11;
  assert.equal(old.stage, 'failed');
  assert.equal(old.closing.stage, stage);
  assert.deepEqual(old.closing.block, { number: height, hash: chain.blockHash(height) });
  assert.deepEqual(ended, old);
  chain.reorg(height - 1);
  chain.later(17);
  const block = { number: height, hash: chain.blockHash(height) };
  assert.notEqual(block.hash, old.closing.block.hash);
  const replacement = { ...old, closing: { ...old.closing, block } };
  // The retained scan first encounters a different block at the same height.
  // It discards that window without granting an end on either branch.
  assert.equal(await read(), 'awaiting_inclusion');
  assert.deepEqual(await rows(), [old, old]);
  effects();
  const held = () => {
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
    assert.ok(!w.history(p).some(e => ['cancelled', 'settled_verified'].includes(e.type)));
    effects();
  };
  return { x, w, p, hash, tx, read, rows, effects, held, old, replacement };
}

function registerCases() {
  for (const how of ['included', 'closed on its own proof']) {
    test('a previous transfer ' + how + ' keeps its lane while the next confirmation ends', async t => {
      const x = await world(t);
      const old = await previous(x, how), before = await x.w.durable.get(x.lane);
      const row = await x.stopped('expired', false, 3, how === 'included' ? old.p : undefined);
      await x.restart();
      await x.full(row);
      await x.end(row);
      assert.deepEqual(await x.w.durable.get(x.lane), before);
      x.effects([old.hash, row.hash], [old.hash]);
      const paid = await x.pay(await x.order(5, how === 'included' ? old.p : undefined));
      x.effects([old.hash, row.hash, paid.hash], [old.hash, paid.hash]);
    });
  }

  test('a previous paid lane also allows discovery after the wallet saved the first mark on its own', async t => {
    const x = await world(t), old = await previous(x, 'included');
    const row = await x.stopped('expired', true, 3, old.p);
    x.chain.later(11);
    assert.equal((await x.read(row.hash)).disposition, 'pending');
    assert.equal(x.coords(row.p).reportedTxHash, null);
    await x.restart();
    x.chain.later(16);
    assert.equal(await x.outcome(row.p), 'never_executed');
    await x.end(row);
    x.effects([old.hash, row.hash], [old.hash]);
  });

  for (const [why, change, earlier] of [
    ['open', r => { r.stage = 'broadcast-started'; delete r.receipt; }, true],
    ['unreadable', r => { delete r.signedTransaction; }],
    ['same number', r => { r.nonce = r.signedTransaction.content.nonce = 4; }],
    ['higher number', r => { r.nonce = r.signedTransaction.content.nonce = 5; }],
    ['other network', r => { r.networkBinding.network = 'elsewhere'; }],
    ['other chain', r => { r.networkBinding.chainIdentity = OTHER; }],
    ['other pins', r => { r.networkBinding.pinVersion += '-retired'; }],
    ['missing receipt', r => { delete r.receipt; }, true],
    ['stage without proof', r => { r.stage = 'failed'; delete r.receipt; }, true],
  ]) test((earlier ? 'a previous lane is unchanged and the payment ends when ' : 'a previous lane stays held when ') + why, async t => {
    const x = await world(t), old = await previous(x, 'included');
    const row = await x.stopped('refused', false, 3, old.p);
    const bad = await x.w.durable.get(x.lane);
    change(bad);
    await x.w.durable.put(x.lane, bad);
    await x.w.durable.put(intent(old.hash), bad);
    if (earlier) {
      await x.full(row);
      await x.end(row);
      assert.deepEqual(await x.w.durable.get(x.lane), bad);
      assert.deepEqual(await x.w.durable.get(intent(old.hash)), bad);
    } else await heldWithoutProof(x, row);
    x.effects([old.hash, row.hash], [old.hash]);
  });

  for (const cut of ['refused', 'expired']) {
    test('stop without release after permission ' + cut + ', restart and pay once on a new order', async t => {
      const x = await world(t), row = await x.stopped(cut, true);
      const saved = await x.w.durable.get(x.claims);
      assert.equal(saved.claims.length, 1);
      assert.equal(Date.parse(saved.claims[0].expiresAt), NOW);
      await x.restart();
      await x.full(row);
      assert.deepEqual(await x.w.durable.get(x.claims), saved);
      await x.end(row);
      assert.deepEqual((await x.w.durable.get(x.claims)).claims, []);
      await x.restart();
      x.effects([row.hash]);
      const paid = await x.pay(await x.order(2));
      x.effects([row.hash, paid.hash], [paid.hash]);
    });
  }

  for (const stop of ['before wallet save', 'after refusal', 'after emptying']) {
    test('restart ' + stop + ' retains the amount until the purchase ends', async t => {
      const hooks = {}, x = await world(t, hooks), row = await x.stopped('expired', true);
      await x.full(row);
      let stopped = false;
      const interrupt = () => { stopped = true; throw new Error('TEST stop'); };
      if (stop === 'before wallet save') hooks.beforeSave = interrupt;
      const writer = openPaymentRelay(x.w.durable, { onWrite(key) {
        if (key === (stop === 'after refusal' ? x.refused : x.claims)) interrupt();
      } });
      hooks.source = { ...x.w.native.source, cancelNativeTransfer: writer.transport.cancelNativeTransfer };
      try {
        await assert.rejects(x.cancel(row.p));
        assert.equal(stopped, true);
      } finally { await writer.transport.close(); }
      delete hooks.source;
      delete hooks.beforeSave;
      await x.restart();
      x.held(row.p);
      assert.equal((await x.w.durable.get(x.claims)).claims.length, Number(stop !== 'after emptying'));
      assert.equal((await x.w.durable.get(x.refused))?.transfers.length ?? 0, Number(stop !== 'before wallet save'));
      await x.end(row);
      assert.equal((await x.w.durable.get(x.refused)).transfers.length, 1);
      assert.deepEqual((await x.w.durable.get(x.claims)).claims, []);
      const paid = await x.pay(await x.order(2));
      x.effects([row.hash, paid.hash], [paid.hash]);
    });
  }

  const changes = [
    ['live', c => { c.expiresAt = new Date(NOW + 1000).toISOString(); }],
    ['two claims', (c, list) => list.claims.push({ ...c, leaseId: 'other' })],
    ['recipient', c => { c.to = '0x' + OTHER; }],
    ['amount', c => { c.amountOs = '123'; }],
    ['nonce', c => { c.nonce++; }],
    ['payload digest', c => { c.payloadDigest = OTHER; }],
    ['lease', c => { c.leaseId = 'different'; }],
    ['unreadable expiry', c => { c.expiresAt = 'invalid'; }],
    ['missing confirmation time', c => { delete c.confirmTxAt; }],
    ['missing digest', c => { delete c.payloadDigest; }],
    ['wrong version', (c, list) => { list.transferClaims = 'other'; }],
  ];
  for (const [why, change] of changes) test('a claim holds on ' + why, async t => {
    const x = await world(t), row = await x.stopped('expired', true);
    const list = await x.w.durable.get(x.claims);
    change(list.claims[0], list);
    await x.w.durable.put(x.claims, list);
    await x.restart();
    await heldWithoutProof(x, row);
    assert.deepEqual(await x.w.durable.get(x.claims), list);
    x.effects([row.hash]);
  });

  for (const [i, field] of ['network', 'chain identity', 'wallet'].entries()) {
    test('a restored claim under a different ' + field + ' cannot free the order', async t => {
      const x = await world(t), row = await x.stopped('expired', true);
      const list = await x.w.durable.get(x.claims), parts = [x.pins.network, x.pins.chainIdentity, x.address];
      parts[i] = ['other', OTHER, '0x' + OTHER][i];
      const key = 'devnet/transfer-claims/' + JSON.stringify(parts);
      await x.w.durable.put(key, list);
      await x.w.durable.put(x.claims, { ...list, claims: [] });
      await heldWithoutProof(x, row);
      assert.deepEqual(await x.w.durable.get(key), list);
      x.effects([row.hash]);
    });
  }

  for (const field of ['operationId', 'pinVersion']) {
    test('the signed pass must bind its ' + field + ' to this purchase', async t => {
      const x = await world(t), row = await x.stopped('expired', true);
      let changed = 0;
      for (const [key, record] of await x.w.durable.entries()) {
        if (!key.startsWith('eb/') || record.lane !== x.lane) continue;
        await x.w.durable.put(key, { ...record, [field]: 'other' });
        changed++;
      }
      assert.equal(changed, 3);
      await heldWithoutProof(x, row);
      x.effects([row.hash]);
    });
  }

  test('unreadable dispatch history at the locked cancellation check keeps the payment held', async t => {
    const hooks = {}, x = await world(t, hooks), row = await x.stopped('expired', true);
    await x.full(row);
    hooks.beforeSave = () => x.w.durable.put(`eb/${encodeURIComponent(x.lane)}/TEST-not-a-record`, {});
    await assert.rejects(x.cancel(row.p), { code: 'payment_recovery_uncertain' });
    assert.equal(await x.w.durable.get(x.refused), undefined);
    x.held(row.p);
    x.effects([row.hash]);
  });

  test('another expired claim substituted before the locked comparison is left alone', async t => {
    const hooks = {}, x = await world(t, hooks), row = await x.stopped('expired', true);
    await x.full(row);
    const changed = await x.w.durable.get(x.claims);
    changed.claims[0].expiresAt = new Date(NOW - 1).toISOString();
    hooks.beforeSave = () => x.w.durable.put(x.claims, changed);
    assert.equal((await x.cancel(row.p)).cancelled, false);
    assert.deepEqual(await x.w.durable.get(x.claims), changed);
    x.held(row.p);
    x.effects([row.hash]);
  });


  for (const when of ['before discovery', 'in the cancellation read']) {
    test('an inclusion ' + when + ' settles once despite the restored claim', async t => {
      const hooks = {}, x = await world(t, hooks), row = await x.stopped('refused', true);
      await x.restart();
      if (when === 'before discovery') {
        x.chain.later(9);
        x.include(row.tx);
      } else {
        await x.full(row);
        let entered = false;
        hooks.beforeRead = () => {
          assert.equal(x.w.durable.inspectLocks().some(r => r.key === x.lane), false);
          entered = true;
          x.include(row.tx);
        };
        assert.equal((await x.cancel(row.p)).cancelled, false);
        assert.equal(entered, true);
        assert.equal(x.w.operation(row.p).status, 'settled_verified');
        assert.equal(await x.w.durable.get(x.refused), undefined);
      }
      const account = x.receipt(row.p);
      for (let i = 0; i < 2; i++) {
        const result = await x.w.service.settleRetainedPayment(account);
        assert.equal(result.verification.txHash, row.hash);
        assert.equal(result.operation.status, 'settled_verified');
      }
      assert.equal(x.w.history(row.p).filter(e => e.type === 'settled_verified').length, 1);
      assert.equal(x.w.history(row.p).some(e => e.type === 'cancelled'), false);
      x.effects([row.hash]);
    });
  }

  for (const [mode, dispatch, stage] of [
    ['interrupted', 'dispatch-started', 'broadcast-started'],
    ['unknown', 'dispatch-unknown', 'broadcast-started'],
    ['lost acknowledgement', 'dispatch-unknown', 'broadcast-answered'],
  ]) {
    test('replacing a closing block after ' + dispatch + ' at ' + stage + ' keeps both payment rows', async t => {
      const { x, tx, hash, read, rows, replacement, effects } = await interruptedPayment(t, mode);
      const blocks = new Set();
      let history = false, checked = false;
      x.hooks.node = (message, data) => {
        if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
        if (message === 'getTransactionHistory') history = true;
        if (history && message === 'getTransactionStatus' && data.hash === hash) checked = true;
      };
      assert.equal(await read(), 'awaiting_inclusion');
      for (let h = tx.content.reference_block; h <= x.chain.head; h++) assert.ok(blocks.has(h), 'reproof missed ' + h);
      assert.ok(checked, 'payment status checked after history');
      delete x.hooks.node;
      assert.deepEqual(await rows(), [replacement, replacement]);
      effects();
      for (const reopen of [false, true]) {
        if (reopen) await x.restart();
        assert.deepEqual(await rows(), [replacement, replacement]);
        assert.equal(await read(), 'never_executed');
        assert.deepEqual(await rows(), [replacement, replacement]);
        effects();
      }
    });
  }

  test('replacing a closing block respects an intent changed by another process during the proof', async t => {
    const { x, w, hash, read, rows, old, replacement, held, effects } = await interruptedPayment(t);
    const changed = { ...old, networkBinding: { ...old.networkBinding, connectionId: 'TEST-other-connection' } };
    const writer = fork(fileURLToPath(import.meta.url), ['change-intent', w.journalPath], { execArgv: [], timeout: 30_000 });
    const exited = once(writer, 'exit');
    t.after(async () => { if (writer.exitCode === null) writer.kill(); await exited; });
    const [ready] = await once(writer, 'message', { signal: AbortSignal.timeout(30_000) });
    assert.equal(ready, 'ready');
    let written = false, checked = false;
    x.hooks.node = async (message, data) => {
      if (message === 'getTransactionHistory' && !written) {
        writer.send({ old, changed });
        assert.deepEqual(await exited, [0, null]);
        written = true;
      }
      if (written && message === 'getTransactionStatus' && data.hash === hash) checked = true;
    };
    assert.equal(await read(), 'awaiting_inclusion');
    assert.ok(checked, 'the proof continued after the other writer committed');
    delete x.hooks.node;
    assert.deepEqual(await rows(), [old, changed]);
    held();
    // Finish the other writer's update after the wallet releases the lane lock.
    await w.durable.compareAndPut(x.lane, old, changed);
    assert.equal(await read(), 'awaiting_inclusion');
    assert.deepEqual(await rows(), [replacement, replacement]);
    assert.equal(await read(), 'never_executed');
    effects();
  });

  for (const status of ['pending', 'included']) {
    test('replacing a closing block stops on ' + status + ' after the history read', async t => {
      const { x, w, p, tx, hash, read, rows, old, replacement, held, effects } = await interruptedPayment(t);
      let history = false, reported = false;
      x.hooks.node = (message, data) => {
        if (message === 'getTransactionHistory') history = true;
        if (!history || message !== 'getTransactionStatus' || data.hash !== hash) return;
        reported = true;
        if (status === 'pending') return Response.json({ result: 200, response: { state: 'pending' }, require_reply: false, extra: null });
        x.chain.record(tx, 'confirmed', replacement.closing.block.number);
        x.chain.number = w.chainNonce = tx.content.nonce;
      };
      assert.equal(await read(), 'awaiting_inclusion');
      assert.ok(reported);
      delete x.hooks.node;
      assert.deepEqual(await rows(), [old, old]);
      held();
      if (status === 'pending') {
        assert.equal(await read(), 'awaiting_inclusion');
        assert.deepEqual(await rows(), [replacement, replacement]);
        assert.equal(await read(), 'never_executed');
      } else {
        assert.equal(await read(), 'verified');
        await x.restart();
        assert.equal((await w.service.protocolRecheck(p)).operation.status, 'settled_verified');
        const { verification } = await w.service.settleRetainedPayment({ accountId: w.accountId, operationId: p.operationId });
        assert.deepEqual([verification.outcome, verification.txHash], ['verified', hash]);
        assert.equal(w.operation(p).status, 'settled_verified');
        assert.deepEqual(w.history(p).filter(e => e.type === 'settled_verified').map(e => e.data.txHash), [hash]);
        await assert.rejects(x.cancel(p), { code: 'invalid_state' });
      }
      effects();
    });
  }

  test('replacement in the last read holds until the wallet proves the new closing block', async t => {
    const hooks = {}, x = await world(t, hooks), row = await x.stopped('expired', true);
    await x.full(row);
    const old = await x.w.durable.get(intent(row.hash));
    hooks.beforeRead = () => {
      delete hooks.beforeRead;
      x.chain.reorg(110);
      x.chain.later(17);
    };
    assert.equal((await x.cancel(row.p)).cancelled, false);
    assert.deepEqual(await x.w.durable.get(intent(row.hash)), old);
    assert.notEqual(x.chain.blockHash(111), old.closing.block.hash);
    x.held(row.p);
    // The scanner first detects the contradiction with its retained block and drops that window.
    assert.notEqual(await x.outcome(row.p), 'never_executed');
    x.held(row.p);
    x.reads.length = 0;
    await x.restart();
    assert.notEqual(await x.outcome(row.p), 'never_executed');
    const renewed = await x.w.durable.get(intent(row.hash));
    assert.deepEqual(renewed.closing.block, { number: 111, hash: x.chain.blockHash(111) });
    const blocks = new Set(x.reads.filter(r => r.message === 'getBlockByNumber').map(r => r.blockNumber));
    for (let h = 100; h <= 127; h++) assert.ok(blocks.has(h), 'reproof missed ' + h);
    assert.equal(await x.outcome(row.p), 'never_executed');
    await x.end(row);
    x.effects([row.hash]);
  });

  test('a stalled final observation holds within the cancellation deadline', async t => {
    const hooks = {}, x = await world(t, hooks), row = await x.stopped('refused');
    await x.full(row);
    let waited = false;
    hooks.beforeRead = () => {
      waited = true;
      return new Promise(() => {});
    };
    const keepAlive = setInterval(() => {}, 1000), start = performance.now();
    try { assert.equal((await x.cancel(row.p)).cancelled, false); }
    finally { clearInterval(keepAlive); }
    assert.equal(waited, true);
    assert.ok(performance.now() - start < 15_000);
    x.held(row.p);
    assert.equal(await x.w.durable.get(x.refused), undefined);
    x.effects([row.hash]);
  });

  test('readback and cancel share the real connection owner without a payer lock timeout', async t => {
    const hooks = {}, x = await world(t, hooks), row = await x.stopped('expired');
    const owner = createNodeTransportOwner({ endpoint: x.pins.endpoint, transportAuthority: x.pins.transportAuthority,
      chainIdentity: x.pins.chainIdentity, fetchImpl: async (url, options) => {
        const { message, data } = JSON.parse(options.body).params[0];
        if (message === 'getBlockByNumber' && data.blockNumber === 0)
          return Response.json({ result: 200, require_reply: false, extra: null,
            response: { number: 0, hash: x.pins.chainIdentity, status: 'confirmed' } });
        return x.w.readNode(message, data);
      } });
    x.w.native.context.connectionId = owner.currentLocal().connectionId;
    const journal = x.w.native.source.journal;
    // The purchase fixture calls demos-testnet 'testnet'. Check the actual owner and lease before
    // adapting just that label. Both calls use the owner's queue, release and fetch unchanged.
    const context = current => {
      assert.deepEqual(current, { network: 'demos-testnet', ...owner.currentLocal() });
      assert.equal(x.pins.network, 'testnet');
      return { ...current, network: x.pins.network };
    };
    const transportOwner = { ...owner, getContext: () => context(owner.getContext()),
      async acquireConnectionFence(request) {
        const lease = await owner.acquireConnectionFence(request);
        return { ...lease, context: context(lease.context) };
      } };
    const transport = createDevnetAgreementTransport({ expected: x.pins, journal, now: () => NOW,
      boundary: writingBoundary({ owner, journal }), transportOwner, fetchImpl: owner.fetchImpl });
    const trace = [];
    async function checked(name, run) {
      try {
        const result = await run();
        trace.push([name, result.status ?? result.disposition ?? result.cancelled ?? result.result]);
        return result;
      } catch (e) { trace.push([name, e.code, e.message]); throw e; }
    }
    hooks.source = {
      ...transport,
      readRpc: (...args) => checked(args[1].params[0].message, () => transport.readRpc(...args)),
      binding: req => checked(req.phase, () => transport.binding(req)),
      chainReader: () => {
        const reader = transport.chainReader();
        return { ...reader, observePassiveTransfer: (...args) => checked('observation', () => reader.observePassiveTransfer(...args)) };
      },
      cancelNativeTransfer: input => checked('refusal', () => transport.cancelNativeTransfer(input)),
    };
    t.after(async () => { await transport.close(); owner.close(); });
    try { await x.full(row); }
    catch (error) { throw new Error(JSON.stringify(trace), { cause: error }); }
    let overlapping;
    hooks.beforeRead = async () => {
      delete hooks.beforeRead;
      assert.equal(x.w.durable.inspectLocks().some(r => r.key === x.lane), false);
      const fence = await owner.acquireConnectionFence();
      overlapping = hooks.source.binding({ phase: 'readback', address: x.address, hash: row.hash });
      await new Promise(resolve => setImmediate(resolve));
      fence.release();
    };
    const result = await x.cancel(row.p);
    assert.ok(overlapping, JSON.stringify(trace));
    assert.equal((await overlapping).neverExecuted, true, JSON.stringify(trace));
    assert.equal(result.cancelled, true, JSON.stringify(trace));
    assert.equal(x.w.operation(row.p).status, 'cancelled');
    assert.deepEqual(x.w.history(row.p).filter(e => e.type === 'cancelled').map(e => e.data.txHash), [row.hash]);
    assert.deepEqual(x.w.durable.inspectLocks(), []);
    x.effects([row.hash]);
  });

  for (const child of [false, true]) for (const kind of ['confirm', 'send']) for (const afterNext of [false, true]) {
    const label = child ? 'a second process' : 'this process';
    test('late ' + kind + ' in ' + label + ' waits across expiry and ' + (afterNext ? 'the next paid order' : 'the closing mark'), async t => {
      const hooks = {}, x = await world(t, hooks), p = await x.order(1);
      const { w, pins, lane } = x, { payload } = x.coords(p);
      const source = { journal: w.durable, pins };
      // The fixture wraps journal reads. Arm the actual registered key store on the same handoff.
      bindPaymentProof(w.durable, w.ops, w.coordinates);
      const armed = await armPayment(source, w.durable, w.operation(p), x.coords(p));
      await w.service.nativePaymentLane(p);
      const approved = structuredClone(w.operation(p));
      Object.assign(approved.state.protocol, armed);
      // The fixture's minimal CREATE omits the job metadata used by the scoped key reader.
      const key = walletLaneKey(p.key), saved = await w.durable.get(key), agreement = structuredClone(saved);
      agreement.signedTransaction.content.data = ['storageProgram', {
        metadata: { artifactKind: 'Agreement' }, data: { jobId: approved.terms.protocol.jobId },
      }];
      await w.durable.put(key, agreement);
      const content = { ...walletPaymentContent(payload.content), reference_block: 100 };
      const answer = await duringPayment(source, { findByJobId: () => approved }, { method: 'sendTransaction', params: [payload] },
        async () => ({ success: true, data: await paymentKeyCall(source, content, () => {}, () => x.sign(p, CLOCK)) }));
      await w.durable.put(key, saved);
      assert.equal(answer.success, true, answer.error?.message);
      const request = answer.data, { hash } = request;
      assert.deepEqual(request.tx.content, content);
      const call = startLate(t, { path: w.journalPath, request, lane, pins, kind, afterNext }, child);
      await call.confirmed;
      assert.equal((await x.history()).filter(r => r.state === 'signed').length, 1);
      await w.reportWalletError(p);
      x.chain.later(11);
      let started = false;
      hooks.node = async message => {
        if (message !== 'getLastBlockNumber' || !w.durable.inspectLocks().some(r => r.key === lane)) return;
        delete hooks.node;
        await call.start();
        started = true;
      };
      assert.notEqual(await x.outcome(p), 'never_executed');
      assert.equal(started, true);
      assert.ok((await w.durable.get(intent(hash))).closing);
      let result;
      if (!afterNext) result = await call.finish();
      x.chain.later(16);
      assert.equal(await x.outcome(p), 'never_executed');
      await x.end({ p, hash });
      let next;
      if (afterNext) {
        next = await x.pay(await x.order(2));
        const retained = await w.durable.get(lane), purchaseRows = w.rows();
        result = await call.finish();
        assert.equal(w.rows(), purchaseRows);
        assert.deepEqual(await w.durable.get(lane), retained);
        assert.equal(retained.hash, next.hash);
      }
      assert.deepEqual(result, { confirms: [hash], broadcasts: [] });
      x.relays.unshift(result);
      x.effects(next ? [hash, next.hash] : [hash], next ? [next.hash] : []);
      assert.equal((await x.history()).filter(r => r.state === 'signed' && JSON.parse(Buffer.from(r.bytes, 'base64')).hash === hash).length, 1);
    });
  }
}
