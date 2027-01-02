import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { createSellerChallengeLedger } from '../src/dacs/seller-challenge-ledger.mjs';
import { createStopCheck } from '../src/kill-switch.mjs';

for (const negotiated of [false, true]) {
  const outcome = negotiated ? 'consumes a negotiated challenge' : 'leaves a fixed-price challenge usable once';
  test(`KILL between the early check and the ledger attempt ${outcome} across restart`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'TEST-kill-challenge-'));
    const kill = join(dir, 'KILL');
    const stopped = createStopCheck(dir);
    const now = Date.UTC(2026, 9, 27, 12);
    const buyer = `did:demos:agent:${sha256Hex('TEST buyer')}`;
    const jobId = generateCanonicalJobId({ timestamp: now, entropy: new Uint8Array(10) });
    const challengeScopeHash = sha256Hex('TEST scope');
    let db;
    t.after(() => {
      if (db?.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    function open(generation) {
      db = new Database(join(dir, 'ledger.sqlite'));
      return createSellerChallengeLedger({
        db, generation, transaction: (run) => db.transaction(run).immediate(),
        now: () => now, stopped, ready: () => true, isNegotiated: () => negotiated,
        sessionState: () => null, admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }),
      });
    }
    const ledger = open('first');
    const issue = (store) => store.issue({ jobId, buyer }, challengeScopeHash, { assertStillLive() {} });
    const { sessionNonce: nonce } = issue(ledger);
    const input = { nonce, jobId, buyer, challengeScopeHash, presentationHash: sha256Hex(nonce), path: 'context' };
    const issued = ledger.retained(nonce);
    assert.deepEqual([issued.state, issued.presentationHash, issued.failure], ['issued', null, null]);
    assert.equal(stopped(), false);
    writeFileSync(kill, '');
    assert.deepEqual(ledger.attempt(input), { kind: 'refused', code: 'seller_stopped', status: 503 });
    const expected = negotiated ? {
      ...issued, state: 'failed', presentationHash: input.presentationHash, attemptedAt: now,
      failure: { code: 'seller_stopped', status: 503, at: now },
    } : issued;
    assert.deepEqual(ledger.retained(nonce), expected);
    db.close();
    rmSync(kill);
    const reopened = open('second');
    assert.deepEqual(reopened.retained(nonce), expected);
    if (negotiated) {
      assert.deepEqual(reopened.attempt(input), { kind: 'refused', code: 'context_challenge_failed', status: 409, cause: 'seller_stopped' });
      assert.throws(() => issue(reopened), { code: 'context_job_closed', status: 409 });
      assert.deepEqual(reopened.retained(nonce), expected);
    } else {
      assert.equal(reopened.attempt(input).kind, 'validate', 'the unused challenge can still be attempted');
      assert.deepEqual(reopened.attempt(input), { kind: 'refused', code: 'context_attempt_pending', status: 503 });
    }
  });
}
