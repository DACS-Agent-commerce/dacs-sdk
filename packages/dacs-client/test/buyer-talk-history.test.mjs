import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, jobId, supported, world } from './helpers/buyer-talk-world.mjs';

const options = { skip: !supported && 'needs WebSocket and module hooks' };
const openingSigns = s => s.signed.filter(text => text.startsWith('dacs-x-rfq-open:v1:'));

async function admitted(t) {
  const s = await world();
  t.after(() => s.close());
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  return s;
}

// Keep distinct, genuinely sealed seller boxes from a concluded exchange between these accounts.
async function previous(t, count) {
  const old = await admitted(t);
  await old.worker.run();
  assert.ok(await eventually(() => old.seller.turns.length));
  const repeat = await old.sellerTurn('reject', { reason: 'price' });
  assert.equal(await old.worker.wait(), 'saved');
  await old.worker.run();
  old.close();
  for (let i = 2; i < count; i++) await repeat();
  const rows = old.relay.rows.filter(row => row.from === old.talk.binding.seller.slice(-64));
  assert.equal(new Set(rows.map(row => row.messageHash)).size, count);
  return rows;
}

for (const count of [0, 16, 17, 40, 200]) test(`first offer answered after ${count} old boxes`, options, async t => {
  const history = count ? await previous(t, count) : [];
  const s = await admitted(t);
  for (const row of history) s.relay.push(row);
  await s.worker.run();
  assert.ok(s.facts.talk.channelId);
  assert.ok(await eventually(() => s.seller.turns.length));
  assert.deepEqual(s.seller.turns.map(turn => turn.type), ['offer']);
  assert.equal(openingSigns(s).length, 1);
  assert.deepEqual(s.facts.talk.slots.map(slot => slot.kind).sort(),
    ['register', 'opening', 'offer', ...Array(Math.max(1, Math.ceil(count / 32))).fill('history')].sort());
  assert.equal(s.signed.length, s.facts.talk.slots.length);
  assert.equal(s.relay.sent.length, 2);
  await s.sellerTurn('reject', { reason: 'price' });
  assert.equal(await s.worker.wait(), 'saved');
  await s.worker.run();
  assert.equal(s.facts.lifecycle.transcript.length, 2);
  assert.ok(await eventually(() => s.seller.receipts.length));
  assert.equal(s.seller.receipts[0].channelId, s.facts.talk.channelId);
});

async function interrupted(t) {
  const s = await admitted(t);
  const wire = await s.connect();
  const respond = s.relay.onBox;
  s.relay.onBox = () => wire.close();
  await wire.join(jobId);
  assert.ok(s.facts.talk.openingBox);
  assert.ok(!s.facts.talk.sellerOpening);
  assert.deepEqual(s.relay.sent, [s.facts.talk.openingBox.messageHash]);
  s.restart();
  s.relay.onBox = respond;
  return s;
}

test('restart before a reply resends exactly the saved box after scanning old history', options, async t => {
  const history = await previous(t, 17);
  const s = await interrupted(t);
  const { opening, openingBox, talkSecret } = s.facts.talk;
  for (const row of history) s.relay.push(row);
  const joined = await (await s.connect()).join(jobId);
  assert.ok(joined.channelId);
  assert.deepEqual(s.facts.talk.opening, opening);
  assert.equal(s.facts.talk.talkSecret, talkSecret);
  assert.deepEqual(s.facts.talk.openingBox, openingBox);
  assert.deepEqual(s.relay.sent, [openingBox.messageHash, openingBox.messageHash]);
  assert.equal(openingSigns(s).length, 1);
});

test('newest first history puts data before its opening, across pages of old messages', options, async t => {
  const history = await previous(t, 40);
  const s = await interrupted(t);
  s.relay.push(history.shift());
  await s.relay.onBox(s.facts.talk.openingBox);
  while (history.length > 1) s.relay.push(history.shift());
  s.seller.turns.push({ sequence: 1 });
  await s.sellerTurn('reject', { reason: 'price' });
  const label = s.relay.rows.at(-1).messageHash;
  s.relay.push(history.shift());
  const wire = await s.connect();
  assert.equal((await wire.join(jobId)).channelId, s.seller.channelId);
  const answer = await wire.wait(jobId, s.facts.talk.end, AbortSignal.timeout(1000));
  assert.equal(answer?.label, label);
  assert.equal(answer.kind, 'turn');
  assert.equal(s.relay.sent.length, 1);
  assert.equal(openingSigns(s).length, 1);
});

for (const count of [16, 17]) test(`${count} distinct boxes with a valid opening for this job`, options, async t => {
  const s = await interrupted(t);
  await s.relay.onBox(s.facts.talk.openingBox);
  for (let i = 1; i < count; i++) await s.seller.repeatOpening();
  const result = await (await s.connect()).join(jobId);
  if (count === 16) assert.equal(result.channelId, s.seller.channelId);
  else assert.deepEqual(result, { ok: false, code: 'size' });
  assert.equal(s.relay.sent.length, 1);
  assert.equal(openingSigns(s).length, 1);
});
