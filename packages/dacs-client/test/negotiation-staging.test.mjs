import assert from 'node:assert/strict';
import test from 'node:test';
import { createBuyerDriver } from '../src/dacs/negotiation-driver.mjs';
import { talkWindow } from '../src/dacs/negotiation-clock.mjs';
import { hash, jobId } from './helpers/negotiation-gate.mjs';
import { now } from './helpers/negotiation-limits.mjs';
import { machine, offered, unopened } from './helpers/negotiation-peer.mjs';
import { withdrawal } from './helpers/negotiation-wire.mjs';

test('Early turns and receipts stay with the wire until the lifecycle opens', async () => {
  const s = await machine();
  const input = s.turn(2, 'abort', null, withdrawal);
  s.facts.lifecycle = null;
  for (const packet of [input, s.turn(3), s.receipt(1, hash('one'))]) {
    assert.equal(await s.worker.stage(packet), 'deferred');
  }
  assert.equal(s.facts.talk.incoming, undefined);
  s.facts.lifecycle = s.life;
  assert.equal(await s.worker.stage(input), 'saved');
  assert.equal(s.facts.talk.incoming[0].observedAt, now);
  assert.ok(s.facts.talk.heldPeerAbort);
});

test('Receipt verification releases the lock and rechecks the peer before credit', async () => {
  const s = await machine();
  const { messageHash } = s.own();
  s.host.verifyPrimary = async () => {
    assert.equal(s.locked, false);
    delete s.facts.peer;
    return 'valid';
  };
  assert.equal(await s.worker.stage(s.receipt(1, messageHash)), 'indeterminate');
  assert.equal(s.facts.talk.submissions[0].proof, undefined);
});

test('The seller opening requires a valid signature within the entry wait', async () => {
  for (const late of [false, true]) {
    const s = await machine();
    unopened(s);
    s.talk.entry.expiresAt = now + 10;
    s.host.verifyPrimary = async (key, bytes, value) => {
      assert.equal(s.locked, false);
      const { signature, ...body } = s.talk.sellerOpening;
      assert.deepEqual([...key], s.talk.peer.publicKey);
      assert.equal(value, signature.value);
      assert.equal(new TextDecoder().decode(bytes), 'dacs-x-rfq-open:v1:' + hash(body));
      if (late) s.time += 11;
      return late ? 'valid' : 'invalid';
    };
    assert.equal((await s.worker.run()).code, late ? 'timeout' : 'denied');
    assert.equal(s.facts.talk.channelId, undefined);
    assert.equal(s.facts.lifecycle, null);
  }
});

test('The opening wait ends with the saved cause even when both clocks have elapsed', async () => {
  const s = await machine();
  unopened(s);
  s.time = s.talk.signBy + 1;
  assert.equal((await s.worker.status()).code, 'timeout');
  assert.equal(s.facts.talk.terminalCause, 'timeout');
});

test('One completion awaits review while peer stops and receipts can still be staged', async () => {
  const s = await machine();
  const { messageHash } = s.own();
  for (let n = 0; n < 16; n++) {
    const complete = s.input('complete', { directVersion: '1', kind: 'complete', n });
    assert.equal(await s.worker.stage(complete), n ? 'deferred' : 'saved');
  }
  assert.equal(await s.worker.stage(s.input('complete', {})), 'error');
  assert.equal(await s.worker.stage(s.input('propose', { kind: 'propose' })), 'error');
  assert.equal(await s.worker.stage(s.turn(101, 'abort', null, withdrawal)), 'saved');
  assert.equal(await s.worker.stage(s.receipt(1, messageHash)), 'saved');
  assert.equal(s.facts.talk.incoming.length, 3);
});

test('Staging enforces the arrival time, exact turn byte limit and deferred count', async () => {
  const s = await machine();
  const input = s.turn(1);
  assert.equal(await s.worker.stage({ ...input, observedAt: -1 }), 'error');
  const padded = size => s.turn(1, 'counter', null, { pad: 'x'.repeat(size - s.turn(1, 'counter', null, { pad: '' }).bytes.length) });
  assert.equal(await s.worker.stage(padded(4097)), 'size');
  assert.equal(await s.worker.stage(padded(4096)), 'saved');
  for (let n = 2; n <= 16; n++) assert.equal(await s.worker.stage(s.turn(n)), 'saved');
  assert.equal(await s.worker.stage(s.turn(17)), 'size');
  assert.equal(s.facts.talk.incoming.length, 16);
});

test('Closing releases the relay once and a later run joins a fresh connection', async () => {
  const s = await machine();
  s.own();
  let closes = 0;
  s.wire.close = () => { closes++; };
  await s.worker.run();
  s.worker.close();
  s.worker.close();
  assert.equal(closes, 1);
  await s.worker.run();
  assert.equal(s.events.filter(event => event === 'relay').length, 2);
});

test('Held delivery waits stop at the signing cutoff before an Agreement', async () => {
  const s = await machine();
  offered(s);
  s.talk.limits.until = now + 430_000;
  const window = talkWindow(s.talk.terms, s.talk.limits.until);
  Object.assign(s.talk, window);
  const { sessionEnd } = window;
  Object.assign(s.talk.binding, { sessionEnd, approvalEnd: sessionEnd, delegationEnd: sessionEnd, commandKeyEnd: sessionEnd });
  s.live.binding = structuredClone(s.talk.binding);
  s.live.limits = structuredClone(s.talk.limits);
  const original = s.host.createDurableRfqLifecycleClient;
  s.host.createDurableRfqLifecycleClient = options => ({
    ...original(options),
    receive: async () => ({ status: 'indeterminate', reason: 'waiting' }),
  });
  s.worker = createBuyerDriver(s.host)(jobId);
  await s.worker.run();
  await s.worker.stage(s.turn(2, 'counter', 1));
  const result = await s.worker.run();
  assert.equal(result.limit, s.talk.signBy);
  await s.worker.wait();
  assert.deepEqual(s.events.findLast(Array.isArray), ['wait', jobId, s.talk.signBy + 1]);
});

test('Opening expiry during channel reservation saves timeout before the first wait', async () => {
  const s = await machine();
  unopened(s);
  s.talk.entry.expiresAt = now + 10;
  const reserve = s.host.journal.reserveChannel;
  s.host.journal.reserveChannel = (...args) => {
    s.time += 11;
    return reserve(...args);
  };
  assert.deepEqual(await s.worker.run(), { ok: false, code: 'timeout' });
  assert.equal(s.facts.talk.terminalCause, 'timeout');
  const after = await s.worker.status();
  assert.equal(after.talk.terminalCause, 'timeout');
  assert.equal(after.limit, s.talk.entry.expiresAt);
});

test('A duplicate completion stays deferred when sixteen staged boxes are waiting', async () => {
  const s = await machine();
  assert.equal(await s.worker.stage(s.input('complete', { directVersion: '1', kind: 'complete', n: 0 })), 'saved');
  for (let n = 1; n <= 15; n++) assert.equal(await s.worker.stage(s.turn(n)), 'saved');
  assert.equal(s.facts.talk.incoming.length, 16);
  assert.equal(await s.worker.stage(s.input('complete', { directVersion: '1', kind: 'complete', n: 1 })), 'deferred');
  assert.equal(await s.worker.stage(s.turn(16)), 'size');
});
