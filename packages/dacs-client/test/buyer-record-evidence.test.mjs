import test from 'node:test';
import assert from 'node:assert/strict';
import { demosSignedTransactionProofHash } from '@kynesyslabs/dacs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { recordPorts } from '../src/host/two-sided-composition.mjs';
import { T0, ok } from './helpers/tp1-node-fixture.mjs';
import { agreementConfiguration, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { buyerWallet, recordStore } from './helpers/buyer-record-stop.mjs';

const nextJob = '01M5YKPJG0248H248H248H248H';
function open(w, buyer, seller, observedAt = T0) {
  return recordPorts({ ...recordStore(), walletAgreement: agreementConfiguration(w), now: () => observedAt,
    operationFor: jobId => ({
      terms: { buyer: { wallet: buyer }, seller: { claim: seller }, protocol: { jobId } },
      state: { protocol: { versionAdmission: { jobId, role: 'seller', party: seller, admittedAt: T0 } } },
    }) });
}

test('buyer proof restores only the signed content and preserves execution on reread, reopen and the next job', async t => {
  const w = await buyerWallet(t);
  const normal = w.node.intercept;
  for (const job of [SECOND_JOB, nextJob]) {
    const { receipt } = await w.buy(job);
    const tx = w.node.applied.get(receipt.transactionRef.value);
    const record = tx.content.data[1].data;
    const reopen = () => open(w, tx.content.from, record.evaluatedParty).proofFor(job, record, receipt);
    const proof = await reopen();
    for (const reader of [proof, proof, await reopen()]) {
      const { status, row } = await reader.readTransaction(tx.hash);
      assert.deepEqual(row.content, tx.content);
      assert.equal(demosSignedTransactionProofHash(row), reader.journal.signedTransactionHash);
      assert.deepEqual(row, { ...nodeTransactionAnswer(tx), content: tx.content });
      assert.deepEqual(status, { state: 'included', blockNumber: row.blockNumber });
      assert.equal(await reader.verifyReceipt(receipt), 'valid');
    }
    for (const change of [
      row => { row.hash = 'f'.repeat(64); },
      row => { row.content.nonce++; },
      row => { row.content.network = 'elsewhere'; },
      row => { row.content.chainIdentity = 'e'.repeat(64); },
      row => { row.attrs.reference_block++; },
      row => { row.content = { ...tx.content }; row.attrs.reference_block = tx.content.reference_block + 1; },
    ]) {
      const damaged = nodeTransactionAnswer(tx);
      change(damaged);
      w.node.intercept = call => call.body?.params[0].message === 'getTxByHash' ? reply(ok(damaged)) : normal(call);
      await assert.rejects(proof.readTransaction(tx.hash));
    }
    const failed = nodeTransactionAnswer(tx, { status: 'failed', blockNumber: 7 });
    w.node.intercept = call => call.body?.params[0].message === 'getTxByHash' ? reply(ok(failed)) : normal(call);
    assert.deepEqual((await proof.readTransaction(tx.hash)).row, { ...failed, content: tx.content });
    assert.notEqual(await proof.verifyReceipt(receipt), 'valid');
    w.node.intercept = normal;
    assert.equal(await (await reopen()).verifyReceipt(receipt), 'valid');
  }
  assert.equal(w.node.broadcasts.length, 2);
});

test('the opposite party reads the signed CREATE, keeps it through verification and isolates jobs', async t => {
  const w = await buyerWallet(t);
  const normal = w.node.intercept;
  let previous;
  for (const job of [SECOND_JOB, nextJob]) {
    const { receipt } = await w.buy(job);
    const tx = w.node.applied.get(receipt.transactionRef.value), record = tx.content.data[1].data;
    // The writer is now the counterparty. The reader has no entry in its own wallet for this write.
    const buyer = '0x' + record.evaluatedParty.slice(-64), seller = record.signature.signer;
    const reopen = () => open(w, buyer, seller, receipt.observedAt);
    const ports = reopen();
    for (const reader of [ports, ports, reopen()]) {
      const found = await reader.records.fetch(job);
      assert.deepEqual([...found.copies], [{ from: 'chain', record }]);
      const candidate = await found.receiptOf(record);
      assert.deepEqual(candidate, { from: 'chain', receipt });
      if (previous) assert.equal(await found.receiptOf(previous), null);
      const proof = await reader.proofFor(job, record, candidate.receipt);
      // The verification must use the candidate from this read even if history becomes unavailable.
      w.node.intercept = call => {
        if (call.body?.params[0].message === 'getTransactionHistory') throw Error('history unavailable');
        return normal(call);
      };
      assert.equal(await proof.verifyReceipt(candidate.receipt), 'valid');
      const unknown = await reader.records.fetch(job);
      assert.throws(() => [...unknown.copies], { code: 'two_sided_peer_unreadable' });
      assert.equal(await unknown.receiptOf(record), null);
      w.node.intercept = normal;
    }
    const damaged = [
      { status: 'failed' }, { hash: '0'.repeat(64) }, { signature: { type: 'ed25519', data: '0'.repeat(128) } },
      { content: { ...tx.content, network: 'unrelated' } }, { content: { ...tx.content, from: buyer } },
    ];
    for (const fields of damaged) {
      w.node.intercept = call => call.body?.params[0].message === 'getTxByHash'
        ? reply(ok(nodeTransactionAnswer(tx, fields))) : normal(call);
      const found = await ports.records.fetch(job);
      assert.throws(() => [...found.copies], { code: 'two_sided_peer_unreadable' });
      assert.equal(await found.receiptOf(record), null);
    }
    w.node.intercept = normal;
    assert.deepEqual([...(await reopen().records.fetch(job)).copies], [{ from: 'chain', record }]);
    previous = record;
  }
  assert.equal(w.node.broadcasts.length, 2);
});
