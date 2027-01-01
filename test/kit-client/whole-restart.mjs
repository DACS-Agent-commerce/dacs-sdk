import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { driveCompletedPublicPurchase } from '../../packages/dacs-client/src/drive-completed-public-purchase.mjs';

// composeBuyer reads the fixture file at offset zero, then closes the descriptor.
// Reserve just this inherited fd across opens. Each new wallet reads it afresh.
export function keepFixtureFd(t) {
  const close = fs.closeSync;
  const hook = t.mock.method(fs, 'closeSync', fd => { if (fd !== 3) close(fd); });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); close(3); });
}

// Prepare the same first order the public purchase command will look up on restart.
export function firstOrderKey({ accountId, walletAddress, listingId, version, seller }) {
  return sha256Hex(canonicalize(['dacs-completed-public-purchase/v1', accountId, walletAddress, listingId, version, seller]));
}

export function readPayment(db, id) {
  const row = db.prepare(`SELECT o.status, o.state, w.reported_tx_hash AS hash, w.verified_at AS verified,
      w.observation, (SELECT count(*) FROM operation_events WHERE operation_id = o.id
        AND type = 'protocol_native_transfer_observed') AS advances
    FROM operations o JOIN write_coordinates w ON w.operation_id = o.id WHERE o.id = ?`).get(id);
  const observation = JSON.parse(row.observation);
  assert.equal(row.status, 'settled_verified');
  assert.ok(row.verified);
  assert.equal(observation.txHash, row.hash);
  assert.equal(observation.observation.status, 'included');
  return { hash: row.hash, blockNumber: observation.observation.blockNumber, verified: row.verified,
    advances: row.advances, protocol: JSON.parse(row.state).protocol };
}

// Abort only the protocol transaction. Never forge settlement, roll the order
// backwards or infer a payment from a wallet reply. The earlier commit must stand.
export async function interruptTransfer(db, service, auth, txHash) {
  db.exec(`CREATE TRIGGER interrupt_observed BEFORE INSERT ON operation_events
    WHEN NEW.type = 'protocol_native_transfer_observed'
    BEGIN SELECT RAISE(ABORT, 'fixture lost protocol write'); END`);
  try {
    await assert.rejects(service.reportWalletResult({ ...auth, txHash }), /fixture lost protocol write/);
  } finally { db.exec('DROP TRIGGER interrupt_observed'); }
  const saved = readPayment(db, auth.operationId);
  assert.equal(saved.hash, txHash);
  assert.equal(saved.advances, 0);
  assert.equal(saved.protocol.stage, 'seller-committed');
  assert.equal(saved.protocol.transfer, undefined);
  assert.equal(saved.protocol.paymentEvidence, undefined);
  assert.equal(saved.protocol.delivery, undefined);
  return saved;
}

export function checkTransfer(db, id, saved) {
  const current = readPayment(db, id);
  assert.equal(current.verified, saved.verified);
  assert.equal(current.hash, saved.hash);
  assert.equal(current.advances, 1);
  assert.equal(current.protocol.transfer.txHash, saved.hash);
  assert.equal(current.protocol.transfer.blockNumber, saved.blockNumber);
  return current.protocol;
}

export async function recoverPayment({ world, buyer, restart, auth, jobId, txHash, writtenOnce }) {
  const path = join(world.options.stateDir, 'purchases.sqlite');
  const db = new DatabaseSync(path);
  let saved;
  try { saved = await interruptTransfer(db, buyer.purchaseService, auth, txHash); }
  finally { db.close(); }
  for (const kind of ['SettlementEvidence', 'Deliverable']) {
    assert.ok(!world.node.broadcasts.some(tx => tx.content.data?.[1]?.metadata?.artifactKind === kind));
  }
  const prompts = world.prompts.length;
  let first;
  for (let attempt = 0; attempt < 2; attempt++) {
    const fresh = await restart();
    // Only the normal public command may take the next step. No explicit
    // verifyDeal, protocolRecheck, report, signature or approval on recovery.
    const { transcript } = await driveCompletedPublicPurchase(fresh);
    assert.equal(transcript.jobId, jobId);
    assert.equal(transcript.paymentTxHash, txHash);
    assert.equal(world.prompts.length, prompts);
    assert.deepEqual(world.nativeSignatures, [txHash]);
    for (const type of ['native', 'SettlementEvidence', 'Deliverable']) writtenOnce(world, type);
    const reopened = new DatabaseSync(path, { readOnly: true });
    try {
      const current = checkTransfer(reopened, auth.operationId, saved);
      assert.equal(current.delivery.payloadHash, transcript.deliverable.payloadHash);
      assert.equal(current.paymentEvidence.txHash, txHash);
      if (first) assert.deepEqual(transcript, first);
      first = transcript;
    } finally { reopened.close(); }
  }
}
