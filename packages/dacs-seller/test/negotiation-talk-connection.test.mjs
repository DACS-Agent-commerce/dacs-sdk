import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { talkWorld, until } = await import('./helpers/talk-seller.mjs');

const turnsOf = w => w.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:'));
const openingsOf = w => w.signed.filter(text => text.startsWith('dacs-x-rfq-open:v1:'));

test('without a chain address the seller opens no socket and signs nothing', { timeout: 60_000 }, async t => {
  const w = await talkWorld(t);
  w.node = null;
  await w.open();
  await w.peer.sendOpening();
  await wait(1500);
  assert.equal(w.sockets, 0);
  assert.deepEqual(w.signed, []);
  assert.equal((await w.row()).openings, undefined);
});

test('an opening sent while the seller had no connection is read from the history', { timeout: 90_000 }, async t => {
  const w = await talkWorld(t);
  w.offline = true;
  await w.open();
  await w.peer.sendOpening();
  await wait(1000);
  assert.deepEqual(w.signed, []);
  w.offline = false;
  await until(() => w.peer.channelId, 'signed opening', 60_000);
  assert.equal(openingsOf(w).length, 1);
});

test('a lost connection is made again and what came in between is answered once', { timeout: 120_000 }, async t => {
  const w = await talkWorld(t);
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  w.offline = true;
  w.socket.close();
  await w.peer.offer('7.5');
  await wait(500);
  w.offline = false;
  await until(() => w.peer.turns.length && w.peer.receipts.length, 'answer and receipt', 80_000);
  assert.ok(w.sockets >= 2);
  assert.equal(turnsOf(w).length, 1);
  assert.equal(openingsOf(w).length, 1);
});

test('the saved reply is sent again, never a new one; a box for another talk opens nothing', { timeout: 90_000 }, async t => {
  const w = await talkWorld(t);
  await w.open();
  await w.peer.stray();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  const { entry, openings } = await until(async () => { const r = await w.row(); return r.channelId && r; }, 'saved channel');
  await w.peer.stray();
  await w.stop();
  await w.open();
  const { messageHash } = JSON.parse(entry.sealedReply);
  await until(() => w.sent.filter(box => box.messageHash === messageHash).length === 2, 'the reply again', 40_000);
  assert.equal(new Set(w.sent.map(box => JSON.stringify(box))).size, 1);
  assert.deepEqual(w.peer.openings[0], openings.seller);
  assert.equal(w.peer.boxes[0].messageHash, messageHash);
  assert.equal(openingsOf(w).length, 1);
  assert.deepEqual(w.errors, []);
});
