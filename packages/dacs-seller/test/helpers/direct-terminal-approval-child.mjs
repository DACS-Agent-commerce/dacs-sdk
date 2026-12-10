// Unshipped test child: an explicit manual approver built with no callback, run on a pseudo-terminal (terminal-approval-child.mjs),
// so it asks on its own terminal through the shipped prompt. Its input is the JSON of DACS_SELLER_TEST_DIRECT_TERMINAL,
// `{ evidencePath, scene }`:
// - 'two-requests': it asks for request A, then for request B (A with another nonce), one after the other;
// - 'listing-stop': it asks for a Listing CREATE while SIGTERM requests a stop, as `listing publish` handles it.
// It prints `PID <pid>` first, then one `RESULT <json>` line per ask: `{ answer }`, or `{ code, detail }` for a rejection.
import { createExactOperatorApproval } from '../../src/devnet-demo/operator-approval.mjs';
import { requestStop } from '../../src/devnet-demo/stop-request.mjs';
import { requestFor, T0 } from './d5-policy-fixtures.mjs';

const { evidencePath, scene } = JSON.parse(process.env.DACS_SELLER_TEST_DIRECT_TERMINAL);
const print = (line) => process.stdout.write(`${line}\n`);
const settled = (decided) => decided.then((answer) => ({ answer }), (error) => ({ code: error?.code ?? null, detail: error?.detail ?? null }));
const manual = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0 });

print(`PID ${process.pid}`);
if (scene === 'listing-stop') {
  process.on('SIGTERM', requestStop);
  const listing = requestFor();
  listing.content.artifactKind = 'Listing';
  print(`RESULT ${JSON.stringify(await settled(manual(listing)))}`);
} else {
  for (const request of [requestFor(), requestFor({ nonce: 2 })]) print(`RESULT ${JSON.stringify(await settled(manual(request)))}`);
}
await manual.stop();
