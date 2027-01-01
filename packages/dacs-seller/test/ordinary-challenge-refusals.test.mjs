import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSellerChallengeLedger } from '../src/dacs/seller-challenge-ledger.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('ordinary attempts check the clock first and keep unsupported as a replay cause', t => {
  for (const directed of [false, true]) {
    const db = new Database(':memory:');
    t.after(() => db.close());
    let time = 1793102400000;
    const ledger = createSellerChallengeLedger({ db, transaction: fn => db.transaction(fn)(), now: () => time,
      generation: 'test', ready: () => true, stopped: () => false, sessionState: () => null,
      purchaseProfile: () => directed ? FIXTURE_PROFILE : PUBLIC_PROFILE,
      admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }) });
    const party = { jobId: '01M5YKPJG0248H248H248H248H', buyer: 'did:demos:agent:' + 'a'.repeat(64) };
    const challengeScopeHash = 'b'.repeat(64);
    const { sessionNonce: nonce } = ledger.issue(party, challengeScopeHash, { assertStillLive() {} });
    const attempt = { ...party, path: 'context', challengeScopeHash, nonce, presentationHash: 'c'.repeat(64) };
    const first = ledger.attempt(attempt);
    assert.equal(first.kind, 'validate');
    ledger.recordFailed(first.owner, nonce, 'unsupported');
    const replay = ledger.attempt(attempt);
    assert.equal(replay.code, directed ? 'unsupported' : 'context_challenge_failed');
    assert.equal(replay.cause, directed ? undefined : 'unsupported');
    time = NaN;
    const unknown = () => ledger.attempt({ ...attempt, nonce: 'd'.repeat(64) });
    if (directed) assert.equal(unknown().code, 'context_challenge_mismatch');
    else assert.throws(unknown, { code: 'peer_clock_invalid', status: 503 });
  }
});
