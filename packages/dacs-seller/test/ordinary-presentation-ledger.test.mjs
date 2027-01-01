import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { createSellerChallengeLedger } from '../src/dacs/seller-challenge-ledger.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('ordinary first attempts keep phase zero effects beside a two-sided challenge across restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-ordinary-attempt-')), path = join(dir, 'ledger.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const buyer = 'did:demos:agent:' + '1'.repeat(64), challengeScopeHash = '2'.repeat(64);
  const at = Date.UTC(2026, 9, 27);
  let db, ledger, stopped = false, ready = true, terminal = false, now = at;
  function open(generation) {
    db?.close();
    db = new DatabaseSync(path);
    ledger = createSellerChallengeLedger({ db, generation, now: () => now, ready: () => ready, stopped: () => stopped,
      sessionState: () => terminal ? 'finalised' : null,
      admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }),
      transaction(action) {
        db.exec('BEGIN IMMEDIATE');
        try { const result = action(); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      } });
  }
  open('first');
  t.after(() => db.close());
  function issue(n, directed = false) {
    const jobId = generateCanonicalJobId({ timestamp: at, entropy: new Uint8Array(10).fill(n) });
    const authorization = { assertStillLive() {} };
    if (directed) authorization.evaluationInputs = canonicalize({ jobId, buyer, challengeScopeHash, profile: FIXTURE_PROFILE });
    const { sessionNonce: nonce } = ledger.issue({ jobId, buyer }, challengeScopeHash, authorization);
    return { jobId, nonce, buyer, challengeScopeHash, presentationHash: '3'.repeat(64), path: 'context' };
  }
  const ordinary = issue(1), directed = issue(2, true), wrong = issue(3), stale = issue(4);
  const results = [];
  function attempt(input, changes) {
    let code;
    try { const result = ledger.attempt({ ...input, ...changes }); code = result.code ?? result.kind; }
    catch (error) { code = 'throws ' + error.code; }
    results.push([code, ledger.retained(input.nonce).state]);
  }
  attempt(ordinary, { path: 'proposal' });
  attempt(directed, { jobId: ordinary.jobId });
  ready = false;
  attempt(ordinary);
  ready = true;
  stopped = true;
  attempt(ordinary);
  stopped = false;
  now = NaN;
  attempt(ordinary);
  now = at;
  attempt(wrong, { jobId: ordinary.jobId });
  const stranger = { buyer: 'did:demos:agent:' + '4'.repeat(64) };
  attempt(stale, stranger);
  open('second');
  attempt(stale, stranger);
  attempt(directed, { path: 'proposal' });
  terminal = true;
  attempt(ordinary);
  terminal = false;
  const next = issue(5);
  attempt(next);
  assert.deepEqual(results, [
    ['context_challenge_mismatch', 'issued'], ['context_challenge_mismatch', 'issued'],
    ['seller_not_ready', 'issued'], ['seller_stopped', 'issued'], ['throws peer_clock_invalid', 'issued'],
    ['context_challenge_mismatch', 'failed'], ['context_challenge_mismatch', 'failed'],
    ['context_challenge_consumed', 'failed'], ['context_challenge_mismatch', 'failed'],
    ['validate', 'attempted'], ['validate', 'attempted'],
  ]);
});
