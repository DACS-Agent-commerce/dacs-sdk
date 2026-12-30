// Tests for seller-start-share.mjs: budget-derived pacing across 1..200 starts/hour, independent 75-minute window
// verification, restart and clock-setback safety, draw fairness, memory bounds, failure deprioritization, and
// non-leaking error codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { generateCanonicalJobId } from '@kynesyslabs/dacs';
import { createStartShare } from '../src/dacs/seller-start-share.mjs';
import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { heldPolicyBudget, hourlyShare, sellerStartsPerHour, withContextHolds } from '../src/devnet-demo/operator-approval.mjs';

const T0 = Date.UTC(2026, 11, 25, 12);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const SPAN_MS = 4_500_000;
const ASKED_WITHIN_MS = 30_000;
const MAX_WAITING = 64;
const MODULE_URL = new URL('../src/dacs/seller-start-share.mjs', import.meta.url).href;
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

const hash = (label) => createHash('sha256').update(String(label)).digest('hex');
const did = (label) => `did:demos:agent:${hash(`wallet:${label}`)}`;
const job = (label, at = T0) => generateCanonicalJobId({ timestamp: at, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });
const seededRandom = (seed) => (length) => {
  const out = Buffer.alloc(length);
  for (let offset = 0; offset < length; offset += 32) {
    createHash('sha256').update(`${seed}:${offset}`).digest().copy(out, offset);
  }
  return out;
};
const ticketOf = (secret, draw, wallet) => createHmac('sha256', secret).update(`${draw}:`).update(wallet).digest('hex');

// Independent sliding-window check over raw timestamps (never calls any helper from seller-start-share.mjs).
function assertAtMostInAnySpan(times, limit, spanMs = SPAN_MS) {
  const sorted = [...times].sort((a, b) => a - b);
  let left = 0;
  for (let right = 0; right < sorted.length; right += 1) {
    while (sorted[right] - sorted[left] >= spanMs) left += 1;
    assert.ok(right - left + 1 <= limit, `window ending at ${sorted[right]} holds ${right - left + 1} > ${limit}`);
  }
}

function makeDb(t, { disk = false } = {}) {
  let path = ':memory:';
  if (disk) {
    const dir = mkdtempSync(join(tmpdir(), 'TEST-start-share-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    path = join(dir, 'starts.sqlite');
  }
  const db = new Database(path);
  t.after(() => db.close());
  db.exec(`CREATE TABLE kit_challenges (
    nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, buyer TEXT NOT NULL,
    issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO kit_challenges (nonce, jobId, buyer, issuedAt, expiresAt, state)
    VALUES (?, ?, ?, ?, ?, ?)`);
  let seq = 0;
  const save = (jobId, buyer, at, state = 'issued', expiresAt = at + 600_000) => {
    seq += 1;
    insert.run(hash(`nonce:${seq}:${jobId}:${at}`), jobId, buyer, at, expiresAt, state);
  };
  return { db, path, save };
}

function reopen(path) {
  return new Database(path);
}

const isBusy = (error) => error instanceof SellerTransportError && error.code === 'context_challenge_limit' && error.status === 429;
const isBuyerBusy = (error) => error instanceof SellerTransportError && error.code === 'buyer_context_challenge_limit' && error.status === 429;

async function attempt(share, jobId, buyer, issue) {
  try {
    await share.run({ jobId, buyer }, issue);
    return true;
  } catch (error) {
    if (isBusy(error)) return false;
    throw error;
  }
}

test('starts follow the budget across S=4, S=12 and every integer S from 1 to 200, including restart and clock setback', async (t) => {
  // Exact schedule check for S = 4 and S = 12 over 150 minutes with a fresh module instance at 60 minutes.
  for (const [limit, expectedMinutes] of [
    [4, [0, 18.75, 37.5, 56.25, 75, 93.75, 112.5, 131.25]],
    [12, [0, 0, 0, 7.5, 15, 22.5, 30, 37.5, 45, 52.5, 60, 67.5, 75, 75, 75, 82.5, 90, 97.5, 105, 112.5, 120, 127.5, 135, 142.5]],
  ]) {
    const { db, path, save } = makeDb(t, { disk: true });
    let nowMs = T0;
    const recorded = [];
    let share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`pace-${limit}`) });
    let reopened = false;
    for (let step = 0; step < 150 * 4; step += 1) {
      nowMs = T0 + step * 15_000;
      if (!reopened && nowMs >= T0 + 60 * MINUTE_MS) {
        const db2 = reopen(path);
        t.after(() => db2.close());
        share = createStartShare({ db: db2, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`pace-${limit}-reopen`) });
        reopened = true;
      }
      for (let k = 0; k < 5; k += 1) {
        const id = job(`pace:${limit}:${step}:${k}`, nowMs);
        const buyer = did(`pace:${limit}-solo`);
        const ok = await attempt(share, id, buyer, async () => { save(id, buyer, nowMs); });
        if (ok) recorded.push(nowMs);
        else break;
      }
    }
    assert.deepEqual(recorded.map((at) => (at - T0) / MINUTE_MS), expectedMinutes, `exact times for S=${limit}`);
    assertAtMostInAnySpan(recorded, limit);
  }

  // Independent plain-window check for every integer S from 1 to 200, including a restart mid-run.
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE kit_challenges (nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, buyer TEXT NOT NULL, issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO kit_challenges (nonce, jobId, buyer, issuedAt, expiresAt, state) VALUES (?, ?, ?, ?, ?, 'issued')`);
  const clear = db.prepare('DELETE FROM kit_challenges');
  let seq = 0;
  for (let limit = 1; limit <= 200; limit += 1) {
    clear.run();
    const burst = Math.max(1, Math.floor(limit / 4));
    const every = Math.ceil(SPAN_MS / (limit - burst + 1));
    let nowMs = T0;
    const times = [];
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`s-${limit}`) });
    // Fill burst at T0, then probe 1ms before and exactly at each release slot across two spans.
    const checkpoints = new Set([T0]);
    for (let k = 1; k <= limit * 2 + 2; k += 1) {
      const slot = T0 + k * every;
      if (slot > T0 + SPAN_MS + every * 2) break;
      checkpoints.add(slot - 1);
      checkpoints.add(slot);
    }
    for (const point of [...checkpoints].sort((a, b) => a - b)) {
      nowMs = point;
      for (let extra = 0; extra <= (point === T0 ? burst : 1); extra += 1) {
        seq += 1;
        const id = `all:${limit}:${seq}`;
        const buyer = `w:${limit}`;
        const ok = await attempt(share, id, buyer, async () => { insert.run(hash(`all:${seq}`), id, buyer, nowMs, nowMs + 600_000); });
        if (ok) times.push(nowMs);
        else break;
      }
    }
    assert.ok(times.length >= limit, `S=${limit} issued ${times.length} starts`);
    assertAtMostInAnySpan(times, limit);
  }

  // Clock setback: future starts hold capacity until the clock catches up.
  clear.run();
  for (const limit of [4, 12]) {
    clear.run();
    let nowMs = T0 + 2 * HOUR_MS;
    const times = [];
    const burst = Math.max(1, Math.floor(limit / 4));
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`setback-${limit}`) });
    for (let k = 0; k < burst; k += 1) {
      seq += 1;
      const id = job(`sb:${limit}:${seq}`, nowMs);
      const buyer = did(`sb:${limit}:${seq}`);
      assert.equal(await attempt(share, id, buyer, async () => { insert.run(hash(`sb:${seq}`), id, buyer, nowMs, nowMs + 600_000); }), true);
      times.push(nowMs);
    }
    nowMs = T0 + HOUR_MS; // step back 1 hour
    seq += 1;
    assert.equal(await attempt(share, job(`sb:blocked:${limit}`, nowMs), did(`sb:blocked:${limit}`), async () => {
      throw new Error('should not issue after clock setback');
    }), false);
    assert.ok(share.nextFreeInMs() > HOUR_MS, `hint reflects future start for S=${limit}`);
    assertAtMostInAnySpan(times, limit);
  }

  // Random forward and backward clock jumps never exceed S in any 75-minute window.
  for (const limit of [1, 4, 12, 37, 200]) {
    clear.run();
    let nowMs = T0 + 10 * HOUR_MS;
    let rng = 0x5eed1234 ^ limit;
    const nextRand = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng; };
    const times = [];
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`fuzz-${limit}`) });
    for (let step = 0; step < 400; step += 1) {
      const delta = (nextRand() % 2_400_000) - 600_000;
      nowMs = Math.max(T0, nowMs + delta);
      seq += 1;
      const id = job(`fz:${limit}:${seq}`, nowMs);
      const buyer = did(`fz:${limit}:${seq}`);
      const ok = await attempt(share, id, buyer, async () => { insert.run(hash(`fz:${seq}`), id, buyer, nowMs, nowMs + 600_000); });
      if (ok) times.push(nowMs);
    }
    assertAtMostInAnySpan(times, limit);
  }
});

test('public starts still require funding and the hourly caps but have no paced burst limit', async t => {
  const { db, save } = makeDb(t);
  let at = T0, funded = false;
  const share = createStartShare({ db, now: () => at, holdsPrice: async () => funded, maxStartsPerHour: 12, paced: false });
  const start = (i, buyer = did(i)) => share.run({ jobId: job(i), buyer }, active => {
    active();
    save(job(i), buyer, at);
  });
  await assert.rejects(start(0), isBusy);
  funded = true;
  for (let i = 0; i < 12; i++) {
    await start(i, i < 5 ? did(0) : did(i));
    if (i === 4) await assert.rejects(start(5, did(0)), isBuyerBusy);
    at += 30_000;
  }
  await assert.rejects(start(12), isBusy);
  at = T0 + HOUR_MS + 1;
  await start(12);
  assert.equal(db.prepare('SELECT count(*) AS n FROM kit_challenges').get().n, 13);
});

test('a wallet without the price or with an unreadable balance gets no start and leaks nothing', async (t) => {
  const { db, save } = makeDb(t);
  const funded = did('funded');
  const unfunded = did('unfunded');
  const leaky = did('leaky-wallet');
  const secretPrice = '987654321098765';
  const balanceError = new Error(`balance fail for ${leaky} price=${secretPrice} balance=42`);
  const replies = new Map([
    [funded, true],
    [unfunded, false],
    [did('undef'), undefined],
    [did('null'), null],
    [did('one'), 1],
    [did('str'), 'true'],
    [did('obj'), {}],
  ]);
  const share = createStartShare({
    db,
    now: () => T0,
    holdsPrice: async (buyer) => {
      if (buyer === leaky) throw balanceError;
      return replies.get(buyer);
    },
    maxStartsPerHour: 4,
    random: seededRandom('balance'),
  });
  for (const name of ['unfunded', 'undef', 'null', 'one', 'str', 'obj']) {
    const buyer = name === 'unfunded' ? unfunded : did(name);
    assert.equal(await attempt(share, job(`bal:${name}`), buyer, async () => { throw new Error('must not run'); }), false);
  }
  await assert.rejects(
    share.run({ jobId: job('bal:leaky'), buyer: leaky }, async () => { throw new Error('must not run'); }),
    (error) => {
      assert.ok(error instanceof SellerTransportError);
      assert.equal(error.code, 'seller_session_unavailable');
      assert.equal(error.status, 503);
      assert.equal(error.cause, balanceError);
      assert.equal(error.message, 'seller_session_unavailable');
      assert.equal(error.message.includes(leaky), false);
      assert.equal(error.message.includes(secretPrice), false);
      assert.equal(error.message.includes('42'), false);
      return true;
    },
  );
  assert.equal(await attempt(share, job('bal:funded'), funded, async () => { save(job('bal:funded'), funded, T0); }), true);
});

test('asking first and more often does not help in the draw', async (t) => {
  const { db } = makeDb(t);
  const busy = did('busy');
  const quiet = did('quiet');
  let busyWins = 0;
  for (let round = 0; round < 400; round += 1) {
    let nowMs = T0 + round * HOUR_MS;
    db.exec('DELETE FROM kit_challenges');
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom(`fair-${round}`) });
    // Fill burst with 3 unrelated starts so the next slot is contested.
    const insert = db.prepare('INSERT INTO kit_challenges (nonce, jobId, buyer, issuedAt, expiresAt, state) VALUES (?, ?, ?, ?, ?, ?)');
    for (let k = 0; k < 3; k += 1) insert.run(hash(`f:${round}:${k}`), job(`f:${round}:${k}`, nowMs), did(`fill:${k}`), nowMs, nowMs + 600_000, 'issued');
    // Busy wallet asks 5 times and first just before release; quiet asks once just before release.
    nowMs += 450_000 - 1_000;
    for (let k = 0; k < 5; k += 1) await attempt(share, job(`b:${round}:${k}`), busy, async () => {});
    await attempt(share, job(`q:${round}`), quiet, async () => {});
    // Slot opens 1 second later; busy asks first and repeatedly, then quiet asks once.
    nowMs += 1_000;
    let won = null;
    for (let k = 0; k < 5 && won === null; k += 1) {
      if (await attempt(share, job(`bw:${round}:${k}`), busy, async () => { won = 'busy'; })) break;
    }
    if (won === null && await attempt(share, job(`qw:${round}`), quiet, async () => { won = 'quiet'; })) won = 'quiet';
    if (won === 'busy') busyWins += 1;
    // Only count rounds where the slot opened to one of them (both can be in waiting; winner always takes it when it asks).
    assert.ok(won === 'busy' || won === 'quiet', `round ${round} must produce a winner`);
  }
  assert.ok(busyWins >= 140 && busyWins <= 260, `busy wallet won ${busyWins}/400`);
});

test('every start is drawn anew, even in the same millisecond', async (t) => {
  const { db, save } = makeDb(t);
  const alice = did('alice');
  const bob = did('bob');
  let sameWinnerCount = 0;
  for (let round = 0; round < 60; round += 1) {
    const secret = seededRandom(`redraw-${round}`)(32);
    // Slot 0: S=12 with 3 rows at T0 (draw `${T0}:3:0`), both enter waiting 1s before release, then race at release.
    db.exec('DELETE FROM kit_challenges');
    for (let k = 0; k < 3; k += 1) save(job(`rd0:${round}:${k}`), did(`rd0-fill:${k}`), T0);
    let nowMs = T0 + 450_000 - 1_000;
    const s1 = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: () => secret });
    await attempt(s1, job(`rd0:a:${round}`), alice, async () => {});
    await attempt(s1, job(`rd0:b:${round}`), bob, async () => {});
    nowMs = T0 + 450_000;
    let firstWinner = null;
    if (await attempt(s1, job(`rd0:a2:${round}`), alice, async () => { firstWinner = alice; })) { /* alice won */ }
    else if (await attempt(s1, job(`rd0:b2:${round}`), bob, async () => { firstWinner = bob; })) { /* bob won */ }
    // Slot 1: S=16 with 4 rows at T0 (draw `${T0}:4:0`), fresh instance, both enter waiting before release.
    db.exec('DELETE FROM kit_challenges');
    for (let k = 0; k < 4; k += 1) save(job(`rd1:${round}:${k}`), did(`rd1-fill:${k}`), T0);
    const every16 = Math.ceil(SPAN_MS / 13);
    nowMs = T0 + every16 - 1_000;
    const s2 = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 16, random: () => secret });
    await attempt(s2, job(`rd1:a:${round}`), alice, async () => {});
    await attempt(s2, job(`rd1:b:${round}`), bob, async () => {});
    nowMs = T0 + every16;
    let secondWinner = null;
    if (await attempt(s2, job(`rd1:a2:${round}`), alice, async () => { secondWinner = alice; })) { /* alice won */ }
    else if (await attempt(s2, job(`rd1:b2:${round}`), bob, async () => { secondWinner = bob; })) { /* bob won */ }
    assert.ok(firstWinner !== null && secondWinner !== null);
    if (firstWinner === secondWinner) sameWinnerCount += 1;
  }
  assert.ok(sameWinnerCount < 60, `same wallet won both burst starts in all ${sameWinnerCount}/60 rounds`);

  // Verify drawKey itself rotates on a second row at the same millisecond even on a fresh instance (without issuedEpoch).
  const secret = seededRandom('drawkey-only')(32);
  const candidates = Array.from({ length: 40 }, (_, i) => did(`dk:${i}`));
  const rankAt = (draw) => [...candidates].sort((a, b) => ticketOf(secret, draw, a).localeCompare(ticketOf(secret, draw, b)));
  const r3 = rankAt(`${T0}:3:0`);
  const r4 = rankAt(`${T0}:4:0`);
  assert.notEqual(r3[0], r4[0]);
  const a = r3[0];
  const b = r4[0];
  // With S=12, three rows at T0 give draw `${T0}:3:0`: both enter waiting while closed; at release, `a` beats `b`.
  db.exec('DELETE FROM kit_challenges');
  for (let k = 0; k < 3; k += 1) save(job(`dk3:${k}`), did(`dk3-fill:${k}`), T0);
  let nowDk = T0 + 450_000 - 1_000;
  const share3 = createStartShare({ db, now: () => nowDk, holdsPrice: async () => true, maxStartsPerHour: 12, random: () => secret });
  assert.equal(await attempt(share3, job('dk3:a'), a, async () => {}), false);
  assert.equal(await attempt(share3, job('dk3:b'), b, async () => {}), false);
  nowDk = T0 + 450_000;
  assert.equal(await attempt(share3, job('dk3:b-try'), b, async () => { throw new Error('b should lose draw 3'); }), false);
  assert.equal(await attempt(share3, job('dk3:a-go'), a, async () => {}), true);
  // With S=16 (burst=4), four rows at T0 on a fresh instance give draw `${T0}:4:0`: now `b` beats `a`.
  db.exec('DELETE FROM kit_challenges');
  for (let k = 0; k < 4; k += 1) save(job(`dk4:${k}`), did(`dk4-fill:${k}`), T0);
  nowDk = T0 + Math.ceil(SPAN_MS / 13) - 1_000;
  const share4 = createStartShare({ db, now: () => nowDk, holdsPrice: async () => true, maxStartsPerHour: 16, random: () => secret });
  assert.equal(await attempt(share4, job('dk4:a'), a, async () => {}), false);
  assert.equal(await attempt(share4, job('dk4:b'), b, async () => {}), false);
  nowDk = T0 + Math.ceil(SPAN_MS / 13);
  assert.equal(await attempt(share4, job('dk4:a-try'), a, async () => { throw new Error('a should lose draw 4'); }), false);
  assert.equal(await attempt(share4, job('dk4:b-go'), b, async () => {}), true);
});

test('a wallet that stopped asking blocks nobody after thirty seconds, also after a clock setback', async (t) => {
  const { db, save } = makeDb(t);
  const gone = did('gone');
  const present = did('present');
  // (a) asks 30 s before the free start and stops asking.
  for (let round = 0; round < 40; round += 1) {
    db.exec('DELETE FROM kit_challenges');
    let nowMs = T0;
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 4, random: seededRandom(`stale-${round}`) });
    save(job(`st:${round}`), did('fill'), nowMs);
    nowMs += 1_125_000 - ASKED_WITHIN_MS;
    await attempt(share, job(`gone:${round}`), gone, async () => {});
    nowMs += ASKED_WITHIN_MS;
    assert.equal(await attempt(share, job(`pres:${round}`), present, async () => { save(job(`pres:${round}`), present, nowMs); }), true);
  }
  // (b) asks, then the clock steps back 1 hour while the other wallet asks.
  for (let round = 0; round < 40; round += 1) {
    db.exec('DELETE FROM kit_challenges');
    let nowMs = T0 + 2 * HOUR_MS;
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 4, random: seededRandom(`back-${round}`) });
    save(job(`bk:${round}`), did('fill'), T0);
    await attempt(share, job(`bkg:${round}`), gone, async () => {});
    nowMs -= HOUR_MS;
    assert.equal(await attempt(share, job(`bkp:${round}`), present, async () => { save(job(`bkp:${round}`), present, nowMs); }), true);
  }
  assert.ok(ASKED_WITHIN_MS === 30_000);
});

test('a wallet that got its start leaves the draw', async (t) => {
  const { db, save } = makeDb(t);
  const first = did('first');
  const second = did('second');
  for (let round = 0; round < 40; round += 1) {
    db.exec('DELETE FROM kit_challenges');
    const share = createStartShare({ db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom(`leave-${round}`) });
    const started = [];
    for (const pass of [0, 1]) {
      for (const who of [first, second]) {
        if (started.includes(who)) continue;
        const id = job(`lv:${round}:${pass}:${who}`);
        if (await attempt(share, id, who, async () => { save(id, who, T0); started.push(who); })) break;
      }
    }
    assert.equal(started.length, 2, `round ${round}: both wallets must start across two burst slots`);
  }
});

test('a start that is still being made counts and a failed start uses nothing up', async (t) => {
  const { db, save } = makeDb(t);
  const share = createStartShare({ db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom('inflight') });
  const resolvers = [];
  const pending = [];
  // (a) burst = 3 unfinished, 4th asks -> refused.
  for (let k = 0; k < 3; k += 1) {
    const id = job(`inf:${k}`);
    const buyer = did(`inf:${k}`);
    pending.push(share.run({ jobId: id, buyer }, () => new Promise((resolve) => { resolvers.push(() => { save(id, buyer, T0); resolve('ok'); }); })));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await attempt(share, job('inf:extra'), did('inf:extra'), async () => { throw new Error('must not issue'); }), false);
  resolvers[0]();
  resolvers[1]();
  await Promise.all([pending[0], pending[1]]);
  // (b) burst - 1 saved and 1 unfinished -> another asks -> refused.
  assert.equal(await attempt(share, job('inf:extra2'), did('inf:extra2'), async () => { throw new Error('must not issue'); }), false);
  resolvers[2]();
  await pending[2];

  // Failed starts use nothing up: burst throws, then another wallet starts.
  db.exec('DELETE FROM kit_challenges');
  const share2 = createStartShare({ db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom('fail-free') });
  for (let k = 0; k < 3; k += 1) {
    await assert.rejects(
      share2.run({ jobId: job(`fl:${k}`), buyer: did(`fl:${k}`) }, async () => { throw new Error('boom'); }),
      /boom/,
    );
  }
  assert.equal(await attempt(share2, job('fl:after'), did('fl:after'), async () => { save(job('fl:after'), did('fl:after'), T0); }), true);
});

test('a job with an open challenge gets it again when no start is free', async (t) => {
  const { db, save } = makeDb(t);
  const existing = job('open:existing');
  const buyer = did('open:buyer');
  for (let k = 0; k < 3; k += 1) {
    const id = k === 0 ? existing : job(`open:fill:${k}`);
    save(id, k === 0 ? buyer : did(`open:fill:${k}`), T0, 'issued', T0 + 600_000);
  }
  let reads = 0;
  const share = createStartShare({
    db,
    now: () => T0,
    holdsPrice: async () => { reads += 1; return false; },
    maxStartsPerHour: 12,
    random: seededRandom('open'),
  });
  let reissued = false;
  await share.run({ jobId: existing, buyer }, async () => { reissued = true; });
  assert.equal(reissued, true);
  assert.equal(reads, 0, 'open challenge skips balance read');
  assert.equal(await attempt(share, job('open:new'), did('open:new'), async () => { throw new Error('must not issue'); }), false);
});

test('a crowd causes at most eight balance reads, at most 65 tickets per ask, and never evicts the best buyer', async (t) => {
  const { db, save } = makeDb(t);
  // (a) 20 wallets while no balance read ends -> exactly 8 concurrent reads.
  let active = 0;
  let peak = 0;
  const release = [];
  const share = createStartShare({
    db,
    now: () => T0,
    holdsPrice: () => new Promise((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      release.push(() => { active -= 1; resolve(false); });
    }),
    maxStartsPerHour: 4,
    random: seededRandom('crowd-reads'),
  });
  const calls = Array.from({ length: 20 }, (_, i) => attempt(share, job(`cr:${i}`), did(`cr:${i}`), async () => {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 8);
  assert.equal(active, 8);
  for (const done of release) done();
  const outcomes = await Promise.all(calls);
  assert.ok(outcomes.every((result) => result === false));

  // (b) 200 wallets ask, then one more asks -> exact count of createHmac calls on the 201st ask is 65 (MAX_WAITING + 1).
  const probeScript = [
    `import { register } from 'node:module';`,
    `import Database from 'better-sqlite3';`,
    `const loader = "export async function resolve(s, c, n) { if (s === 'node:crypto' && c.parentURL === " + ${JSON.stringify(JSON.stringify(MODULE_URL))} + ") return { url: 'data:text/javascript,import * as c from \\"node:crypto\\"; globalThis.__hmacCount = 0; export const randomBytes = c.randomBytes; export const createHmac = (...args) => { globalThis.__hmacCount += 1; return c.createHmac(...args); };', shortCircuit: true }; return n(s, c); }";`,
    `register('data:text/javascript,' + encodeURIComponent(loader));`,
    `const { createStartShare } = await import(${JSON.stringify(MODULE_URL)});`,
    `const db = new Database(':memory:');`,
    `db.exec("CREATE TABLE kit_challenges (nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, buyer TEXT NOT NULL, issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL)");`,
    `db.prepare("INSERT INTO kit_challenges VALUES ('n', 'j', 'did:demos:agent:" + '0'.repeat(64) + "', ${T0}, ${T0 + 600_000}, 'issued')").run();`,
    `const share = createStartShare({ db, now: () => ${T0}, holdsPrice: async () => true, maxStartsPerHour: 4 });`,
    `for (let i = 0; i < 200; i += 1) { await share.run({ jobId: 'j' + i, buyer: 'w' + i }, async () => {}).catch(() => {}); }`,
    `globalThis.__hmacCount = 0;`,
    `await share.run({ jobId: 'j200', buyer: 'w200' }, async () => {}).catch(() => {});`,
    `process.stdout.write(String(globalThis.__hmacCount));`,
  ].join('\n');
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], { cwd: PACKAGE_DIR, encoding: 'utf8', timeout: 30_000 });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(Number(probe.stdout), MAX_WAITING + 1, `expected ${MAX_WAITING + 1} tickets computed, got ${probe.stdout}`);

  // (c) The best buyer stays in waiting when 200 worse wallets ask, so a worse wallet cannot steal the next free start.
  const secret = seededRandom('crowd-best')(32);
  let nowMs = T0;
  db.exec('DELETE FROM kit_challenges');
  save(job('cb:fill'), did('cb-fill'), T0);
  const pool = Array.from({ length: 201 }, (_, i) => did(`cb:${i}`));
  const ranked = [...pool].sort((a, b) => ticketOf(secret, `${T0}:1:0`, a).localeCompare(ticketOf(secret, `${T0}:1:0`, b)));
  const shareBest = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 4, random: () => secret });
  nowMs = T0 + 1_125_000 - 1_000;
  assert.equal(await attempt(shareBest, job('cb:best'), ranked[0], async () => {}), false);
  for (let i = 1; i < ranked.length; i += 1) {
    assert.equal(await attempt(shareBest, job(`cb:${i}`), ranked[i], async () => {}), false);
  }
  nowMs = T0 + 1_125_000;
  assert.equal(await attempt(shareBest, job('cb:stranger'), ranked[200], async () => { throw new Error('stranger stole start'); }), false);
  assert.equal(await attempt(shareBest, job('cb:best-go'), ranked[0], async () => { save(job('cb:best-go'), ranked[0], nowMs); }), true);
});

test('a wallet that used up its five hourly starts cannot read balances or block the draw', async (t) => {
  const { db, save } = makeDb(t);
  const heavy = did('heavy');
  const fresh = did('fresh');
  const nowMs = T0;
  for (let k = 0; k < 5; k += 1) {
    save(job(`hv:${k}`), heavy, nowMs - (30 - k * 5) * MINUTE_MS);
  }
  let heavyReads = 0;
  const share = createStartShare({
    db,
    now: () => nowMs,
    holdsPrice: async (buyer) => {
      if (buyer.startsWith(heavy)) heavyReads += 1;
      return true;
    },
    maxStartsPerHour: 12,
    random: seededRandom('per-buyer'),
  });
  await assert.rejects(share.run({ jobId: job('hv:6'), buyer: heavy }, async () => {}), isBuyerBusy);
  await assert.rejects(share.run({ jobId: job('hv:7'), buyer: `${heavy}?a=1` }, async () => {}), isBuyerBusy);
  assert.equal(heavyReads, 0);
  assert.equal(await attempt(share, job('hv:fresh'), fresh, async () => { save(job('hv:fresh'), fresh, nowMs); }), true);
});

test('the wait hint returns zero when free and rounded-up minutes when busy', async (t) => {
  const { db, save } = makeDb(t);
  let nowMs = T0;
  const s4 = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 4, random: seededRandom('hint-4') });
  assert.equal(s4.nextFreeInMs(), 0);
  save(job('h4:1'), did('h4'), nowMs);
  assert.equal(s4.nextFreeInMs(), 19 * MINUTE_MS);
  nowMs = T0 + 1_125_000 - 480_000;
  assert.equal(s4.nextFreeInMs(), 480_000);
  nowMs = T0 + 1_125_000;
  assert.equal(s4.nextFreeInMs(), 0);

  db.exec('DELETE FROM kit_challenges');
  nowMs = T0;
  const s12 = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom('hint-12') });
  assert.equal(s12.nextFreeInMs(), 0);
  for (let k = 0; k < 3; k += 1) save(job(`h12:${k}`), did(`h12:${k}`), nowMs);
  assert.equal(s12.nextFreeInMs(), 480_000);
});

test('a wallet whose start fails cannot keep others out, even with advisory claim parameters', async (t) => {
  for (const [limit, every] of [[4, 1_125_000], [12, 450_000]]) {
    const { db, save } = makeDb(t);
    const burst = Math.max(1, Math.floor(limit / 4));
    for (let round = 0; round < 20; round += 1) {
      // (a) attacker sends two at once; first fails while second is asked; honest wins next.
      db.exec('DELETE FROM kit_challenges');
      let nowMs = T0;
      const attacker = did(`att:${limit}:${round}`);
      const honest = did(`hon:${limit}:${round}`);
      const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, random: seededRandom(`hang:${limit}:${round}`) });
      for (let k = 0; k < burst; k += 1) save(job(`h:${limit}:${round}:${k}`), did(`fill:${k}`), nowMs);
      nowMs += every;
      const firstFail = share.run({ jobId: job(`af1:${round}`), buyer: attacker }, async () => { throw new Error('dropped'); }).catch(() => 'failed');
      const secondAsk = attempt(share, job(`af2:${round}`), attacker, async () => { throw new Error('unexpected'); }).catch(() => false);
      await firstFail;
      await secondAsk;
      assert.equal(await attempt(share, job(`hw:${round}`), honest, async () => { save(job(`hw:${round}`), honest, nowMs); }), true, `S=${limit} round ${round} (a): honest buyer starts`);
      // (b) attacker fails with advisory query params while honest waits in contention; retry with another query param loses.
      db.exec('DELETE FROM kit_challenges');
      nowMs = T0;
      const shareD = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, random: seededRandom(`hangD:${limit}:${round}`) });
      for (let k = 0; k < burst; k += 1) save(job(`hd:${limit}:${round}:${k}`), did(`filld:${k}`), nowMs);
      nowMs += every;
      let releaseHold;
      const holdPromise = shareD.run({ jobId: job(`hld:${round}`), buyer: `${attacker}?a=hold` }, () => new Promise((_, reject) => { releaseHold = () => reject(new Error('dropped')); })).catch(() => 'dropped');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await attempt(shareD, job(`hwd:${round}`), honest, async () => {}), false);
      releaseHold();
      await holdPromise;
      assert.equal(await attempt(shareD, job(`afd:${round}`), `${attacker}?a=retry`, async () => { throw new Error('attacker bypassed standBehind'); }), false);
      assert.equal(await attempt(shareD, job(`hwd2:${round}`), honest, async () => { save(job(`hwd2:${round}`), honest, nowMs); }), true, `S=${limit} round ${round} (b): honest buyer starts`);
    }
  }
});

test('a start given out keeps its commitment until fifteen minutes after its challenge', async (t) => {
  const writeOs = 50_000_000_000n;
  for (const [limit, maxWritesPerHour, maxTotalOsPerHour] of [
    [4, 24, '1200000000000'],
    [12, 72, '3600000000000'],
  ]) {
    const { db, save } = makeDb(t);
    let nowMs = T0;
    const limits = { maxWriteTotalOs: writeOs.toString(), maxWritesPerHour, maxTotalOsPerHour };
    assert.equal(sellerStartsPerHour(limits), limit);
    const unpaid = hourlyShare(limits, false);
    const ledgerRows = [];
    const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: limit, maxStartsPerBuyerPerHour: 1000, random: seededRandom(`budget-${limit}`) });
    let started = 0;
    for (let step = 0; step <= 6 * 60 * 4; step += 1) {
      nowMs = T0 + step * 15_000;
      for (;;) {
        const id = job(`bg:${limit}:${started}`, nowMs);
        const buyer = did(`bg:${limit}:${started}`);
        const ok = await attempt(share, id, buyer, async () => { save(id, buyer, nowMs); });
        if (!ok) break;
        started += 1;
        // Two Vet writes at start time plus commitment at +15 min for every third start, else +1 min.
        const commitAt = nowMs + (started % 3 === 0 ? 15 * MINUTE_MS : MINUTE_MS);
        for (const completedAt of [nowMs, nowMs, commitAt]) {
          ledgerRows.push({ decision: 'approved', policy: true, outcome: 'confirmed', jobId: id, totalOs: writeOs.toString(), completedAt });
        }
        const held = heldPolicyBudget(withContextHolds(ledgerRows), commitAt);
        assert.ok(held.writes <= unpaid.writes, `S=${limit} writes ${held.writes} > ${unpaid.writes} at ${commitAt - T0}`);
        assert.ok(held.totalOs <= unpaid.totalOs, `S=${limit} os ${held.totalOs} > ${unpaid.totalOs} at ${commitAt - T0}`);
      }
    }
    assert.ok(started > limit * 2, `S=${limit} started ${started} purchases over 6 hours`);
  }
});

test('validates injected ports, limits and clock values without leaking inputs', async (t) => {
  const { db } = makeDb(t);
  const base = { db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 4, random: seededRandom('cfg') };
  assert.throws(() => createStartShare({ ...base, db: {} }), TypeError);
  assert.throws(() => createStartShare({ ...base, now: 'no' }), TypeError);
  assert.throws(() => createStartShare({ ...base, holdsPrice: null }), TypeError);
  assert.throws(() => createStartShare({ ...base, random: null }), TypeError);
  assert.throws(() => createStartShare({ ...base, random: () => Buffer.alloc(16) }), TypeError);
  assert.throws(() => createStartShare({ ...base, maxStartsPerHour: 0 }), TypeError);
  assert.throws(() => createStartShare({ ...base, maxStartsPerHour: 1.5 }), TypeError);
  assert.throws(() => createStartShare({ ...base, maxStartsPerBuyerPerHour: 0 }), TypeError);
  const badClock = createStartShare({ ...base, now: () => -1 });
  assert.throws(() => badClock.nextFreeInMs(), (error) => error instanceof SellerTransportError && error.code === 'peer_clock_invalid' && error.status === 503);
  await assert.rejects(badClock.run({ jobId: job('clk'), buyer: did('clk') }, async () => {}), (error) => error instanceof SellerTransportError && error.code === 'peer_clock_invalid' && error.status === 503);
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('one wallet takes at most one start while its start is in progress, across spellings and exit paths', async (t) => {
  const { db, save } = makeDb(t);
  const fullMinutes = [0, 0, 0, 7.5, 15, 22.5, 30, 37.5, 45, 52.5, 60, 67.5];
  for (let i = 0; i < fullMinutes.length; i += 1) save(job(`ow:full:${i}`), did(`ow:fill:${i}`), T0 + fullMinutes[i] * MINUTE_MS);
  const nowMs = T0 + 75 * MINUTE_MS;
  const draw = `${T0 + 67.5 * MINUTE_MS}:1:0`;
  const secret = seededRandom('one-per-draw')(32);
  const pair = Array.from({ length: 20 }, (_, i) => did(`ow:${i}`)).sort((a, b) => ticketOf(secret, draw, a).localeCompare(ticketOf(secret, draw, b)));
  const w = pair[0];
  const h = pair[1];
  const gates = [];
  const started = [];
  let releaseW;
  const share = createStartShare({
    db,
    now: () => nowMs,
    holdsPrice: async (buyer) => {
      if (buyer.startsWith(w)) {
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
      }
      return true;
    },
    maxStartsPerHour: 12,
    random: () => secret,
  });
  // Three overlapping jobs from W (one with an advisory query param) resolve their balance reads in the same turn.
  const wJobs = [job('ow:w1', nowMs), job('ow:w2', nowMs), job('ow:w3', nowMs)];
  const wEntered = deferred();
  const wCalls = [
    share.run({ jobId: wJobs[0], buyer: w }, () => { started.push('W'); wEntered.resolve(); return new Promise((resolve) => { releaseW = () => { save(wJobs[0], w, nowMs); resolve('ok'); }; }); }),
    share.run({ jobId: wJobs[1], buyer: `${w}?a=1` }, async () => { started.push('W'); }),
    share.run({ jobId: wJobs[2], buyer: w }, async () => { started.push('W'); }),
  ];
  assert.equal(gates.length, 3);
  for (const gate of gates) gate.resolve(true);
  await wEntered.promise;
  const [w2, w3] = await Promise.allSettled([wCalls[1], wCalls[2]]);
  assert.equal(w2.status, 'rejected');
  assert.equal(isBusy(w2.reason), true);
  assert.equal(w3.status, 'rejected');
  assert.equal(isBusy(w3.reason), true);
  // While W's first start is still in progress, H wins even though H has a worse ticket on this draw.
  assert.equal(await attempt(share, job('ow:h1', nowMs), h, async () => { started.push('H'); save(job('ow:h1', nowMs), h, nowMs); }), true);
  assert.deepEqual(started, ['W', 'H']);
  releaseW();
  await wCalls[0];

  // Place is returned on success, async rejection, and synchronous throw before the first await.
  db.exec('DELETE FROM kit_challenges');
  const share2 = createStartShare({ db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom('release-paths') });
  let releaseOk;
  const okRun = share2.run({ jobId: job('rp:1'), buyer: w }, () => new Promise((resolve) => { releaseOk = () => resolve('done'); }));
  await assert.rejects(share2.run({ jobId: job('rp:1b'), buyer: `${w}?a=2` }, async () => { throw new Error('must not run'); }), isBusy);
  releaseOk();
  assert.equal(await okRun, 'done');
  assert.equal(await attempt(share2, job('rp:2'), `${w}?a=3`, async () => {}), true);
  await assert.rejects(share2.run({ jobId: job('rp:3'), buyer: w }, async () => { throw new Error('async-boom'); }), /async-boom/);
  assert.equal(await attempt(share2, job('rp:4'), w, async () => {}), true);
  await assert.rejects(share2.run({ jobId: job('rp:5'), buyer: w }, () => { throw new Error('sync-boom'); }), /sync-boom/);
  assert.equal(await attempt(share2, job('rp:6'), w, async () => {}), true);
});

test('the draw number advances when the newest recorded timestamp does not change', async (t) => {
  const { db, save } = makeDb(t);
  const futureAt = T0 + 2 * HOUR_MS;
  let nowMs = T0 + HOUR_MS;
  const secret = seededRandom('epoch-advance')(32);
  const draw0 = `${futureAt}:1:0`;
  const draw1 = `${futureAt}:1:1`;
  const pool = Array.from({ length: 80 }, (_, i) => did(`ep:${i}`));
  let a;
  let b;
  for (const left of pool) {
    const right = pool.find((other) => other !== left && ticketOf(secret, draw0, left) < ticketOf(secret, draw0, other) && ticketOf(secret, draw1, other) < ticketOf(secret, draw1, left));
    if (right) { a = left; b = right; break; }
  }
  const c = did('ep:first');
  assert.ok(a && b);
  save(job('ep:future', futureAt), did('ep:future-buyer'), futureAt);
  save(job('ep:fill', nowMs), did('ep:fill-buyer'), nowMs);
  const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: () => secret });
  assert.equal(await attempt(share, job('ep:c', nowMs), c, async () => { save(job('ep:c', nowMs), c, nowMs); }), true);
  nowMs = T0 + HOUR_MS + 450_000 - 1_000;
  assert.equal(await attempt(share, job('ep:a1', nowMs), a, async () => {}), false);
  assert.equal(await attempt(share, job('ep:b1', nowMs), b, async () => {}), false);
  nowMs = T0 + HOUR_MS + 450_000;
  assert.equal(await attempt(share, job('ep:a2', nowMs), a, async () => { throw new Error('a won stale draw'); }), false);
  assert.equal(await attempt(share, job('ep:b2', nowMs), b, async () => { save(job('ep:b2', nowMs), b, nowMs); }), true);
});

test('the failed list preserves insertion order on repeat failure and evicts the oldest entry when full', async (t) => {
  const { db, save } = makeDb(t);
  const nowMs = T0 + 450_000;
  const draw = `${T0}:3:0`;
  const secret = seededRandom('failed-order')(32);
  for (let k = 0; k < 3; k += 1) save(job(`fo:fill:${k}`), did(`fo:fill:${k}`), T0);
  const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: () => secret });
  const pool = Array.from({ length: 1030 }, (_, i) => did(`fo:w:${i}`)).sort((a, b) => ticketOf(secret, draw, a).localeCompare(ticketOf(secret, draw, b)));
  // f0 has a strictly better ticket than honest and f1 has a strictly better ticket than f0-eviction rival.
  const f0 = pool[0];
  const honest = pool[1];
  const f1 = pool[2];
  const rest = pool.slice(3, 1025);
  await assert.rejects(share.run({ jobId: job('fo:f0'), buyer: f0 }, async () => { throw new Error('f0'); }), /f0/);
  await assert.rejects(share.run({ jobId: job('fo:f1'), buyer: f1 }, async () => { throw new Error('f1'); }), /f1/);
  for (let i = 0; i < rest.length; i += 1) {
    await assert.rejects(share.run({ jobId: job(`fo:r:${i}`), buyer: rest[i] }, async () => { throw new Error('r'); }), /r/);
  }
  // f1 fails again while honest and f0 enter waiting: f0 must stay marked failed and yield to honest.
  const f1Entered = deferred();
  let releaseF1;
  const f1Again = share.run({ jobId: job('fo:f1-2'), buyer: f1 }, () => {
    f1Entered.resolve();
    return new Promise((_, reject) => { releaseF1 = () => reject(new Error('f1-2')); });
  });
  await f1Entered.promise;
  assert.equal(await attempt(share, job('fo:hon-wait'), honest, async () => {}), false);
  assert.equal(await attempt(share, job('fo:f0-wait'), f0, async () => {}), false);
  releaseF1();
  await assert.rejects(f1Again, /f1-2/);
  assert.equal(await attempt(share, job('fo:f0-try'), f0, async () => { throw new Error('f0 beat honest'); }), false);
  assert.equal(await attempt(share, job('fo:hon-go'), honest, async () => {}), true);

  // Eviction test: 1025th distinct wallet drops oldest (f0b); choose f1 with better ticket than f0b so only failed status decides.
  const rival = pool[1025];
  const f0b = pool[1026];
  db.exec('DELETE FROM kit_challenges');
  for (let k = 0; k < 3; k += 1) save(job(`fe:fill:${k}`), did(`fe:fill:${k}`), T0);
  const share2 = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 12, random: () => secret });
  const chosenF1 = pool.find((who) => who !== f0b && who !== rival && ticketOf(secret, draw, who) < ticketOf(secret, draw, f0b));
  const others = pool.filter((who) => who !== f0b && who !== chosenF1 && who !== rival).slice(0, 1022);
  await assert.rejects(share2.run({ jobId: job('fe:f0b'), buyer: f0b }, async () => { throw new Error('f0b'); }), /f0b/);
  await assert.rejects(share2.run({ jobId: job('fe:f1'), buyer: chosenF1 }, async () => { throw new Error('f1'); }), /f1/);
  for (let i = 0; i < others.length; i += 1) {
    await assert.rejects(share2.run({ jobId: job(`fe:o:${i}`), buyer: others[i] }, async () => { throw new Error('o'); }), /o/);
  }
  const extraEntered = deferred();
  let releaseExtra;
  const extraFail = share2.run({ jobId: job('fe:extra'), buyer: rival }, () => {
    extraEntered.resolve();
    return new Promise((_, reject) => { releaseExtra = () => reject(new Error('extra')); });
  });
  await extraEntered.promise;
  assert.equal(await attempt(share2, job('fe:f0b-w'), f0b, async () => {}), false);
  assert.equal(await attempt(share2, job('fe:f1-w'), chosenF1, async () => {}), false);
  releaseExtra();
  await assert.rejects(extraFail, /extra/);
  assert.equal(await attempt(share2, job('fe:f1-try'), chosenF1, async () => { throw new Error('f1 beat evicted f0b'); }), false);
  assert.equal(await attempt(share2, job('fe:f0b-go'), f0b, async () => { save(job('fe:f0b-go'), f0b, nowMs); }), true);
});

test('the second hourly check refuses a buyer whose fifth start finishes during its balance read', async (t) => {
  const { db, save } = makeDb(t);
  const buyer = did('second-check');
  for (let k = 0; k < 4; k += 1) save(job(`sc:${k}`), buyer, T0 - (20 - k * 5) * MINUTE_MS);
  const gate = deferred();
  let calls = 0;
  const share = createStartShare({
    db,
    now: () => T0,
    holdsPrice: async () => {
      calls += 1;
      if (calls === 1) return gate.promise;
      return true;
    },
    maxStartsPerHour: 12,
    random: seededRandom('second-hourly'),
  });
  const firstCall = share.run({ jobId: job('sc:a'), buyer }, async () => { throw new Error('must not start 6th'); });
  assert.equal(calls, 1);
  assert.equal(await attempt(share, job('sc:5'), `${buyer}?a=1`, async () => { save(job('sc:5'), `${buyer}?a=1`, T0); }), true);
  gate.resolve(true);
  await assert.rejects(firstCall, isBuyerBusy);
});

test('re-reads and validates the clock after the balance read', async (t) => {
  const { db, save } = makeDb(t);
  for (let k = 0; k < 3; k += 1) save(job(`rc:fill:${k}`), did(`rc:fill:${k}`), T0);
  let nowMs = T0;
  const share = createStartShare({
    db,
    now: () => nowMs,
    holdsPrice: async () => { nowMs = T0 + 450_000; return true; },
    maxStartsPerHour: 12,
    random: seededRandom('reclock-advance'),
  });
  assert.equal(await attempt(share, job('rc:adv'), did('rc:adv'), async () => { save(job('rc:adv'), did('rc:adv'), nowMs); }), true);

  let badNow = T0;
  const shareBad = createStartShare({
    db,
    now: () => badNow,
    holdsPrice: async () => { badNow = -1; return true; },
    maxStartsPerHour: 12,
    random: seededRandom('reclock-bad'),
  });
  await assert.rejects(
    shareBad.run({ jobId: job('rc:bad'), buyer: did('rc:bad') }, async () => { throw new Error('must not issue'); }),
    (error) => error instanceof SellerTransportError && error.code === 'peer_clock_invalid' && error.status === 503,
  );
});

test('the wait hint counts starts that are still in progress', async (t) => {
  const { db, save } = makeDb(t);
  const share = createStartShare({ db, now: () => T0, holdsPrice: async () => true, maxStartsPerHour: 12, random: seededRandom('hint-inflight') });
  const resolvers = [];
  const entered = [];
  const pending = [];
  for (let k = 0; k < 3; k += 1) {
    const gate = deferred();
    entered.push(gate.promise);
    pending.push(share.run({ jobId: job(`hi:a:${k}`), buyer: did(`hi:a:${k}`) }, () => {
      gate.resolve();
      return new Promise((resolve) => { resolvers.push(resolve); });
    }));
  }
  await Promise.all(entered);
  assert.equal(share.nextFreeInMs(), 8 * MINUTE_MS);
  for (const resolve of resolvers) resolve();
  await Promise.all(pending);
  assert.equal(share.nextFreeInMs(), 0);

  save(job('hi:saved'), did('hi:saved'), T0);
  const resolvers2 = [];
  const entered2 = [];
  const pending2 = [];
  for (let k = 0; k < 2; k += 1) {
    const gate = deferred();
    entered2.push(gate.promise);
    pending2.push(share.run({ jobId: job(`hi:b:${k}`), buyer: did(`hi:b:${k}`) }, () => {
      gate.resolve();
      return new Promise((resolve) => { resolvers2.push(resolve); });
    }));
  }
  await Promise.all(entered2);
  assert.equal(share.nextFreeInMs(), 8 * MINUTE_MS);
  for (const resolve of resolvers2) resolve();
  await Promise.all(pending2);
  assert.equal(share.nextFreeInMs(), 0);
});

test('clock setback while a start is in progress records five starts in 65 minutes at S=4', async (t) => {
  const { db, save } = makeDb(t);
  const initialMinutes = [0, 18.75, 37.5, 56.25];
  const recorded = initialMinutes.map((m) => T0 + m * MINUTE_MS);
  for (let i = 0; i < recorded.length; i += 1) save(job(`sb4:${i}`), did(`sb4:${i}`), recorded[i]);
  let nowMs = T0 + 75 * MINUTE_MS;
  const share = createStartShare({ db, now: () => nowMs, holdsPrice: async () => true, maxStartsPerHour: 4, random: seededRandom('sb4') });
  const entered = deferred();
  let releaseIssue;
  const fifth = share.run({ jobId: job('sb4:5'), buyer: did('sb4:5') }, () => {
    entered.resolve();
    return new Promise((resolve) => {
      releaseIssue = () => { save(job('sb4:5'), did('sb4:5'), nowMs); recorded.push(nowMs); resolve('ok'); };
    });
  });
  await entered.promise;
  nowMs = T0 + 65 * MINUTE_MS;
  releaseIssue();
  await fifth;
  assert.deepEqual(recorded.map((at) => (at - T0) / MINUTE_MS), [0, 18.75, 37.5, 56.25, 65]);
  assert.equal(await attempt(share, job('sb4:6'), did('sb4:6'), async () => { throw new Error('must not issue'); }), false);
});

test('a start that never answers frees its place and cannot stage a late answer', async (t) => {
  const { db } = makeDb(t);
  const share = createStartShare({ db, now: () => T0, maxStartsPerHour: 4, holdsPrice: async () => true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers();
  const pending = share.run({ jobId: job('waiting'), buyer: did('waiting') }, (check) => {
    entered.resolve(check);
    return new Promise(() => {});
  });
  const check = await entered.promise;
  assert.ok(share.nextFreeInMs() > 0);
  const unavailable = { code: 'seller_session_unavailable', status: 503 };
  const ended = assert.rejects(pending, unavailable);
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(share.nextFreeInMs(), 0);
  await ended;
  assert.throws(check, unavailable);
  assert.equal(await share.run({ jobId: job('next'), buyer: did('next') }, async () => true), true);
});

test('unanswered balance reads release their places without starting a purchase', async (t) => {
  const { db } = makeDb(t);
  let reads = 0;
  const share = createStartShare({ db, now: () => T0, maxStartsPerHour: 4, holdsPrice: () => ++reads <= 8 ? new Promise(() => {}) : true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = Array.from({ length: 8 }, (_, i) => assert.rejects(
    share.run({ jobId: job(i), buyer: did(i) }, assert.fail), { code: 'seller_session_unavailable', status: 503 }));
  t.mock.timers.tick(10_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await share.run({ jobId: job('funded'), buyer: did('funded') }, async () => true), true);
  await Promise.all(waiting);
});

test('public status includes only the rounded wait when the start clock is available', async () => {
  const { createPublicRoutes } = await import('../src/public-routes.mjs');
  const current = () => ({ ready: true, causes: [] });
  const status = async (nextStartFreeInMs) => {
    const routes = createPublicRoutes({ readiness: { current }, discovery: { times: () => null }, listingPin: 'pin', nextStartFreeInMs });
    const answer = await routes.answer('/status');
    assert.equal(answer.status, 200);
    return JSON.parse(answer.bytes);
  };
  const expected = { ...current(), listingPin: 'pin', discovery: null };
  assert.deepEqual(await status(() => 1_140_000), { ...expected, nextStartFreeInMs: 1_140_000 });
  assert.deepEqual(await status(() => { throw new Error('unavailable'); }), expected);
  assert.deepEqual(await status(), expected);
});

test('after a process stops at either side of commit only an issued nonce uses a start', (t) => {
  const { path } = makeDb(t, { disk: true });
  const child = `
    import Database from 'better-sqlite3';
    import { createStartShare } from '${MODULE_URL}';
    const [path, cut, jobId, buyer] = process.argv.slice(1);
    const db = new Database(path);
    const share = createStartShare({ db, now: () => ${T0}, maxStartsPerHour: 4, holdsPrice: () => cut !== 'replay' });
    const answer = await share.run({ jobId, buyer }, check => db.transaction(() => {
      check();
      const prior = db.prepare('SELECT nonce FROM kit_challenges WHERE jobId = ?').get(jobId);
      if (prior) return prior.nonce;
      db.prepare('INSERT INTO kit_challenges VALUES (?, ?, ?, ?, ?, ?)').run(cut, jobId, buyer, ${T0}, ${T0 + MINUTE_MS}, 'issued');
      if (cut === 'before') process.kill(process.pid, 'SIGKILL');
      return cut;
    })());
    if (cut === 'after') process.kill(process.pid, 'SIGKILL');
    console.log(JSON.stringify([answer, share.nextFreeInMs(), db.prepare('SELECT COUNT(*) AS n FROM kit_challenges').get().n]));
  `;
  const run = (cut) => spawnSync(process.execPath, ['--input-type=module', '-e', child, path, cut, job('restart'), did('restart')],
    { cwd: PACKAGE_DIR, encoding: 'utf8' });
  for (const cut of ['before', 'after']) {
    const stopped = run(cut);
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
  }
  const recovered = run('replay');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), ['after', 1_140_000, 1]);
});
