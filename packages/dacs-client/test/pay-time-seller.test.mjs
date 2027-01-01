import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./helpers/seller-time-worker.mjs', import.meta.url));

function run(t, scenario, steps) {
  const dir = mkdtempSync(join(tmpdir(), 'seller-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const step of steps) {
    const child = spawnSync(process.execPath, [worker, join(dir, 'store.sqlite'), scenario, step], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', step + '\n' + child.stderr);
  }
}

test('a withheld payment resumes with one state request after a one-hour clock jump', t => {
  run(t, 'paid', ['run', 'inspect']);
});

test('a withheld payment resumes after restart at each saved state request step', t => {
  run(t, 'paid', ['seed', 'record', 'handoff', 'attempt', 'run', 'inspect']);
});

test('a paid purchase with a future event resumes one state request across restarts', t => {
  run(t, 'future', ['seed', 'future', 'record', 'handoff', 'attempt', 'run', 'inspect']);
});

test('a ten-minute clock setback leaves ninety seconds for the seller commitment', t => {
  run(t, 'agreement', ['run']);
});

test('the commitment margin holds across restarts before and after the clock setback', t => {
  run(t, 'agreement', ['seed', 'restart', 'inspect']);
});

test('the Agreement exchange needs nine minutes after reopening with the clock set back', t => {
  run(t, 'margin', ['seed', 'restart', 'inspect']);
});

test('the CREATE claim checks the saved approval window on each restart', t => {
  run(t, 'agreement', ['seed', 'future', 'claim', 'claim']);
});

test('a two-sided CREATE stays unclaimed and open after a saved expiry and two clock setbacks', async t => {
  const { contentHash } = await import('@kynesyslabs/dacs');
  const { openDatabase, transaction } = await import('./helpers/purchase-integrity-database.mjs');
  const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
  const { createAgreementCreateClaim } = await import('../src/dacs/agreement-create-claim.mjs');
  const { purchaseTimes } = await import('../src/dacs/protocol-purchases.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'claim-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.sqlite'), accountId = 'TEST-clock', start = Date.now(), end = start + 900_000;
  let time = start;
  const store = db => createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => time });
  const first = openDatabase(file, { twoSided: true }), initial = store(first);
  first.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run(accountId, 'TEST', accountId, new Date(start).toISOString());
  const terms = { protocol: { partyCheck: 'two-sided' } };
  const { operation } = initial.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending',
    idempotencyKey: 'TEST-claim', request: {}, terms, termsHash: contentHash(terms), expiresAt: new Date(end).toISOString(),
    state: { protocol: { stage: 'agreement-signing' } } });
  time = end;
  initial.record(operation.id, 'protocol_check_not_saved');
  const history = initial.history(operation.id);
  first.close();
  for (time = start; time >= start - 60_000; time -= 60_000) {
    const db = openDatabase(file, { twoSided: true }), ops = store(db);
    try {
      const claims = createAgreementCreateClaim({ db, ops, transaction, isStopped: () => false, sameProgress: () => true,
        now: row => row ? transaction(db, () => purchaseTimes(db, ops, row, time)[0]) : time });
      assert.throws(() => claims.claim(operation, {}), { code: 'create-not-claimed', message: /the approval window has passed/ });
      assert.deepEqual(ops.get(accountId, operation.id), operation);
      assert.deepEqual(ops.history(operation.id), history);
    } finally { db.close(); }
  }
});
