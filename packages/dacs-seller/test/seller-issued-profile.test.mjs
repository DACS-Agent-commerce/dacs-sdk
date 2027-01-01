import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { SELLER_PROFILE, twoSidedProfile } from '../src/dacs/session-admission.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { BUYER, JOB, JOB2, PIN, SELLER, T0 } from './helpers/reservation-accounting-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const first = sha256Hex('first scope'), second = sha256Hex('second scope');
const next = JOB.slice(0, -1) + 'A';
const request = jobId => ({ jobId, buyer: BUYER.claim });

const bundle = sessionNonce => ({ sessionNonce, presentedBy: BUYER.claim, presentation: { kind: 'fixture' } });

function issued(t) {
  const dir = mkdtempSync(join(tmpdir(), 'issued-profile-'));
  let time = T0;
  const open = () => createSellerTransportStore({ path: join(dir, 'transport.sqlite'), now: () => time });
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ledger = () => store.challenges;
  const reopen = () => { store.close(); store = open(); };
  const setTime = value => { time = value; };
  const issue = (jobId, scope, profile) => ledger().issue(request(jobId), scope, {
    assertStillLive() {},
    evaluationInputs: canonicalize({ ...request(jobId), challengeScopeHash: scope, seller: SELLER.claim,
      listingPin: PIN, profile, buyerRequirement: { required: [] } }),
  });
  const answer = (jobId, scope, nonce) => ledger().attempt({ ...request(jobId), nonce, path: 'context',
    challengeScopeHash: scope, presentationHash: sha256Hex(canonicalize(bundle(nonce))) });
  return { reopen, setTime, ledger, issue, answer };
}

test('a phase 0 transport store keeps absent and saved ordinary profiles distinct across restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'transport.sqlite');
  // p0-g3a (bbbddd8e0) issued both first scopes at T0 and kept PUBLIC_PROFILE only for JOB2.
  writeFileSync(path, gunzipSync(readFileSync(new URL('./helpers/phase0-transport.sqlite.gz', import.meta.url))), { mode: 0o600 });
  const old = new Database(path, { readonly: true });
  let rows;
  try {
    assert.equal(old.pragma('table_info(kit_challenges)').some(column => column.name === 'evaluationInputs'), false);
    rows = old.prepare('SELECT jobId, nonce AS sessionNonce, expiresAt FROM kit_challenges ORDER BY jobId').all();
    assert.deepEqual(rows.map(row => row.jobId), [JOB, JOB2]);
  } finally { old.close(); }

  const overlaps = new Map();
  for (let turn = 0; turn < 2; turn++) {
    const store = createSellerTransportStore({ path, now: () => T0 });
    try {
      assert.equal(store.purchaseProfile(JOB), null);
      for (const { jobId, ...challenge } of rows) {
        const profile = store.challenges.purchaseProfile(jobId);
        assert.deepEqual(profile, jobId === JOB ? undefined : PUBLIC_PROFILE);
        assert.equal(twoSidedProfile(profile), false);
        assert.deepEqual(store.challenges.issue(request(jobId), first), challenge);
        const other = store.challenges.issue(request(jobId), second);
        assert.notEqual(other.sessionNonce, challenge.sessionNonce);
        if (turn === 0) overlaps.set(jobId, other);
        else assert.deepEqual(other, overlaps.get(jobId));
      }
      assert.equal(store.challenges.purchaseProfile(next), undefined);
      assert.equal(store.challenges.issue(request(next), first).expiresAt, T0 + 600_000);
    } finally { store.close(); }
  }
});

test('before admission only the issued order selects replacement checks, across restart and clock rollback', t => {
  const { reopen, setTime, ledger, issue, answer } = issued(t);
  const old = issue(JOB, first, FIXTURE_PROFILE);
  const ordinary = issue(JOB2, first, PUBLIC_PROFILE);
  assert.equal(ledger().purchaseProfile(JOB), undefined);
  reopen();
  for (let i = 0; i < 2; i++) {
    assert.throws(() => issue(JOB, second, FIXTURE_PROFILE), { code: 'context_challenge_mismatch' });
    assert.deepEqual(issue(JOB, first, FIXTURE_PROFILE), old);
  }
  setTime(old.expiresAt);
  assert.throws(() => issue(JOB, first, FIXTURE_PROFILE), { code: 'context_challenge_expired' });
  const newer = issue(JOB, second, FIXTURE_PROFILE);
  issue(JOB2, second, PUBLIC_PROFILE);
  setTime(T0);
  reopen();
  assert.equal(answer(JOB, first, old.sessionNonce).code, 'context_challenge_expired');
  assert.equal(ledger().jobBinding(JOB), null);
  assert.equal(ledger().retained(newer.sessionNonce).state, 'issued');
  assert.equal(answer(JOB2, first, ordinary.sessionNonce).kind, 'validate');
  assert.equal(ledger().purchaseProfile(JOB), undefined);
  const fresh = issue(next, first, PUBLIC_PROFILE);
  assert.equal(answer(next, first, fresh.sessionNonce).kind, 'validate');
});

test('failed validation closes only the two-sided order’s unanswered replaced challenges', t => {
  const { reopen, setTime, ledger, issue, answer } = issued(t);
  const jobs = [[JOB, FIXTURE_PROFILE], [JOB2, PUBLIC_PROFILE]];
  const old = jobs.map(([job, profile]) => issue(job, first, profile));
  setTime(old[0].expiresAt);
  const newer = jobs.map(([job, profile]) => issue(job, second, profile));
  reopen();
  for (const [i, [job]] of jobs.entries()) {
    const nonce = newer[i].sessionNonce;
    const { owner } = answer(job, second, nonce);
    assert.equal(ledger().recordFailed(owner, nonce, 'session_not_admitted'), true);
    assert.equal(ledger().recordFailed(owner, nonce, 'session_not_admitted'), false);
  }
  reopen();
  assert.equal(ledger().retained(old[0].sessionNonce).failure?.code, 'context_job_closed');
  assert.equal(ledger().retained(old[1].sessionNonce).state, 'issued');
  assert.equal(ledger().purchaseProfile(JOB), undefined);
  assert.equal(answer(next, first, issue(next, first, PUBLIC_PROFILE).sessionNonce).kind, 'validate');
});

test('accepting the replacement atomically closes unanswered earlier challenges only for its two-sided job', t => {
  const { reopen, setTime, ledger, issue, answer } = issued(t);
  const old = issue(JOB, first, FIXTURE_PROFILE), ordinary = issue(JOB2, first, PUBLIC_PROFILE);
  const admittedAt = old.expiresAt;
  setTime(admittedAt);
  for (const [jobId, profile] of [[JOB, FIXTURE_PROFILE], [JOB2, PUBLIC_PROFILE]]) {
    const { sessionNonce: nonce, expiresAt } = issue(jobId, second, profile);
    const { owner } = answer(jobId, second, nonce);
    const presentation = bundle(nonce), buyerBundleHash = identityBundleHash(presentation);
    const admission = { disposition: 'admitted', ...request(jobId), buyerBundleHash, listingPin: PIN,
      participants: [{ role: 'buyer', claim: BUYER.claim, ...SELLER_PROFILE }, { role: 'seller', claim: SELLER.claim, ...SELLER_PROFILE }] };
    assert.equal(ledger().accept(owner, nonce, { buyerBundleText: canonicalize(presentation), buyerBundleHash, admission, admittedAt,
      firstAdmission: { challengeExpiresAt: expiresAt, generatedAt: admittedAt, checkedAt: admittedAt } }), true);
    reopen();
    assert.equal(answer(jobId, second, nonce).kind, 'continuation');
  }
  assert.equal(ledger().retained(old.sessionNonce).failure?.code, 'context_job_closed');
  assert.equal(ledger().retained(ordinary.sessionNonce).state, 'issued');
  assert.equal(answer(next, first, issue(next, first, PUBLIC_PROFILE).sessionNonce).kind, 'validate');
});
