// The buyer's side of the two identity checks, on a real database file with the package's own store. Second processes are real ones;
// a restart is a SIGKILL right before or right after a commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomBytes, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { holdLock, inputOf, openWorld, presentationOf } from './helpers/buyer-presentation-world.mjs';

const { canonicalize, checkPresentation, sameCanonicalClaimIdentity, sha256Hex } = await import('@kynesyslabs/dacs');
const { identityBundleHash } = await import('@kynesyslabs/dacs/listing/read-only');
const { BUYER_CHALLENGE_LIFETIME_MS, IDENTITY_MESSAGE_LIMITS, buyerNonceIsUsedUp, buyerPresented, prepareBuyerAnswer } = await import('../src/dacs/buyer-presentation.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');

const MISMATCH = { status: 409, code: 'context_challenge_mismatch' };
const CONSUMED = { status: 409, code: 'context_challenge_consumed' };
const EXPIRED = { status: 409, code: 'context_challenge_expired' };
const FAILED = { status: 409, code: 'context_challenge_failed' };
const CLOSED = { status: 409, code: 'context_job_closed' };
const PENDING = { status: 503, code: 'context_attempt_pending' };
const LIMITED = { status: 429, code: 'buyer_rate_limited' };
const BUSY = { code: 'purchase_store_busy' };
const PREFIX = 'dacs-bundle-presentation:v1:';
const unknownNonce = () => randomBytes(32).toString('hex');
const siwd = (party) => ({ kind: 'siwd', message: 'TEST sign-in', signature: 'TEST-signature', address: party.address });

function newPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-presentation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchases.sqlite');
}
async function setup(t, options = {}) {
  const path = newPath(t), w = await openWorld({ path, ...options }).present();
  t.after(() => w.close());
  return Object.assign(w, { path });
}
async function restarted(t, w, changes) {
  const next = Object.assign(await w.restart(changes), { path: w.path });
  t.after(() => next.close());
  return next;
}
const said = (claim, message, connection) => ({ claim, message, ...(connection && { connection }) });
const answering = (w, purchase, bundle = purchase.right, claim = w.parties.seller.claim) => ({ call: 'receive', ...said(claim, { jobId: purchase.jobId, identityBundle: bundle }) });
const isAccepted = ({ refusal, accepted }) => refusal === null && accepted.claims[0].standing === 'control proved';
async function times(n, run) {
  const results = [];
  for (let i = 0; i < n; i += 1) results.push(await run(i));
  return results;
}
// Fills `n` places at once; `source` names the nth.
function fillPlaces(w, n, source, at = w.time.now) {
  const insert = w.db.prepare('INSERT INTO identity_refusals (source, at) VALUES (?, ?)');
  w.db.exec('BEGIN');
  for (let i = 0; i < n; i += 1) insert.run(source(i), at);
  w.db.exec('COMMIT');
}
const refusals = (results) => results.map(({ refusal }) => refusal);

// Refused messages are limited

test('a stranger that fills the limit of the connection does not keep the genuine answer out', async (t) => {
  const w = await setup(t), p = await w.opened(), claim = w.parties.stranger.claim;
  let asked = 0;
  const flood = () => w.receive({ ...inputOf(claim, { jobId: p.jobId, identityBundle: w.foreign(unknownNonce()) }), sender: () => { asked += 1; return claim; } });
  assert.deepEqual(refusals(await times(20, flood)), Array(20).fill('no-issued-nonce'));
  assert.deepEqual(await flood(), { refusal: 'too-many', reply: LIMITED });
  assert.equal(asked, 20, 'nobody asked who sent the message over the limit');
  assert.ok(isAccepted(await w.answer(p, p.right)));
  assert.equal(w.places(), 20);
});

test('a purchase that uses up its own limit does not hold up another one', async (t) => {
  const w = await setup(t), one = await w.opened(), two = await w.opened(), start = w.time.now;
  const flood = () => w.receive({ ...inputOf(null, { jobId: one.jobId, identityBundle: one.right }) });
  assert.deepEqual(refusals(await times(21, flood)), [...Array(20).fill('sender-unknown'), 'too-many']);
  assert.equal((await w.answer(one, one.right)).refusal, 'too-many');
  assert.ok(isAccepted(await w.answer(two, two.right)));
  w.time.now = start + 59_999;
  assert.equal((await w.answer(one, one.right)).refusal, 'too-many');
  assert.deepEqual(w.states(one), ['issued']);
  w.time.now = start + 60_000;
  assert.ok(isAccepted(await w.answer(one, one.right)));
});

// Counts the comparisons of codes while `run` runs.
async function comparisons(run) {
  const original = crypto.timingSafeEqual, seen = [];
  crypto.timingSafeEqual = (a, b) => { seen.push([a.byteLength, b.byteLength]); return original(a, b); };
  syncBuiltinESMExports();
  try { return { result: await run(), seen }; } finally { crypto.timingSafeEqual = original; syncBuiltinESMExports(); }
}

test('a message that is too large is refused for its size before its code is looked at', async (t) => {
  const w = await setup(t), p = await w.opened();
  const sized = (bytes) => { const text = JSON.stringify({ jobId: p.jobId, identityBundle: p.right, filler: '' }); return `${text.slice(0, -2)}${'x'.repeat(bytes - text.length)}"}`; };
  let asked = 0;
  const send = (text) => w.receive({ ...inputOf(null, text), sender: () => { asked += 1; return w.parties.seller.claim; } });
  const large = await comparisons(() => times(22, () => send(sized(65_537))));
  assert.deepEqual(large.result, Array(22).fill({ refusal: 'too-large', reply: { status: 413, code: 'body_too_large' } }));
  assert.deepEqual([large.seen, asked, w.states(p)], [[], 0, ['issued']]);
  let fits;
  const { seen } = await comparisons(async () => { fits = await w.receive({ ...inputOf(null, sized(65_536)), sender: () => { asked += 1; return null; } }); });
  assert.equal(fits.refusal, 'sender-unknown');
  assert.deepEqual(seen, [[32, 32], [32, 32]], 'one comparison before and one under the lock');
  assert.ok(isAccepted(await send(sized(65_536))));
});

test('the look compares every open code in full, uses the indexes and writes nothing', async (t) => {
  const w = await setup(t), p = await w.opened(), prepared = [];
  w.time.now += BUYER_CHALLENGE_LIFETIME_MS;
  const { challenge } = await w.ask(p);
  for (const source of ['connection https://seller.example', `job ${p.jobId}`]) fillPlaces(w, 20, () => source);
  const changes = () => w.db.prepare('SELECT total_changes() AS n').get().n, before = changes();
  for (const sessionNonce of [p.challenge.sessionNonce, challenge.sessionNonce, unknownNonce(), undefined, 7, 'x'.repeat(60_000)]) {
    const { result, seen } = await comparisons(() => w.receive(inputOf(w.parties.seller.claim, { jobId: p.jobId, identityBundle: { sessionNonce } })));
    assert.equal(result.refusal, 'too-many');
    assert.deepEqual(seen, [[32, 32], [32, 32]]);
  }
  assert.equal(changes(), before);
  const spied = openWorld({ path: w.path, time: w.time, parties: w.parties }), prepare = spied.db.prepare;
  t.after(() => spied.close());
  spied.db.prepare = function (sql) { prepared.push(sql); return prepare.call(this, sql); };
  await spied.present();
  const looks = prepared.filter((sql) => sql.startsWith('SELECT c.nonce') || sql.startsWith('SELECT count(*) AS places'));
  assert.equal(looks.length, 3);
  for (const { detail } of looks.flatMap((sql) => w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all())) assert.match(detail, /^SEARCH .* USING (COVERING )?INDEX /);
});

test('a message whose sender is not known changes no challenge and is counted', async (t) => {
  const w = await setup(t), p = await w.opened(), before = w.rows(p);
  for (const claim of [null, '', 'nobody']) assert.deepEqual(await w.answer(p, p.right, { claim }), { refusal: 'sender-unknown', reply: MISMATCH });
  assert.deepEqual(w.rows(p), before);
  assert.equal(w.places(`job ${p.jobId}`), 3);
  assert.ok(isAccepted(await w.answer(p, p.right)));
});

test('the counts hold after a restart, and only a refusal keeps its place', async (t) => {
  let w = await setup(t);
  const p = await w.opened(), claim = w.parties.seller.claim;
  await times(21, async () => {
    let held;
    const input = { ...inputOf(claim, { jobId: p.jobId, identityBundle: p.right }), sender: () => { held = holdLock(w.path); return claim; } };
    await assert.rejects(w.receive(input), BUSY);
    held.release();
  });
  assert.deepEqual(refusals(await times(21, () => w.ask(p))), Array(21).fill('still-open'));
  assert.equal(w.places(), 0);
  await times(20, () => w.answer(p, w.foreign(unknownNonce())));
  w = await restarted(t, w);
  assert.deepEqual(await w.ask(p), { refusal: 'too-many', reply: LIMITED });
  assert.ok(isAccepted(await w.answer(p, p.right)));
});

// Two processes that both saw a free place wait for the lock, which is then let go.
async function waitTogether(w, steps) {
  const both = steps.map((step) => w.start({ gate: true, steps: [step] }));
  await Promise.all(both.map((each) => each.next('ready')));
  const held = holdLock(w.path);
  for (const each of both) each.go();
  await Promise.all(both.map((each) => each.next('waits')));
  return { held, results: async () => (await Promise.all(both.map((each) => each.finished))).flat() };
}

test('two processes together refuse no more than twenty messages', async (t) => {
  const w = await setup(t), p = await w.opened(), claim = w.parties.stranger.claim;
  const foreign = () => answering(w, p, w.foreign(unknownNonce()), claim);
  const steps = () => Array.from({ length: 15 }, foreign);
  const both = [w.start({ gate: true, steps: steps() }), w.start({ gate: true, steps: steps() })];
  await Promise.all(both.map((each) => each.next('ready')));
  for (const each of both) each.go();
  const all = refusals((await Promise.all(both.map((each) => each.finished))).flat());
  assert.deepEqual(all.sort(), [...Array(20).fill('no-issued-nonce'), ...Array(10).fill('too-many')]);
  w.time.now += 60_000;
  await times(19, () => w.receive(inputOf(claim, { jobId: p.jobId, identityBundle: w.foreign(unknownNonce()) })));
  const { held, results } = await waitTogether(w, [foreign(), foreign()]);
  held.release();
  assert.deepEqual(refusals(await results()).sort(), ['no-issued-nonce', 'too-many']);
  assert.equal(w.places(), 20);
});

test('a repeat of an already taken answer while the connection is full is refused across two processes', async (t) => {
  const w = await setup(t), p = await w.opened();
  await times(20, () => w.answer(p, w.foreign(unknownNonce())));
  // The second process has seen the code open and waits for the lock while the answer it repeats is taken.
  const { held, results } = await waitTogether(w, [answering(w, p)]);
  held.db.prepare("UPDATE identity_challenges SET state = 'accepted', answer = ?, answer_hash = ? WHERE operation_id = ?").run(JSON.stringify(p.right), sha256Hex(JSON.stringify(p.right)), p.id);
  held.release('COMMIT');
  assert.deepEqual(await results(), [{ refusal: 'too-many', reply: LIMITED }]);
  assert.deepEqual([w.places(), w.states(p)], [20, ['accepted']]);
  assert.equal(w.accepted(p.jobId).claims.length, 1);
});

test('a place that another process took during the wait for the lock counts', async (t) => {
  const w = await setup(t), p = await w.opened(), claim = w.parties.stranger.claim, source = 'connection https://seller.example';
  await times(19, () => w.receive(inputOf(claim, { jobId: p.jobId, identityBundle: w.foreign(unknownNonce()) })));
  // Another connection takes the twentieth place 1 ms after the free place was seen, and the lock comes 1 ms later.
  w.hooks.beforeLock = () => {
    w.hooks.beforeLock = null;
    const other = holdLock(w.path);
    other.db.prepare('INSERT INTO identity_refusals (source, at) VALUES (?, ?)').run(source, w.time.now + 1);
    other.release('COMMIT');
    w.time.now += 2;
  };
  assert.equal((await w.answer(p, w.foreign(unknownNonce()), { claim })).refusal, 'too-many');
  assert.equal(w.places(), 20);
});

test('a clock that is set back frees the places that lie ahead of it', async (t) => {
  const w = await setup(t), p = await w.opened(), foreign = () => w.answer(p, w.foreign(unknownNonce()));
  await times(20, foreign);
  assert.equal((await foreign()).refusal, 'too-many');
  w.time.now -= 3_600_000;
  assert.equal((await foreign()).refusal, 'no-issued-nonce');
  assert.equal(w.places(), 1);
  w.time.now += 3_600_000;
  w.db.exec('DELETE FROM identity_refusals');
  fillPlaces(w, 1_000, (i) => `connection TEST-${i}`);
  assert.equal((await foreign()).refusal, 'too-many');
  w.time.now -= 3_600_000;
  assert.equal((await foreign()).refusal, 'no-issued-nonce');
  assert.equal(w.places(), 1);
});

test('many different connections do not fill the table, and old places go for all of them', async (t) => {
  let w = await setup(t);
  const p = await w.opened(), claim = w.parties.stranger.claim;
  const foreign = (connection) => w.receive(inputOf(claim, { jobId: p.jobId, identityBundle: w.foreign(unknownNonce()) }, connection));
  fillPlaces(w, 1_000, (i) => `connection OLD-${i}`, w.time.now - 60_000);
  const results = refusals(await times(1_001, (i) => foreign(`TEST-${i}`)));
  assert.deepEqual([results.filter((word) => word === 'no-issued-nonce').length, results.at(-1)], [1_000, 'too-many']);
  assert.equal(w.places(), 1_000);
  assert.ok(isAccepted(await w.answer(p, p.right)));
  w.time.now += 60_000;
  await foreign('TEST-new');
  assert.equal(w.places(), 1);
  w = await restarted(t, w);
  assert.equal(w.places(), 1);
  fillPlaces(w, 998, (i) => `connection NEXT-${i}`);
  const other = await w.opened();
  const { held, results: both } = await waitTogether(w, ['A', 'B'].map((name) => ({ ...answering(w, other, w.foreign(unknownNonce()), claim), connection: name })));
  held.release();
  assert.deepEqual(refusals(await both()).sort(), ['no-issued-nonce', 'too-many']);
  assert.equal(w.places(), 1_000);
});

test('a message of another kind is under the same limit', async (t) => {
  const w = await setup(t), p = await w.opened(), taken = [];
  const act = (message, sender) => { taken.push([message.kind, sender]); return { refusal: null }; };
  const good = inputOf(w.parties.seller.claim, { jobId: p.jobId, kind: 'TEST-other' });
  assert.deepEqual(await w.limited(good, act), { refusal: null });
  assert.deepEqual(refusals(await times(10, () => w.limited({ ...good, sender: () => null }, act))), Array(10).fill('sender-unknown'));
  assert.deepEqual(refusals(await times(10, () => w.limited(inputOf(null, 'no JSON'), act))), Array(10).fill('malformed'));
  assert.equal((await w.limited(good, act)).refusal, 'too-many');
  assert.equal((await w.answer(p, w.foreign(unknownNonce()))).refusal, 'too-many');
  assert.deepEqual(taken, [['TEST-other', w.parties.seller.claim]]);
});

// The buyer's own challenge

test('only the purchase\'s own seller is given a nonce, and nobody else learns whether the purchase exists', async (t) => {
  const w = await setup(t), p = await w.open(), { buyer, seller, stranger } = w.parties;
  const ask = (claim, changes) => w.issue(inputOf(claim, w.request(p, changes)));
  const refused = [await ask(stranger.claim), await ask(seller.claim, { jobId: randomUUID() }), await ask(seller.claim, { buyer: stranger.claim }), await ask(seller.claim, { seller: stranger.claim })];
  assert.deepEqual(refused, Array(4).fill({ refusal: 'other-evaluation', reply: MISMATCH }));
  assert.deepEqual(w.rows(p), []);
  const { refusal, challenge } = await ask(seller.claim);
  assert.equal(refusal, null);
  assert.match(challenge.sessionNonce, /^[0-9a-f]{64}$/);
  assert.deepEqual(challenge, { issuer: buyer.claim, jobId: p.jobId, seller: seller.claim, sessionNonce: challenge.sessionNonce, expiresAt: w.time.now + BUYER_CHALLENGE_LIFETIME_MS });
});

test('one request gets one challenge, and a new request replaces it only after it expired', async (t) => {
  let w = await setup(t);
  const p = await w.open(), first = randomUUID(), second = randomUUID();
  const ask = async (idempotencyKey) => w.ask(p, { idempotencyKey });
  const { challenge } = await ask(first);
  assert.deepEqual(await ask(first), { refusal: null, challenge });
  w = await restarted(t, w);
  assert.deepEqual(await ask(first), { refusal: null, challenge });
  assert.deepEqual(await ask(second), { refusal: 'still-open', reply: PENDING });
  w.time.now = challenge.expiresAt;
  const before = w.rows(p);
  assert.deepEqual(await ask(first), { refusal: null, challenge }, 'the expired challenge is given again as it was');
  assert.deepEqual(w.rows(p), before);
  const next = await ask(second);
  assert.equal(next.refusal, null);
  assert.notEqual(next.challenge.sessionNonce, challenge.sessionNonce);
  assert.deepEqual(await ask(first), { refusal: 'request-used', reply: MISMATCH });
  assert.equal(w.rows(p).length, 2);
});

test('a request key that is no UUID, and a challenge that would outlast the purchase, are refused', async (t) => {
  const w = await setup(t), p = await w.open();
  for (const idempotencyKey of [undefined, 7, '', 'x'.repeat(36), randomUUID().toUpperCase().replace(/^./, 'A')]) {
    assert.deepEqual(await w.ask(p, { idempotencyKey }), { refusal: 'request-key-invalid', reply: { status: 400, code: 'request_key_invalid' } });
  }
  w.time.now = p.deadline - BUYER_CHALLENGE_LIFETIME_MS + 1;
  assert.deepEqual(await w.ask(p), { refusal: 'ends-after-job', reply: CLOSED });
  assert.deepEqual(w.rows(p), []);
  w.time.now -= 1;
  assert.equal((await w.ask(p)).challenge.expiresAt, p.deadline);
});

// The seller's answer

test('a good answer is accepted with its claims, and its exact text is saved', async (t) => {
  const w = await setup(t), p = await w.opened(), { seller, stranger } = w.parties;
  const lei = 'lei:5493001KJTIIGC8Y1R12', key = `key:${stranger.hex}`;
  const bundle = presentationOf(seller, p.challenge.sessionNonce, { claims: [{ ref: lei }, { ref: key }] });
  w.time.now = p.challenge.expiresAt - 1;
  const { refusal, accepted } = await w.answer(p, bundle);
  assert.equal(refusal, null);
  assert.deepEqual(accepted.claims, [{ ref: seller.claim, standing: 'control proved' }, { ref: lei, standing: 'present' }, { ref: key, standing: 'present' }]);
  const [row] = w.rows(p);
  assert.deepEqual([row.state, row.answer, accepted.presented.challenge], ['accepted', JSON.stringify(bundle), row.digest]);
  assert.deepEqual(accepted.presented.bundle, bundle);
  assert.equal(w.status(p), 'agreement_pending');
});

test('each bad answer is refused with its word, saved, told, and ends the unpaid purchase only where it must', async (t) => {
  const bad = { status: 400, code: 'bad_json' }, open = ['issued', 'agreement_pending'];
  const cases = {
    'no JSON': [() => 'no JSON', 'malformed', bad, open],
    'no job': [(w, p) => ({ identityBundle: p.right }), 'malformed', bad, open],
    'no bundle': [(w, p) => ({ jobId: p.jobId, identityBundle: 'text' }), 'malformed', bad, open],
    'a member twice': [(w, p) => `{"jobId":"x",${JSON.stringify({ jobId: p.jobId, identityBundle: p.right }).slice(1)}`, 'malformed', bad, open],
    'an unknown job': [(w, p) => ({ jobId: randomUUID(), identityBundle: p.right }), 'no-issued-nonce', MISMATCH, open],
    'an unknown nonce': [(w, p) => ({ jobId: p.jobId, identityBundle: presentationOf(w.parties.seller, unknownNonce()) }), 'no-issued-nonce', MISMATCH, open],
    'a sign-in message without our field': [(w, p) => { const { sessionNonce, ...rest } = presentationOf(w.parties.seller, p.challenge.sessionNonce, { presentation: siwd(w.parties.seller) }); return { jobId: p.jobId, identityBundle: rest, note: sessionNonce }; }, 'no-issued-nonce', MISMATCH, open],
    'a stranger': [(w, p) => ({ jobId: p.jobId, identityBundle: w.foreign(p.challenge.sessionNonce) }), 'wrong-sender', MISMATCH, ['wrong-sender', 'cancelled'], 'stranger'],
    'the end of its time': [(w, p) => { w.time.now = p.challenge.expiresAt; return { jobId: p.jobId, identityBundle: p.right }; }, 'late', EXPIRED, ['late', 'cancelled']],
    'a sign-in message': [(w, p) => ({ jobId: p.jobId, identityBundle: presentationOf(w.parties.seller, p.challenge.sessionNonce, { presentation: siwd(w.parties.seller) }) }), 'unsupported-kind', { status: 409, code: 'unsupported' }, ['unsupported-kind', 'cancelled']],
    'a wrong signature': [(w, p) => ({ jobId: p.jobId, identityBundle: { ...p.right, presentedAt: 1 } }), 'control-failed', FAILED, ['control-failed', 'cancelled']],
    'a key presenter': [(w, p) => ({ jobId: p.jobId, identityBundle: presentationOf(w.parties.seller, p.challenge.sessionNonce, { presentedBy: `key:${w.parties.seller.hex}` }) }), 'control-failed', FAILED, ['control-failed', 'cancelled']],
  };
  const w = await setup(t), start = w.time.now;
  for (const [name, [message, refusal, reply, after, sender = 'seller']] of Object.entries(cases)) {
    w.time.now = start;
    const p = await w.opened();
    assert.deepEqual(await w.receive(inputOf(w.parties[sender].claim, message(w, p), name)), { refusal, reply }, name);
    assert.deepEqual([w.states(p)[0], w.status(p)], after, name);
  }
});

test('an answer counts only for the purchase that asked', async (t) => {
  const w = await setup(t), one = await w.opened(), two = await w.opened();
  for (const [p, bundle] of [[one, two.right], [two, one.right]]) assert.deepEqual(await w.answer(p, bundle), { refusal: 'no-issued-nonce', reply: MISMATCH });
  assert.deepEqual([w.states(one), w.states(two)], [['issued'], ['issued']]);
  for (const p of [one, two]) assert.ok(isAccepted(await w.answer(p, p.right)));
});

test('the same message again gets the saved reason, also after a restart', async (t) => {
  let w = await setup(t);
  const start = w.time.now, { seller, stranger } = w.parties;
  for (const [refusal, reply, change] of [['control-failed', FAILED, (p) => ({ ...p.right, presentedAt: 1 })],
    ['unsupported-kind', { status: 409, code: 'unsupported' }, (p) => presentationOf(seller, p.challenge.sessionNonce, { presentation: siwd(seller) })],
    ['late', EXPIRED, (p) => { w.time.now = p.challenge.expiresAt; return p.right; }]]) {
    w.time.now = start;
    const p = await w.opened(), bundle = change(p);
    assert.deepEqual(await w.answer(p, bundle), { refusal, reply });
    const saved = w.rows(p);
    assert.deepEqual(await w.answer(p, bundle), { refusal, reply });
    w = await restarted(t, w);
    assert.deepEqual(await w.answer(p, bundle), { refusal, reply });
    assert.deepEqual(await w.answer(p, { ...bundle, presentedAt: 2 }), { refusal: 'already-used', reply: CONSUMED });
    assert.deepEqual(await w.answer(p, bundle, { claim: stranger.claim }), { refusal, reply: MISMATCH }, 'a stranger learns nothing');
    assert.deepEqual(w.rows(p), saved);
  }
});

test('after the purchase ended nothing is accepted, given or handed on', async (t) => {
  const w = await setup(t), open = await w.opened(), taken = await w.opened();
  assert.ok(isAccepted(await w.answer(taken, taken.right)));
  assert.equal(w.accepted(taken.jobId).claims.length, 1);
  for (const p of [open, taken]) w.transaction(() => { w.jobs.end(p.id, 'TEST-cancelled'); w.closeChallenges(p.jobId); });
  assert.deepEqual([w.states(open), w.states(taken)], [['job-stopped'], ['accepted']]);
  assert.deepEqual(await w.answer(open, open.right), { refusal: 'job-closed', reply: CLOSED });
  for (const p of [open, taken]) assert.deepEqual(await w.ask(p), { refusal: 'job-closed', reply: CLOSED });
  assert.equal(w.accepted(taken.jobId), null);
});

test('no refused message ends a purchase whose payment may have gone out', async (t) => {
  const w = await setup(t), start = w.time.now, { seller } = w.parties;
  const cases = [['wrong-sender', (p) => w.foreign(p.challenge.sessionNonce), w.parties.stranger.claim], ['control-failed', (p) => ({ ...p.right, presentedAt: 1 })],
    ['unsupported-kind', (p) => presentationOf(seller, p.challenge.sessionNonce, { presentation: siwd(seller) })], ['late', (p) => { w.time.now = p.challenge.expiresAt; return p.right; }]];
  const purchases = await times(cases.length, () => w.opened());
  for (const [i, [refusal, change, claim]] of cases.entries()) {
    w.time.now = start;
    const p = purchases[i];
    w.startPayment(p.id);
    const before = w.operation(p);
    assert.equal((await w.answer(p, change(p), { claim })).refusal, refusal);
    assert.deepEqual([w.states(p), w.operation(p)], [[refusal], before]);
  }
});

test('the first seller answer stands across restart when the seller repeats it or changes its claims', async (t) => {
  let w = await setup(t);
  const p = await w.opened(), first = await w.answer(p, p.right);
  assert.ok(isAccepted(first));
  const nonce = p.challenge.sessionNonce;
  const changed = presentationOf(w.parties.seller, nonce, { claims: [{ ref: 'domain:example.com' }] });
  assert.ok(checkPresentation(changed, { for: first.accepted.presented.for, nonce }).ok);
  const saved = w.rows(p), operation = w.operation(p);
  for (const reopen of [false, true]) {
    if (reopen) w = await restarted(t, w);
    for (const answer of [changed, p.right]) {
      assert.deepEqual(await w.answer(p, answer), { refusal: 'already-used', reply: CONSUMED });
      assert.deepEqual(w.operation(p), operation);
      assert.deepEqual(w.rows(p), saved);
      assert.deepEqual(w.accepted(p.jobId), first.accepted);
    }
  }
});

test('the accepted answer is handed on from its saved row, also after a restart, and never when the row was changed', async (t) => {
  let w = await setup(t);
  const p = await w.opened(), { accepted } = await w.answer(p, p.right);
  assert.deepEqual(w.accepted(p.jobId), accepted);
  w = await restarted(t, w);
  assert.deepEqual(w.accepted(p.jobId), accepted);
  const change = w.db.prepare('UPDATE identity_challenges SET answer = ?, answer_hash = ? WHERE operation_id = ?');
  const text = JSON.stringify({ ...p.right, presentedAt: p.right.presentedAt + 1 });
  // Once with the digest of the first text, once with its own: the signature is checked again too.
  for (const hash of [sha256Hex(JSON.stringify(p.right)), sha256Hex(text)]) {
    change.run(text, hash, p.id);
    assert.throws(() => w.accepted(p.jobId), { code: 'invalid_state' });
  }
});

test('no refusal, reply or error shows a nonce, and a nonce is free to show only when it is used up', async (t) => {
  const w = await setup(t), p = await w.opened(), other = await w.opened(), nonces = [p.challenge.sessionNonce, other.challenge.sessionNonce], shown = [];
  const held = holdLock(w.path);
  await w.answer(p, p.right).catch((error) => { shown.push(inspect(error, { depth: 9, showHidden: true }), error.stack, String(error.cause?.stack)); });
  held.release();
  assert.equal(shown.length, 3);
  assert.deepEqual(nonces.map((nonce) => w.nonceStanding(p.jobId, nonce)), ['open', 'unknown']);
  for (const [purchase, bundle] of [[p, other.right], [p, { ...p.right, presentedAt: 1 }], [p, p.right]]) shown.push(JSON.stringify(await w.answer(purchase, bundle)));
  w.db.prepare("UPDATE identity_challenges SET challenge = '{' || challenge WHERE operation_id = ?").run(other.id);
  await assert.rejects(w.answer(other, other.right), (error) => { shown.push(inspect(error, { depth: 9, showHidden: true })); return error.code === 'invalid_state'; });
  assert.equal(shown.length, 7);
  for (const text of shown) for (const nonce of nonces) assert.equal(text.includes(nonce), false, text.slice(0, 80));
  assert.deepEqual([w.nonceStanding(p.jobId, nonces[0]), w.nonceStanding(p.jobId, unknownNonce()), w.nonceStanding(randomUUID(), nonces[0])], ['used-up', 'unknown', 'unknown']);
});

// A stranger with a nonce that was replaced

async function replaced(t) {
  const w = await setup(t), p = await w.opened(), old = p.challenge.sessionNonce, idempotencyKey = randomUUID();
  w.time.now = p.challenge.expiresAt;
  const { challenge } = await w.ask(p, { idempotencyKey });
  return { w, p, challenge, idempotencyKey, right: presentationOf(w.parties.seller, challenge.sessionNonce), stranger: () => w.answer(p, w.foreign(old), { claim: w.parties.stranger.claim }) };
}

test('after a stranger used the old nonce the new challenge is still answered and accepted', async (t) => {
  for (const when of ['open', 'being checked', 'accepted']) {
    const { w, p, right, stranger } = await replaced(t);
    let during = null;
    if (when === 'being checked') lockResult(w, async (n, release) => { release(); assert.equal(w.states(p)[1], 'attempted'); during = await stranger(); });
    if (when === 'open') assert.equal((await stranger()).refusal, 'wrong-sender');
    assert.ok(isAccepted(await w.answer(p, right)), when);
    if (when === 'accepted') during = await stranger();
    if (when !== 'open') assert.equal(during.refusal, 'wrong-sender');
    assert.deepEqual([w.states(p), w.status(p)], [['wrong-sender', 'accepted'], 'agreement_pending'], when);
  }
});

test('a stranger with the old nonce leaves the job and the new challenge as they were', async (t) => {
  const { w, p, challenge, idempotencyKey, stranger } = await replaced(t), job = w.operation(p), row = w.rows(p)[1];
  assert.deepEqual(await stranger(), { refusal: 'wrong-sender', reply: MISMATCH });
  assert.deepEqual([w.operation(p), w.rows(p)[1]], [job, row]);
  assert.deepEqual(await w.ask(p, { idempotencyKey }), { refusal: null, challenge });
  w.time.now = challenge.expiresAt;
  assert.equal((await stranger()).refusal, 'wrong-sender');
  assert.deepEqual([w.operation(p), w.rows(p)[1]], [job, row]);
  assert.equal((await w.ask(p)).refusal, null);
});

test('many answers of a stranger with the old nonce use up nothing of the right party', async (t) => {
  const { w, p, challenge, right, stranger } = await replaced(t), [, row] = w.rows(p), job = w.operation(p);
  await stranger();
  const [old] = w.rows(p);
  await times(24, stranger);
  assert.deepEqual([w.rows(p), w.operation(p)], [[old, row], job]);
  w.time.now = challenge.expiresAt - 1;
  assert.ok(isAccepted(await w.answer(p, right)));
});

test('the nonce of the newest challenge from a stranger still ends the unpaid job after a replacement', async (t) => {
  const { w, p, challenge } = await replaced(t);
  assert.equal((await w.answer(p, w.foreign(challenge.sessionNonce), { claim: w.parties.stranger.claim })).refusal, 'wrong-sender');
  assert.deepEqual([w.states(p), w.status(p)], [['job-stopped', 'wrong-sender'], 'cancelled']);
  assert.deepEqual(await w.ask(p), { refusal: 'job-closed', reply: CLOSED });
});

// Restarts, a busy database and two processes

const killed = async (w, kill, steps, orders = {}) => {
  const { signal } = await w.start({ kill, steps, ...orders }).closed;
  assert.equal(signal, 'SIGKILL');
};

test('busy identity reads keep the saved challenge and allow the same lookup later', async (t) => {
  const w = openWorld({ path: newPath(t) }), prepare = w.db.prepare;
  t.after(() => w.close());
  let busy = true;
  w.db.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.startsWith('SELECT o.job_id') || sql.startsWith('SELECT c.')) {
      const all = statement.all;
      statement.all = function (...args) {
        if (busy) throw Object.assign(new Error('database is locked'), { errcode: 5 });
        return all.apply(this, args);
      };
    }
    return statement;
  };
  await assert.rejects(w.present(), BUSY);
  busy = false;
  await w.present();
  const p = await w.opened(), before = w.rows(p);
  busy = true;
  assert.throws(() => w.nonceStanding(p.jobId, p.challenge.sessionNonce), BUSY);
  await assert.rejects(w.answer(p, p.right), BUSY);
  busy = false;
  assert.deepEqual(w.rows(p), before);
  assert.equal(w.places(), 0);
  assert.equal(w.nonceStanding(p.jobId, p.challenge.sessionNonce), 'open');
  assert.equal(isAccepted(await w.answer(p, p.right)), true);
});

test('a restarted buyer requires the saved digest even for a valid answer', async (t) => {
  let w = await setup(t);
  const p = await w.opened();
  await killed(w, ['after', 2], [answering(w, p)]);
  assert.deepEqual(w.states(p), ['accepted']);
  w.db.prepare('UPDATE identity_challenges SET answer_hash = digest WHERE operation_id = ?').run(p.id);
  w = await restarted(t, w);
  assert.throws(() => w.accepted(p.jobId), { code: 'invalid_state' });
  assert.equal((await w.answer(p, p.right)).refusal, 'already-used');
  assert.equal(w.status(p), 'agreement_pending');
});

test('a challenge update must affect one row before the job can end', async (t) => {
  const w = await setup(t), p = await w.opened(), before = w.rows(p);
  w.db.exec('CREATE TRIGGER keep_challenge BEFORE UPDATE ON identity_challenges BEGIN SELECT RAISE(IGNORE); END');
  await assert.rejects(w.answer(p, p.right, { claim: w.parties.stranger.claim }), { code: 'invalid_state' });
  assert.deepEqual(w.rows(p), before);
  assert.equal(w.status(p), 'agreement_pending');
});

test('returning a place keeps a reservation with another source or time', async (t) => {
  for (const change of ["source = 'another'", 'at = at - 1']) {
    const w = await setup(t), p = await w.opened();
    const input = inputOf(w.parties.seller.claim, { jobId: p.jobId, identityBundle: p.right });
    const answer = await w.receive({ ...input, sender: () => {
      w.db.exec('UPDATE identity_refusals SET ' + change);
      return w.parties.seller.claim;
    } });
    assert.equal(isAccepted(answer), true);
    assert.equal(w.places(), 1);
  }
});

test('a process that dies between any two steps loses no answer it accepted and never checks one twice', async (t) => {
  let w = await setup(t);
  const asked = await w.open(), request = w.request(asked);
  await killed(w, ['after', 1], [{ call: 'issue', ...said(w.parties.seller.claim, request) }]);
  const [saved] = w.rows(asked);
  assert.equal((await w.issue(inputOf(w.parties.seller.claim, request))).challenge.sessionNonce, saved.nonce);
  assert.equal(w.rows(asked).length, 1);
  for (const [kill, state, after, refusal, status] of [[['before', 1], 'issued', 'accepted', null, 'agreement_pending'], [['after', 1], 'attempted', 'check-lost', 'check-lost', 'cancelled'],
    [['before', 2], 'attempted', 'check-lost', 'check-lost', 'cancelled'], [['after', 2], 'accepted', 'accepted', 'already-used', 'agreement_pending']]) {
    const p = await w.opened(), name = kill.join(' ');
    await killed(w, kill, [answering(w, p)]);
    assert.deepEqual(w.states(p), [state], name);
    w = await restarted(t, w);
    const again = await w.answer(p, p.right);
    assert.equal(again.refusal, refusal, name);
    assert.deepEqual([w.states(p), w.status(p)], [[after], status], name);
    assert.equal(w.accepted(p.jobId)?.claims[0].standing, after === 'accepted' ? 'control proved' : undefined, name);
    if (refusal === 'check-lost') assert.deepEqual(again.reply, FAILED);
  }
});

const ONE_EACH = { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 1000 };
async function bothLimitsRefuse(w) {
  await assert.rejects(w.open(randomUUID(), 'TEST-one'), { code: 'unpaid_purchase_account_limit' });
  await assert.rejects(w.open(randomUUID(), 'TEST-two'), { code: 'unpaid_purchase_wallet_limit' });
}

test('a process that dies during a check frees the unpaid purchase of its account and its wallet, once', async (t) => {
  let w = await setup(t, { limits: ONE_EACH });
  const p = await w.opened(), ends = () => w.ops.history(p.id).filter(({ type }) => type === 'cancelled').map(({ data }) => data.why);
  await killed(w, ['after', 1], [answering(w, p)]);
  await bothLimitsRefuse(w);
  w = await restarted(t, w);
  const next = await w.open();
  await bothLimitsRefuse(w);
  w = await restarted(t, w);
  await bothLimitsRefuse(w);
  assert.deepEqual([ends(), w.status(p), w.status(next)], [['check-lost'], 'cancelled', 'agreement_pending']);
});

test('a purchase that cannot be ended keeps its challenge, its account and its wallet as they were', async (t) => {
  const w = await setup(t, { limits: ONE_EACH }), p = await w.opened(), before = [w.rows(p), w.operation(p)];
  const stranger = () => w.answer(p, w.foreign(p.challenge.sessionNonce), { claim: w.parties.stranger.claim });
  w.db.exec("CREATE TRIGGER test_no_end BEFORE UPDATE OF status ON operations BEGIN SELECT RAISE(ABORT, 'TEST the end is refused'); END");
  await assert.rejects(stranger(), /TEST the end is refused/);
  assert.deepEqual([w.rows(p), w.operation(p)], before);
  await bothLimitsRefuse(w);
  w.db.exec('DROP TRIGGER test_no_end');
  assert.equal((await stranger()).refusal, 'wrong-sender');
  assert.equal(w.status(await w.open()), 'agreement_pending');
});

test('a check that is lost ends no purchase whose payment may have gone out', async (t) => {
  let w = await setup(t);
  const p = await w.opened();
  w.startPayment(p.id);
  await killed(w, ['after', 1], [answering(w, p)]);
  w = await restarted(t, w);
  assert.deepEqual([w.states(p), w.status(p)], [['check-lost'], 'payment_handoff']);
});

// Holds the lock from right after the first commit of an answer, so that its result cannot be saved; `onPause(n)` runs at each wait.
function lockResult(w, onPause) {
  let held = null, pauses = 0;
  w.hooks.afterCommit = () => { w.hooks.afterCommit = null; held = holdLock(w.path); };
  w.hooks.onPause = async (ms) => { assert.equal(ms, 250); await onPause(pauses += 1, () => { held?.release(); held = null; }); };
  return () => pauses;
}

test('a process that starts leaves the running check of a living one alone', async (t) => {
  const w = await setup(t), p = await w.opened();
  let other = null;
  lockResult(w, async (n, release) => {
    release();
    other = await w.start({ steps: [answering(w, p)] }).finished;
    assert.deepEqual(w.states(p), ['attempted']);
  });
  assert.ok(isAccepted(await w.answer(p, p.right)));
  assert.deepEqual(other, [{ refusal: 'being-checked', reply: PENDING }]);
  assert.deepEqual(w.states(p), ['accepted']);
});

test('while another process holds the database nothing is used up, and the same answer is taken afterwards', async (t) => {
  const w = await setup(t), p = await w.opened(), asked = await w.open(), before = [w.rows(p), w.rows(asked)];
  const other = w.start({ lock: true });
  await other.next('locked');
  await assert.rejects(w.answer(p, p.right), BUSY);
  await assert.rejects(w.ask(asked), BUSY);
  other.go();
  await other.closed;
  assert.deepEqual([w.rows(p), w.rows(asked)], before);
  assert.ok(isAccepted(await w.answer(p, p.right)));
  assert.equal((await w.ask(asked)).refusal, null);
});

test('a result that cannot be saved is saved later and is never a failed check', async (t) => {
  const w = await setup(t), p = await w.opened();
  const pauses = lockResult(w, (n, release) => { if (n === 3) release(); });
  assert.ok(isAccepted(await w.answer(p, p.right)));
  assert.equal(pauses(), 3);
  const late = await setup(t), q = await late.opened();
  let release;
  lockResult(late, (n, free) => { release = free; late.time.now = q.deadline; });
  await assert.rejects(late.answer(q, q.right), BUSY);
  release();
  assert.deepEqual([late.states(q), late.status(q)], [['attempted'], 'agreement_pending']);
});

// Two processes start their steps at the same moment.
async function together(w, first, second) {
  const both = [first, second].map((steps) => w.start({ gate: true, steps }));
  await Promise.all(both.map((each) => each.next('ready')));
  for (const each of both) each.go();
  return Promise.all(both.map((each) => each.finished));
}

test('two processes that get the same answers check each of them once', async (t) => {
  const w = await setup(t), all = await times(19, () => w.opened()), steps = all.map((p) => answering(w, p));
  const [forwards, backwards] = await together(w, steps, steps.toReversed());
  for (const [i, p] of all.entries()) {
    const words = [forwards[i].refusal, backwards[18 - i].refusal];
    assert.equal(words.filter((word) => word === null).length, 1, String(words));
    assert.ok(words.some((word) => word === 'being-checked' || word === 'already-used'), String(words));
    assert.deepEqual(w.states(p), ['accepted']);
  }
});

test('a refused message that waited for the commit of a payment does not end the purchase', async (t) => {
  const w = await setup(t), p = await w.opened();
  const other = w.start({ gateSender: true, steps: [answering(w, p, w.foreign(p.challenge.sessionNonce), w.parties.stranger.claim)] });
  await other.next('waits');
  await other.next('sender');
  const held = holdLock(w.path);
  held.db.prepare("UPDATE operations SET status = 'payment_handoff' WHERE id = ?").run(p.id);
  other.go();
  await other.next('waits');
  held.release('COMMIT');
  assert.deepEqual(await other.finished, [{ refusal: 'wrong-sender', reply: MISMATCH }]);
  assert.deepEqual([w.states(p), w.status(p)], [['wrong-sender'], 'payment_handoff']);
});

test('when payments start and refused messages arrive at the same time, only one of each pair wins', async (t) => {
  const w = await setup(t), all = await times(30, () => w.opened());
  const [paid, refused] = await together(w, all.map((p) => ({ pay: p.id })), all.map((p) => answering(w, p, w.foreign(p.challenge.sessionNonce), w.parties.stranger.claim)).toReversed());
  assert.deepEqual(refusals(refused), Array(30).fill('wrong-sender'));
  for (const [i, p] of all.entries()) {
    assert.deepEqual(paid[i], w.status(p) === 'cancelled' ? { error: 'invalid_state' } : { paid: true });
    if (paid[i].paid) assert.equal(w.status(p), 'payment_handoff');
  }
});

// The buyer's own answer

test('the wallet\'s message is given once for a purchase, also after a restart and to two processes at once', async (t) => {
  let w = await setup(t);
  const p = await w.open(), sessionNonce = unknownNonce(), shown = w.prepareAnswer(p, { sessionNonce }), { identity } = w.protocol(p);
  assert.deepEqual([shown.refusal, shown.message], [null, `${PREFIX}${identity.bundleHash}`]);
  w = await restarted(t, w);
  for (const values of [{ sessionNonce }, { sessionNonce: unknownNonce() }]) assert.deepEqual(w.prepareAnswer(p, values), { refusal: 'already-asked' });
  assert.deepEqual(w.protocol(p).identity, identity);
  // Killed before the save nothing was shown, so the message is given; killed after it, never again.
  for (const [when, refusal] of [['before', null], ['after', 'already-asked']]) {
    const q = await w.open();
    await killed(w, [when, 1], [{ prepare: { purchase: q, values: { sessionNonce } } }]);
    assert.equal(w.prepareAnswer(q, { sessionNonce: unknownNonce() }).refusal, refusal, when);
    assert.equal(w.prepareAnswer(q, { sessionNonce }).refusal, 'already-asked', when);
  }
  const all = await times(20, () => w.open()), steps = all.map((purchase) => ({ prepare: { purchase, values: { sessionNonce } } }));
  const [forwards, backwards] = await together(w, steps, steps.toReversed());
  for (const [i, purchase] of all.entries()) {
    const pair = [forwards[i], backwards[19 - i]];
    assert.deepEqual(refusals(pair).sort(), ['already-asked', null].sort());
    assert.equal(pair.find(({ refusal }) => refusal === null).message, w.protocol(purchase).identity.message);
  }
});

test('a challenge that is not the seller\'s, not for this purchase or out of time asks the wallet for nothing', async (t) => {
  const w = await setup(t), p = await w.open(), before = w.operation(p), evaluation = w.evaluation(p);
  assert.deepEqual(w.prepareAnswer(p, { issuer: w.parties.stranger.claim }), { refusal: 'wrong-issuer' });
  assert.deepEqual(w.prepareAnswer(p, { job: randomUUID() }), { refusal: 'wrong-issuer' });
  w.time.uncertainty = 60_000;
  assert.deepEqual(w.prepareAnswer(p), { refusal: 'late' });
  assert.deepEqual(w.operation(p), before);
  assert.deepEqual(prepareBuyerAnswer({ buyerBundle: {}, identity: {} }, { evaluation }), { refusal: 'already-signed' });
});

test('the wallet\'s signature after a restart gives the answer the seller asked for, and it stays private until the seller took it', async (t) => {
  let w = await setup(t);
  const p = await w.open(), sessionNonce = unknownNonce(), { message } = w.prepareAnswer(p, { sessionNonce });
  w = await restarted(t, w);
  const evaluation = w.evaluation(p), protocol = w.protocol(p);
  assert.equal(buyerPresented(protocol, evaluation), null);
  const signed = { ...protocol, buyerBundle: attachIdentityPresentation(protocol.identity, w.parties.buyer.sign(message)) };
  const presented = buyerPresented(signed, evaluation);
  assert.deepEqual(checkPresentation(presented.bundle, { nonce: sessionNonce, for: evaluation }), { ok: true, claims: [{ ref: w.parties.buyer.claim, standing: 'control proved' }] });
  assert.deepEqual(presented.for, evaluation);
  assert.ok(sameCanonicalClaimIdentity(presented.bundle.presentedBy, evaluation.subject));
  assert.equal(presented.challenge, sha256Hex(canonicalize({ for: evaluation, nonce: sessionNonce, until: protocol.challenge.expiresAt })));
  assert.deepEqual([buyerNonceIsUsedUp(signed), buyerNonceIsUsedUp({ ...signed, sessionCommandCapability: { token: ['TEST', 'token'].join('-') } })], [false, true]);
});

test('the buyer\'s answer carries exactly the claims that were chosen, and none without a choice', async (t) => {
  const w = await setup(t), own = { ref: w.parties.buyer.claim }, domain = { ref: 'domain:buyer.example' };
  for (const claims of [[], [domain]]) {
    const p = await w.open(), { message } = w.prepareAnswer(p, { claims }), { bundle } = w.protocol(p).identity;
    assert.deepEqual(bundle.claims, [own, ...claims]);
    assert.equal(message, `${PREFIX}${identityBundleHash(bundle)}`);
  }
});

test('a bundle without further claims has the presenting identity alone, byte for byte', () => {
  for (let i = 0; i < 10_000; i += 1) {
    const hex = randomBytes(32).toString('hex'), sessionNonce = randomBytes(32).toString('hex'), presentedAt = randomBytes(6).readUIntBE(0, 6), claim = `did:demos:agent:${hex}`;
    const built = buildUnsignedIdentityBundle({ address: `0x${hex}`, presentedAt, sessionNonce });
    const text = `{"bundleVersion":"1","claims":[{"ref":"${claim}"}],"presentedAt":${presentedAt},"presentedBy":"${claim}","sessionNonce":"${sessionNonce}"}`;
    assert.equal(canonicalize(built.bundle), text);
    assert.equal(built.bundleHash, sha256Hex(text));
    assert.equal(built.message, `${PREFIX}${built.bundleHash}`);
  }
  assert.deepEqual(IDENTITY_MESSAGE_LIMITS, { refused: 20, windowMs: 60_000, bytes: 65_536 });
});
