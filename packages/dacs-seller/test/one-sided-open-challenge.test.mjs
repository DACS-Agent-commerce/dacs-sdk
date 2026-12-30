// With the Phase 1 switch on, a one-sided order keeps its open challenge through a refusal that passes by itself. In a two-sided order
// a buyer's refused replies count against its own order, not against everybody on the same connection.
import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { canonicalize, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { createSellerChallengeLedger } from '../src/dacs/seller-challenge-ledger.mjs';
import { openReplies } from './helpers/seller-replies-store.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const NOW = Date.UTC(2026, 9, 27, 12), SCOPE = sha256Hex('TEST scope');
const BUYER = 'did:demos:agent:' + '1'.repeat(64), OTHER = 'did:demos:agent:' + '2'.repeat(64);

function world(t, profile) {
  const db = new Database(':memory:'), jobId = generateCanonicalJobId(), control = { ready: true, stopped: false, now: NOW };
  t.after(() => db.close());
  const ledger = createSellerChallengeLedger({ db, transaction: (run) => db.transaction(run).immediate(), now: () => control.now, generation: 'TEST',
    sessionState: () => null, admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }), ready: () => control.ready, stopped: () => control.stopped });
  const evaluationInputs = canonicalize({ jobId, buyer: BUYER, challengeScopeHash: SCOPE, profile });
  const issue = () => ledger.issue({ jobId, buyer: BUYER }, SCOPE, { assertStillLive() {}, evaluationInputs });
  const nonce = issue().sessionNonce;
  const attempt = (change) => ledger.attempt({ nonce, jobId, buyer: BUYER, challengeScopeHash: SCOPE, presentationHash: sha256Hex(nonce), path: 'context', ...change });
  return { control, issue, nonce, attempt, state: () => ledger.retained(nonce).state };
}

const PASSING = {
  'not ready': [{ ready: false }, {}, 'seller_not_ready', 503],
  stopped: [{ stopped: true }, {}, 'seller_stopped', 503],
  'without a usable clock': [{ now: -1 }, {}, 'peer_clock_invalid', 503],
  'on the wrong path': [{}, { path: 'proposal' }, 'context_challenge_mismatch', 409],
};

for (const [name, [state, change, code, status]] of Object.entries(PASSING)) {
  test(`a one-sided order goes on after an answer ${name}`, (t) => {
    const w = world(t, PUBLIC_PROFILE);
    Object.assign(w.control, state);
    // As in Phase 0, an unusable clock is thrown before the ledger is read (challenge-ledger.test.mjs, T10).
    if (code === 'peer_clock_invalid') assert.throws(() => w.attempt(change), { code, status });
    else assert.deepEqual(w.attempt(change), { kind: 'refused', code, status });
    Object.assign(w.control, { ready: true, stopped: false, now: NOW });
    assert.equal(w.issue().sessionNonce, w.nonce);
    assert.equal(w.attempt().kind, 'validate');
  });

  test(`a two-sided order still uses its challenge up after an answer ${name}`, (t) => {
    const w = world(t, FIXTURE_PROFILE);
    Object.assign(w.control, state);
    assert.deepEqual(w.attempt(change), { kind: 'refused', code, status });
    assert.equal(w.state(), 'failed');
  });
}

test('an answer of another buyer still uses a one-sided challenge up', (t) => {
  const w = world(t, PUBLIC_PROFILE);
  assert.equal(w.attempt({ buyer: OTHER }).code, 'context_challenge_mismatch');
  assert.equal(w.state(), 'failed');
});

const refused = { status: 400 }, limited = { status: 503, code: 'refused_message_limit' };

// Only an order with its own saved two-sided profile has places of its own.
const twoSided = (w, ...requests) => {
  for (const { jobId } of requests) w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET profile = excluded.profile')
    .run(jobId, canonicalize(FIXTURE_PROFILE), w.clock.time);
};

test('refused replies of a buyer with a live capability leave the others on its connection alone', async (t) => {
  const w = await openReplies(t), second = await w.makeRequest(2);
  twoSided(w, w.request, second);
  for (let n = 0; n < 20; n++) await assert.rejects(w.send({ ...w.request, extra: true }), refused);
  await assert.rejects(w.send({ ...w.request, extra: true }), limited);
  await assert.rejects(w.send({ ...second, extra: true }), refused);
});

test('replies with a guessed capability still count against the connection', async (t) => {
  const w = await openReplies(t), guessed = { ...w.request, capability: 'x'.repeat(43) };
  twoSided(w, w.request);
  for (let n = 0; n < 20; n++) await assert.rejects(w.send(guessed), { status: 409 });
  await assert.rejects(w.send(guessed), limited);
  await assert.rejects(w.send({ ...w.request, extra: true }), refused);
});
