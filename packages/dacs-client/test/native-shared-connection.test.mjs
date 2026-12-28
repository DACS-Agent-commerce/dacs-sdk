// Wallets that share one node connection. A payment that waits for its block does not hold the connection, so another wallet goes on in
// that time; a write of the same wallet waits for it. In every order of two payments each one goes out at most once, and one account
// number is used once. The real transport, boundary and journal run against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { settleUntil } from './helpers/effect-boundary-fixture.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const json = answer => new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
const ok = response => json({ result: 200, response, require_reply: false, extra: null });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitUntil = async (condition, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await wait(5);
  assert.ok(condition(), 'the expected state was not reached');
};
// The answer or refusal code of `promise`, or 'waiting' when there is none after ten seconds.
const within = async promise => {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, 10_000, 'waiting'); });
  try { return await Promise.race([promise.then(value => value, error => error.code), late]); } finally { clearTimeout(timer); }
};

// One transport and a node that keeps an account number per wallet and puts a payment in a block only after `include(hash)`.
async function sharedWorld(t, transport = {}) {
  const w = nativeWorld(t, { bound: await bindFixture() }), numbers = new Map(), blocks = new Set();
  const fetchImpl = async (url, init) => {
    const call = JSON.parse(init.body).params[0];
    const held = shared.onRead?.(call);
    if (held) await held;
    if (call.message === 'getAddressNonce') return ok(numbers.get(call.data.address) ?? 0);
    if (call.message === 'getTransactionStatus' && !blocks.has(call.data.hash)) return ok({ state: 'pending' });
    if (call.extra === 'broadcastTx') { const { from, nonce } = call.data.response.data.transaction.content; numbers.set(from, nonce); }
    return w.node.fetch(url, init);
  };
  w.open({}, { fetchImpl, inclusionWaitMs: 60_000, inclusionPollMs: 5, sleep: () => wait(5), ...transport });
  const shared = { w, sent: w.node.broadcasts, include: hash => blocks.add(hash), onRead: null };
  return shared;
}

// A wallet with a key of its own on the shared transport.
function wallet({ w }) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = `0x${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
  const signText = text => sign(null, Buffer.from(text, 'utf8'), privateKey).toString('hex');
  let stamp = Date.now() + 60_000;
  const auth = () => { const identity = `ed25519:${address}`, timestamp = String(stamp++); return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) }; };
  const own = {
    address, auth,
    transfer(nonce, amountOs) {
      const content = JSON.parse(JSON.stringify(w.signedTransfer(nonce, amountOs).content).replaceAll(w.address, address)), hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    },
    bind: () => w.transport().binding({ phase: 'bind', address }),
    lease: binding => w.transport().binding({ phase: 'signature', address, binding }),
    release: leaseId => w.transport().binding({ phase: 'release', address, leaseId }),
    confirm: tx => w.transport().rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] }, auth()),
    async send(leaseId, tx, confirmation) {
      await w.transport().binding({ phase: 'broadcast', address, leaseId, hash: tx.hash });
      return w.transport().rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, auth());
    },
    // A whole payment, as the page's wallet runs it: an unfinished write of the wallet ends it. `at(step)` runs before each step.
    async pay(tx, at = async () => {}) {
      await at('bind');
      const { binding, pending } = await own.bind();
      if (pending) throw Object.assign(new Error('an issued write needs its readback'), { code: 'outcome_unknown' });
      await at('signature');
      const { leaseId } = await own.lease(binding);
      try {
        await at('confirmation');
        const confirmation = await own.confirm(tx);
        await at('broadcast');
        return await own.send(leaseId, tx, confirmation);
      } finally { await own.release(leaseId); }
    },
  };
  return own;
}

test('while a payment waits for its block, another wallet binds, signs and sends within ten seconds, and each payment goes out once', async t => {
  const shared = await sharedWorld(t), [first, second] = [wallet(shared), wallet(shared)];
  const one = first.transfer(1), two = second.transfer(1);
  const waiting = first.pay(one);
  await settleUntil(() => shared.sent.length === 1);
  shared.include(two.hash);
  const answer = await within(second.pay(two));
  assert.equal(answer.result, 200, `the other wallet's payment: ${answer}`);
  assert.equal(answer.writeProof.disposition, 'included');
  shared.include(one.hash);
  assert.equal((await waiting).writeProof.disposition, 'included');
  assert.deepEqual(shared.sent, [one.hash, two.hash]);
});

test('a wallet binds while the inclusion proof of another one\'s payment is read, and that payment keeps its proof', async t => {
  const shared = await sharedWorld(t), [first, second] = [wallet(shared), wallet(shared)], one = first.transfer(1);
  const waiting = first.pay(one);
  await settleUntil(() => shared.sent.length === 1);
  let reached = false, go;
  const held = new Promise(resolve => { go = resolve; });
  shared.onRead = call => { if (!reached && call.message === 'getBlockByNumber') { reached = true; return held; } return undefined; };
  shared.include(one.hash);
  await waitUntil(() => reached);
  const bound = await within(second.bind());
  assert.equal(bound?.pending, null, `the other wallet's binding: ${bound}`);
  go();
  assert.equal((await waiting).writeProof.disposition, 'included');
});

test('a wallet that asks to bind while another one signs hears binding_busy within ten seconds, with nothing kept, and binds once the connection is free', async t => {
  const shared = await sharedWorld(t), [first, second] = [wallet(shared), wallet(shared)];
  const { leaseId } = await first.lease((await first.bind()).binding);
  const rows = JSON.stringify(await shared.w.journalEntries());
  const heard = await within(second.bind()), kept = JSON.stringify(await shared.w.journalEntries());
  const later = second.bind();
  await wait(1000);
  await first.release(leaseId);
  assert.equal((await within(later)).pending, null);
  assert.equal(heard, 'binding_busy');
  assert.equal(kept, rows);
});

test('two wallets that pay at once each send their payment once, whichever comes first', async t => {
  for (const order of [[0, 1], [1, 0]]) {
    const shared = await sharedWorld(t), wallets = [wallet(shared), wallet(shared)], payments = wallets.map(own => own.transfer(1));
    for (const { hash } of payments) shared.include(hash);
    const answers = await Promise.all(order.map(index => within(wallets[index].pay(payments[index]))));
    assert.deepEqual(answers.map(({ result }) => result), [200, 200]);
    assert.deepEqual([...shared.sent].sort(), payments.map(({ hash }) => hash).sort());
  }
});

// The same wallet in two places: the second payment, or the same one again, starts before a step of the first or while it waits for its block.
for (const [name, again] of [['another payment with the same account number', false], ['the same payment', true]]) {
  for (const start of ['signature', 'confirmation', 'broadcast', 'wait', 'after']) {
    test(`one wallet sends one of two payments when ${name} starts ${{ wait: 'while the first waits for its block', after: 'after the first' }[start] ?? `before the ${start} of the first`}`, async t => {
      const shared = await sharedWorld(t), own = wallet(shared), one = own.transfer(1), two = again ? one : own.transfer(1, '2600000000');
      let other;
      const begin = () => { other = within(own.pay(two)); };
      const first = within(own.pay(one, async step => { if (step === start) { begin(); await wait(50); } }));
      if (start === 'wait') { await settleUntil(() => shared.sent.length === 1); begin(); await wait(50); }
      shared.include(one.hash);
      shared.include(two.hash);
      const answers = [await first];
      if (start === 'after') begin();
      answers.push(await other);
      assert.equal(shared.sent.length, 1, `sent ${shared.sent.length}`);
      assert.equal(answers.filter(answer => answer?.result === 200).length, 1);
      assert.ok(answers.every(answer => answer !== 'waiting'));
    });
  }
}

// A confirmed payment with its check before the broadcast done. `stopCheck()` starts another such check that stops at a node read until `go()`.
async function readyPayment(t) {
  const shared = await sharedWorld(t), own = wallet(shared), one = own.transfer(1), { fence } = shared.w;
  const { leaseId } = await own.lease((await own.bind()).binding), confirmation = await own.confirm(one);
  const check = () => shared.w.transport().binding({ phase: 'broadcast', address: own.address, leaseId, hash: one.hash });
  const broadcast = () => shared.w.transport().rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, own.auth());
  const stopCheck = async () => {
    let reached = false, go;
    const held = new Promise(resolve => { go = resolve; });
    shared.onRead = call => { if (reached || call.message !== 'getBlockByNumber') return undefined; reached = true; return held; };
    const ended = check();
    await waitUntil(() => reached);
    return { go, ended };
  };
  await check();
  return { shared, own, one, fence, check, broadcast, stopCheck, released: fence.released };
}

test('a broadcast refused while another call runs under its lease leaves the connection to that call, which frees it at its end', async t => {
  const { shared, fence, check, broadcast, stopCheck, released } = await readyPayment(t), { go, ended } = await stopCheck();
  await assert.rejects(broadcast(), { code: 'binding_busy' });
  assert.equal(fence.released, released, 'the other call still runs on the connection');
  await assert.rejects(check(), { code: 'network_binding_required' });
  go();
  await ended;
  await settleUntil(() => fence.released === released + 1);
  assert.deepEqual(shared.sent, []);
  assert.equal((await within(wallet(shared).bind())).pending, null);
});

test('a payment that waits for its block leaves the connection to another call under its lease, and goes out once', async t => {
  const { shared, one, fence, broadcast, stopCheck, released } = await readyPayment(t);
  let answered;
  const answer = new Promise(resolve => { answered = resolve; });
  shared.onRead = call => (call.extra === 'broadcastTx' ? answer : undefined);
  const waiting = broadcast();
  await wait(200);
  const { go, ended } = await stopCheck();
  answered();
  await settleUntil(() => shared.sent.length === 1);
  await wait(200);
  const during = fence.released;
  go();
  await ended;
  await settleUntil(() => fence.released === released + 1);
  shared.include(one.hash);
  assert.equal((await waiting).writeProof.disposition, 'included');
  assert.equal(during, released, 'the other call still ran on the connection');
  assert.equal(fence.released, released + 1);
  assert.deepEqual(shared.sent, [one.hash]);
});

test('a second broadcast under one lease is refused while the first waits for its block, and the wallet\'s next write still waits for that', async t => {
  const { shared, one, broadcast } = await readyPayment(t);
  const calls = [broadcast(), broadcast()], codes = calls.map(call => call.then(({ result }) => result, ({ code }) => code));
  assert.notEqual(await within(Promise.race(codes)), 200);
  let bound;
  const next = shared.w.transport().binding({ phase: 'bind', address: one.content.from }).then(answer => { bound = answer; });
  await wait(300);
  const during = bound;
  shared.include(one.hash);
  await next;
  assert.equal(during, undefined, 'the next write waits for the payment\'s block');
  assert.equal(bound.pending?.hash, one.hash);
  assert.equal((await Promise.all(codes)).filter(code => code === 200).length, 1);
  assert.deepEqual(shared.sent, [one.hash]);
});

test('a second broadcast under one lease does not go out once the first is refused', async t => {
  const { shared, fence, broadcast, released } = await readyPayment(t);
  let failed = false;
  shared.onRead = call => {
    if (failed || call.message !== 'getAddressNonce') return undefined;
    failed = true;
    return Promise.reject(new Error('TEST unanswered number read'));
  };
  const codes = (await Promise.allSettled([broadcast(), broadcast()])).map(({ status, reason }) => (status === 'rejected' ? reason.code : status));
  assert.ok(failed && !codes.includes('fulfilled'), JSON.stringify(codes));
  assert.equal(codes[1], 'network_binding_required');
  assert.deepEqual(shared.sent, []);
  assert.equal(fence.released, released + 1);
});

test('a write of the same wallet waits for a payment that waits for its block, and then finds it finished', async t => {
  const shared = await sharedWorld(t), own = wallet(shared), one = own.transfer(1);
  const waiting = own.pay(one);
  await settleUntil(() => shared.sent.length === 1);
  let bound;
  const next = own.bind().then(answer => { bound = answer; });
  await wait(200);
  assert.equal(bound, undefined);
  shared.include(one.hash);
  await waiting;
  await next;
  assert.equal(bound.pending?.hash, one.hash);
});

test('a queued bind is bounded while a read holds the connection without a lease', async t => {
  let time = 0, release, reading = false;
  const shared = await sharedWorld(t, { monotonicNow: () => time });
  const held = new Promise(resolve => { release = resolve; });
  shared.onRead = call => {
    if (call.message === 'getBlockByNumber') { reading = true; return held; }
  };
  const first = wallet(shared).bind();
  await settleUntil(() => reading);
  const second = wallet(shared), acquired = shared.w.fence.acquired;
  const queued = within(second.bind());
  await settleUntil(() => shared.w.fence.acquired > acquired);
  time += 5000;
  let answer;
  try { answer = await queued; } finally { release(); }
  await first;
  assert.equal(answer, 'binding_busy');
  assert.equal((await within(second.bind())).pending, null);
  assert.deepEqual(shared.sent, []);
});

test('a confirmation waiting on its intent stops when the broadcast ends its lease', async t => {
  const { shared, own, one, broadcast } = await readyPayment(t);
  const journal = shared.w.journal(), get = journal.get;
  let deny, resume, reading = false, confirming = false;
  const number = new Promise((resolve, reject) => { deny = reject; });
  const intent = new Promise(resolve => { resume = resolve; });
  shared.onRead = call => {
    if (call.message === 'getAddressNonce') { reading = true; return number; }
  };
  const sending = assert.rejects(broadcast());
  await settleUntil(() => reading);
  journal.get = async key => {
    if (key === `devnet/native-transfer/${one.hash}`) { confirming = true; await intent; }
    return get(key);
  };
  const answer = within(own.confirm(one));
  await settleUntil(() => confirming);
  deny(new Error('TEST-number-unavailable'));
  await sending;
  resume();
  assert.equal(await answer, 'network_binding_required');
  assert.equal(shared.w.node.confirms, 1);
  assert.deepEqual(shared.sent, []);
});
