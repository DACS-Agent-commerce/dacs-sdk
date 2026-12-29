// One real buyer session at a time, with its own scripted node, durable journal and counting key.
import assert from 'node:assert/strict';
import test from 'node:test';
import { agreementRequest, networkInfo, ok } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';

const { PAID_APPROVAL_MS } = await import('../src/wallet/paid-approval.mjs');
const { walletLane } = await import('../src/wallet/wallet-lane.mjs');
const feeCeilingOs = '50000000000', nextJob = '01M5YKPJG0248H248H248H248J';

async function open(t, previous) {
  const file = previous?.file ?? keystoreDir(t).file();
  if (previous) {
    await previous.close();
    previous.passOwner.close();
    t.mock.restoreAll();
  }
  let stopped = false;
  const w = await keystoreWorld(t, file, { stopped: () => stopped }, { path: previous?.path });
  const counts = await buildCountingSigns(t, w);
  return Object.assign(w, { file, counts, stop() { stopped = true; } });
}

async function prepare(w, request) {
  const { session, clock } = w;
  const preview = await session.preparePaidWrite(request, { feeCeilingOs });
  const paidApproval = await session.authorizePaidWrite(preview.prepared, preview.content);
  return async (steps = {}) => {
    const fence = await w.passOwner.acquireConnectionFence();
    try {
      const pass = session.effectPass({ fence, feeCeilingOs, deadline: clock.now() + 10_000,
        refreshAuthority() {}, synchronousChecks: [], ...steps, finalStop: () => steps.finalStop?.(fence) });
      return await session.runInEffectPass(pass, () => session.wallet.request(request, { paidApproval }));
    } finally { fence.release(); }
  };
}

function observeTake(t, w, afterTake) {
  const { journal } = w, { put } = journal;
  t.mock.method(journal, 'put', async (key, row) => {
    await put(key, row);
    if (row.stage === 'request-taken') {
      w.take = { key, row };
      afterTake?.();
    }
  });
}

function effects({ counts, node }) {
  return [counts.inSign, node.confirms.length, node.broadcasts.length];
}

async function checkClosed(w) {
  assert.deepEqual(effects(w), [0, 0, 0]);
  const { key, row } = w.take;
  const end = { stage: 'key-closed', requestHash: row.requestHash, reason: 'key-never-called' };
  assert.deepEqual(await w.journal.get(key), end);
  return { key, end };
}

// Request one admits the wallet before take. Requests 2–16 prepare the signature, 17 is the gate's head.
const waits = ['take', 'take readback', 'provider lock', ...Array.from({ length: 16 }, (_, i) => i + 2), 'authority', 'final stop'];
for (const wait of waits) for (const restart of [false, true]) {
  test('CREATE deadline at ' + wait + ' frees the wallet ' + (restart ? 'after restart' : 'in session'), async t => {
    const w = await open(t), request = await agreementRequest(w), send = await prepare(w, request);
    const { journal, node, clock } = w, { get } = journal;
    const lane = walletLane({ ...w.session.transport.pins, address: request.params[0].transaction.content.from });
    let expired = false, calls = 0;
    function reach(point) {
      if (!expired && point === wait) {
        expired = true;
        clock.advance(1001);
      }
    }
    // Leave one second for the pass without timing out the individual provider reads.
    observeTake(t, w, () => { if (!expired) clock.advance(9000); reach('take'); });
    t.mock.method(journal, 'get', async key => {
      const value = await get(key);
      if (w.take && key === w.take.key) reach('take readback');
      if (w.take && key === lane) reach('provider lock');
      return value;
    });
    node.intercept = () => { reach(++calls); return null; };
    const answer = await send({ refreshAuthority() { reach('authority'); }, finalStop() { reach('final stop'); } });
    assert.equal(expired, true);
    assert.equal(answer.success, false);
    assert.equal(answer.error.code, wait === 17 ? 'upstream_unavailable' : wait === 'final stop' ? 'stop_check_timeout' : 'tp1_authority_timeout');
    const { key, end } = await checkClosed(w);
    node.intercept = null;
    assert.equal((await send()).error.code, 'paid_approval_used');

    const next = restart ? await open(t, w) : w;
    assert.deepEqual(await next.journal.get(key), end);
    const fresh = await agreementRequest(next, { jobId: nextJob });
    assert.equal(fresh.params[0].transaction.content.from, request.params[0].transaction.content.from);
    const sendFresh = await prepare(next, fresh);
    const sent = await sendFresh();
    assert.equal(sent.success, true, JSON.stringify(sent.error));
    assert.equal((await sendFresh()).error.code, 'paid_approval_used');
    assert.deepEqual(effects(next), [1, 1, 1]);
    assert.deepEqual(await next.journal.get(key), end);
  });
}

for (const [fault, code] of [
  ['domain at entry', 'paid_approval_mismatch'], ['provider domain', 'paid_approval_mismatch'],
  ['changed fees', 'paid_approval_mismatch'], ['provider nonce', 'stale_plan'],
  ['stop', 'writes_stopped'], ['approval expiry', 'paid_approval_expired'], ['lost fence', 'effect_pass_invalid'],
]) {
  test('CREATE keeps the refusal and ends its own take on ' + fault, async t => {
    const w = await open(t), send = await prepare(w, await agreementRequest(w));
    observeTake(t, w);
    let infos = 0;
    w.node.intercept = ({ body }) => {
      const message = body?.params[0]?.message;
      if (message === 'getNetworkInfo') {
        infos++;
        if ((fault === 'domain at entry' && infos === 1) || (fault === 'provider domain' && infos === 2)) {
          return Response.json(networkInfo(w.node, { signatureDomain: { activated: true } }));
        }
      }
      if (fault === 'changed fees' && message === 'getNetworkParameters') return Response.json(ok({ networkFee: 2, rpcFee: 0, additionalFee: 0 }));
      if (fault === 'provider nonce' && message === 'getAddressNonce') return Response.json(ok(1));
      return null;
    };
    if (fault === 'approval expiry') w.clock.advance(PAID_APPROVAL_MS - 1);
    const answer = await send({ finalStop(fence) {
      if (fault === 'stop') w.stop();
      if (fault === 'approval expiry') w.clock.advance(1);
      if (fault === 'lost fence') fence.release();
    } });
    assert.equal(answer.error.code, code);
    await checkClosed(w);
  });
}

for (const fault of ['take save', 'close save', 'replacement', 'key lock', 'key row read', 'key save', 'inside key']) {
  test('CREATE stays held across restart on ' + fault, async t => {
    const w = await open(t), request = await agreementRequest(w), send = await prepare(w, request);
    const { journal } = w, { put, get, compareAndPut, withWalletLock } = journal;
    const lane = walletLane({ ...w.session.transport.pins, address: request.params[0].transaction.content.from });
    let held, key, injected = 0, closeLocks = 0, closes = 0, atGate = false;
    function fail() { injected++; throw new Error('test ' + fault); }
    t.mock.method(journal, 'withWalletLock', async (name, work) => {
      if (atGate && name === lane) closeLocks++;
      if (atGate && fault === 'key lock' && !injected) fail();
      return withWalletLock(name, work);
    });
    t.mock.method(journal, 'put', async (name, row) => {
      if (row.stage === 'key-called' && fault === 'key save') fail();
      await put(name, row);
      if (row.stage === 'request-taken') {
        key = name;
        held = row;
        if (fault === 'take save') fail(); // committed but not acknowledged to this permit
      }
      if (row.stage === 'key-called') held = row;
    });
    t.mock.method(journal, 'get', async name => {
      if (atGate && name === key && fault === 'key row read' && !injected) fail();
      return get(name);
    });
    t.mock.method(journal, 'compareAndPut', async (name, expected, end, locks) => {
      closes++;
      if (fault === 'close save') fail();
      if (fault === 'replacement') {
        injected++;
        held = { ...held, requestId: 'another-take' };
        await put(name, held);
      }
      return compareAndPut(name, expected, end, locks);
    });
    if (fault === 'inside key') w.counts.atKey = () => { injected++; w.clock.advance(10_001); };
    const closing = fault === 'close save' || fault === 'replacement';
    const answer = await send({ finalStop() {
      atGate = true;
      if (closing) w.clock.advance(10_001);
    } });
    assert.equal(answer.success, false);
    if (closing) assert.equal(answer.error.code, 'paid_approval_used');
    assert.equal(injected, 1);
    assert.deepEqual([closeLocks, closes], closing ? [1, 1] : [0, 0]);
    assert.equal(held.stage, fault === 'inside key' ? 'key-called' : 'request-taken');
    assert.deepEqual(await journal.get(key), held);
    assert.deepEqual(effects(w), [fault === 'inside key' ? 1 : 0, 0, 0]);

    const next = await open(t, w);
    assert.deepEqual(await next.journal.get(key), held);
    const retry = await prepare(next, request);
    assert.equal((await retry()).error.code, 'paid_approval_used');
    assert.deepEqual(effects(next), [0, 0, 0]);
    assert.deepEqual(await next.journal.get(key), held);
  });
}
