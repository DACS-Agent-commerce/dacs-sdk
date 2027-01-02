import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { RULES, jobId, talkWorld, until } = await import('./helpers/talk-seller.mjs');

const turnsOf = w => w.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:'));

test('the seller opens the talk, takes an offer, answers once by its rules and gives a receipt', { timeout: 60_000 }, async t => {
  const w = await talkWorld(t);
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  const row = await until(async () => { const r = await w.row(); return r.channelId && r; }, 'saved channel');
  assert.equal(row.channelId, w.peer.channelId);
  assert.equal(row.secrets.entrySecret, undefined, 'the entry key is gone once both openings are saved');
  await w.peer.offer('7.5');
  const [answer] = await until(() => w.peer.turns.length && w.peer.turns, 'answer');
  assert.equal(answer.value.type, 'counter');
  assert.equal(answer.value.refs.repliesTo, 1);
  const [receipt] = await until(() => w.peer.receipts.length && w.peer.receipts, 'receipt');
  assert.equal(receipt.sequence, 1);
  assert.equal(turnsOf(w).length, 1);
  await w.peer.receipt(answer);
  await until(async () => (await w.life()).outbox[0]?.state === 'acknowledged', 'saved receipt');
  const record = await w.peer.take(answer);
  assert.equal(record.session.standingProposal.price.amount, answer.value.body.price.amount);
  assert.deepEqual(w.errors, []);
});

test('when the seller wants to be asked, only the approved answer is signed, once', { timeout: 120_000 }, async t => {
  const w = await talkWorld(t, { settings: { ...RULES, answerMode: 'ask' } });
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await w.peer.offer('7.5');
  await until(() => w.peer.receipts.length, 'receipt', 40_000);
  await wait(2000);
  const { revision, reviewTarget } = await until(async () => { const r = await w.row(); return r.reviewTarget?.code && r; }, 'question');
  assert.equal(turnsOf(w).length, 0);
  const action = { kind: 'answer', decisionId: reviewTarget.decisionId, answer: { action: 'counter', amount: '9' } };
  // The regular pass over the places saves the clock. The question and its id stay the same.
  const later = await until(async () => { const r = await w.row(); return r.revision > revision + 1 && r; }, 'two clock saves', 40_000);
  assert.deepEqual(later.reviewTarget, reviewTarget);
  for (const [at, id] of [[later.revision + 9, reviewTarget.decisionId], [revision, jobId]]) {
    assert.deepEqual(await w.host.runtime.act(jobId, at, { ...action, decisionId: id }), { ok: false, code: 'changed' });
  }
  const said = await w.host.runtime.act(jobId, revision, action);
  const [answer] = await until(() => w.peer.turns.length && w.peer.turns, 'answer, after ' + JSON.stringify(said), 40_000);
  assert.equal(answer.value.type, 'counter');
  assert.equal(answer.value.body.price.amount, '9');
  await w.host.runtime.act(jobId, revision, action);
  await wait(2000);
  assert.equal(turnsOf(w).length, 1);
});
