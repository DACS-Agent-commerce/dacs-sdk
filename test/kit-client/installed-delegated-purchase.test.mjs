// An installed seller started from its packed unit sells to a buyer built from the delegated-only client through to a verified
// Deliverable, when seller.json turns delegated sessions on and the key file is created by the shipped `session-key` command.
// The buyer reaches the seller only through session routes, and neither the seller's output nor the key file leaks the key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { signerReservationKey } from '../../packages/dacs-client/src/wallet/signer-reservation.mjs';
import { SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE, SELLER_SESSION_KEY_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { parsePolicyLedger, SELLER_ISSUANCE_JOURNALS } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { disposeInReverse } from './client-purchase.mjs';
import { openRejectionWorld } from './disposition-world.mjs';

const INSTALLED_TEST_TIMEOUT_MS = 900_000;

test('one installed seller with delegated sessions delivers two successive purchases with deferred result commitments', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const closers = [];
  t.after(() => disposeInReverse(closers));
  const world = await openRejectionWorld({ close: (name, close) => closers.push({ name, close }) });
  const { dataDirectory } = world.install, keyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  // seller.json on disk names the key file; the key file is a private regular file of this user.
  const onDisk = JSON.parse(readFileSync(join(dataDirectory, SELLER_CONFIG_FILE), 'utf8'));
  assert.deepEqual(onDisk.delegatedSessions, { encryptionKeyPath: keyPath });
  const keyStat = statSync(keyPath);
  assert.deepEqual([keyStat.mode & 0o777, keyStat.uid, keyStat.isFile()], [0o600, process.getuid(), true]);
  const key = Buffer.from(JSON.parse(readFileSync(keyPath, 'utf8')).encryptionKey, 'base64url');
  const forms = [key.toString('hex'), key.toString('base64'), key.toString('base64url')];

  const opened = await world.buyer.call({ type: 'open', access: 'installed' });
  assert.equal(opened.buyerAddress, world.buyerIdentity.address);
  const { result, approved } = await world.approving(() => world.buyer.call({ type: 'complete' }));
  assert.equal(result.outcome.checkpoint, 'delivery-ready', 'the purchase resolved a verified Deliverable');
  assert.ok(approved.every((approval) => approval.status === 0), 'every held write was approved');

  // The next agreement and payment advance the node past the first evidence CREATE's result block.
  const second = await world.approving(() => world.buyer.call({ type: 'complete', idempotencyKey: 'TEST-second-purchase' }));
  assert.equal(second.result.outcome.checkpoint, 'delivery-ready', second.result.outcome.message);
  assert.notEqual(second.result.outcome.jobId, result.outcome.jobId);
  const evidence = world.node.snapshot().creates.filter(({ artifactKind }) => artifactKind === 'SettlementEvidence');
  assert.equal(evidence.length, 2);
  const last = evidence[1], secondJob = second.result.outcome.jobId;
  assert.ok(last.logicalAddress.startsWith(`dacs4:payment:${secondJob}:`));
  const journal = openDurableWalletJournal({ path: join(dataDirectory, SELLER_ISSUANCE_JOURNALS[0]), mode: 'open' });
  try {
    const { active, floor } = await journal.get(signerReservationKey(TP1_APPROVED_IDENTITY_RECORD, last.from));
    assert.deepEqual([active, floor], [null, last.nonce + 1], 'executed evidence advances the signer past its nonce');
    const { rows } = parsePolicyLedger(readFileSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), 'utf8'));
    const approvals = rows.filter(row => row.retained && row.signAuthorized && row.artifactKind === 'SettlementEvidence');
    assert.deepEqual(approvals.map(row => [row.jobId, row.request.content.logicalAddress, row.request.content.nonce, row.confirmed, row.outcome]),
      evidence.map((tx, i) => [i === 0 ? result.outcome.jobId : secondJob, tx.logicalAddress, tx.nonce, 'approved', 'spent']));
    // The signer has finished. The evidence journal still identifies both exact signed CREATEs.
    const db = new DatabaseSync(join(dataDirectory, 'seller-payment-evidence.sqlite'), { readOnly: true });
    try {
      const kept = db.prepare('SELECT tx_hash, signed_transaction FROM evidence_creates WHERE logical_address = ? AND superseded_at IS NULL');
      for (const tx of evidence) {
        const saved = kept.get(tx.logicalAddress);
        assert.deepEqual([saved.tx_hash, JSON.parse(saved.signed_transaction).hash], [tx.hash, tx.hash]);
      }
    } finally { db.close(); }
  } finally { journal.close(); }

  // Discovery reads can recur as the buyer refreshes its proof; every other exchange uses a session route, and a begin answered 200.
  const { requests } = await world.buyer.call({ type: 'requests' });
  assert.equal(requests[0].path, DACS_SELLER_DISCOVERY_PATH);
  const sessionPaths = new Set(Object.values(DACS_SELLER_SESSION_PATHS));
  for (const entry of requests) {
    if (entry.path === DACS_SELLER_DISCOVERY_PATH) assert.deepEqual([entry.response.status, entry.request.header, entry.request.body], [200, null, null], 'a successful discovery read');
    else assert.ok(sessionPaths.has(entry.path), `${entry.path} is a session route`);
  }
  assert.equal(requests.find((entry) => entry.path === DACS_SELLER_SESSION_PATHS.begin)?.response.status, 200);

  for (const form of forms) {
    assert.ok(!world.seller.stdout.includes(form), 'the seller stdout carries no encoding of the key');
    assert.ok(!world.seller.stderr.includes(form), 'the seller stderr carries no encoding of the key');
  }
});
