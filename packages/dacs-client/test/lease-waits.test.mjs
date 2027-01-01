import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayFixture, sha } from './helpers/lease-relay.mjs';
const { openKeylessInnerTransport } = await import('../src/wallet/keyless-inner-transport.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
const { SDK_GAS_OS, signedFeesOs } = await import('../src/wallet/signed-write-fees.mjs');

const flush = () => new Promise(resolve => setImmediate(resolve));
const observe = promise => {
  const result = {};
  result.done = promise.then(value => { result.value = value; }, error => { result.error = error; });
  return result;
};
const clock = t => t.mock.timers.enable({ apis:['setTimeout','setInterval'] });

test('relay validates the signal on both waits and keeps wallet requests separate from host options', async t => {
  const { wallet, node } = await relayFixture(t), own = wallet();
  const { binding } = await own.bind();
  for (const wait of [options => own.bind(options), options => own.lease(null, options, binding)]) {
    for (const options of [{signal:{}}, {signal:null}, {signal:Object.create(AbortSignal.prototype)}, {currentAuthorization:() => true}]) {
      await assert.rejects(wait(options), { code:'invalid_params' });
    }
    const reason = new Error('cancelled before queueing');
    await assert.rejects(wait({ signal:AbortSignal.abort(reason) }), e => e === reason);
  }
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
});

for (const phase of ['bind','signature']) {
  for (const end of ['abort','timeout']) {
    test(phase + ' ' + end + ' behind another wallet releases a late grant without issuing a lease', async t => {
      const { wallet, node, rows } = await relayFixture(t), own = wallet(), other = wallet();
      const { binding } = await own.bind(), { transfer } = await own.payment();
      const holder = await other.lease(), controller = new AbortController(), options = { signal:controller.signal };
      const before = structuredClone(rows), calls = node.calls.length;
      clock(t);
      const waiting = observe(phase === 'bind' ? own.bind(options) : own.lease(transfer, options, binding));
      try {
        await flush();
        if (end === 'abort') controller.abort(new Error('left queue'));
        else {
          t.mock.timers.tick(9999);
          await flush();
          assert.equal(waiting.error, undefined);
          t.mock.timers.tick(1);
        }
        await flush();
        if (end === 'abort') assert.equal(waiting.error, controller.signal.reason);
        else assert.equal(waiting.error?.code, 'binding_busy');
      } finally {
        assert.deepEqual(await other.give(holder.leaseId), { ended:true });
        await waiting.done;
        await flush();
        t.mock.timers.reset();
      }
      assert.equal(node.calls.length, calls);
      assert.deepEqual(rows, before);
      const next = await own.lease(transfer);
      assert.deepEqual(await own.give(next.leaseId), { ended:true });
      assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
    });
  }
}

async function settling(t) {
  const world = await relayFixture(t), { wallet, node } = world, own = wallet();
  const { tx, transfer } = await own.payment(), { leaseId, binding } = await own.lease(transfer);
  const answer = await own.confirm(tx);
  await own.claim(leaseId, tx.hash);
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  node.intercept = async ({ body }) => {
    if (body?.params[0]?.message === 'getTransactionStatus') { reached.resolve(); await resume.promise; }
  };
  const sending = own.broadcast(answer);
  await Promise.race([reached.promise, sending.then(() => assert.fail('no inclusion read'))]);
  return { ...world, own, tx, binding, finish:async () => { resume.resolve(); await sending; } };
}

test('same-wallet waits expire unknown, another wallet proceeds, and a completed wait identifies the only send', async t => {
  const { wallet, own, node, binding, tx, finish } = await settling(t);
  let next;
  try {
    const other = wallet(), holder = await other.lease();
    assert.deepEqual(await other.give(holder.leaseId), { ended:true });
    clock(t);
    const bind = observe(own.bind()), lease = observe(own.lease(null, undefined, binding));
    await flush();
    t.mock.timers.tick(10000);
    await flush();
    t.mock.timers.reset();
    assert.deepEqual([bind.error?.code, lease.error?.code], ['outcome_unknown','outcome_unknown']);
    next = observe(own.bind());
    await flush();
    assert.equal(next.value, undefined);
  } finally { await finish(); }
  await next.done;
  assert.deepEqual(next.value?.pending, { hash:tx.hash, nonce:tx.content.nonce, stage:'broadcast-accepted' });
  await assert.rejects(own.lease(null, undefined, binding), { code:'outcome_unknown' });
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [1, 1]);
});

for (const matches of [true, false]) {
  test('a waiting bind checks the earlier inclusion before returning an empty lane, matching=' + matches, async t => {
    const { own, tx, rows, node, finish } = await settling(t);
    const bind = observe(own.bind());
    await flush();
    const prior = rows.get(own.lane), { network, chainIdentity } = prior.networkBinding;
    const receipt = { hash: matches ? tx.hash : 'a'.repeat(64), nonce: tx.content.nonce, payer: own.address,
      payee: tx.content.to, amount: tx.content.amount, network, chainIdentity, blockNumber: 7, blockHash: 'b'.repeat(64),
      attribution: 'tuple-only', finality: 'not-established', commitmentOnChain: false };
    const observed = { ...prior, stage: 'observed', receipt };
    rows.set(own.lane, observed);
    rows.set('devnet/native-transfer/' + tx.hash, structuredClone(observed));
    await finish();
    await bind.done;
    if (matches) assert.equal(bind.value?.pending, null);
    else assert.equal(bind.error?.code, 'outcome_unknown');
    assert.deepEqual([node.confirms.length, node.broadcasts.length], [1, 1]);
  });
}

test('a same-wallet waiter cannot treat a missing earlier row as an empty lane', async t => {
  const { own, rows, node, finish, binding } = await settling(t);
  const bind = observe(own.bind()), lease = observe(own.lease(null, undefined, binding));
  await flush();
  rows.delete(own.lane);
  await finish();
  await Promise.all([bind.done, lease.done]);
  assert.deepEqual([bind.error?.code, lease.error?.code], ['outcome_unknown','outcome_unknown']);
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [1, 1]);
});

test('queued reopen is unavailable before RPC authentication and a late grant never dispatches', async t => {
  const { wallet, rows, node, owner, options } = await relayFixture(t), own = wallet();
  const grants = createReopenGrants();
  const { inner } = await openKeylessInnerTransport(options, { innerOptions:{ reopenGrants:grants } });
  t.after(() => inner.close());
  const { tx } = await own.payment(), operationId = 'test-withheld', lane = own.lane;
  const artifactHash = sha(JSON.stringify(tx)), bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
  const debitOs = String(signedFeesOs(tx.content.transaction_fee) + SDK_GAS_OS);
  for (const state of ['signed','dispatch-started','dispatch-withheld']) {
    rows.set(['eb',encodeURIComponent(lane),artifactHash,'p1',state].join('/'),
      { state, operationId, lane, kind:'native', paidWrite:true, debitOs, artifactHash, bytes, passId:'p1', pinVersion:options.admission.binding.profile.pinVersion });
  }
  const scope = { operationId, lane, hash:tx.hash };
  assert.equal((await inner.reopenEligibility(scope)).status, 'never-transmitted');
  const held = await owner.acquireConnectionFence(), before = structuredClone(rows);
  let signatures = 0;
  clock(t);
  const request = { capability:grants.register(scope), signRpc:async () => { signatures++; throw new Error('unexpected authentication'); } };
  const waiting = observe(inner.reopenWithheldBroadcast(request));
  try {
    await flush();
    t.mock.timers.tick(10000);
    await flush();
    assert.equal(waiting.error?.code, 'unavailable');
  } finally { held.release(); await waiting.done; await flush(); t.mock.timers.reset(); }
  await assert.rejects(inner.reopenWithheldBroadcast(request), { code:'reopen_capability_invalid' });
  assert.deepEqual(rows, before);
  assert.deepEqual([signatures, node.confirms.length, node.broadcasts.length], [0, 0, 0]);
});
