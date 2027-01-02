import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { RULES, talkWorld, until } = await import('./helpers/talk-seller.mjs');

const turnsOf = w => w.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:'));

/** A talk with one offer of the buyer, ended at the named step. */
async function endedAt(t, step) {
  const w = await talkWorld(t);
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  w.cut(step);
  await w.peer.offer('7.5');
  await until(() => w.wasCut, 'end ' + step, 40_000);
  await w.stop();
  return w;
}

test('a signed answer that was not sent goes out after the restart with the same bytes, and again until it is confirmed', { timeout: 200_000 }, async t => {
  const w = await endedAt(t, 'after signed answer');
  const saved = Buffer.from((await w.life()).outbox[0].packet.message, 'base64url').toString();
  assert.equal(w.peer.turns.length, 0);
  assert.equal(turnsOf(w).length, 1);
  await w.open();
  await until(() => w.peer.turns.length === 1, 'answer', 40_000);
  const { submissions } = await w.row();
  await w.stop();
  await w.open();
  await until(() => w.peer.turns.length === 2, 'the same answer again', 40_000);
  assert.deepEqual(w.peer.turns.map(turn => turn.bytes), [saved, saved]);
  assert.deepEqual((await w.row()).submissions, submissions, 'the first time of sending stays');
  assert.equal(turnsOf(w).length, 1, 'no second signature');
  await w.peer.receipt(w.peer.turns[0]);
  await until(async () => (await w.life()).outbox[0].state === 'acknowledged', 'confirmed answer', 40_000);
  await w.stop();
  await w.open();
  await wait(4000);
  assert.equal(w.peer.turns.length, 2, 'a confirmed answer is not sent again');
  assert.equal(turnsOf(w).length, 1);
});

test('a reserved number without a signature still needs the open decision after restart', { timeout: 120_000 }, async t => {
  const w = await endedAt(t, 'after number for turn');
  const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
  const row = await w.row(), { talk } = await createTalkStore({ dataDirectory: w.dataDirectory });
  assert.equal(row.signatureSlots['turn:' + (await w.life()).numberGiven].signature, undefined);
  const next = { ...row, revision: row.revision + 1, reviewTarget: null };
  assert.equal((await talk.compareAndSwap('seller', row.jobId, row.revision, next)).status, 'written');
  await w.open();
  await wait(6000);
  assert.equal(turnsOf(w).length, 0);
  assert.equal(w.peer.turns.length, 0);
});

test('a saved draft is finished as it was decided', { timeout: 120_000 }, async t => {
  const w = await endedAt(t, 'after draft answer');
  const { draft } = await w.life();
  assert.equal(turnsOf(w).length, 0);
  await w.open();
  const [{ value }] = await until(() => w.peer.turns.length && w.peer.turns, 'answer', 40_000);
  assert.deepEqual({ type: value.type, sequence: value.sequence, body: value.body }, { type: draft.type, sequence: draft.sequence, body: draft.body });
  assert.equal(turnsOf(w).length, 1);
});

test('without the saved facts of the checks nothing is signed or sent; with them the talk goes on', { timeout: 120_000 }, async t => {
  const w = await endedAt(t, 'after draft answer');
  const { live } = w, before = w.signed.length;
  w.live = null;
  await w.open();
  await wait(4000);
  assert.equal(w.signed.length, before);
  assert.equal(w.peer.turns.length, 0);
  await w.stop();
  w.live = live;
  await w.open();
  await until(() => w.peer.turns.length, 'answer', 40_000);
  assert.equal(turnsOf(w).length, 1);
});

test('a draft decided under other settings is not signed after the restart', { timeout: 120_000 }, async t => {
  const w = await endedAt(t, 'after draft answer');
  w.settings = { ...RULES, lowestPrice: '9' };
  await w.open();
  await wait(6000);
  assert.equal(turnsOf(w).length, 0);
  assert.equal(w.peer.turns.length, 0);
});
