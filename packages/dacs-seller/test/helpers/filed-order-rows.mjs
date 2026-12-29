// Take an independent read through the durable decoder, including rows outside the active budget.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readDurableWalletJournalUsage } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { SELLER_ISSUANCE_JOURNALS } from '../../src/devnet-demo/operator-approval.mjs';

export function orderRows(directory, jobs) {
  const read = name => readDurableWalletJournalUsage({ path: join(directory, name), describe: (_, value) => value }).rows;
  const [transport, publications] = SELLER_ISSUANCE_JOURNALS.slice(0, 2).map(read);
  const artifacts = publications.filter(({ facts }) => jobs.includes(facts.input?.artifact?.jobId));
  const keys = new Set(artifacts.map(row => row.key));
  const transfers = new Set(artifacts.map(row => 'devnet/native-transfer/' + row.facts.hash));
  return [...artifacts, ...transport.filter(row => row.history ? keys.has(row.facts.operationId) : transfers.has(row.key))];
}

export function withoutBytes(saved) {
  const row = { ...saved };
  delete row.bytes;
  return row;
}

export function checkFiledRows(directory, jobs, before, proofs = []) {
  const after = orderRows(directory, jobs);
  const expected = before.map(({ key, facts, history }) => {
    const index = jobs.indexOf(facts.input?.artifact?.jobId);
    if (facts.input?.artifactKind === 'FinalityCommitmentRecord' && proofs.length) facts = { ...facts, unpaidClose: proofs[index] };
    return { key, facts, history, archived: true };
  });
  assert.deepEqual(after.map(withoutBytes), expected);
}
