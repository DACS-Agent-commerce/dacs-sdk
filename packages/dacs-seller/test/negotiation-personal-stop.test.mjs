// The operator stops one talk with the local command. The worker ends the talk in its own record, signs one stop message and
// sends the same bytes again until the buyer's receipt is in or its time is over. The place is free by the saved record only.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { jobId, talkWorld, until } = await import('./helpers/talk-seller.mjs');

// Loaded after the helper, which puts the stand-in's relay into the SDK first.
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { requestTalkAction } = await import('../src/cli/talk-approvals.mjs');

const messages = w => w.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:')).length;
const stop = w => requestTalkAction(w.dataDirectory, { kind: 'stop', jobId });
const stops = w => w.peer.turns.filter(({ value }) => value.type === 'abort');
const used = async w => (await w.host.places.sweep()).value.used;

for (const proved of [true, false]) {
  test(`the operator's Stop sends one stop message until ${proved ? 'the buyer has confirmed it' : 'its time is over'}`, { timeout: 300_000 }, async t => {
    const w = await talkWorld(t);
    await w.open();
    await w.peer.sendOpening();
    await w.peer.gotReply();
    await w.peer.offer('7.5');
    await until(() => w.peer.turns.length === 1 && w.peer.receipts.length === 1, 'answer and receipt', 40_000);
    await w.peer.take(w.peer.turns[0]);
    await w.peer.receipt(w.peer.turns[0]);
    await until(async () => (await w.life()).outbox[0].state === 'acknowledged', 'confirmed answer', 40_000);

    // The command alone ends nothing and frees nothing. The next start reads it.
    await w.stop();
    assert.deepEqual(await stop(w), { ok: true });
    assert.equal((await w.row()).terminalCause, undefined);
    const drop = { role: 'seller', type: 'send', effect: 'drop' }, mark = w.sent.length;
    w.local.script(drop, drop);
    await w.open();
    const row = await until(async () => { const r = await w.row(); return r.terminalCause && r; }, 'saved end', 40_000);
    assert.deepEqual([row.terminalCause, row.stopped], ['stopped', true]);
    await until(() => stops(w).length, 'stop message after two lost ones', 90_000);
    assert.ok(w.sent.length >= mark + 3);
    assert.equal(await used(w), 0, 'the place is free while the message is repeated');
    await w.stop();
    await w.open();
    await until(() => stops(w).length > 1, 'the same message after the restart', 60_000);
    assert.equal(new Set(stops(w).map(({ bytes }) => bytes)).size, 1);
    assert.equal(stops(w)[0].value.body.reason, 'withdrawn');
    assert.equal((await w.peer.take(stops(w)[0])).session.status, 'aborted');

    if (proved) {
      await w.peer.receipt(stops(w)[0]);
      await until(async () => (await w.row()).evidence?.some(item => item.kind === 'receipt'), 'saved receipt', 40_000);
    } else {
      w.advance((await w.life()).session.timeoutMs);
    }
    await wait(6000); // One round lists the talk for the last time.
    const count = w.sent.length;
    w.advance(31_000);
    await wait(6000);
    assert.equal(w.sent.length, count, 'no further box');
    assert.equal(messages(w), 2, 'one signature for the answer and one for the stop');
    assert.deepEqual(w.errors, []);
  });
}

test('a Stop that comes after the decision and before the signature leaves the stop as the only message', { timeout: 200_000 }, async t => {
  const w = await talkWorld(t);
  let asked;
  w.afterStep = async label => { if (label === 'draft answer' && !asked) { asked = true; assert.deepEqual(await stop(w), { ok: true }); } };
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await w.peer.offer('7.5');
  await until(() => w.peer.turns.length, 'stop message', 60_000);
  await wait(6000);
  assert.ok(asked);
  assert.deepEqual([...new Set(w.peer.turns.map(({ value }) => value.type))], ['abort']);
  assert.equal(messages(w), 1);
  assert.equal(await used(w), 0);
});

// The program ends after the stop message has its number and before it has its signature. The restart signs that same message.
for (const [form, step] of [['answers an offer', 'draft answer'], ['answers an offer', 'number for turn'], ['follows our own answer', 'draft answer']]) {
  test(`a stop that ${form}, saved but not signed (${step}), is sent after the restart`, { timeout: 200_000 }, async t => {
    const replies = form === 'answers an offer', w = await talkWorld(t, replies ? { settings: { answerMode: 'ask' } } : {});
    await w.open();
    await w.peer.sendOpening();
    await w.peer.gotReply();
    await w.peer.offer('7.5');
    if (replies) await until(async () => (await w.row()).reviewTarget?.code === 'ask_mode', 'question', 40_000);
    else {
      await until(() => w.peer.turns.length === 1, 'answer', 40_000);
      await w.peer.receipt(w.peer.turns[0]);
      await until(async () => (await w.life()).outbox[0].state === 'acknowledged', 'confirmed answer', 40_000);
    }
    const signed = messages(w);
    w.cut('after ' + step);
    assert.deepEqual(await stop(w), { ok: true });
    await until(() => w.wasCut, 'cut', 40_000);
    await w.stop();
    const { draft, transcript } = await w.life();
    assert.deepEqual([draft.type, draft.refs], ['abort', replies ? { repliesTo: transcript.at(-1).sequence } : undefined]);
    assert.deepEqual([messages(w), stops(w).length], [signed, 0], 'neither signed nor sent before the restart');

    await w.open();
    const [sent] = await until(() => stops(w).length && stops(w), 'stop message after the restart', 60_000);
    const message = { ...sent.value };
    delete message.signature;
    assert.deepEqual(message, draft);
    assert.equal(messages(w), signed + 1, 'one signature');
    if (replies) assert.equal((await w.peer.take(sent)).session.status, 'aborted');
    assert.equal(await used(w), 0);
    assert.deepEqual(w.errors, []);
  });
}

test('a Stop before the talk opens stays local, and one that can\'t be read holds the talk', { timeout: 200_000 }, async t => {
  const early = await talkWorld(t);
  await early.open();
  assert.deepEqual(await stop(early), { ok: true });
  await until(async () => (await early.row()).terminalCause === 'stopped', 'saved end', 40_000);
  assert.equal(await used(early), 0);
  assert.deepEqual([early.sent.length, messages(early)], [0, 0]);
  await early.stop();

  const w = await talkWorld(t);
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await writeFile(join(w.dataDirectory, 'seller', 'negotiation', sha256Hex('seller\0' + jobId), 'stop.json'), '{', { mode: 0o600 });
  const count = w.sent.length;
  await w.peer.offer('7.5');
  await wait(12_000);
  assert.deepEqual([w.sent.length, messages(w), (await w.row()).terminalCause], [count, 0, undefined]);
  assert.equal(await used(w), 1, 'the place stays');
});
