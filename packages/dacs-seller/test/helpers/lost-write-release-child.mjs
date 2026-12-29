// Unshipped test child: a seller world of lost-write-release-world.mjs in the data directory given as the first argument, with the
// scripted node kept in the state file given as the second. By the mode given as the third argument it
// - makes a Listing the node loses, lets the blocks pass that prove it can never run, publishes the Listing again and kills itself with
//   SIGKILL at the mode's point (a key of CUTS); a publish that ends before that point exits with code 3; or
// - `race`: opens the directory of a running seller without its state lock, which is what the journals must stand on their own, says
//   `ready` to its parent, publishes the Listing at the next message, says `asked` while its approval is open and approves at the
//   message after that, and exits with code 0.
// It appends its trace's events and the publish's outcome, as one JSON line, to the log file given as the fourth argument.
import './asked-line-deployment.mjs';
import { mock } from 'node:test';
import { closeSync, fsyncSync, openSync, realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { replayNode, settlingApproval } from './seller-node-wallet-world.mjs';
import { lostWorld } from './lost-write-release-world.mjs';

const { SELLER_STATE_LOCK_FILE } = await import('../../src/devnet-demo/seller-state-lock.mjs');

const [directory, stateFile, mode, logFile] = process.argv.slice(2);
let w = null;

// One JSON line on disk before anything else happens, so a kill right after it loses nothing.
function log(outcome, row) {
  const descriptor = openSync(logFile, 'a');
  try {
    writeSync(descriptor, `${JSON.stringify({ events: w.world.trace.events(), outcome, row })}\n`);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
}
function killHere() {
  log('killed');
  process.kill(process.pid, 'SIGKILL');
}
// Kills before a journal row is written whose key starts with `prefix` and whose value holds `text`.
function killBeforeRow(prefix, text) {
  const { run } = StatementSync.prototype;
  StatementSync.prototype.run = function runOrDie(...values) {
    const texts = values.filter((value) => typeof value === 'string');
    if (texts.some((value) => value.startsWith(prefix)) && texts.some((value) => value.includes(text))) {
      log('killed', texts);
      process.kill(process.pid, 'SIGKILL');
    }
    return Reflect.apply(run, this, values);
  };
}
const killAt = (event) => w.world.trace.onEvent({ event }, killHere);
const CUTS = {
  // The proof reads every block of the window first, and the body of the lost write after them.
  blocks: () => { const { reply } = w.node; w.node.reply = (row) => { const call = row.body?.params?.[0]; return call?.message === 'getBlockByNumber' && call.data.blockNumber > 1 ? killHere() : reply(row); }; },
  proof: () => { Object.defineProperty(w.control, 'notFound', { get: killHere }); },
  'between the rows': () => killBeforeRow('devnet/native-wallet/', 'nonceFence'),
  released: () => killBeforeRow('demo/artifact/', '"supersedes"'),
  prepared: () => killAt('approve'),
  approved: () => killAt('kit-read'),
  // The key signed, and the history does not say so yet.
  unrecorded: () => killBeforeRow('eb/', '"state":"signed"'),
  signed: () => killAt('node:confirmTx'),
  // The send has started and neither of its two rows is written: both are saved together.
  kept: () => killBeforeRow('devnet/native-transfer/', 'broadcast-started'),
  sent: () => killAt('node:broadcastTx'),
};

const testContext = { after() {}, mock }, node = replayNode(stateFile);
if (mode === 'race') {
  const lock = { path: join(realpathSync(directory), SELLER_STATE_LOCK_FILE), held: () => true, release() {} };
  const told = async (say) => {
    const answer = new Promise((resolve) => { process.once('message', resolve); });
    process.send(say);
    await answer;
  };
  w = await lostWorld(testContext, { next: 'lands', directory, node, acquireLock: async () => lock, options: { journalMode: 'open' },
    approve: settlingApproval({ gate: () => told('asked') }) });
  await told('ready');
  log(await w.publish().then(({ status }) => status, (error) => error.code ?? error.message));
  process.exit(0);
}
// A resend after process loss needs the approval in the seller directory.
w = await lostWorld(testContext, { directory, node, manualOperator: mode === 'sent' ? async () => true : null });
await w.lose();
await w.over();
w.control.next = 'lands';
CUTS[mode]();
const { status, reason } = await w.publish();
process.stderr.write(`the publish ended without reaching ${mode}: ${status} ${reason}\n`);
process.exit(3);
