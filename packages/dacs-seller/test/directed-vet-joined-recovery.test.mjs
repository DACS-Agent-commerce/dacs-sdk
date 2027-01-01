import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contentHash, createOwnRecord, expectedEvaluations, sha256Hex } from '@kynesyslabs/dacs';
import { createSellerDirectedVet } from '../src/dacs/seller-directed-vet.mjs';
import { openPartyVetStore } from '../src/devnet-demo/party-vet-store.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';
import { job, openWorld, seller } from './helpers/unpaid-reservation-world.mjs';
import { buyer, NOW } from './helpers/protocol-fixture.mjs';
import * as guard from '../src/kit-operation-guard.mjs';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'joined-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a stopped seller check waits for payment evidence, releases once, then admits the same buyer', async t => {
  const dir = directory(t), id = job();
  const open = options => openWorld(dir, { single: true, ...options });
  const first = await open({ orderReaders: { holdsPayment: () => true } });
  try {
    await first.start(id);
    first.directedVet.keep(id);
    await first.admission.sweep({ startup: true });
    assert.equal(first.allocation(id).state, 'live');
    assert.equal(first.admission.fitsNewPurchase(), false);
  } finally { first.close(); }

  for (const repeat of [false, true]) {
    const current = await open();
    try {
      assert.deepEqual(await (await current.recover()).finished, []);
      assert.equal(current.row(id).state, 'aborted');
      assert.equal(current.releases(id), 1);
      assert.equal(current.allocation(id).state, 'released');
      assert.equal(current.admission.fitsNewPurchase(), true);
      if (repeat) {
        const next = await current.start(job(2));
        assert.equal(current.row(next).buyer, current.row(id).buyer);
        assert.equal(current.allocation(next).state, 'live');
        assert.equal(current.releases(id), 1);
      }
    } finally { current.close(); }
  }
});

test('the seller guard precedes the list and a lost write answer is only read back on restart', async t => {
  const dir = directory(t), path = join(dir, 'records.sqlite'), jobId = job();
  const session = { job: jobId, parties: { seller, buyer: buyer.claim }, profile: '1'.repeat(64), chain: '2'.repeat(64) };
  const empty = { requirementVersion: '1', required: [] };
  const requirements = { sellerAboutBuyer: empty, buyerAboutSeller: empty };
  const evaluation = expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer;
  const ref = buyer.claim;
  const bundle = { bundleVersion: '1', presentedBy: ref, presentedAt: NOW, sessionNonce: sha256Hex('nonce'),
    claims: [{ ref }], presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'A'.repeat(86) }] } };
  const input = { session, requirements, registry: await inCodeSessionRegistry(jobId),
    presented: { for: evaluation, challenge: sha256Hex('challenge'), bundle } };
  const marks = new Map(), calls = [];
  let sent, landed = false;
  const open = mode => {
    const store = openPartyVetStore({ path, mode });
    const vet = createSellerDirectedVet({ createOwnRecord, store, now: () => NOW,
      admission: { vetOperation: id => marks.get(id) ?? null, keepVetOperation(id, value) {
        assert.equal(marks.has(id), false);
        marks.set(id, value);
      } },
      purchaseOpen(id) { assert.equal(id, jobId); },
      buyerListed() { calls.push('list'); },
      signatures: { resolvePublicKey: () => seller,
        verify: ({ signature, publicKey }) => publicKey === signature.signer && signature.value === 'A'.repeat(86) },
      async sign({ lastCheck }) { lastCheck(); calls.push('sign'); return new Uint8Array(64); },
      async write({ logicalAddress, record, lastCheck }) {
        lastCheck();
        calls.push('send');
        sent = { record, logicalAddress };
        return null;
      },
      async recover({ logicalAddress, record }) {
        assert.deepEqual({ logicalAddress, record }, sent);
        calls.push('read');
        if (!landed) return null;
        return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress,
          nativeAddress: 'stor-' + '0'.repeat(40), writer: seller, contentHash: contentHash(record),
          transactionRef: { kind: 'transaction-hash', value: sha256Hex('written') },
          state: 'finalized', observationDisposition: 'established', observedAt: NOW,
          blockRef: { id: 'TEST-block' }, evidence: { kind: 'local-only', value: contentHash(record) } };
      },
    });
    return { vet, finish: () => vet.finish(seller, jobId), close: () => store.close() };
  };
  const first = open('create');
  const off = { code: 'kit_operation_guard_off', entry: 'sellerDirectedVet' };
  try {
    guard.setKitOperationGuardForTest('off');
    await assert.rejects(first.vet.decide(input), off);
    assert.deepEqual(calls, []);
    guard.setKitOperationGuardForTest('testnet-tp1');
    const { row } = await first.vet.decide(input);
    guard.setKitOperationGuardForTest('off');
    await assert.rejects(first.finish(), off);
    assert.deepEqual(calls, ['list']);
    assert.deepEqual(await first.vet.saved(seller, jobId), row);
    guard.setKitOperationGuardForTest('testnet-tp1');
    assert.equal((await first.finish()).receipt, null);
  } finally {
    first.close();
    guard.setKitOperationGuardForTest('testnet-tp1');
  }
  for (const available of [false, true, true]) {
    landed = available;
    const restarted = open('open');
    try {
      const row = await restarted.finish();
      assert.equal(row.receipt !== null, available);
      if (available) assert.equal(row.receipt.contentHash, contentHash(sent.record));
    } finally { restarted.close(); }
  }
  assert.deepEqual(calls.filter(call => call !== 'list'), ['sign', 'send', 'read', 'read']);
});
