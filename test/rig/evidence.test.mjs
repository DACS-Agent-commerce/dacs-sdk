import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readEvidence, stampEvidence, withRigProfile } from '@kynesyslabs/dacs/rig';
import { openDurableWalletJournal } from '../../packages/dacs-client/src/wallet/durable-journal.mjs';
import { parsePolicyLedger, SELLER_LEDGER_HEADER_FORMAT, SELLER_ISSUANCE_JOURNALS } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { createRunRecord } from '../../scripts/testnet-buy/steps.mjs';
import { writeResultRecord } from '../../scripts/testnet-buy/result-record.mjs';
import { fakeNode } from './fake-node.mjs';

const quiet = { write() {} };
test('wallet journal refuses cross-network opens and reopens only for its rig', async t => {
  const { dir, options } = await fakeNode(t);
  const path = join(dir, 'wallet.sqlite');
  const open = mode => openDurableWalletJournal({ path, mode });
  await withRigProfile(options.out, async () => {
    const store = open('create');
    try { await store.put('receipt', { received: true }); } finally { store.close(); }
  }, quiet);
  assert.throws(() => open('open'), { code: 'journal-integrity' });
  const other = await fakeNode(t);
  withRigProfile(other.options.out, () => assert.throws(() => open('open'), { code: 'journal-integrity' }), quiet);
  await withRigProfile(options.out, async () => {
    const store = open('open');
    try { assert.deepEqual(await store.get('receipt'), { received: true }); } finally { store.close(); }
  }, quiet);
});

test('result bytes stay unchanged without a selector and rig approvals cannot be counted on TP-1', async t => {
  const { options, hash } = await fakeNode(t);
  const stamp = { kind: 'rig', hash };
  const record = { ...createRunRecord(new Date(0).toISOString()), endedAt: new Date(1).toISOString(), stop: { reason: 'none' } };
  const output = async () => {
    let line;
    await writeResultRecord({ writeFile: value => { line = value; }, sync() {} }, record);
    return line;
  };
  const original = await output();
  const header = { format: SELLER_LEDGER_HEADER_FORMAT, journals: Object.fromEntries(SELLER_ISSUANCE_JOURNALS.map(name => [name, 'd'.repeat(32)])), recordedAt: 1 };
  const plain = JSON.stringify(header);
  assert.doesNotThrow(() => parsePolicyLedger(plain));
  const evidence = await withRigProfile(options.out, async () => {
    const result = JSON.parse(await output());
    assert.deepEqual(result.networkProfile, stamp);
    assert.deepEqual(readEvidence(result), JSON.parse(original));
    const stamped = JSON.stringify(stampEvidence(header));
    assert.doesNotThrow(() => parsePolicyLedger(stamped));
    assert.throws(() => parsePolicyLedger(plain));
    return { stamped, result };
  }, quiet);
  assert.throws(() => readEvidence(evidence.result));
  assert.throws(() => parsePolicyLedger(evidence.stamped));
  assert.equal(await output(), original);
  assert.equal(JSON.stringify(stampEvidence(header)), plain);
});
