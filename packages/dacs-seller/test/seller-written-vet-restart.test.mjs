import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOwnRecord, signedRecord } from '@kynesyslabs/dacs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { createSellerDirectedVet } from '../src/dacs/seller-directed-vet.mjs';
import { resumableTwoSided } from '../src/devnet-demo/agreement-context.mjs';
import { openJoin, now } from './helpers/seller-directed-join.mjs';
import { buyer, fixtureRecord, JOB as jobId, seller } from './helpers/protocol-fixture.mjs';

// Exercise the record owner's write/recover boundary. The fixture receipt
// stands for the storage port result here. Only the whole purchase proves it.
function owner(w, effects) {
  return createSellerDirectedVet({
    createOwnRecord, admission: w.admission, store: w.vetStore, now,
    purchaseOpen: id => assert.equal(w.admission.admissionRecord(id).state, 'running'),
    buyerListed: id => { w.host.buyerAdmission.expected(id, buyer.claim); },
    signatures: { resolvePublicKey: () => seller.claim, verify: verifyComponent },
    sign: assert.fail, write: assert.fail, recover: assert.fail, ...effects,
  });
}

test('reopen after the seller Vet landed but its receipt was lost, then reopen with the receipt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'written-vet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop = new Error('signature retained');
  // The store observer also sees unchanged rows returned by a read. Stop
  // once at the signature commit, then let the record owner read it back.
  const observer = { saved(row) {
    if (row?.signature) {
      delete observer.saved;
      throw stop;
    }
  } };
  const first = await openJoin(dir, 'create', observer);
  let published, pending;
  try {
    await first.decide();
    await assert.rejects(first.finish(), error => error === stop);
    const vet = owner(first, { write({ logicalAddress, record, lastCheck }) {
      lastCheck();
      assert.equal(published, undefined);
      published = fixtureRecord(logicalAddress, record);
      return null;
    } });
    pending = await vet.finish(seller.claim, jobId);
    assert.deepEqual(signedRecord(pending), published.artifact);
    assert.equal(pending.writing, true);
    assert.equal(pending.receipt, null);
  } finally { first.close(); }

  const refuse = { sign: assert.fail, publish: assert.fail, read: assert.fail };
  const second = await openJoin(dir, 'open', refuse);
  let retained;
  try {
    let reads = 0;
    const vet = owner(second, { recover({ logicalAddress, record }) {
      assert.equal(logicalAddress, published.receipt.logicalAddress);
      assert.deepEqual(record, published.artifact);
      return ++reads === 1 ? null : published.receipt;
    } });
    assert.deepEqual(await vet.finish(seller.claim, jobId), pending);
    assert.equal(second.admission.admissionRecord(jobId).state, 'running');
    retained = await vet.finish(seller.claim, jobId);
    assert.deepEqual(retained, { ...pending, receipt: published.receipt });
    assert.deepEqual(await vet.finish(seller.claim, jobId), retained);
    assert.equal(reads, 2);
  } finally { second.close(); }

  const third = await openJoin(dir, 'open', refuse);
  try {
    assert.equal(await third.host.admission.vetRowState(jobId), 'pass');
    assert.deepEqual(await third.finish(), retained);
    const resume = id => resumableTwoSided({ directedVet: third.route.directedVet, seller: seller.claim,
      jobId: id, open: () => third.admission.admissionRecord(id).state === 'running' });
    assert.deepEqual(await resume(jobId), { again: true });
    const next = jobId.slice(0, -1) + 'B';
    await third.prepare(next);
    assert.equal(await resume(next), null);
    assert.deepEqual(await third.finish(), retained);
  } finally { third.close(); }
});
