import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetirementProof } from '../src/dacs/unpaid-closing.mjs';
import { buyer, claimsKey, digest, intentFor, now, purchase, transfer } from './helpers/unpaid-world.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { purchaseDatabase } from './helpers/purchase-tx-fixtures.mjs';

const block = { number: 80, hash: 'a'.repeat(64) };
const closing = { block, build: '1.0.0-rc.33' };
const observed = transfer('observed', 'native', buyer, 'Agreement', { nonce: 7 });
const failure = { blockNumber: block.number, blockHash: block.hash, nonceFence: 6, usedByFailure: false };
const fence = { blockNumber: 80, nonceFence: 6 };
const superseded = { blockNumber: 81, supersededByHash: 'e'.repeat(64) };

// A cancelled two-sided order beside an ordinary order of the same wallet whose payment is settled.
function orders(t) {
  const { db, store } = purchaseDatabase(t, undefined, { schema: TWO_SIDED_PURCHASE_SCHEMA });
  const ops = createPurchaseOperations({ db, store, now, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 60000 });
  db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account','issuer','subject','today')");
  const current = purchase({ db, ops }, 'cancelled');
  db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'two-sided') WHERE id = ?").run(current.id);
  const prior = purchase({ db, ops }, 'approved');
  const { nonce, hash, networkBinding: { network, chainIdentity }, signedTransaction: { content } } = observed;
  db.prepare("UPDATE operations SET status = 'settled_verified', terms = json_set(terms, '$.domain.chainIdentity', ?) WHERE id = ?")
    .run(chainIdentity, prior.id);
  db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target,
    amount_os, payload, payload_hash, reported_tx_hash, verified_at, saved_at)
    VALUES (?, 'payment', ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'today', 'today')`)
    .run(prior.id, network, buyer, nonce - 1, nonce, content.to, String(content.amount), digest({}), hash);
  const entries = [];
  const journal = { entriesSync: () => entries };
  return { db, journal, claimsKey, now, order: ops.get('account', current.id), set(row) { entries[0] = [intentFor(row), row]; } };
}

test('retiring a two-sided plan can use a verified ordinary observation with a matching closing proof', t => {
  const w = orders(t), retire = createRetirementProof(w);
  const retained = { ...observed, closing, failure: fence };
  w.set(retained);
  assert.equal(retire(w.order), true);
  for (const change of [{ failure: { ...fence, nonceFence: 5 } }, { receipt: { ...observed.receipt, hash: '0'.repeat(64) } }]) {
    w.set({ ...retained, ...change });
    assert.equal(retire(w.order), false);
  }
  const issued = { ...observed, stage: 'broadcast-accepted' };
  delete issued.receipt;
  w.set(issued);
  assert.equal(retire(w.order), false);
  w.set(retained);
  w.db.exec(`INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at)
    SELECT 'open',account_id,kind,'open',request_hash,'payment_uncertain',terms,terms_hash,'open',expires_at,created_at,updated_at
    FROM operations WHERE status = 'settled_verified';
    INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,payload,payload_hash,saved_at)
    SELECT 'open',kind,network,from_address,nonce_fence,expected_nonce,target,payload,payload_hash,saved_at FROM write_coordinates`);
  assert.equal(retire(w.order), false);
  w.db.exec("UPDATE operations SET status = 'cancelled' WHERE id = 'open'");
  assert.equal(retire(w.order), true);
  w.db.exec('UPDATE write_coordinates SET verified_at = NULL');
  assert.equal(retire(w.order), false);
  w.db.exec("UPDATE write_coordinates SET verified_at = 'today' WHERE operation_id != 'open'");
  w.db.exec("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'two-sided') WHERE status = 'settled_verified'");
  assert.equal(retire(w.order), false);
  w.db.exec("UPDATE operations SET terms = json_remove(terms, '$.protocol.partyCheck')");
  assert.equal(retire(w.order), false);
});

test('a saved failure that contradicts the closing keeps the plan of a cancelled two-sided order', t => {
  const w = orders(t), retire = createRetirementProof(w);
  for (const [mark, proof, expected] of [
    [closing, fence, true], [closing, failure, true], [closing, { ...fence, blockNumber: 81 }, false],
    [closing, { ...failure, blockHash: 'b'.repeat(64) }, false], [{ block: null }, fence, false],
    [closing, superseded, false], [{ ...closing, failure }, fence, false],
    [{ ...closing, failure }, superseded, true], [{ ...closing, failure }, { ...superseded, supersededByHash: observed.hash }, false],
  ]) {
    w.set({ ...observed, closing: mark, failure: proof });
    assert.equal(retire(w.order), expected, JSON.stringify({ mark, proof }));
  }
});
