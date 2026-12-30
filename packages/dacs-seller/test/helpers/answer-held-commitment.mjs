// Record one answer on the same ledger as the seller reviewing the commitment.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { SELLER_APPROVAL_LEDGER_FILE } from '../../src/cli/config.mjs';
import { createExactOperatorApproval } from '../../src/devnet-demo/operator-approval.mjs';
import { requestFor, T0 } from './d5-policy-fixtures.mjs';

const [directory, attemptId, decision] = process.argv.slice(2);
const accepted = decision === 'approve';
const manual = createExactOperatorApproval({
  maxTotalOs: '10000000000', evidencePath: join(directory, SELLER_APPROVAL_LEDGER_FILE), now: () => T0,
  sellerApproval: { mode: 'manual' }, authorize: async () => accepted,
});
try {
  assert.equal(await manual(requestFor({ artifactKind: 'FinalityCommitmentRecord' }), undefined, { attemptId }), accepted);
} finally {
  await manual.stop();
}
