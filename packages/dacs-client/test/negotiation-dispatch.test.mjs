import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { rawPublicKey } from '@kynesyslabs/dacs/crypto';
import { buildNegotiationMessage } from '@kynesyslabs/dacs/negotiate';
import { hash, jobId } from './helpers/negotiation-gate.mjs';
import { buyer, now, seller, signature } from './helpers/negotiation-limits.mjs';
import { machine, offered } from './helpers/negotiation-peer.mjs';
import { price, withdrawal } from './helpers/negotiation-wire.mjs';

const sends = s => s.events.filter(value => /^(sign|send|retry|receipt) /.test(value));

function stop(s, sequence = 101) {
  s.facts.stopped = true;
  s.talk.stop = { reason: 'withdrawn', authorized: true, sequence, displaced: false, cutoff: now + 300_000 };
}

test('The lower packet goes first even when reserving a stop immediately invokes the signer', async () => {
  for (const disposition of ['indeterminate', 'rejected']) {
    const s = await machine();
    s.own();
    stop(s);
    s.direct = true;
    s.disposition = disposition;
    await s.worker.run();
    assert.deepEqual(sends(s), disposition === 'rejected' ? ['retry 1'] : ['retry 1', 'sign abort', 'send 101']);
  }
});

test('Stop replaces an unsigned business draft without signing the price', async () => {
  const s = await machine();
  stop(s);
  s.life.numberGiven = 1;
  s.life.draft = { canonicalChannelMessageVersion: '1', channelId: s.life.channelId,
    sequence: 1, sender: buyer, sentAt: now, type: 'offer', body: price };
  await s.worker.run();
  assert.deepEqual(sends(s), ['sign abort', 'send 101']);
  assert.equal(s.facts.lifecycle.draft, undefined);
});

test('A higher dependent turn permits only the lower retry and the authorized stop', async () => {
  const s = await machine();
  s.own();
  stop(s, 105);
  await s.worker.stage(s.turn(5));
  await s.worker.run();
  assert.deepEqual(sends(s), ['retry 1', 'sign abort', 'send 105']);
  assert.deepEqual(s.facts.lifecycle.transcript, []);
});

test('The reserved stop follows the new number floor and keeps its cutoff', async () => {
  const s = await machine();
  s.own();
  await s.worker.stage(s.receipt(1, hash('different')));
  const { talk } = await s.worker.status();
  assert.equal(talk.stop.sequence, 101);
  await s.worker.stage(s.turn(5));
  await s.worker.run();
  assert.equal(s.facts.talk.stop.sequence, 105);
  assert.equal(s.facts.talk.stop.cutoff, talk.stop.cutoff);
  assert.deepEqual(sends(s), ['retry 1', 'sign abort', 'send 105']);
});

test('Rejection of a submitted price releases the held peer stop in the same round', async () => {
  const s = await machine();
  s.own();
  await s.worker.stage(s.turn(101, 'abort', null, withdrawal));
  s.disposition = 'rejected';
  await s.worker.run();
  assert.equal(s.facts.lifecycle.outbox[0].state, 'rejected');
  assert.equal(s.facts.lifecycle.session.status, 'aborted');
  assert.equal(s.facts.talk.heldPeerAbort, undefined);
  assert.deepEqual(sends(s), ['retry 1', 'receipt 101']);
});

test('An acknowledged stop waits for a lower turn staged during reconciliation', async () => {
  const s = await machine();
  offered(s);
  stop(s);
  const own = s.own(101, 'abort');
  s.wire.reconcile = async () => {
    await s.worker.stage(s.turn(2));
    await s.worker.stage(s.receipt(101, own.messageHash));
    return { disposition: 'acknowledged', verifiedAt: now };
  };
  await s.worker.run();
  assert.equal(s.facts.lifecycle.outbox.at(-1).state, 'pending');
  await s.worker.status();
  assert.deepEqual(s.facts.lifecycle.transcript.map(row => row.sequence), [1, 2, 101]);
  assert.equal(s.facts.talk.receipts[0].sequence, 2);
});

test('A receipt remains queued when its send fails during the stop round', async t => {
  const s = await machine();
  // Lifecycle replay authenticates both test envelopes independently of the wire.
  const base = { canonicalChannelMessageVersion: '1', channelId: s.life.channelId, sentAt: now };
  const offer = buildNegotiationMessage({ ...base, sender: seller, sequence: 7, type: 'offer', body: price });
  const abort = buildNegotiationMessage({ ...base, sender: buyer, sequence: 107, type: 'abort',
    body: { rfqBodyVersion: '1', reason: 'invalid-message' } });
  const verify = t.mock.method(crypto, 'verify', (algorithm, bytes, key, proof) => {
    const sender = 'did:demos:agent:' + Buffer.from(rawPublicKey(key)).toString('hex');
    const expected = sender === seller ? offer : sender === buyer ? abort : null;
    return algorithm === null && expected !== null && Buffer.from(bytes).equals(expected.signedBytes) &&
      Buffer.from(proof).toString('base64url') === signature;
  });
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  await s.worker.stage(s.turn(7, 'offer'));
  s.wire.received = async () => { throw new Error('unavailable'); };
  await s.worker.run();
  assert.deepEqual(sends(s), ['sign abort', 'send 107']);
  assert.equal(s.facts.talk.receipts[0].label, undefined);
});

test('A purchase stop holds the eligible receipt through withdrawal timeout', async () => {
  const s = await machine();
  offered(s);
  stop(s);
  s.talk.stop.authorized = false;
  await s.worker.stage(s.turn(2));
  await s.worker.run();
  assert.equal(s.facts.talk.buyerStopped, true);
  assert.deepEqual(s.facts.talk.receipts.map(row => row.sequence), [2]);
  assert.deepEqual(sends(s), []);
  s.time = s.facts.talk.stop.cutoff + 1;
  await s.worker.status();
  assert.equal(s.facts.talk.terminalCause, 'timeout');
  assert.deepEqual(sends(s), []);
});

test('Number exhaustion keeps the failure local', async () => {
  const s = await machine();
  await s.worker.stage(s.turn(Number.MAX_SAFE_INTEGER, 'offer'));
  await s.worker.run();
  assert.equal(s.facts.lifecycle.draft, undefined);
  assert.equal(s.facts.lifecycle.wrongMessage.sequence, Number.MAX_SAFE_INTEGER);
  assert.equal(s.facts.talk.stop, undefined);
  assert.deepEqual(sends(s), ['receipt ' + Number.MAX_SAFE_INTEGER]);
});

test('One worker owns the active round for a job', async () => {
  const s = await machine();
  s.own();
  s.wire.reconcile = async () => {
    assert.deepEqual(await s.worker.run(), { ok: false, code: 'busy' });
    return { disposition: 'indeterminate', reason: 'waiting' };
  };
  const result = await s.worker.run();
  assert.equal(result.status, 'indeterminate');
  assert.equal(s.facts.talk.jobId, jobId);
});

test('An unsigned withdrawn stop recovers after a peer turn overtakes its draft', async () => {
  for (const mode of ['kept', 'dropped', 'later']) {
    const s = await machine();
    offered(s);
    stop(s);
    s.life.numberGiven = 101;
    s.life.draft = { canonicalChannelMessageVersion: '1', channelId: s.life.channelId,
      sequence: 101, sender: buyer, sentAt: now, type: 'abort', body: withdrawal };
    if (mode === 'dropped') {
      const swap = s.host.store.lifecycle.compareAndSwap;
      s.host.store.lifecycle.compareAndSwap = (role, id, revision, record) => {
        if (record.session.lastSequence >= record.draft?.sequence) delete record.draft;
        return swap(role, id, revision, record);
      };
    }
    if (mode === 'later') {
      s.time += 1000;
      const swap = s.host.store.lifecycle.compareAndSwap;
      s.host.store.lifecycle.compareAndSwap = (role, id, revision, record) => {
        if (record.session.lastSequence === 2) record.session.awaitingSince = s.time;
        return swap(role, id, revision, record);
      };
    }
    const seq = mode === 'later' ? 2 : 101;
    await s.worker.stage(s.turn(seq, 'counter', 1));
    await s.worker.run();
    assert.equal(s.facts.talk.stop.sequence, 201, mode);
    assert.deepEqual(sends(s), ['receipt ' + seq, 'sign abort', 'send 201'], mode);
  }
});
