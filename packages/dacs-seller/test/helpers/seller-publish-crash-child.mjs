// Unshipped test child: a traced seller world over the production wallet-session port, in the data directory given as the
// first argument, with the scripted node kept in the state file given as the second. It publishes the Listing through the
// port's own anchor and kills itself with SIGKILL at the cut named by the third argument. Before the kill it appends the
// trace's events, as one JSON line, to the log file given as the fourth argument, so the parent reads what the process did:
// the scripted node's state file keeps only the chain.
// Cuts:
// - `crash-1`: at the CREATE's admission authority read, after the anchor stored its intent and before the wallet is asked;
// - after-sign: the key returned and the wallet has yet to record the signed transaction;
// - `crash-2`: in the settlement of the approved transaction write, after the node applied the broadcast and before the
//   anchor saves the CREATE as issued;
// - `crash-3-i` and `crash-3-ii`: the CREATE is first left pending (`seedPendingCreate`), then its resend is cut at the
//   recovery's first RPC-authentication signature, or at the node's receipt of the resent broadcast, before it is applied.
// A publish that ends without reaching its cut exits with code 3.
import { lostDeployment } from './lost-write-release-world.mjs';
import { reportDropped } from './lost-write-node.mjs';
import { mirrorSeededTry } from './seller-publish-seeder.mjs';
import { mock } from 'node:test';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { replayNode, settlingApproval } from './seller-node-wallet-world.mjs';
import { listingWorld, publishListing } from './seller-publish-listing.mjs';
import { seedPendingCreate } from './seller-publish-seeder.mjs';

const [directory, stateFile, cut, logFile] = process.argv.slice(2);
const CUTS = ['after-sign', 'crash-1', 'crash-2', 'crash-3-i', 'crash-3-ii'];
if (!CUTS.includes(cut)) throw new TypeError(`the cut is one of ${CUTS.join(', ')}`);

// Appends one JSON line to the log and flushes it to disk, so a kill right after it loses nothing.
function appendLog(entry) {
  const descriptor = openSync(logFile, 'a');
  try {
    writeSync(descriptor, `${JSON.stringify(entry)}\n`);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
}

let trace = null;
// The only way this child stops at a cut: mark it, write the events so far, then SIGKILL.
function killHere(name) {
  trace.mark(`cut:${name}`);
  appendLog({ events: trace.events() });
  process.kill(process.pid, 'SIGKILL');
}

// The approval double whose settlement of the transaction write is the second cut; any other settlement goes on as before.
function approvalKilledAtWriteSettlement() {
  const approve = settlingApproval(), settle = approve.settle;
  approve.settle = async (request, outcome) => {
    if (request.method === 'sendTransaction') killHere('crash-2');
    return settle(request, outcome);
  };
  return approve;
}

// From now on the node's receipt of the broadcast of `hash` is the cut. The kill waits one microtask so the trace has
// logged the broadcast first; the node has recorded it in the state file and has not applied it. Every other request goes
// to the reply installed before, unchanged.
function killAtBroadcastOf(node, hash) {
  const previous = node.reply;
  node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'broadcastTx' || call.data?.response?.data?.transaction?.hash !== hash) return previous?.(row);
    return (async () => { await Promise.resolve(); killHere('crash-3-ii'); })();
  };
}

const testContext = { after() {}, mock };
const scripted = replayNode(stateFile);
const { world, listing } = await listingWorld(testContext, { directory, node: scripted,
  ...(cut.startsWith('crash-3-') ? { options: lostDeployment(testContext, scripted), manualOperator: async () => true } : {}),
  ...(cut === 'crash-2' ? { approve: approvalKilledAtWriteSettlement() } : {}) });
trace = world.trace;
if (cut === 'crash-3-i' || cut === 'crash-3-ii') {
  // Keep the seeder's five-second bound on publication independent of loading the SDK in this fresh process.
  const { createNodeWalletSession } = await import('@kynesyslabs/dacs-client/node-wallet');
  await createNodeWalletSession.prepareSdk();
  const seeded = await seedPendingCreate(world, listing);
  await mirrorSeededTry(world.session, seeded.hash);
  reportDropped(world.node, seeded.hash);
  appendLog({ seeded });
  trace.mark('seeded');
  if (cut === 'crash-3-i') trace.onEvent({ event: 'rpc-sign', operationId: `demo/recovery/${seeded.hash}` }, () => killHere(cut));
  else killAtBroadcastOf(world.node, seeded.hash);
} else {
  trace.mark('publish');
  if (cut === 'after-sign') trace.onEvent({ event: 'sign' }, ({ operationId }) => {
    appendLog({ signed: { operationId, nonces: world.signedNonces } });
    killHere(cut);
  });
  // The CREATE's admission read is the first kit read of the publish: the anchor's own reads log as other classes.
  if (cut === 'crash-1') trace.onEvent({ event: 'kit-read' }, () => killHere(cut));
}
await publishListing(world, listing, () => true);
process.stderr.write(`the publish ended without reaching ${cut}\n`);
process.exit(3);
