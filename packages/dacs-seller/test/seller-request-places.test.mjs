// Unit tests for per-purchase request places, raw-byte code lookup, and bounded body reads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';

const { createJobLook, createRequestPlaces } = await import('../src/dacs/seller-request-places.mjs');

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MAX_BODY = 65_536;

const cap = (ch) => ch.repeat(43);
const sha = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const claim = (hex) => `did:demos:agent:${hex.repeat(64)}`;
const raw = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

function fakeReq() {
  const req = new EventEmitter();
  req.paused = false;
  req.pause = () => { req.paused = true; };
  return req;
}

// Independent sliding-window counter: tracks admission timestamps per key over any 60 s interval.
function slidingCounter(windowMs) {
  const hits = new Map();
  return {
    record(key, at) {
      const list = hits.get(key) ?? [];
      list.push(at);
      hits.set(key, list);
    },
    maxInWindow(key, fromTime) {
      const list = (hits.get(key) ?? []).filter((t) => t >= fromTime);
      let best = 0;
      let left = 0;
      for (let right = 0; right < list.length; right++) {
        while (list[right] - list[left] >= windowMs) left++;
        best = Math.max(best, right - left + 1);
      }
      return best;
    },
  };
}

function makeHarness({ jobs = {}, maxConcurrent = 16, maxRequestsPerWindow = 120, windowMs = MINUTE, startTime = 0 } = {}) {
  const clock = { ms: startTime };
  const map = new Map(Object.entries(jobs));
  const jobOf = (body) => {
    const key = body.toString('utf8');
    return map.get(key) ?? null;
  };
  const places = createRequestPlaces({ now: () => clock.ms, maxConcurrent, maxRequestsPerWindow, windowMs, jobOf });
  return { clock, map, places };
}

test('a paid buyer reads and fetches while others use up every shared request', () => {
  const clock = { ms: 0 };
  const counter = slidingCounter(MINUTE);
  let signedServed = 0;
  let othersServed = 0;
  let startedServed = 0;
  const startedMap = new Map();
  const startedJobs = createRequestPlaces({
    now: () => clock.ms,
    maxConcurrent: 16,
    maxRequestsPerWindow: 120,
    windowMs: MINUTE,
    jobOf: (body) => {
      const text = body.toString('utf8');
      if (text === 'signed') return { jobId: 'J-signed', stage: 'signed' };
      return startedMap.get(text) ?? null;
    },
  });
  for (let s = 0; s < 120; s++) {
    clock.ms = s * SECOND;
    for (let i = 0; i < 200; i++) {
      const p = startedJobs.take(raw('other'));
      if (p !== null) { othersServed++; counter.record('others', clock.ms); p.end(); }
    }
    for (let i = 0; i < 200; i++) {
      const label = `begun-${s}-${i}`;
      startedMap.set(label, { jobId: `J-${label}`, stage: 'started' });
      const p = startedJobs.take(raw(label));
      if (p !== null) { startedServed++; counter.record('started', clock.ms); p.end(); }
    }
    if (s % 2 === 0) {
      const p = startedJobs.take(raw('signed'));
      if (p !== null) { signedServed++; counter.record('signed', clock.ms); p.end(); }
    }
  }
  assert.equal(signedServed, 60);
  assert.equal(othersServed, 358);
  assert.equal(startedServed, 358);
  // Independent counter checks steady-state windows (after initial burst at t=0 is drained).
  assert.ok(counter.maxInWindow('others', SECOND) <= 120);
  assert.ok(counter.maxInWindow('started', SECOND) <= 120);
  assert.ok(counter.maxInWindow('signed', 0) <= 60);
});

test('an open purchase goes on while others use up every shared request', () => {
  const { clock, places } = makeHarness({
    jobs: {
      claim: { jobId: 'J-1', stage: 'started' },
      cap: { jobId: 'J-1', stage: 'open' },
    },
  });
  for (let i = 0; i < 120; i++) {
    const p = places.take(raw('other'));
    assert.ok(p !== null);
    p.end();
  }
  assert.equal(places.take(raw('other')), null);

  const startedPlace = places.take(raw('claim'));
  assert.ok(startedPlace !== null);
  startedPlace.end();

  const openPlace = places.take(raw('cap'));
  assert.ok(openPlace !== null);
  openPlace.end();

  clock.ms = 499;
  assert.equal(places.take(raw('other')), null);

  clock.ms = 500;
  const refilled = places.take(raw('other'));
  assert.ok(refilled !== null);
  refilled.end();
  assert.equal(places.take(raw('other')), null);
});

test('purchases that were only begun share one small allowance and never hold up an open one', () => {
  const clock = { ms: 0 };
  const jobs = new Map([
    ['open', { jobId: 'J-open', stage: 'open' }],
    ['one', { jobId: 'J-one', stage: 'started' }],
  ]);
  const places = createRequestPlaces({
    now: () => clock.ms,
    maxConcurrent: 16,
    maxRequestsPerWindow: 120,
    windowMs: MINUTE,
    jobOf: (body) => jobs.get(body.toString('utf8')) ?? null,
  });

  let firstJobServed = 0;
  for (let i = 0; i < 11; i++) {
    const p = places.take(raw('one'));
    if (p !== null) { firstJobServed++; p.end(); }
  }
  assert.equal(firstJobServed, 10);

  let otherBegunServed = 0;
  for (let i = 0; i < 500; i++) {
    const label = `begun-${i}`;
    jobs.set(label, { jobId: `J-${label}`, stage: 'started' });
    const p = places.take(raw(label));
    if (p !== null) { otherBegunServed++; p.end(); }
  }
  assert.equal(otherBegunServed, 110);

  jobs.set('extra', { jobId: 'J-extra', stage: 'started' });
  assert.equal(places.take(raw('extra')), null);

  const openPlace = places.take(raw('open'));
  assert.ok(openPlace !== null);
  openPlace.end();

  const otherPlace = places.take(raw('other'));
  assert.ok(otherPlace !== null);
  otherPlace.end();
});

test('requests of others leave places free for open purchases, and seven waiting open purchases leave two places free for signed ones', () => {
  const jobs = {
    started: { jobId: 'J-s', stage: 'started' },
    open1: { jobId: 'J-o1', stage: 'open' },
    open2: { jobId: 'J-o2', stage: 'open' },
    open3: { jobId: 'J-o3', stage: 'open' },
    signed: { jobId: 'J-sig', stage: 'signed' },
  };
  const partA = makeHarness({ jobs });
  const heldA = [];
  let othersAdmitted = 0;
  for (let i = 0; i < 16; i++) {
    const p = partA.places.take(raw('other'));
    if (p !== null) { othersAdmitted++; heldA.push(p); }
  }
  assert.equal(othersAdmitted, 8);
  assert.equal(partA.places.take(raw('started')), null);

  const takeAll = (places, label, limit) => {
    let count = 0;
    const held = [];
    for (let i = 0; i < limit; i++) {
      const p = places.take(raw(label));
      if (p !== null) { count++; held.push(p); }
    }
    return { count, held };
  };
  const o1 = takeAll(partA.places, 'open1', 5);
  const o2 = takeAll(partA.places, 'open2', 5);
  const o3 = takeAll(partA.places, 'open3', 5);
  const sigA = takeAll(partA.places, 'signed', 5);
  assert.equal(o1.count, 3);
  assert.equal(o2.count, 3);
  assert.equal(o3.count, 0);
  assert.equal(sigA.count, 2);
  for (const p of [...heldA, ...o1.held, ...o2.held, ...sigA.held]) {
    p.end();
    p.end(); // second end is a no-op and must not release another request's place
  }
  const reopened = [];
  for (let i = 0; i < 8; i++) {
    const p = partA.places.take(raw('other'));
    assert.ok(p !== null);
    reopened.push(p);
  }
  assert.equal(partA.places.take(raw('other')), null);
  for (const p of reopened) p.end();

  const jobsB = { open8: { jobId: 'J-8', stage: 'open' }, signed: { jobId: 'J-sig', stage: 'signed' } };
  for (let i = 1; i <= 7; i++) jobsB[`open${i}`] = { jobId: `J-${i}`, stage: 'open' };
  const partB = makeHarness({ jobs: jobsB });
  const heldB = [];
  for (let i = 1; i <= 7; i++) {
    for (let j = 0; j < 2; j++) {
      const p = partB.places.take(raw(`open${i}`));
      assert.ok(p !== null);
      heldB.push(p);
    }
  }
  assert.equal(heldB.length, 14);
  assert.equal(partB.places.take(raw('open8')), null);
  const sigB = takeAll(partB.places, 'signed', 5);
  assert.equal(sigB.count, 2);
  for (const p of [...heldB, ...sigB.held]) p.end();
  const afterB = partB.places.take(raw('open8'));
  assert.ok(afterB !== null);
  afterB.end();
});

test('one job takes at most three places and sixty requests a minute, and holds up no other job', () => {
  const { places } = makeHarness({
    jobs: {
      a: { jobId: 'J-a', stage: 'open' },
      b: { jobId: 'J-b', stage: 'open' },
    },
  });
  const held = [];
  for (let i = 0; i < 4; i++) {
    const p = places.take(raw('a'));
    if (p !== null) held.push(p);
  }
  assert.equal(held.length, 3);
  const otherDuring = places.take(raw('b'));
  assert.ok(otherDuring !== null);
  otherDuring.end();

  for (const p of held) p.end();

  let moreServed = 0;
  for (let i = 0; i < 60; i++) {
    const p = places.take(raw('a'));
    if (p !== null) { moreServed++; p.end(); }
  }
  assert.equal(moreServed, 57);
  const otherAfter = places.take(raw('b'));
  assert.ok(otherAfter !== null);
  otherAfter.end();
});

test('only a code that is open now names its job', () => {
  const clock = { ms: 1_000 };
  const liveCap = cap('A');
  const foreignCap = cap('B');
  const unknownCap = cap('C');
  const liveClaim = claim('1');
  const wrongClaim = claim('2');
  const capJobs = new Map([[sha(liveCap), { jobId: 'J-cap', stage: 'open' }]]);
  const sessions = new Map([
    ['J-live', { status: 'live', claim: liveClaim, expiresAt: 2_000 }],
    ['J-expired', { status: 'live', claim: liveClaim, expiresAt: 1_000 }],
    ['J-retired', { status: 'retired', claim: liveClaim, expiresAt: 2_000 }],
  ]);
  const look = createJobLook({
    capabilityJob: (digest) => capJobs.get(digest) ?? null,
    readSession: (jobId) => sessions.get(jobId) ?? null,
    now: () => clock.ms,
  });

  // Positive cases: live, foreign inside body, with spaces, unknown capability inside buyerIdentityBundle with live claim and jobId.
  assert.deepEqual(look(raw({ capability: liveCap })), { jobId: 'J-cap', stage: 'open' });
  assert.deepEqual(look(raw({ body: { capability: foreignCap }, capability: liveCap })), { jobId: 'J-cap', stage: 'open' });
  assert.deepEqual(look(raw(`{ "capability" :  "${liveCap}" }`)), { jobId: 'J-cap', stage: 'open' });
  assert.deepEqual(look(raw({ buyerIdentityBundle: { capability: unknownCap }, claim: liveClaim, jobId: 'J-live' })), { jobId: 'J-live', stage: 'started' });

  // Negative cases: expired, retired, wrong job, only the job ID, escaped text, too short, empty, no text.
  assert.equal(look(raw({ claim: liveClaim, jobId: 'J-expired' })), null);
  assert.equal(look(raw({ claim: liveClaim, jobId: 'J-retired' })), null);
  assert.equal(look(raw({ claim: wrongClaim, jobId: 'J-live' })), null);
  assert.equal(look(raw({ claim: liveClaim, jobId: 'J-missing' })), null);
  assert.equal(look(raw({ jobId: 'J-live' })), null);
  assert.equal(look(raw(`{"\\u0063apability":"${liveCap}"}`)), null);
  assert.equal(look(raw({ claim: liveClaim, jobId: 'J-live\\x' })), null);
  assert.equal(look(raw(`{"claim":"${liveClaim}","jobId":"J-live\\\\x"}`)), null);
  assert.equal(look(raw({ capability: 'A'.repeat(42) })), null);
  assert.equal(look(raw({ capability: 'A'.repeat(44) })), null);
  assert.equal(look(Buffer.alloc(0)), null);
  assert.equal(look(`{"capability":"${liveCap}"}`), null);
  assert.equal(look(null), null);

  // Word inside another member's JSON string value does not match because quotes are escaped.
  assert.equal(look(raw({ body: JSON.stringify({ capability: liveCap }) })), null);
  // Duplicate member: last value decides.
  assert.equal(look(raw(`{"capability":"${liveCap}","capability":"${foreignCap}"}`)), null);
  assert.deepEqual(look(raw(`{"capability":"${foreignCap}","capability":"${liveCap}"}`)), { jobId: 'J-cap', stage: 'open' });
  // Non-UTF-8 bytes do not throw and still allow a valid trailing match (or return null when corrupted).
  const invalidUtf8 = Buffer.concat([Buffer.from([0xff, 0xfe, 0x80]), raw({ capability: liveCap })]);
  assert.deepEqual(look(invalidUtf8), { jobId: 'J-cap', stage: 'open' });
  assert.equal(look(Buffer.from([0xff, 0xfe, 0x80, 0xc3, 0x28])), null);
});

test('a look that fails counts as a request of others', () => {
  const places = createRequestPlaces({
    now: () => 0,
    maxConcurrent: 16,
    maxRequestsPerWindow: 1,
    windowMs: MINUTE,
    jobOf: () => { throw new Error('store unreadable'); },
  });
  const first = places.take(raw({ anything: true }));
  assert.ok(first !== null);
  first.end();
  assert.equal(places.take(raw({ anything: true })), null);
});

test('a clock set back neither refills nor blocks the shared requests', () => {
  const clock = { ms: 10 * MINUTE };
  const places = createRequestPlaces({ now: () => clock.ms, maxConcurrent: 16, maxRequestsPerWindow: 120, windowMs: MINUTE });
  for (let i = 0; i < 120; i++) {
    const p = places.take(null);
    assert.ok(p !== null);
    p.end();
  }
  assert.equal(places.take(null), null);

  clock.ms -= 60 * MINUTE;
  assert.equal(places.take(null), null);

  clock.ms += 500;
  const refilled = places.take(null);
  assert.ok(refilled !== null);
  refilled.end();
  assert.equal(places.take(null), null);
});

test('without session routes every request shares one allowance and all places', () => {
  const places = createRequestPlaces({ now: () => 0, maxConcurrent: 16, maxRequestsPerWindow: 120, windowMs: MINUTE });
  const held = [];
  for (let i = 0; i < 17; i++) {
    const p = places.take(raw({ capability: cap('A') }));
    if (p !== null) held.push(p);
  }
  assert.equal(held.length, 16);
  for (const p of held) p.end();
});

test('unfinished bodies keep no finished one out, and the oldest gives way', async () => {
  const places = createRequestPlaces({ now: () => 0, maxConcurrent: 16, maxRequestsPerWindow: 120, windowMs: MINUTE });
  const pendingReqs = [];
  const pendingPromises = [];
  for (let i = 0; i < 300; i++) {
    const req = fakeReq();
    pendingReqs.push(req);
    pendingPromises.push(places.read(req, { timeoutMs: 60_000, maxBytes: MAX_BODY }).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, code: error.code, status: error.status }),
    ));
  }

  const wholeReq = fakeReq();
  const wholePromise = places.read(wholeReq, { timeoutMs: 60_000, maxBytes: MAX_BODY });
  wholeReq.emit('data', Buffer.from('hello'));
  wholeReq.emit('end');
  assert.deepEqual(await wholePromise, Buffer.from('hello'));

  const first45 = await Promise.all(pendingPromises.slice(0, 45));
  for (const result of first45) {
    assert.deepEqual(result, { ok: false, code: 'body_timeout', status: 408 });
  }
  for (let i = 0; i < 45; i++) assert.equal(pendingReqs[i].paused, true);

  const largeReq = fakeReq();
  const largePromise = places.read(largeReq, { timeoutMs: 60_000, maxBytes: MAX_BODY });
  largeReq.emit('data', Buffer.alloc(MAX_BODY + 1));
  await assert.rejects(largePromise, { code: 'body_too_large', status: 413 });
  assert.equal(largeReq.paused, true);

  // Clean up remaining unfinished reads, including aborted and error paths.
  pendingReqs[45].emit('aborted');
  assert.deepEqual(await pendingPromises[45], { ok: false, code: 'body_interrupted', status: 408 });
  pendingReqs[46].emit('error', new Error('reset'));
  const err46 = await pendingPromises[46];
  assert.equal(err46.ok, false);
  for (let i = 47; i < 300; i++) pendingReqs[i].emit('end');
  await Promise.all(pendingPromises.slice(47));
});

test('binding an Agreement does not double a job\'s places or request allowance', () => {
  const stage = { value: 'open' };
  const places = createRequestPlaces({
    now: () => 0,
    maxConcurrent: 16,
    maxRequestsPerWindow: 120,
    windowMs: MINUTE,
    jobOf: () => ({ jobId: 'J-upgrade', stage: stage.value }),
  });
  const held = [];
  for (let i = 0; i < 3; i++) {
    const p = places.take(raw('req'));
    assert.ok(p !== null);
    held.push(p);
  }
  stage.value = 'signed';
  assert.equal(places.take(raw('req')), null);

  for (const p of held) p.end();

  let moreServed = 0;
  for (let i = 0; i < 60; i++) {
    const p = places.take(raw('req'));
    if (p !== null) { moreServed++; p.end(); }
  }
  assert.equal(moreServed, 57);
});

test('refused requests on begun jobs do not evict another job\'s allowance', () => {
  const jobs = new Map([['open', { jobId: 'J-open', stage: 'open' }]]);
  const places = createRequestPlaces({
    now: () => 0,
    maxConcurrent: 16,
    maxRequestsPerWindow: 120,
    windowMs: MINUTE,
    jobOf: (body) => jobs.get(body.toString('utf8')) ?? null,
  });

  for (let i = 0; i < 60; i++) {
    const p = places.take(raw('open'));
    assert.ok(p !== null);
    p.end();
  }
  assert.equal(places.take(raw('open')), null);

  for (let i = 0; i < 120; i++) {
    const label = `drain-${i}`;
    jobs.set(label, { jobId: `J-${label}`, stage: 'started' });
    const p = places.take(raw(label));
    assert.ok(p !== null);
    p.end();
  }

  for (let i = 0; i < 1_080; i++) {
    const label = `refused-${i}`;
    jobs.set(label, { jobId: `J-${label}`, stage: 'started' });
    assert.equal(places.take(raw(label)), null);
  }
  assert.equal(places.take(raw('open')), null);
});

test('an active job entry is never evicted when more than MAX_ENTRIES idle jobs arrive', () => {
  const jobs = new Map([['active', { jobId: 'J-active', stage: 'open' }]]);
  const places = createRequestPlaces({
    now: () => 0,
    maxConcurrent: 16,
    maxRequestsPerWindow: 2_000,
    windowMs: MINUTE,
    jobOf: (body) => jobs.get(body.toString('utf8')) ?? null,
  });

  const held = [];
  for (let i = 0; i < 3; i++) {
    const p = places.take(raw('active'));
    assert.ok(p !== null);
    held.push(p);
  }
  assert.equal(places.take(raw('active')), null);

  for (let i = 0; i < 1_050; i++) {
    const label = `idle-${i}`;
    jobs.set(label, { jobId: `J-${label}`, stage: 'open' });
    const p = places.take(raw(label));
    assert.ok(p !== null, label);
    p.end();
  }

  assert.equal(places.take(raw('active')), null);
  for (const p of held) p.end();
  const reopened = places.take(raw('active'));
  assert.ok(reopened !== null);
  reopened.end();
});

test('an unfinished body times out after timeoutMs and pauses the request', { timeout: 2_000 }, async () => {
  const places = createRequestPlaces({ now: () => 0, maxConcurrent: 16, maxRequestsPerWindow: 120, windowMs: MINUTE });
  const req = fakeReq();
  await assert.rejects(
    places.read(req, { timeoutMs: 25, maxBytes: MAX_BODY }),
    { code: 'body_timeout', status: 408 },
  );
  assert.equal(req.paused, true);
});
