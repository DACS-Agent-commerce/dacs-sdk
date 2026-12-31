import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createDeliverableWalletJournal } from '../src/dacs/deliverable-wallet-journal.mjs';
import { withDirectPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { deliverableInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';

test('a failed last payment read keeps the exact delivery until a successful read, without affecting the next purchase', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const node = walletChain(), sends = [];
  let signatures = 0, reads = 0;
  const open = () => createDeliverableWalletJournal({
    path: join(dir, 'journal.sqlite'), readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: node.accountNonce(), blockHeight: node.accountNonce() }),
    readTransactionState: async ({ txHash }) => node.readState(txHash),
    signCreate: async (...args) => { signatures++; return node.signCreate(...args); },
    broadcast: async ({ txHash }) => { sends.push(txHash); node.land(txHash); },
  });
  let journal = open();
  t.after(() => journal.close());
  const ask = (op, input, check) => withDirectPaymentCreate({ jobId: input.jobId }, () =>
    journal[op]({ ...input, paymentCreateAdmission: 'direct', expectedJournalId: journal.journalId }, () => true, check));
  const first = deliverableInput(node.claim);
  const lost = async () => { await Promise.resolve(); reads++; throw new Error('transfer changed'); };
  await assert.rejects(ask('submitAuthorized', first, lost), { name: 'Error', message: 'transfer changed' });
  const kept = await journal.readSignedProjection(first);
  journal.close();
  journal = open();
  for (let n = 0; n < 2; n++) await assert.rejects(ask('resume', first, lost), { name: 'Error', message: 'transfer changed' });
  assert.deepEqual(sends, []);
  assert.equal(reads, 3);
  assert.equal((await ask('resume', first, async () => { reads++; })).txHash, kept.hash);
  assert.deepEqual(sends, [kept.hash]);
  assert.equal(signatures, 1);
  const jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const report = { ...first.report, jobId }, receiptContentHash = sha256Hex(canonicalize(report));
  const next = { ...first, jobId, report, logicalAddress: 'dacs4:deliverable:' + jobId, receiptContentHash,
    deliveryBinding: { ...first.deliveryBinding, jobId, payloadHash: receiptContentHash } };
  assert.equal((await ask('submitAuthorized', next)).status, 'accepted');
  assert.equal(reads, 4);
  assert.equal(signatures, 2);
  assert.equal(sends.length, 2);
});
