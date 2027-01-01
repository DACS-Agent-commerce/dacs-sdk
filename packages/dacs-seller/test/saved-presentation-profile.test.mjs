import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, challengeDigest, expectedEvaluations, presentedRefusal, sha256Hex } from '@kynesyslabs/dacs';
import { attemptBuyerAnswer, challengeOfRow, checkAnswer, createRefusedMessageLimit } from '../src/dacs/seller-presentation.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { CHALLENGE_LIFETIME_MS, JOB, JOB2, T0 } from './helpers/challenge-route-fixture.mjs';
import { presentationFor } from './helpers/context-wire-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { SELLER_PROFILE } from '../src/dacs/session-admission.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const connection = '127.0.0.1';
const buyer = testWallet(1), seller = testWallet(2);
const full = { code: 'refused_message_limit', status: 503 };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-saved-profile-')), path = join(dir, 'transport.sqlite');
  let time = T0;
  const now = () => time;
  const store = createSellerTransportStore({ path, now });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const internals = sellerStoreInternals(store), ledger = store.challenges;
  const limit = createRefusedMessageLimit({ ...internals, now });
  function issue(deadline = null, jobId = JOB, profile = FIXTURE_PROFILE) {
    const party = { jobId, buyer: buyer.claim }, challengeScopeHash = sha256Hex(String(time));
    const evaluationInputs = canonicalize({ ...party, challengeScopeHash, profile });
    return ledger.issue(party, challengeScopeHash, { evaluationInputs, assertStillLive() {} }, undefined, deadline);
  }
  function fill(message = { connection }) {
    for (let n = 0; n < 20; n++) limit.enter(message).answered(409);
  }
  return { path, db: internals.db, issue, ledger, limit, fill, advance() { time += CHALLENGE_LIFETIME_MS; } };
}

test('the saved tuple applies the full lifetime to this job alone and preserves an issued deadline', t => {
  const { issue, db } = setup(t), until = T0 + CHALLENGE_LIFETIME_MS;
  assert.equal(issue(until - 1, JOB2, SELLER_PROFILE).expiresAt, until);
  assert.throws(() => issue(until - 1), { code: 'context_challenge_ends_after_job', status: 409 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM kit_challenges WHERE jobId = ?').get(JOB).n, 0);
  const live = issue(until);
  assert.equal(live.expiresAt, until);
  assert.deepEqual(issue(until - 1), live);
});

test('a saved two-sided challenge binds every member of the evaluation read under the attempt lock', t => {
  const { issue, db, ledger } = setup(t), { sessionNonce: nonce, expiresAt: until } = issue();
  const bundle = presentationFor(buyer, nonce, T0);
  const input = { path: 'context', nonce, jobId: JOB, buyer: buyer.claim, challengeScopeHash: ledger.retained(nonce).challengeScopeHash,
    presentationHash: sha256Hex(canonicalize(bundle)) };
  const session = { job: JOB, parties: { buyer: buyer.claim, seller: seller.claim }, profile: FIXTURE_PROFILE, chain: 'test', orchestrator: 'local', extra: 1 };
  const rule = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
  const saved = expectedEvaluations(session, { sellerAboutBuyer: rule, buyerAboutSeller: rule }).evaluations.sellerAboutBuyer;
  const result = attemptBuyerAnswer(ledger, input, bundle, { seller: seller.claim, savedEvaluation(jobId) {
    assert.equal(db.inTransaction, true);
    assert.equal(jobId, JOB);
    assert.equal(ledger.retained(nonce).state, 'attempted');
    return saved;
  } });
  assert.deepEqual(result.evaluation, saved);
  const { presented } = checkAnswer(bundle, challengeOfRow(ledger.retained(nonce), result.evaluation));
  assert.deepEqual(presented, { for: saved, challenge: challengeDigest({ for: saved, nonce, until }), bundle });
  for (const key of ['profile', 'chain', 'orchestrator', 'extra', 'requirement']) {
    const changed = structuredClone(saved);
    (key === 'requirement' ? changed : changed.session)[key] = 'different';
    assert.equal(presentedRefusal(presented, changed), 'other-evaluation');
  }
});

test('the private counter compares every open code in one indexed lookup under a saved tuple', t => {
  const { db, issue, limit, advance, fill } = setup(t), codes = [];
  for (let i = 0; i < 4; i++) { codes.push(issue().sessionNonce); advance(); }
  const used = codes.pop();
  db.prepare("UPDATE kit_challenges SET state = 'failed' WHERE nonce = ?").run(used);
  fill();
  fill({ connection, code: codes[0], jobId: JOB });
  const compare = crypto.timingSafeEqual, calls = [], statements = [];
  t.mock.method(crypto, 'timingSafeEqual', (a, b) => { calls.push([a.length, b.length]); return compare(a, b); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  db.pragma('query_only = ON');
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  for (const key of ['get', 'all']) {
    const run = proto[key];
    t.mock.method(proto, key, function (...args) { statements.push(this.source); return run.apply(this, args); });
  }
  for (const code of [...codes, used, '0'.repeat(64), undefined, 42, 'x'.repeat(60_000)]) {
    statements.length = calls.length = 0;
    assert.throws(() => limit.enter({ connection, jobId: JOB, code }), full);
    assert.deepEqual(calls, Array(3).fill([32, 32]));
    assert.equal(statements.filter(sql => /kit_challenges|kit_refused_messages/.test(sql)).length, 2);
  }
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + statements.find(sql => sql.includes('kit_challenges'))).all(JOB);
  assert.match(plan[0].detail, /SEARCH .*kit_challenges_job/);
  db.pragma('query_only = OFF');
});

test('a consumed delegated code on the saved job loses its place while a second process waits', async t => {
  const { path, db, fill, issue } = setup(t), code = issue().sessionNonce;
  fill();
  db.exec('CREATE TABLE seller_delegated_challenge_use (jobId TEXT, nonce TEXT, state TEXT, PRIMARY KEY(jobId, nonce))');
  db.prepare("INSERT INTO seller_delegated_challenge_use VALUES (?, ?, 'issued')").run(JOB, code);
  const message = { connection, code, jobId: JOB };
  for (const wait of [true, false]) {
    const child = fork(new URL('./helpers/seller-presentation-worker.mjs', import.meta.url),
      [path, 'enter', JSON.stringify({ time: T0, count: 1, message, wait })]);
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const exited = once(child, 'exit');
    const receive = () => Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => assert.fail('worker exited early'))]);
    assert.equal(await receive(), 'ready');
    if (wait) db.exec('BEGIN IMMEDIATE');
    try {
      child.send('go');
      if (wait) {
        assert.equal(await receive(), 'waiting');
        db.exec("UPDATE seller_delegated_challenge_use SET state = 'consumed'");
      }
    } finally { if (wait) db.exec('COMMIT'); }
    assert.deepEqual(await receive(), [full.code]);
    assert.deepEqual(await exited, [0, null]);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM kit_refused_messages').get().n, 20);
});
