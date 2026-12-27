// Unshipped test child: an explicit manual approver built with no callback, run on a pseudo-terminal (terminal-approval-child.mjs),
// so it asks on its own terminal through the shipped prompt. Its input is the JSON of DACS_SELLER_TEST_DIRECT_TERMINAL,
// `{ evidencePath, scene, requests }`:
// - 'two-requests': it asks for request A, then for request B (A with another nonce), one after the other;
// - 'listing-stop': it asks for a Listing CREATE while SIGTERM requests a stop, as `listing publish` handles it;
// - 'seller-approvers': the approvers `start` composes, in manual mode over the ledger's directory, ask for each of `requests` in turn.
// It prints `PID <pid>` first, then one `RESULT <json>` line per ask: `{ answer }`, or `{ code, detail }` for a rejection.
import { dirname } from 'node:path';
import { runAheadOperation } from '../../src/devnet-demo/create-operation.mjs';
import { createExactOperatorApproval } from '../../src/devnet-demo/operator-approval.mjs';
import { requestStop } from '../../src/devnet-demo/stop-request.mjs';
import { manualSellerApprovers } from './manual-seller-approvers.mjs';
import { requestFor, sourceBinding, T0 } from './d5-policy-fixtures.mjs';

const { evidencePath, scene, requests } = JSON.parse(process.env.DACS_SELLER_TEST_DIRECT_TERMINAL);
const print = (line) => process.stdout.write(`${line}\n`);
const settled = (decided) => decided.then((answer) => ({ answer }), (error) => ({ code: error?.code ?? null, detail: error?.detail ?? null }));
const manual = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0 });

print(`PID ${process.pid}`);
if (scene === 'listing-stop') {
  process.on('SIGTERM', requestStop);
  const listing = requestFor();
  listing.content.artifactKind = 'Listing';
  print(`RESULT ${JSON.stringify(await settled(manual(listing)))}`);
} else if (scene === 'seller-approvers') {
  const approvers = await manualSellerApprovers(dirname(evidencePath));
  approvers.bindSourceBinding(sourceBinding);
  for (const request of requests) {
    const ask = () => (request.content.kind === 'payment-evidence-storage-create' ? approvers.approve.retained.prepare(request).then(({ requestText }) => requestText === JSON.stringify(request)) : approvers.approve(request));
    print(`RESULT ${JSON.stringify(await settled(runAheadOperation({ operationId: 'TEST-operation', operationClass: 'job-create', currentAuthorization: () => true }, ask)))}`);
  }
  await approvers.stop();
} else {
  for (const request of [requestFor(), requestFor({ nonce: 2 })]) print(`RESULT ${JSON.stringify(await settled(manual(request)))}`);
}
await manual.stop();
