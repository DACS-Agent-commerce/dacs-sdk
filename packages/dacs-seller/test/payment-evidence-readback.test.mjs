import './helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { createReplacements } from '../src/dacs/payment-evidence-replacements.mjs';
import { evidenceInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';

const ended = { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false,
  proof: { block: { number: 42, hash: 'a'.repeat(64) }, build: '1.0.0-rc.33' } };

test('a projection with two signed CREATEs never writes a proof, even with another writer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-read-')), path = join(dir, 'journal.sqlite');
  const node = walletChain(), input = evidenceInput(node.claim);
  const counts = { signatures: 0, sends: 0, reads: 0 };
  const journal = createPaymentEvidenceWalletJournal({ path,
    signCreate: asked => { counts.signatures++; return node.signCreate(asked); },
    broadcast: async () => { counts.sends++; },
    readAccountNonce: async () => { counts.reads++; return 0; },
    readTransactionState: async () => { counts.reads++; return ended; },
  });
  const db = new Database(path);
  t.after(() => { db.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const mark = hash => db.prepare('SELECT value FROM journal_meta WHERE key = ?').get('never-executed:' + hash)?.value;
  const first = await journal.anchorEvidence(input);
  assert.deepEqual(counts, { signatures: 1, sends: 1, reads: 0 });
  const next = await journal.anchorEvidence(input);
  assert.notEqual(first.txHash, next.txHash);
  assert.deepEqual(JSON.parse(mark(first.txHash)).proof, ended.proof);
  db.exec('BEGIN IMMEDIATE');
  try { assert.equal((await journal.readSignedProjection(input)).hash, next.txHash); }
  finally { db.exec('ROLLBACK'); }
  assert.equal(mark(next.txHash), undefined);
  assert.equal((await journal.reconcilePaymentEvidence(input)).status, 'unsigned');
  assert.deepEqual(JSON.parse(mark(next.txHash)).proof, ended.proof);
  assert.deepEqual(counts, { signatures: 2, sends: 2, reads: 7 });
});

test('a live CREATE needs no second signing round after a slow proof of its predecessor', async t => {
  let ms = 0, reads = 0, answer = ended;
  t.mock.method(performance, 'now', () => ms);
  const old = { txHash: 'b'.repeat(64) }, live = { txHash: 'c'.repeat(64) };
  const replacements = createReplacements({ readTimeoutMs: 100,
    readState: async () => { ms += 60; reads++; return answer; } });
  const check = async alive => (await replacements.readBack([old], live, { alive }, false)).unclear;
  assert.equal(await check(true), null);
  assert.equal(await check(false), old.txHash);
  answer = { state: 'pending' };
  assert.equal(await check(true), old.txHash);
  assert.equal(reads, 3);
});

test('retrying an applied payment evidence CREATE reads back the same hash with one signature and one send', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-retry-'));
  const node = walletChain(), input = evidenceInput(node.claim);
  let signatures = 0, sends = 0;
  const journal = createPaymentEvidenceWalletJournal({ path: join(dir, 'journal.sqlite'),
    signCreate: asked => { signatures++; return node.signCreate(asked); },
    broadcast: async ({ txHash }) => { sends++; node.land(txHash); },
    readAccountNonce: async () => node.accountNonce(),
    readTransactionState: async ({ txHash }) => node.readState(txHash),
  });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = await journal.anchorEvidence(input);
  assert.equal(first.status, 'submitted');
  assert.deepEqual(await journal.anchorEvidence(input), { status: 'applied', txHash: first.txHash });
  assert.deepEqual({ signatures, sends }, { signatures: 1, sends: 1 });
});
