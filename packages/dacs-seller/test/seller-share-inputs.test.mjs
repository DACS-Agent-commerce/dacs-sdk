import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createRequestPlaces } from '../src/dacs/seller-request-places.mjs';

class Refusal extends Error {
  constructor(code, status) { super(code); Object.assign(this, { code, status }); }
}

function requests(jobOf = job => job) {
  let at = 0;
  const places = createRequestPlaces({ now: () => at, maxConcurrent: 8, maxRequestsPerWindow: 120, windowMs: 60_000, jobOf }, Refusal);
  function ask(job) {
    const place = places.take(job);
    place?.end();
    return Number(place !== null);
  }
  return { places, ask, move(ms) { at = ms; } };
}
const job = (stage, id = 1) => ({ stage, jobId: 'job-' + id });

// Keep the card inputs and the released TP-1 ceilings. The general window is
// fixed, while the shared start bucket earns two requests a second.
test('two hundred general and two hundred started requests a second leave all sixty signed reads', () => {
  const { ask, move } = requests();
  let general = 0, started = 0, signed = 0;
  for (let second = 0; second < 120; second++) {
    move(second * 1000);
    for (let i = 0; i < 200; i++) {
      general += ask(null);
      started += ask(job('started', i + 2));
    }
    if (second % 2 === 0) signed += ask(job('signed'));
  }
  assert.deepEqual([general, started, signed], [240, 358, 60]);
});

test('general, started and open counts stay separate across 499 and 500 ms and a clock reversal', () => {
  const { ask, move } = requests();
  for (let i = 0; i < 120; i++) assert.equal(ask(null), 1);
  assert.equal(ask(job('started')), 1);
  assert.equal(ask(job('open')), 1);
  for (const ms of [499, 500, -3_600_000, -3_599_500, 59_999]) {
    move(ms);
    assert.equal(ask(null), 0);
  }
  move(60_000);
  assert.equal(ask(null), 1);
  const next = requests();
  for (let i = 0; i < 11; i++) assert.equal(next.ask(job('started')), 1);
  let others = 0;
  for (let n = 0; n < 500; n++) others += next.ask(job('started', n + 2));
  assert.equal(others, 109);
  assert.equal(next.ask(job('started', 502)), 0);
  assert.equal(next.ask(job('open')), 1);
  assert.equal(next.ask(null), 1);
});

test('without session routes seventeen concurrent requests share eight general places', () => {
  const { places } = requests(null);
  const held = Array.from({ length: 17 }, () => places.take(job('signed'))).filter(Boolean);
  assert.equal(held.length, 8);
  for (const place of held) place.end();
  places.take(null).end();
});

test('three hundred partial bodies give way to a whole body and reject byte 65537', async () => {
  const { places } = requests();
  const read = stream => places.read(stream, { timeoutMs: 5000, maxBytes: 65_536 });
  const streams = Array.from({ length: 300 }, () => new PassThrough());
  const pending = streams.map(s => read(s).catch(e => e));
  const complete = new PassThrough();
  const body = read(complete);
  complete.end('done');
  assert.equal(String(await body), 'done');
  const big = new PassThrough();
  const oversized = read(big);
  big.end(Buffer.alloc(65_537));
  await assert.rejects(oversized, { code: 'body_too_large', status: 413 });
  for (const stream of streams) stream.end('part');
  const results = await Promise.all(pending);
  for (const e of results.slice(0, 45)) assert.deepEqual([e.status, e.code], [408, 'body_timeout']);
  for (const b of results.slice(45)) assert.equal(String(b), 'part');
});

test('one hundred late orders keep independent counts and two places each under load', () => {
  const { places, ask } = requests();
  const general = Array.from({ length: 8 }, () => places.take(null));
  assert.ok(general.every(Boolean));
  for (let n = 0; n < 100; n++) {
    const late = job('ended', n);
    for (let i = 0; i < 3; i++) assert.equal(ask(late), 1);
  }
  const own = job('ended', 101);
  const pair = [places.take(own), places.take(own)];
  assert.ok(pair.every(Boolean));
  assert.equal(ask(own), 0);
  for (const place of pair) place.end();
  for (let i = 0; i < 238; i++) assert.equal(ask(own), 1);
  assert.equal(ask(own), 0);
  assert.equal(ask(job('ended', 102)), 1);
  for (const place of general) place.end();
});
