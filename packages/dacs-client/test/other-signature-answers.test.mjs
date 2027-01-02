import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { networkInfoBeforeNonceFork, releaseNetworkInfo } from './helpers/network-info.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { passiveNativeWorld } from './helpers/passive-native-world.mjs';
import { createDevnetNativeTransport } from '../src/wallet/devnet-native-transport.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import {
  BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, releasePayment, sendPayment, signPayment,
} from './helpers/native-payment-relay.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { readBackOtherSigned } = await import('../src/devnet-demo/issued-readback.mjs');

const WINDOW = 16;
const waiting = 'awaiting_inclusion';
const ended = 'never_executed';
const status = response => ({ result: 200, response, require_reply: false, extra: null });
const row = value => [value?.stage, value?.closing?.block?.number, value?.failure];
const complete = at => ['failed', at, { blockNumber: at, nonceFence: 1 }];

// Confirmed blocks can be reused on one connection. Each case has its own chain, so each has its own connection.
let connections = 0;

async function purchase(t, { twice = true, send = true, spend = true, reviewed = true, buyerWallet } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, buyerWallet });
  const connection = `TEST-answers-${++connections}`;
  w.native.context.connectionId = connection;
  const p = await w.issue('TEST-payment', { createNonce: 1, deadline: NOW + 1_800_000 });
  const chain = createReferenceBlockNode({ reviewed, address: w.wallet.address, signHex: w.wallet.signHex, notFoundMode: '404' });
  chain.number = 1;
  const own = await signPayment(w, p, { change: { reference_block: 100 } });
  const other = twice ? await signPayment(w, p, { change: { reference_block: 99 } }) : undefined;
  assert.equal(own.tx.content.nonce, 2);
  if (other) {
    assert.equal(other.tx.content.nonce, 2);
    assert.notEqual(other.hash, own.hash);
  }

  const relay = openPaymentRelay(w.durable, {
    nonce: () => 1,
    broadcastReply: () => Response.json(status(null)),
  });
  const confirmed = other ?? own;
  try {
    if (other || !send) {
      const lease = await leasePayment(relay, confirmed);
      try { await confirmPayment(relay, confirmed); }
      finally { await releasePayment(relay, confirmed, lease); }
    }
    if (send) await sendPayment(relay, own);
    assert.deepEqual(relay.confirms, other ? [other.hash, own.hash] : [own.hash]);
    assert.deepEqual(relay.broadcasts, send ? [own.hash] : []);
  } finally { await relay.transport.close(); }
  let spent;
  if (spend) {
    spent = chain.spend();
    w.chainNonce = 2;
  }
  const reads = [];
  w.readNode = async (message, data) => {
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    if (data?.hash) reads.push([message, data.hash]);
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    return Response.json(answer);
  };
  const operation = { accountId: w.accountId, operationId: p.operationId };
  const lane = nativeWalletLaneKey(w.native.source.pins, own.address);
  const intent = tx => tx && w.durable.get('devnet/native-transfer/' + tx.hash);
  const rows = async () => ({ reported: await intent(own), earlier: await intent(other), lane: await w.durable.get(lane) });
  const before = await rows();
  assert.equal(before.earlier, undefined);
  if (send) {
    assert.deepEqual(row(before.reported), ['broadcast-answered', undefined, undefined]);
    assert.deepEqual(before.lane, before.reported);
  } else assert.equal(before.reported, undefined);

  async function record(step, outcome) {
    const current = await rows();
    t.diagnostic(JSON.stringify([step, chain.head, ...row(current.reported), ...row(current.earlier), outcome, w.operation(p).status]));
    assert.equal(w.sends(), 0);
    assert.deepEqual(chain.broadcasts, []);
    return current;
  }
  async function check(height, expected, tx = own) {
    assert.ok(height >= chain.head);
    chain.later(height - chain.head);
    const { verification } = await w.service.verifyDeal({ ...operation, txHash: tx.hash });
    const current = await record(tx === own ? 'verify reported' : 'verify other', verification.outcome);
    assert.equal(verification.outcome, expected);
    if (tx === other) assert.equal(verification.txHash, other.hash);
    return current;
  }
  async function restart() {
    const saved = await rows();
    await w.restart();
    w.native.context.connectionId = connection;
    assert.deepEqual(await record('restart', 'reopened'), saved);
  }
  let attempts = 0;
  async function refused() {
    const saved = await rows();
    await assert.rejects(w.service.cancel(operation), { code: 'invalid_state' });
    await record('cancel', 'invalid_state');
    await assert.rejects(w.handOff('TEST-blocked-' + ++attempts, { createNonce: 1 }), { code: 'unresolved_payment' });
    w.chainNonce = chain.number;
    assert.deepEqual(await record('same number', 'unresolved_payment'), saved);
    assert.deepEqual(w.history(p).filter(e => ['payment_handoff', 'cancelled'].includes(e.type)).map(e => e.type), ['payment_handoff']);
  }
  return { w, p, own, other, spent, chain, reads, before, rows, record, check, restart, refused, operation };
}

test('one signature starts at 111 and ends at 127 without another hash lookup', async t => {
  const { own, spent, reads, check, before } = await purchase(t, { twice: false });
  assert.deepEqual(await check(110, waiting), before);
  const started = await check(111, waiting);
  assert.deepEqual(row(started.reported), ['broadcast-answered', 111, undefined]);
  assert.deepEqual(started.lane, started.reported);
  assert.deepEqual(row((await check(126, waiting)).reported), row(started.reported));
  const finished = await check(127, ended);
  assert.deepEqual(row(finished.reported), complete(111));
  assert.deepEqual(finished.lane, finished.reported);
  // Besides its own hash, only the transaction that used the account number is looked up.
  assert.deepEqual([...new Set(reads.map(([, hash]) => hash))], [own.hash, spent]);
});

for (const mode of ['uninterrupted', 'restart before answer', 'restart during other proof', 'long silence', 'refusals across restart']) {
  test('no answer then recovery: ' + mode, async t => {
    const { other, chain, check, before, record, refused, restart } = await purchase(t);
    let silent = true, attempts = 0;
    chain.reply = (message, data) => {
      if (silent && data?.hash === other.hash) {
        attempts++;
        throw new Error('TEST no answer');
      }
    };
    assert.deepEqual(await record('before silence', 'held'), before);
    const heights = mode === 'long silence' ? [111, 127, 143, 159, 191, 239] : [111, 112, 113];
    for (const height of heights) {
      const was = attempts;
      assert.deepEqual(await check(height, waiting), before);
      assert.ok(attempts > was);
      if (height === 112) {
        if (mode === 'restart before answer') await restart();
        if (mode === 'refusals across restart') {
          await refused();
          await restart();
          await refused();
        }
      }
    }
    silent = false;
    const start = chain.head;
    const first = await check(start, waiting);
    assert.deepEqual(row(first.earlier), ['failed', start, { unsent: true }]);
    assert.deepEqual([first.reported, first.lane], [before.reported, before.lane]);
    if (mode === 'restart during other proof') await restart();
    const next = start + WINDOW;
    assert.deepEqual(row((await check(next - 1, waiting)).earlier), row(first.earlier));
    const second = await check(next, waiting);
    assert.deepEqual(row(second.earlier), complete(start));
    assert.deepEqual(row(second.reported), ['broadcast-answered', next, undefined]);
    assert.deepEqual(second.lane, second.reported);
    await check(next + WINDOW - 1, waiting);
    const final = await check(next + WINDOW, ended);
    assert.deepEqual([row(final.earlier), row(final.reported)], [complete(start), complete(next)]);
    assert.deepEqual(final.lane, final.reported);
  });
}

test('the first answer can prove payment by the other signature during silence', async t => {
  const { w, p, other, chain, before, check, operation } = await purchase(t, { spend: false });
  let silent = true;
  chain.reply = (message, data) => {
    if (silent && data?.hash === other.hash) throw new Error('TEST no answer');
  };
  assert.deepEqual(await check(111, waiting), before);
  // This node confirms the payment after its last legal block.
  chain.later(1);
  chain.record(other.tx, 'confirmed');
  w.chainNonce = chain.number = 2;
  assert.deepEqual(await check(113, waiting), before);
  silent = false;
  await check(113, 'verified', other);
  assert.equal(w.operation(p).status, 'settled_verified');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, other.hash);
  await assert.rejects(w.service.cancel(operation), { code: 'invalid_state' });
  assert.deepEqual(w.history(p).filter(e => ['payment_handoff', 'settled_verified', 'cancelled'].includes(e.type))
    .map(e => e.type), ['payment_handoff', 'settled_verified']);
  assert.equal(w.sends(), 0);
});

test('pending: the reported proof alone never frees, cancels or starts a purchase', async t => {
  const { w, p, other, chain, check, refused, operation, record } = await purchase(t);
  let pending = true;
  chain.reply = (message, data) => {
    if (pending && message === 'getTransactionStatus' && data.hash === other.hash) return status({ state: 'pending' });
  };
  const othersEnded = () => readBackOtherSigned(w.native.source, w.operation(p), w.coordinates.get(p.operationId));
  for (const height of [112, 127, 128, 144]) {
    const state = await check(height, waiting);
    assert.equal(state.earlier, undefined);
    assert.deepEqual(row(state.reported), height < 128 ? ['broadcast-answered', 112, undefined] : complete(112));
    assert.deepEqual(state.lane, state.reported);
    assert.equal(await othersEnded(), false);
    await refused();
  }
  pending = false;
  for (const height of [144, 159]) {
    const state = await check(height, waiting);
    assert.deepEqual(row(state.earlier), ['failed', 144, { unsent: true }]);
    assert.deepEqual(row(state.reported), complete(112));
    assert.equal(await othersEnded(), false);
    await refused();
  }
  const final = await check(160, ended);
  assert.equal(await othersEnded(), true);
  assert.deepEqual([row(final.reported), row(final.earlier)], [complete(112), complete(144)]);
  assert.equal((await w.service.cancel(operation)).cancelled, true);
  await record('cancel', 'cancelled');
});

const replies = [
  ['404 not_found', '404'],
  ['200 unknown, 400 body', '400'],
  ['200 unknown, 404 body', '404', () => status({ state: 'unknown' })],
  ['404 not_found, 400 body', '400', height => ({
    ...status({ state: 'unknown', checkedThroughBlock: height }), result: 404, extra: { reason: 'not_found' },
  })],
  ['400 error', '404', () => ({ ...status('error'), result: 400 })],
  ['200 null', '404', () => status(null)],
  ['malformed 200 unknown', '404', () => status({ state: 'unknown', unexpected: true })],
];
for (const [name, mode, reply] of replies) {
  for (const both of [false, true]) {
    test('unknown hash: ' + name + (both ? ' for both' : ' for other'), async t => {
      const { w, p, own, other, chain, record, operation, reads } = await purchase(t);
      const invalid = ['400 error', '200 null', 'malformed 200 unknown'].includes(name);
      const numbered = name === '404 not_found';
      const served = new Set();
      chain.reply = (message, data) => {
        const match = data?.hash === other.hash || (both && data?.hash === own.hash);
        chain.notFoundMode = match ? mode : '404';
        if (match && message === 'getTransactionStatus') {
          served.add(data.hash);
          return reply?.(chain.head);
        }
      };
      for (const height of numbered ? [112, 127, 128, 143, 144] : [112, 128, 144, 192]) {
        chain.later(height - chain.head);
        const { verification } = await w.service.verifyDeal({ ...operation, txHash: own.hash });
        const state = await record('verify reported', verification.outcome);
        if (invalid) {
          assert.equal(verification.outcome, both ? 'chain_unavailable' : waiting);
          // An older wallet can have saved an unsent mark before its
          // first status read. Neither path may supply a completed proof.
          if (state.earlier) assert.deepEqual(row(state.earlier), ['failed', 112, { unsent: true }]);
          assert.equal(w.history(p).some(e => e.type === 'cancelled'), false);
        } else if (!numbered) {
          // A heightless status or body cannot cover the opening head.
          assert.equal(verification.outcome, waiting);
          assert.deepEqual(row(state.earlier), ['failed', 112, { unsent: true }]);
          assert.deepEqual(row(state.reported), ['broadcast-answered', undefined, undefined]);
        } else {
          assert.equal(verification.outcome, height === 144 ? ended : waiting);
          assert.deepEqual(row(state.earlier), height < 128 ? ['failed', 112, { unsent: true }] : complete(112));
          if (height === 144) assert.deepEqual(row(state.reported), complete(128));
        }
      }
      // If the reported observation itself is unreadable, verifyDeal
      // stops there. Otherwise the earlier signature is also consulted.
      const queried = both ? (invalid ? [own.hash] : [own.hash, other.hash]) : [other.hash];
      assert.deepEqual(served, new Set(queried));
      if (!invalid) {
        const bodies = reads.filter(([method]) => method === 'getTxByHash').map(([, hash]) => hash);
        assert.ok(bodies.includes(other.hash));
        if (numbered) assert.ok(bodies.includes(own.hash));
      }
    });
  }
}

async function temporaryFailure(t, send) {
  const buyerWallet = createEphemeralWallet();
  const signer = t.mock.method(buyerWallet, 'signHex');
  const { w, p, own, chain, rows, record, reads, check, refused } = await purchase(t, { twice: false, send, spend: false, buyerWallet });
  const signatures = signer.mock.callCount();
  assert.equal((await rows()).reported?.stage, send ? 'broadcast-answered' : undefined);
  chain.record(own.tx, 'failed', failedAt);
  // The failed payment uses its number. A new branch without the payment takes that back.
  w.chainNonce = chain.number = own.tx.content.nonce;
  let saved;
  for (const height of [111, 112, 127, 128]) {
    if (height === 112) {
      chain.reorg(failedAt - 1);
      w.chainNonce = chain.number = own.tx.content.nonce - 1;
    }
    chain.later(height - chain.head);
    const result = await w.native.source.binding({ phase: 'readback', address: own.address, hash: own.hash, ...fence });
    const current = await record('direct', [result.disposition, result.resolved, result.neverExecuted]);
    if (height === 111) {
      assert.equal(result.resolved, true);
      assert.equal(current.reported.stage, 'failed');
      assert.deepEqual(current.reported.closing.block, { number: failedAt, hash: chain.blockHash(failedAt) });
      assert.deepEqual(current.reported.failure, { blockNumber: failedAt, blockHash: chain.blockHash(failedAt), nonceFence: 1, usedByFailure: true });
      saved = current;
    }
    assert.equal(result.hash, own.hash);
    // The saved failure stays held while the node no longer names its block.
    assert.deepEqual([result.disposition, result.resolved], height === 111 ? ['failed', true] : ['pending', undefined]);
    assert.equal(result.noResend, true);
    assert.deepEqual(current, saved);
    assert.deepEqual(await check(height, height === 111 ? 'execution_failed' : waiting), saved);
  }
  assert.ok(reads.some(([method, hash]) => method === 'getTransactionStatus' && hash === own.hash));
  assert.equal(w.operation(p).status, 'broadcast_reported');
  await refused();
  assert.deepEqual(await rows(), saved);
  assert.equal(signer.mock.callCount(), signatures);
}

test('ordinary failure: full with matching record temporary', t => temporaryFailure(t, true));
test('unbroadcast failure: full with matching record temporary', t => temporaryFailure(t, false));

for (const form of ['bare', 'full', 'full with matching record']) {
  for (const persistent of form === 'full with matching record' ? [true] : [false, true]) {
    test('unbroadcast failure: ' + form + (persistent ? ' lasting' : ' temporary'), async t => {
      const { w, p, own, chain, rows, record, operation, reads } = await purchase(t, { twice: false, send: false, spend: false });
      const listed = form === 'full with matching record';
      const blockNumber = 105;
      // Only a recorded failure supplies a body and a listing. The other
      // responses are status-only claims about bytes the relay never sent.
      if (listed) {
        chain.record(own.tx, 'failed', blockNumber);
        // The failed payment uses its number.
        w.chainNonce = chain.number = own.tx.content.nonce;
      }
      let failing = true;
      chain.reply = (message, data) => {
        if (listed || !failing || message !== 'getTransactionStatus' || data.hash !== own.hash) return;
        return status(form === 'bare' ? { state: 'failed' } : {
          state: 'failed', blockNumber, resultCommittedInBlock: blockNumber + 1, checkedThroughBlock: chain.head,
        });
      };
      assert.equal((await rows()).reported, undefined);
      const read = () => w.native.source.binding({
        phase: 'readback', address: own.address, hash: own.hash, failedNonceFence: 1,
      });
      const outcomes = [];
      for (const height of persistent ? [111, 112, 127, 128, 160] : [111, 112, 127, 128]) {
        if (!persistent && height === 112) failing = false;
        chain.later(height - chain.head);
        const result = await read().catch(error => {
          assert.ok(failing && form === 'full');
          assert.equal(error.code, 'upstream_unavailable');
          return { disposition: error.code };
        });
        await record('direct ' + (failing ? 'failed' : 'unknown'), [result.disposition, result.resolved, result.neverExecuted]);
        const { verification } = await w.service.verifyDeal({ ...operation, txHash: own.hash });
        const state = await record('verify reported', verification.outcome);
        outcomes.push(verification.outcome);
        if (failing) assert.equal(verification.outcome, listed ? 'execution_failed' : 'chain_unavailable');
        if (result.resolved) {
          assert.equal(result.hash, own.hash);
          assert.equal(result.disposition, 'failed');
        }
        if (verification.outcome === ended) {
          assert.ok(!failing && height >= state.reported.closing.block.number + WINDOW);
          break;
        }
      }
      assert.ok(reads.some(([method, hash]) => method === 'getTransactionStatus' && hash === own.hash));
      if (!persistent) {
        assert.equal(outcomes.at(-1), ended);
        assert.equal((await rows()).reported.failure.nonceFence, 1);
      } else {
        const cancellation = await w.service.cancel(operation).catch(error => {
          assert.equal(error.code, 'invalid_state');
          return { code: error.code };
        });
        await record('cancel', cancellation.code ?? cancellation.cancelled);
        if (listed) {
          const proof = (await rows()).reported?.failure;
          assert.equal(proof?.blockNumber, blockNumber, 'the committed failure must have its own proof');
          assert.equal(proof.blockHash, chain.blockHash(blockNumber));
        }
        assert.equal(w.operation(p).status === 'cancelled', listed);
        assert.equal(cancellation.cancelled === true, listed);
        assert.ok(!outcomes.includes(ended));
      }
    });
  }
}

const failedAt = 105;
const fence = { failedNonceFence: 1 };

async function unbroadcast(t, usedByFailure = false) {
  const buyerWallet = createEphemeralWallet();
  const signer = t.mock.method(buyerWallet, 'signHex');
  const fixture = await purchase(t, { twice: false, send: false, spend: false, buyerWallet });
  const { w, own, chain, rows, before, restart } = fixture;
  const signatures = hash => signer.mock.calls.filter(call => call.arguments[0] === hash).length;
  const quiet = () => {
    assert.equal(signatures(own.hash), 1);
    assert.equal(w.sends(), 0);
    assert.deepEqual(chain.broadcasts, []);
  };
  // Without `usedByFailure` the same node has its number fork inactive, so a failed payment leaves its number free.
  chain.reply = message => message === 'getNetworkInfo' ? status(usedByFailure ? releaseNetworkInfo() : networkInfoBeforeNonceFork()) : undefined;
  if (usedByFailure) w.chainNonce = chain.number = own.tx.content.nonce;
  chain.later(111 - chain.head);
  const read = (proof = fence) => w.native.source.binding({
    phase: 'readback', address: own.address, hash: own.hash, ...proof,
  });
  async function held(proof) {
    const result = await read(proof);
    assert.equal(result.noResend, true);
    assert.notEqual(result.resolved, true);
    assert.ok(['pending', 'failed'].includes(result.disposition));
    assert.deepEqual(await rows(), before);
    quiet();
  }
  quiet();
  return { ...fixture, read, held, signatures, signCount: () => signer.mock.callCount(), quiet, restart: async () => { quiet(); await restart(); quiet(); } };
}

test('unbroadcast proof: a bare failure never starts or completes a closing window', async t => {
  const { chain, own, held, restart, check, before } = await unbroadcast(t);
  chain.reply = (message, data) => {
    if (message === 'getTransactionStatus' && data.hash === own.hash) return status({ state: 'failed' });
  };
  for (const height of [111, 127, 128, 1000]) {
    chain.later(height - chain.head);
    await held();
    assert.deepEqual(await check(height, 'chain_unavailable'), before);
    if (height === 127) await restart();
  }
  await held();
});

for (const [when, usedByFailure] of [
  ['before readback', false], ['after saving the end', false],
  ['none', true], ['before readback', true], ['after saving the end', true],
]) {
  const rule = usedByFailure ? 'failure uses number, ' : '';
  test('unbroadcast proof: ' + rule + 'restart ' + when + ', cancel once and pay the next purchase', async t => {
    const { w, p, own, operation, before, chain, rows, restart, read, check, signatures, quiet } = await unbroadcast(t, usedByFailure);
    chain.record(own.tx, 'failed', failedAt);
    if (when === 'before readback') await restart();
    const result = await read();
    if (usedByFailure) t.diagnostic(JSON.stringify({ disposition: result.disposition, resolved: result.resolved,
      usedByFailure: result.usedByFailure, neverExecuted: result.neverExecuted, saved: row((await rows()).reported) }));
    const end = usedByFailure ? { usedByFailure: true } : { neverExecuted: true };
    assert.deepEqual(result, { disposition: 'failed', hash: own.hash, nonce: 2, noResend: true, resolved: true, ...end });
    const saved = await rows();
    if (when === 'after saving the end') await restart();
    const { reported } = saved;
    assert.deepEqual(saved.lane, before.lane);
    assert.deepEqual(reported.signedTransaction, own.tx);
    assert.equal(reported.storageWriteReferenceBlock, 100);
    assert.equal(reported.stage, 'failed');
    assert.equal(reported.networkBinding.pinVersion, BOUND_PIN_VERSION);
    assert.deepEqual(reported.closing.block, { number: failedAt, hash: chain.blockHash(failedAt) });
    assert.deepEqual(reported.failure, { blockNumber: failedAt, blockHash: chain.blockHash(failedAt), nonceFence: 1, usedByFailure });
    assert.deepEqual(await read(), result);
    assert.deepEqual(await check(chain.head, 'execution_failed'), saved);
    assert.equal((await w.service.cancel(operation)).cancelled, true);
    await assert.rejects(w.service.cancel(operation), { code: 'invalid_state' });
    assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
    quiet();

    // The next Agreement takes the first free number. Only its new payment is sent.
    assert.equal(chain.number, usedByFailure ? 2 : 1);
    chain.number++;
    const next = await w.issue('TEST-next', { createNonce: chain.number, deadline: NOW + 1_800_000 });
    const payment = await signPayment(w, next, { change: { reference_block: chain.head } });
    assert.equal(payment.tx.content.nonce, usedByFailure ? 4 : 3);
    const relay = openPaymentRelay(w.durable, { nonce: () => chain.number });
    try {
      await sendPayment(relay, payment);
      assert.deepEqual(relay.confirms, [payment.hash]);
      assert.deepEqual(relay.broadcasts, [payment.hash]);
    } finally { await relay.transport.close(); }
    assert.deepEqual(chain.makeBlock([payment.tx]).executed, [payment.hash]);
    chain.later(1);
    w.chainNonce = chain.number;
    const { verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: next.operationId, txHash: payment.hash });
    assert.equal(verification.outcome, 'verified');
    assert.equal(w.operation(next).status, 'settled_verified');
    assert.equal(signatures(payment.hash), 1);
    assert.deepEqual((await rows()).reported, reported);
    quiet();
  });
}

for (const fault of ['missing hash', 'different body hash', 'changed on second read']) {
  test('unbroadcast proof: held across restart for a block with ' + fault, async t => {
    const { w, own, chain, restart, held, read, before, rows, quiet } = await unbroadcast(t);
    chain.record(own.tx, 'failed', failedAt);
    const original = w.readNode;
    let blocks = 0;
    w.readNode = async (message, data) => {
      const answer = await original(message, data);
      const body = message === 'getTxByHash' && data.hash === own.hash;
      if (!body && !(message === 'getBlockByNumber' && data.blockNumber === failedAt)) return answer;
      const reply = await answer.json();
      const different = chain.blockHash(failedAt - 1);
      if (body) {
        if (fault === 'different body hash') reply.response.blockHash = different;
      } else {
        blocks++;
        if (fault === 'missing hash') delete reply.response.hash;
        if (fault === 'changed on second read' && blocks > 1) reply.response.hash = different;
      }
      return Response.json(reply);
    };
    for (const reopen of [false, true]) {
      if (reopen) await restart();
      blocks = 0;
      if (fault === 'missing hash') {
        await assert.rejects(read(), { code: 'readback_unverified' });
        assert.deepEqual(await rows(), before);
        quiet();
      } else await held();
      assert.ok(blocks >= (fault === 'changed on second read' ? 2 : 1));
    }
  });
}

const historyMessage = 'getTransactionHistory';
const incoming = { hash: 'a'.repeat(64), content: { from: '0x' + 'b'.repeat(64), nonce: 2 } };
const foreign = { ...incoming, hash: 'd'.repeat(64) };
const another = (tx, change) => ({ hash: 'c'.repeat(64), content: { ...tx.content, ...change } });
for (const [fault, page, { repeat = false, after = 2, unread = false } = {}] of [
  ['empty history', () => []],
  ['only incoming payments', () => [incoming]],
  ['own hash at another number', tx => [{ ...tx, content: { ...tx.content, nonce: 1 } }]],
  ['own hash with an unreadable number', tx => [{ ...tx, content: { ...tx.content, nonce: null } }]],
  ['own hash from another wallet', tx => [{ ...incoming, hash: tx.hash }]],
  ['own hash in another block', tx => [{ ...tx, blockNumber: failedAt + 1 }]],
  ['own hash marked confirmed', tx => [{ ...tx, status: 'confirmed' }]],
  ['unreadable number', tx => [tx, another(tx, { nonce: '02' })]],
  ['unreadable sender', tx => [tx, another(tx, { from: null, from_ed25519_address: undefined })]],
  ['unreadable preferred sender', tx => [tx, another(tx, { from_ed25519_address: null, nonce: 1 })]],
  ['another write by the Ed25519 sender', tx => [tx, another(tx, { from: incoming.content.from, from_ed25519_address: tx.content.from })]],
  ['null answer', () => null],
  ['object answer', () => ({})],
  ['null row', tx => [tx, null]],
  ['row without content', tx => [tx, { hash: incoming.hash }]],
  ['101 rows', tx => [tx, ...Array.from({ length: 100 }, (_, i) => ({ ...incoming, hash: i.toString(16).padStart(64, '0') }))]],
  ['refused history', () => undefined],
  ['repeated page', tx => [tx], { repeat: true }],
  ['a row without a hash', tx => [tx, { content: incoming.content }]],
  ['a repeated row', tx => [tx, incoming, incoming]],
  // The list moves after the first page. `unread`: the other write at this number is on no page that is read.
  ['a shifted page boundary', (tx, first) => first ? [tx, incoming] : [incoming, another(tx)]],
  ['a shifted page boundary, the other write on the second page', (tx, first) => first ? [tx, incoming] : [incoming, tx, another(tx)]],
  ['a shifted page boundary, the other write on no page', (tx, first) => first ? [tx, incoming] : [another(tx), tx], { unread: true }],
  ['a new row at the top, the boundary row read twice', (tx, first) => first ? [tx, incoming] : [another(tx), tx, incoming], { unread: true }],
  ['two new rows at the top, the other write on no page', (tx, first) => first ? [tx, incoming] : [another(tx), { ...incoming, hash: 'd'.repeat(64) }, tx, incoming], { unread: true }],
  // The list keeps its length: it gains one row at the top and loses one that was already read.
  ['a row gained and one lost between two pages, the gained row is the other write', (tx, first) => first ? [tx, foreign, incoming] : [another(tx), tx, incoming]],
  ['a row gained and one lost between two pages, neither from this wallet', (tx, first) => first ? [tx, foreign, incoming] : [{ ...foreign, hash: 'e'.repeat(64) }, tx, incoming]],
  ['a row gained and one lost after the last page', (tx, first, count) => count < 3 ? [tx, foreign, incoming] : [another(tx), tx, incoming]],
  ['a changed wallet number after the last page', tx => [tx], { after: 3 }],
]) {
  test('unbroadcast proof: failure uses number, held for ' + fault + ' then released on retry', async t => {
    const { w, p, operation, chain, own, read, rows, before, quiet, signCount } = await unbroadcast(t, true);
    chain.record(own.tx, 'failed', failedAt);
    const reply = chain.reply, signatures = signCount();
    const tx = { hash: own.hash, content: { from: own.address, nonce: 2 }, blockNumber: failedAt, status: 'failed' };
    const served = [];
    let pages = 0;
    chain.reply = (message, data) => {
      if (message === 'getAddressNonce' && pages) return status(after);
      if (message !== historyMessage) return reply(message, data);
      assert.equal(data.type, 'all');
      assert.equal(data.address, own.address);
      assert.equal(data.limit, 100);
      pages++;
      const history = page(tx, pages === 1, pages);
      if (history === undefined) return { result: 503, response: null };
      const answer = repeat || !Array.isArray(history) ? history : history.slice(data.start);
      served.push(answer);
      return status(answer);
    };
    const held = await read();
    if (unread) assert.ok(pages > 1 && !served.flat().some(item => item.hash === another(tx).hash));
    assert.deepEqual(held, { disposition: 'pending', hash: own.hash, nonce: 2, noResend: true });
    assert.ok(pages > 0 && pages <= 25, String(pages));
    assert.deepEqual(await rows(), before);
    // Before any report the purchase can be cancelled only on proof. It is not, and the next purchase is blocked.
    assert.equal((await w.service.cancel(operation)).cancelled, false);
    await assert.rejects(w.handOff('TEST-early', { createNonce: 1 }), { code: 'unresolved_payment' });
    w.chainNonce = chain.number;
    assert.deepEqual(await rows(), before);
    assert.deepEqual(w.history(p).filter(e => ['payment_handoff', 'cancelled'].includes(e.type)).map(e => e.type), ['payment_handoff']);
    // Report the payment, so that cancel reads its failure too. It stays held and blocks the next purchase.
    const { verification } = await w.service.verifyDeal({ ...operation, txHash: own.hash });
    assert.equal(verification.outcome, 'execution_failed');
    pages = 0;
    const cancellation = await w.service.cancel(operation);
    assert.equal(cancellation.cancelled, false);
    assert.ok(pages > 0 && pages <= 25, String(pages));
    assert.equal(w.operation(p).status, 'payment_uncertain');
    const signed = signCount();
    await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), { code: 'unresolved_payment' });
    w.chainNonce = chain.number;
    assert.equal(signCount(), signed);
    assert.deepEqual(await rows(), before);
    assert.deepEqual(w.history(p).filter(e => ['payment_handoff', 'cancelled'].includes(e.type)).map(e => e.type), ['payment_handoff']);
    quiet();
    chain.reply = reply;
    assert.deepEqual(await read(), { disposition: 'failed', hash: own.hash, nonce: 2, noResend: true, resolved: true, usedByFailure: true });
    assert.equal((await rows()).reported.failure.usedByFailure, true);
    assert.equal((await w.service.cancel(operation)).cancelled, true);
    assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
    assert.equal(signCount(), signatures);
    quiet();
  });
}

test('unbroadcast proof: failure uses number, ends with an own history row that carries no block or status', async t => {
  const { chain, own, read, quiet } = await unbroadcast(t, true);
  chain.record(own.tx, 'failed', failedAt);
  const reply = chain.reply;
  chain.reply = (message, data) => message === historyMessage
    ? status([{ hash: own.hash, content: { from: own.address, nonce: 2 } }].slice(data.start)) : reply(message, data);
  assert.deepEqual(await read(), { disposition: 'failed', hash: own.hash, nonce: 2, noResend: true, resolved: true, usedByFailure: true });
  quiet();
});

test('unbroadcast proof: failure uses number, ends with a full history over three pages that does not move', async t => {
  const { chain, own, read, quiet } = await unbroadcast(t, true);
  chain.record(own.tx, 'failed', failedAt);
  const tx = { hash: own.hash, content: { from: own.address, nonce: 2 }, blockNumber: failedAt, status: 'failed' };
  // 298 rows are three full pages of 100, each page after the first starting at the last row already read.
  const history = Array.from({ length: 298 }, (_, index) => ({ ...incoming, hash: index.toString(16).padStart(64, '0') }));
  history[150] = tx;
  history[297] = { ...another(tx, { nonce: 1 }), blockNumber: failedAt - 1, status: 'confirmed' };
  const reply = chain.reply, served = [];
  chain.reply = (message, data) => {
    if (message !== historyMessage) return reply(message, data);
    const answer = history.slice(data.start, data.start + data.limit);
    served.push(answer);
    return status(answer);
  };
  assert.deepEqual(await read(), { disposition: 'failed', hash: own.hash, nonce: 2, noResend: true, resolved: true, usedByFailure: true });
  assert.ok(served.filter(answer => answer.length > 1).length >= 3);
  assert.deepEqual([...new Set(served.flat())], history);
  quiet();
});

for (const saved of [true, false]) {
  test('failure skips history ' + (saved ? 'with a saved intent' : 'when the number stays free'), async t => {
    const { w, own, chain } = saved ? await purchase(t, { twice: false }) : await unbroadcast(t);
    if (saved) {
      chain.reply = message => message === 'getNetworkInfo' ? status(releaseNetworkInfo()) : undefined;
      chain.later(111 - chain.head);
    }
    chain.record(own.tx, 'failed', failedAt);
    const messages = [], readNode = w.readNode;
    w.readNode = (message, ...args) => { messages.push(message); return readNode(message, ...args); };
    const result = await w.native.source.binding({ phase: 'readback', address: own.address, hash: own.hash, ...fence });
    t.diagnostic(JSON.stringify(messages));
    assert.equal(result.resolved, true);
    assert.equal(saved ? result.usedByFailure : result.neverExecuted, true);
    assert.ok(messages.includes('getBlockByNumber'));
    assert.ok(!messages.includes(historyMessage));
  });
}

for (const source of ['client', 'node']) {
  test('unbroadcast proof: failure uses number, held with another signature known to the ' + source, async t => {
    const { w, p, chain, own, held, restart, signatures } = await unbroadcast(t, true);
    const other = await signPayment(w, p, { change: { reference_block: 99 } });
    assert.equal(other.tx.content.nonce, own.tx.content.nonce);
    assert.notEqual(other.hash, own.hash);
    if (source === 'client') await w.recordPasses(other.tx, [['TEST-other', 'signed']]);
    else {
      chain.record(other.tx, 'confirmed', failedAt);
      // The node returns only one row per page, newest first. The conflict is on page two.
      const readNode = w.readNode;
      w.readNode = (message, data, signal) => readNode(message, message === 'getTransactionHistory' ? { ...data, limit: 1 } : data, signal);
    }
    chain.record(own.tx, 'failed', failedAt);
    await held();
    await restart();
    await held();
    assert.equal(signatures(other.hash), 1);
  });
}

for (const [number, expected] of [[0, 1], [2, 1], [1, 2], [3, 2]]) {
  test('unbroadcast proof: held when the node wallet number is ' + number + ' instead of ' + expected, async t => {
    const { chain, own, held, restart } = await unbroadcast(t, expected === 2);
    chain.record(own.tx, 'failed', failedAt);
    chain.number = number;
    await held();
    await restart();
    await held();
  });
}

test('unbroadcast proof: failure uses number, held after a later payment of this wallet from another program, and cancel says so', async t => {
  const { w, p, operation, chain, own, held, quiet } = await unbroadcast(t, true);
  chain.record(own.tx, 'failed', failedAt);
  const tx = { hash: own.hash, content: { from: own.address, nonce: 2 }, blockNumber: failedAt, status: 'failed' };
  const history = [{ ...another(tx, { nonce: 3 }), blockNumber: failedAt + 1, status: 'confirmed' }, tx];
  const reply = chain.reply;
  chain.reply = (message, data) => message === historyMessage ? status(history.slice(data.start)) : reply(message, data);
  chain.number = w.chainNonce = 3;
  await held();
  const { verification } = await w.service.verifyDeal({ ...operation, txHash: own.hash });
  assert.equal(verification.outcome, 'execution_failed');
  const cancellation = await w.service.cancel(operation);
  assert.equal(cancellation.cancelled, false);
  assert.match(cancellation.message, /failed on the chain/);
  assert.match(cancellation.message, /The payment stays held and the wallet cannot start another purchase\. No second payment is sent/);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), { code: 'unresolved_payment' });
  quiet();
});

test('unbroadcast proof: a missing or mismatched fence cannot end the payment', async t => {
  const { chain, own, held, restart } = await unbroadcast(t);
  chain.record(own.tx, 'failed', failedAt);
  await held({});
  await restart();
  await held({ failedNonceFence: 2 });
});

test('unbroadcast proof: a native read without agreement support cannot save the failure', async t => {
  const { w, own, chain, rows, before, quiet, read } = await unbroadcast(t);
  chain.record(own.tx, 'failed', failedAt);
  const native = passiveNativeWorld({ transport: createDevnetNativeTransport, journal: w.durable, pinVersion: BOUND_PIN_VERSION,
    onFetch: (message, signal, data) => w.readNode(message, data, signal) });
  t.after(() => native.source.close());
  native.context.connectionId = w.native.context.connectionId;
  const result = await native.source.binding({ phase: 'readback', address: own.address, hash: own.hash, ...fence });
  assert.deepEqual(result, { disposition: 'pending', hash: own.hash, nonce: 2, noResend: true });
  assert.ok(native.calls.includes('getTransactionStatus'));
  assert.deepEqual(await rows(), before);
  assert.equal((await read()).resolved, true);
  quiet();
});

test('one signature stays held on rc.33 beyond the closing block', async t => {
  const { check, refused } = await purchase(t, { twice: false, reviewed: false });
  await check(111, waiting);
  await check(127, waiting);
  await refused();
});
