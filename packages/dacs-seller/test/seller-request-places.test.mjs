import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createJobLook, createRequestPlaces } from '../src/dacs/seller-request-places.mjs';

const MINUTE = 60_000;
const paths = { commands: '/commands', bootstrap: '/bootstrap', identity: '/identity' };
const raw = (value) => Buffer.from(JSON.stringify(value));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const claim = 'did:demos:agent:' + sha('session');
const jobId = '0'.repeat(26), capability = 'a'.repeat(43);
const command = { body: { jobId, payload: {} }, capability, delegation: { payload: { jobId } }, scope: { jobId } };

function lookup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE seller_delegated_keys (jobId TEXT PRIMARY KEY, claim TEXT, status TEXT, generation INTEGER, expiresAt INTEGER);
    CREATE TABLE seller_delegated_capabilities (capabilityDigest TEXT PRIMARY KEY, jobId TEXT, generation INTEGER,
      expiresAt INTEGER, delegation_expires_at INTEGER, agreementHash TEXT)`);
  db.prepare("INSERT INTO seller_delegated_keys VALUES (?, ?, 'live', 1, ?)").run(jobId, claim, MINUTE * 2);
  db.prepare('INSERT INTO seller_delegated_capabilities VALUES (?, ?, 1, ?, ?, NULL)').run(sha(capability), jobId, MINUTE, MINUTE + 1);
  const clock = { ms: 0 };
  const open = () => createJobLook({ db, now: () => clock.ms }, paths);
  return { db, clock, open };
}

test('only the command capability in the live generation identifies its own purchase', (t) => {
  const { db, open } = lookup(t);
  const jobOf = open(), body = raw(command);
  assert.deepEqual(jobOf(body, paths.commands), { jobId, stage: 'open' });
  for (const path of [paths.identity, paths.bootstrap, '/begin', '/health']) assert.equal(jobOf(body, path), null);
  const { capability: code, ...rest } = command;
  const other = '1'.repeat(26);
  for (const value of [rest, { ...rest, claim }, { ...rest, capability: sha(code) }, { ...rest, capability: 'x'.repeat(43) },
    { ...rest, payload: { capability } }, { ...rest, text: JSON.stringify({ capability }) }, [command],
    { ...command, scope: { jobId: other } }, { ...command, body: { jobId: other } },
    { ...command, delegation: { payload: { jobId: other } } }]) {
    assert.equal(jobOf(raw(value), paths.commands), null);
  }
  assert.equal(jobOf(Buffer.from('{"capability":"wrong",' + body.toString().slice(1)), paths.commands), null);
  db.exec('UPDATE seller_delegated_keys SET generation = 2');
  assert.equal(jobOf(body, paths.commands), null);
  db.exec("UPDATE seller_delegated_keys SET generation = 1, status = 'retired'");
  assert.equal(jobOf(body, paths.commands), null);
});

test('the bootstrap and identity claim belongs to a live, unexpired start', (t) => {
  const { db, open, clock } = lookup(t);
  db.exec('UPDATE seller_delegated_keys SET generation = 0');
  const jobOf = open(), start = { claim, scope: { jobId } };
  for (const route of [paths.bootstrap, paths.identity]) {
    assert.deepEqual(jobOf(raw(start), route), { jobId, stage: 'started' });
    assert.equal(jobOf(raw({ ...start, claim: 'did:demos:agent:' + sha('other') }), route), null);
    assert.equal(jobOf(raw({ ...start, capability }), route), null);
  }
  assert.equal(jobOf(raw(start), paths.commands), null);
  clock.ms = MINUTE * 2;
  assert.equal(jobOf(raw(start), paths.identity), null);
});

test('expiry of either deadline keeps signed orders, also on reopening', (t) => {
  const { db, open, clock } = lookup(t);
  const jobOf = open(), body = raw(command);
  clock.ms = MINUTE;
  assert.equal(jobOf(body, paths.commands), null);
  db.prepare('UPDATE seller_delegated_capabilities SET agreementHash = ?').run(sha('agreement'));
  clock.ms--;
  assert.deepEqual(jobOf(body, paths.commands), { jobId, stage: 'signed' });
  clock.ms++;
  assert.deepEqual(jobOf(body, paths.commands), { jobId, stage: 'ended' });
  db.exec('UPDATE seller_delegated_capabilities SET expiresAt = expiresAt + 2');
  clock.ms++;
  assert.deepEqual(open()(body, paths.commands), { jobId, stage: 'ended' });
  clock.ms += MINUTE * 2;
  assert.deepEqual(open()(body, paths.commands), { jobId, stage: 'ended' });
  db.exec('UPDATE seller_delegated_keys SET generation = 2');
  assert.equal(open()(body, paths.commands), null);
});

class Refusal extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}

function harness(options = {}) {
  const clock = { ms: 0 };
  const places = createRequestPlaces({ now: () => clock.ms, maxConcurrent: 8, maxRequestsPerWindow: 120,
    windowMs: MINUTE, jobOf: (job) => job, ...options }, Refusal);
  const ask = (job) => {
    const place = places.take(job);
    place?.end();
    return place !== null;
  };
  return { places, ask, clock };
}

test('eight general and six open requests leave two places for delivery in any release order', () => {
  for (let n = 0; n <= 8; n++) {
    const { places } = harness();
    const held = Array.from({ length: n }, () => places.take(null));
    for (let i = n; i < 14; i++) held.push(places.take({ jobId: String(i), stage: 'open' }));
    assert.ok(held.every(Boolean));
    const late = places.take({ jobId, stage: 'ended' });
    assert.ok(late);
    late.end();
    for (let i = n; i < 8; i++) held.push(places.take(null));
    for (let i = 0; i < 8; i++) held.push(places.take({ jobId: String(i), stage: 'started' }));
    for (let i = 0; i < n; i++) held.push(places.take({ jobId: String(i), stage: 'open' }));
    assert.ok(held.every(Boolean));
    for (const stage of ['started', 'open']) assert.equal(places.take({ jobId, stage }), null);
    assert.equal(places.take(null), null);
    const paid = { jobId, stage: 'ended' };
    const first = places.take(paid), second = places.take(paid);
    assert.ok(first && second);
    for (const place of held.reverse()) place.end();
    assert.equal(places.take(paid), null);
    first.end();
    first.end();
    const again = places.take(paid);
    assert.ok(again);
    assert.equal(places.take(paid), null);
    again.end();
    second.end();
  }
});

test('general requests keep their window and concurrency settings through a clock reversal', () => {
  const { ask, places, clock } = harness({ maxRequestsPerWindow: 3, maxConcurrent: 2, jobOf: null });
  const held = [places.take(null), places.take(null)];
  assert.ok(held.every(Boolean));
  assert.equal(ask(null), false);
  for (const place of held) place.end();
  clock.ms = MINUTE - 1;
  assert.equal(ask(null), false);
  clock.ms++;
  for (let n = 0; n < 3; n++) assert.ok(ask(null));
  clock.ms = 0;
  assert.equal(ask(null), false);
  clock.ms = MINUTE;
  assert.equal(ask(null), false);
});

test('purchase counts refill evenly across a minute boundary and a clock reversal', () => {
  const { ask, clock } = harness();
  for (let i = 0; i < 120; i++) assert.ok(ask(null));
  assert.equal(ask(null), false);
  clock.ms = MINUTE - 1;
  for (const [stage, count] of [['open', 60], ['started', 30], ['ended', 240]]) {
    const job = { jobId: stage, stage };
    for (let i = 0; i < count; i++) assert.ok(ask(job));
    assert.equal(ask(job), false);
    clock.ms = 0;
    assert.equal(ask(job), false);
    clock.ms = MINUTE;
    assert.equal(ask(job), false);
    clock.ms--;
  }
  clock.ms = MINUTE + 250;
  const paid = { jobId: 'ended', stage: 'ended' };
  assert.ok(ask(paid));
  assert.equal(ask(paid), false);
});

test('a program that asks three times a second is never refused, from the start of a payment to a late delivery', () => {
  const { ask, clock } = harness(), job = { jobId, stage: 'open' };
  for (let i = 0; i < 60; i++) assert.ok(ask(job));
  for (const stage of ['signed', 'ended']) {
    job.stage = stage;
    for (let second = 0; second < 180; second++) {
      clock.ms += 1000;
      for (let i = 0; i < 3; i++) assert.ok(ask(job), `${stage} ${second}`);
    }
  }
});

test('each ended purchase has its own count', () => {
  const { ask } = harness();
  for (let n = 0; n < 6; n++) {
    for (let i = 0; i < 240; i++) assert.ok(ask({ jobId: String(n), stage: 'ended' }));
  }
  const job = { jobId, stage: 'ended' };
  for (let i = 0; i < 240; i++) assert.ok(ask(job));
  assert.equal(ask(job), false);
});

test('a full table preserves active and spent counts and reserves paid delivery', () => {
  const { ask, places, clock } = harness();
  const first = { jobId, stage: 'ended' };
  for (let i = 0; i < 240; i++) assert.ok(ask(first));
  const open = { jobId: 'live', stage: 'open' };
  const held = Array.from({ length: 3 }, () => places.take(open));
  assert.ok(held.every(Boolean));
  for (let i = 0; i < 1024; i++) assert.ok(ask({ jobId: String(i), stage: 'ended' }));
  const paid = { jobId: 'delivery', stage: 'ended' };
  for (let i = 0; i < 240; i++) assert.ok(ask(paid));
  assert.equal(ask(paid), false);
  assert.equal(ask(open), false);
  assert.equal(ask(first), false);
  clock.ms = 249;
  assert.equal(ask(first), false);
  clock.ms++;
  assert.ok(ask(first));
  assert.equal(ask(first), false);
  for (const place of held) place.end();
});

test('all configured delivery places can be active together beyond the usual table size', () => {
  const { places, ask } = harness({ maxConcurrent: 1027 });
  const held = Array.from({ length: 1024 }, (_, n) => places.take({ jobId: String(n), stage: 'ended' }));
  assert.ok(held.every(Boolean));
  const job = { jobId, stage: 'ended' };
  const first = places.take(job), second = places.take(job);
  assert.ok(first && second);
  assert.equal(ask(job), false);
  first.end();
  second.end();
  for (let i = 0; i < 238; i++) assert.ok(ask(job));
  assert.equal(ask(job), false);
  for (const place of held) place.end();
});

test('body reads bound the number waiting, bytes and time and release interrupted readers', async () => {
  const { places, clock } = harness();
  const read = (req, timeoutMs = 5000) => places.read(req, { timeoutMs, maxBytes: 4 });
  const streams = Array.from({ length: 257 }, () => new PassThrough());
  const pending = streams.slice(0, 256).map((stream) => read(stream));
  clock.ms += 4999;
  pending.push(read(streams[256]));
  assert.equal(streams[0].isPaused(), true);
  await assert.rejects(pending[0], { code: 'body_timeout', status: 408 });
  assert.equal(streams[0].isPaused(), true);
  for (const stream of streams.slice(1)) stream.end('1234');
  for (const body of await Promise.all(pending.slice(1))) assert.equal(body.toString(), '1234');
  const large = new PassThrough(), tooLarge = read(large);
  large.write('123');
  large.write('45');
  await assert.rejects(tooLarge, { code: 'body_too_large', status: 413 });
  assert.equal(large.isPaused(), true);
  const broken = new PassThrough(), interrupted = read(broken);
  broken.emit('aborted');
  await assert.rejects(interrupted, { code: 'body_interrupted', status: 408 });
  await assert.rejects(read(new PassThrough(), 1), { code: 'body_timeout', status: 408 });
  for (const stream of [...streams, large, broken]) assert.equal(stream.listenerCount('data'), 0);
});

test('at capacity an ended order keeps its active requests and draws', () => {
  const { ask, places } = harness();
  for (let n = 0; n < 1024; n++) assert.ok(ask({ jobId: String(n), stage: 'ended' }));
  const job = { jobId, stage: 'ended' };
  const report = places.take(job);
  assert.ok(report);
  const delivery = places.take(job);
  assert.ok(delivery);
  assert.equal(ask(job), false);
  report.end();
  delivery.end();
  for (let i = 0; i < 238; i++) assert.ok(ask(job));
  assert.equal(ask(job), false);
  for (let i = 0; i < 11; i++) assert.ok(ask({ jobId: 'other-' + i, stage: 'ended' }));
  for (let i = 0; i < 2; i++) assert.ok(ask({ jobId: 'another', stage: 'ended' }));
});

test('one indexed lookup precedes admission and an unavailable lookup uses the general allowance', () => {
  let reads = 0;
  const db = { prepare: () => ({ get: (digest) => {
    reads++;
    assert.equal(digest, sha(capability));
    return { jobId, expiresAt: MINUTE, delegation_expires_at: MINUTE, agreementHash: null };
  } }) };
  const lookup = createJobLook({ db, now: () => 0 }, paths);
  const bytes = raw(command);
  assert.deepEqual(lookup(bytes, paths.commands), { jobId, stage: 'open' });
  assert.equal(reads, 1);
  const { places } = harness({ maxRequestsPerWindow: 1, jobOf: () => { throw new Error('unavailable'); } });
  const first = places.take(bytes, paths.commands);
  assert.ok(first);
  first.end();
  assert.equal(places.take(null), null);
});

test('the first unmatched quote ends the scan of a 64 KiB body', (t) => {
  const bytes = Buffer.from('\\"'.repeat(32 * 1024));
  const tokens = [], matchAll = String.prototype.matchAll;
  t.mock.method(String.prototype, 'matchAll', function* (pattern) {
    for (const match of matchAll.call(this, pattern)) {
      tokens.push(match[0]);
      yield match;
    }
  });
  const { open } = lookup(t);
  assert.equal(open()(bytes, paths.commands), null);
  assert.deepEqual(tokens, ['"']);
});

test('a body of more than 8,192 tokens is general before it is parsed or looked up', (t) => {
  const { places } = harness({ maxRequestsPerWindow: 1, jobOf: lookup(t).open() });
  const parse = t.mock.method(JSON, 'parse');
  const { matchAll } = String.prototype;
  let tokens = 0;
  t.mock.method(String.prototype, 'matchAll', function* (pattern) {
    for (const match of matchAll.call(this, pattern)) { tokens++; yield match; }
  });
  const order = (extra) => raw({ ...command, scope: { jobId, extra } });
  // The commas count, the numbers do not: a list with one more entry has one more token.
  places.take(order([1]), paths.commands).end();
  const most = Array.from({ length: 8193 - tokens }, () => 1);
  tokens = 0;
  places.take(order(most), paths.commands).end();
  assert.equal(tokens, 8192);
  assert.equal(parse.mock.callCount(), 2);
  for (const body of ['['.repeat(64 * 1024), '[],'.repeat(21 * 1024)].map((text) => Buffer.from(text))) {
    tokens = 0;
    places.take(body, paths.commands)?.end();
    assert.equal(tokens, 8193);
  }
  assert.equal(places.take(order([...most, 1]), paths.commands), null);
  assert.equal(parse.mock.callCount(), 2);
});

test('each signed purchase has six concurrent requests alongside the other purchases', () => {
  for (const maxConcurrent of [1, 2, 3, 8]) {
    const { places, ask } = harness({ maxConcurrent });
    const held = Array.from({ length: maxConcurrent }, () => places.take(null));
    for (const id of ['one', 'two', 'three']) {
      const job = { jobId: id, stage: 'signed' };
      for (let i = 0; i < 6; i++) held.push(places.take(job));
      assert.equal(ask(job), false);
    }
    assert.ok(held.every(Boolean));
    for (const stage of ['signed', 'ended']) assert.ok(ask({ jobId: stage, stage }));
    assert.equal(ask(null), false);
    for (const place of held) place.end();
  }
});

test('each signed and late order has its own draws beyond the unsigned table size', () => {
  for (const [stage, count] of [['signed', 240], ['ended', 240]]) {
    const { ask } = harness();
    for (let i = 0; i < 1024; i++) assert.ok(ask({ jobId: String(i), stage }));
    for (let i = 0; i < 2; i++) {
      const job = { jobId: 'next-' + i, stage };
      for (let j = 0; j < count; j++) assert.ok(ask(job));
      assert.equal(ask(job), false);
    }
  }
});

test('open requests and signed requests draw on one count through signing', () => {
  const { ask, places } = harness();
  const job = { jobId, stage: 'open' };
  const open = places.take(job);
  assert.ok(open);
  job.stage = 'signed';
  const signed = Array.from({ length: 5 }, () => places.take(job));
  assert.ok(signed.every(Boolean));
  assert.equal(ask(job), false);
  for (const place of [open, ...signed]) place.end();
  for (let i = 0; i < 234; i++) assert.ok(ask(job));
  assert.equal(ask(job), false);
});

test('the unsigned table bounds additional orders while signed orders keep their counts', () => {
  const { ask } = harness();
  for (let i = 0; i < 1024 + 60; i++) assert.ok(ask({ jobId: String(i), stage: 'open' }));
  assert.equal(ask({ jobId, stage: 'open' }), false);
  const promoted = { jobId: '1024', stage: 'signed' };
  for (let i = 0; i < 239; i++) assert.ok(ask(promoted));
  assert.equal(ask(promoted), false);
  assert.ok(ask({ jobId, stage: 'signed' }));
});

test('a full unsigned table reuses fully refilled idle entries', () => {
  const { places, ask, clock } = harness();
  for (let i = 0; i < 1024; i++) assert.ok(ask({ jobId: String(i), stage: 'open' }));
  clock.ms = MINUTE - 1;
  const held = [0, 1, 2].map((n) => places.take({ jobId: 'extra-' + n, stage: 'open' }));
  assert.ok(held.every(Boolean));
  assert.equal(ask({ jobId, stage: 'open' }), false);
  clock.ms++;
  assert.ok(ask({ jobId, stage: 'open' }));
  for (const place of held) place.end();
});

test('a fully refilled entry keeps its active requests through table reuse', () => {
  const { places, ask, clock } = harness();
  const job = { jobId, stage: 'signed' };
  // The purchase was idle before, so its entry must have left the cleanup's queue.
  assert.ok(ask(job));
  const held = Array.from({ length: 6 }, () => places.take(job));
  assert.ok(held.every(Boolean));
  for (let i = 0; i < 1024; i++) assert.ok(ask({ jobId: String(i), stage: 'signed' }));
  clock.ms = MINUTE;
  assert.ok(ask({ jobId: 'next', stage: 'signed' }));
  assert.equal(ask(job), false);
  for (const place of held) place.end();
  assert.ok(ask(job));
});

test('a full reader takes every new body and ends the one without data for the longest time', async () => {
  const { places } = harness();
  const streams = Array.from({ length: 258 }, () => new PassThrough());
  const read = (stream) => places.read(stream, { timeoutMs: 5000, maxBytes: 4 });
  const pending = streams.slice(0, 256).map(read);
  streams[0].write('1');
  const next = [read(streams[256]), read(streams[257])];
  for (const [n, paused] of [[0, false], [1, true], [2, true], [3, false], [256, false], [257, false]]) assert.equal(streams[n].isPaused(), paused, String(n));
  for (const n of [1, 2]) await assert.rejects(pending[n], { code: 'body_timeout', status: 408 });
  streams[0].end('2');
  for (const stream of streams.slice(3)) stream.end('2');
  assert.equal((await pending[0]).toString(), '12');
  for (const body of await Promise.all([...pending.slice(3), ...next])) assert.equal(body.toString(), '2');
});

test('only well-formed UTF-8 JSON reaches the indexed purchase lookup', () => {
  let reads = 0;
  const db = { prepare: () => ({ get: () => { reads++; return undefined; } }) };
  const identify = createJobLook({ db, now: () => 0 }, paths);
  const prefix = raw(command).subarray(0, -1);
  for (const tail of [Buffer.from(',}'), Buffer.from([44, 34, 120, 34, 58, 34, 255, 34, 125])]) {
    assert.equal(identify(Buffer.concat([prefix, tail]), paths.commands), null);
  }
  assert.equal(reads, 0);
});

test('an expired signed order is recognized from its capability row alone', (t) => {
  const { db } = lookup(t);
  db.exec("UPDATE seller_delegated_capabilities SET agreementHash = 'signed'");
  const identify = createJobLook({ db, now: () => MINUTE }, paths);
  assert.deepEqual(identify(raw(command), paths.commands), { jobId, stage: 'ended' });
});

test('the stored capability job must match all three jobs in the command', (t) => {
  const { open } = lookup(t);
  const other = '1'.repeat(26);
  const bytes = raw({ capability, scope: { jobId: other }, body: { jobId: other }, delegation: { payload: { jobId: other } } });
  assert.equal(open()(bytes, paths.commands), null);
});

test('a minted generation no longer identifies a start', (t) => {
  const { open } = lookup(t);
  const identify = open(), bytes = raw({ claim, scope: { jobId } });
  for (const path of [paths.bootstrap, paths.identity]) assert.equal(identify(bytes, path), null);
});

test('starts share a bound across distinct jobs and refill over the window', () => {
  const { ask, clock } = harness({ maxRequestsPerWindow: 2 });
  const start = (id) => ask({ jobId: id, stage: 'started' });
  assert.ok(start('one'));
  assert.ok(start('two'));
  assert.equal(start('three'), false);
  assert.ok(ask(null));
  clock.ms = MINUTE / 2;
  assert.ok(start('three'));
  assert.equal(start('four'), false);
});

test('malformed purchase identifiers and stages count as general requests', () => {
  for (const job of [{ jobId: '', stage: 'signed' }, { jobId: 1, stage: 'ended' }, { jobId, stage: ['ended'] }, { jobId, stage: 'toString' }]) {
    const { ask } = harness({ maxRequestsPerWindow: 1 });
    assert.ok(ask(job));
    assert.equal(ask(null), false);
  }
});

test('the unsigned table enforces its hard storage bound even with overflow draws available', (t) => {
  const { ask } = harness();
  const marker = 'stored-open-order';
  assert.ok(ask({ jobId: marker, stage: 'open' }));
  const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
  // Model a full table independently of the overflow bucket and the request clock.
  const limit = 1024 + 2 * 60 + 16;
  const reported = t.mock.getter(Map.prototype, 'size', function () {
    return this.has(marker) ? limit : size.call(this);
  });
  try {
    assert.equal(ask({ jobId, stage: 'open' }), false);
    assert.ok(ask({ jobId, stage: 'signed' }));
  } finally { reported.mock.restore(); }
  assert.ok(ask({ jobId, stage: 'open' }));
});
