// The relay loses the seller's receipt for the message that ended the talk. The seller sends the same bytes again, also after
// the place is free and after a restart, signs nothing new and falls silent once the buyer no longer waits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { keys, relay, talkWorld, until } = await import('./helpers/talk-seller.mjs');

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { createTalkConnection } = await import('../src/dacs/negotiation/connection.mjs');

// The saved end without what every signed login on the relay and every clock save adds.
const endOf = ({ signatureSlots, ...row }) => {
  delete row.revision;
  delete row.lastClock;
  return { ...row, signatureSlots: Object.fromEntries(Object.entries(signatureSlots).filter(([id]) => !id.startsWith('proof'))) };
};

const signed = (w, domain) => w.signed.filter(text => text.startsWith(domain)).length;

for (const [name, end, cause] of [['decline', 'decline', 'rejected'], ['stop', 'stop', 'aborted']]) {
  test(`the receipt for the buyer's ${name} is sent again until the buyer has stopped waiting`, { timeout: 300_000 }, async t => {
    const w = await talkWorld(t);
    await w.open();
    await w.peer.sendOpening();
    await w.peer.gotReply();
    await w.peer.offer('7.5');
    await until(() => w.peer.turns.length === 1 && w.peer.receipts.length === 1, 'answer and receipt', 40_000);
    await w.peer.take(w.peer.turns[0]);
    await w.peer.receipt(w.peer.turns[0]);
    await until(async () => (await w.life()).outbox[0].state === 'acknowledged', 'confirmed answer', 40_000);

    // The first two boxes from here on never reach the relay.
    const drop = { role: 'seller', type: 'send', effect: 'drop' }, mark = w.sent.length;
    w.local.script(drop, drop);
    await w.peer[end]();
    await until(async () => (await w.row()).terminalCause === cause, 'saved end', 40_000);
    assert.deepEqual((await w.host.places.sweep()).value, { used: 0, limit: 2 }, 'the place is free');
    const last = () => w.peer.receipts.filter(item => item.sequence !== 1), free = { used: 0, limit: 2 };
    await until(() => signed(w, 'dacs-channel-receipt:v1:') === 2, 'signed receipt', 40_000);
    await wait(1000);
    const saved = endOf(await w.row());
    await until(() => last().length, 'receipt after two lost ones', 90_000);
    assert.ok(w.sent.length >= mark + 3);
    await w.stop();
    await w.open();
    await until(() => last().length > 1, 'the same receipt after the restart', 60_000);
    assert.equal(new Set(last().map(item => JSON.stringify(item))).size, 1);
    assert.deepEqual((await w.host.places.sweep()).value, free, 'a repeated receipt takes no place');
    assert.deepEqual(endOf(await w.row()), saved, 'a repeated receipt changes nothing');

    w.advance((await w.life()).session.timeoutMs);
    await wait(6000); // One round lists the talk for the last time.
    const count = w.sent.length;
    w.advance(31_000);
    await wait(6000);
    assert.equal(w.sent.length, count, 'no box after the buyer\'s time');
    assert.deepEqual((await w.host.places.sweep()).value, free);
    assert.deepEqual(endOf(await w.row()), saved);
    assert.equal(signed(w, 'dacs-channel-receipt:v1:'), 2, 'one signature for each of the two receipts');
    assert.equal(signed(w, 'dacs-canonical-channel-message:v1:'), 1, 'only the answer');
  });
}

test('an ended talk leaves the place on the relay to the same buyer\'s next talk and still sends its last message', { timeout: 120_000 }, async t => {
  const w = await talkWorld(t), peer = w.local.host('seller'), abort = new AbortController();
  w.peer.silent = true; // The boxes here hold nothing to read.
  t.after(() => abort.abort());
  globalThis.WebSocket = function (url) { queueMicrotask(w.sync); return peer.socket(url); };
  const row = jobId => ({ jobId, binding: { buyer: w.buyer, seller: w.seller }, B: w.now() + 3_600_000 });
  const rows = new Map(['first', 'next'].map(id => [id, row(id)])), proofs = [], barred = new Set();
  const connection = createTalkConnection({ account: w.seller.slice(-64), relay, chainIdentity: w.live.liveChain, wall: w.now, now: w.now, rows, talk: {},
    node: { rpcUrl: peer.config.rpcUrl, async fetchImpl(_url, { body, signal }) {
      const answer = await peer.config.read(body, signal); // The relay check wants a chain that grows, as in the helper.
      const text = (await new Response(answer.body).text()).replaceAll('"currentHeight":10', '"currentHeight":' + Math.floor(w.now() / 1000));
      return new Response(text, { headers: { 'content-length': String(Buffer.byteLength(text)) } });
    } },
    async sign(id, _kind, bytes) { proofs.push(id); return { ok: true, value: keys.seller(bytes) }; },
    allowed: id => !barred.has(id), push: () => ({ ok: true }), wake() {}, signal: abort.signal });
  const box = () => {
    const bytes = randomBytes(16_400);
    return { encrypted: { ciphertext: bytes.toString('base64url'), nonce: randomBytes(12).toString('base64url'), ephemeralKey: randomBytes(32).toString('hex') }, messageHash: sha256Hex(bytes) };
  };
  const good = { ok: true };
  const scan = async id => {
    if ((await connection.scan(id)).ok) return good;
    const opened = await connection.connectSocket(null, abort.signal);
    assert.equal(opened.ok, true, opened.code);
    return connection.scan(id);
  };
  assert.deepEqual(await scan('first'), good);
  assert.deepEqual(await connection.scan('next'), { ok: false, code: 'denied' }, 'one open talk at a time for a buyer');
  const receipt = box();
  assert.deepEqual(await connection.sendBox('first', receipt), good);
  rows.set('first', { ...rows.get('first'), terminalCause: 'rejected' });
  assert.equal(connection.ready('first'), false, 'the next talk takes the place first');
  assert.deepEqual(await scan('next'), good);
  const before = proofs.length;
  assert.deepEqual(await connection.sendBox('first', receipt), good, 'the same receipt goes out beside the next talk');
  assert.deepEqual(await connection.sendBox('next', box()), good);
  assert.deepEqual(await connection.scan('first'), good, 'the ended talk doesn\'t take the place back');
  assert.deepEqual([proofs.length, connection.ready('next')], [before, true]);
  barred.add('first');
  assert.deepEqual(await connection.sendBox('first', receipt), { ok: false, code: 'denied' }, 'its own permission counts');
  barred.clear();
  const { B } = rows.get('first');
  rows.set('first', { ...rows.get('first'), B: w.now() - 1 });
  assert.deepEqual(await connection.sendBox('first', receipt), { ok: false, code: 'denied' }, 'and its own time');
  rows.set('first', { ...rows.get('first'), B });
  rows.set('next', { ...rows.get('next'), purchase: { orderId: 'one' } });
  connection.leave('next');
  assert.equal(connection.ready('first'), false);
});
