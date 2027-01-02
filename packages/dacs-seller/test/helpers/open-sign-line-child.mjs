// Unshipped test child: a seller process over the data directory and the node state file given as the first two arguments. It writes
// the record kind given as the fourth and kills itself with SIGKILL at the cut given as the third:
// - 'approved': as soon as its sign line is saved, before the wallet hears the answer;
// - 'before-key': in the create pass, at the wallet's last check of the request before the key;
// - 'after-key': the key has signed and nothing of the signature is saved yet;
// - 'saved': the first stop check after the wallet committed the signed history entry;
// - 'recorded': the signature is saved, at the first request that would send it;
// - 'started': the start of its send is saved, before the first of the send's two rows;
// - 'reopening': at the same point as 'sending' on a retained CREATE after restart;
// - 'sending': the node has confirmed the write, at the call that would put the first byte of its broadcast on the connection;
// - 'sent': the node has the broadcast, before its answer;
// - 'late-yes': the operator's yes to the large report of the first job came after the hour's one write was used by the second job's
//   delivery, and the ledger has just ended that hold, before the wallet hears it.
// 'alive' stops the write at the same place as 'approved' but says `held` and keeps running. 'start' says `ready`, waits for a message,
// opens the journals an earlier process left, writes the record and says `done` with its result, or the code that refused its start.
import { windowDeployment } from './asked-line-deployment.mjs';
import { StatementSync } from 'node:sqlite';
import { mock } from 'node:test';
import { replyTo, spyTransactionSignatures } from './seller-node-wallet-world.mjs';
import { JOBS, LATE_YES, openSignLineWorld, writeKind } from './open-sign-line-world.mjs';

// With 'windowed' as the fifth argument the node reports the listed build with an execution window; the parent then loads
// asked-line-deployment.mjs before this file.
const [directory, stateFile, cut, kind, windowed] = process.argv.slice(2);
// The child is killed or exits by itself, so its worlds' cleanups never run: a test context whose after() keeps nothing.
const noCleanup = { after() {} };
const listed = windowed !== 'windowed' ? null : { deployment: (await import('./asked-line-deployment.mjs')).windowDeployment(noCleanup),
  script: (node) => { Object.assign(node, { version: '1.0.0-rc.35', room10: true }); } };
const killNow = () => process.kill(process.pid, 'SIGKILL');
const say = (message) => new Promise((resolve) => process.send(message, resolve));

if (cut === 'start') {
  const go = new Promise((resolve) => process.once('message', resolve));
  await say({ name: 'ready' });
  await go;
  let result;
  try {
    const seller = await openSignLineWorld(noCleanup, { directory, stateFile }, { open: true, ...listed });
    result = { status: (await writeKind(seller, kind)).status };
  } catch (error) { result = { refused: error.code ?? error.message }; }
  await say({ name: 'done', ...result });
  process.exit(0);
}

const decided = { approved: killNow, alive: async () => { await say({ name: 'held' }); await new Promise((resolve) => setInterval(resolve, 2 ** 30)); } }[cut] ?? null;
if (cut === 'after-key') await spyTransactionSignatures(mock, killNow);
if (cut === 'started') {
  const { run } = StatementSync.prototype;
  StatementSync.prototype.run = function runOrDie(...values) {
    if (values.some((value) => String(value).startsWith('devnet/native-transfer/')) && values.some((value) => String(value).includes('broadcast-started'))) killNow();
    return Reflect.apply(run, this, values);
  };
}
const isFirstJob = (request) => request.content.jobId === JOBS[0];
const lateYes = cut !== 'late-yes' ? {} : { ...LATE_YES, operator: async (request) => { if (isFirstJob(request)) await writeKind(seller, kind, JOBS[1]); return true; },
  gateAnswered: (request) => { if (isFirstJob(request)) killNow(); } };
const isBroadcast = (init) => JSON.parse(init?.body ?? 'null')?.params?.[0]?.extra === 'broadcastTx';
// The session keeps the node's fetch, so the cut is put in before it reads it.
const script = !['sending', 'reopening'].includes(cut) ? listed?.script ?? null : (node) => { listed?.script(node); const { fetch } = node; node.fetch = (url, init) => { if (isBroadcast(init)) killNow(); return fetch(url, init); }; };
const options = { ...listed, decided, script, open: cut === 'reopening', ...lateYes };
if (cut === 'saved') {
  const { journalRows } = await import('./wallet-journal-room-world.mjs');
  const { losingNode } = await import('./lost-write-node.mjs');
  const signatures = await spyTransactionSignatures(mock);
  options.deliveryEvidence = kind === 'evidence';
  options.deployment = windowDeployment(noCleanup);
  options.script = node => {
    Object.assign(node, { version: '1.0.0-rc.35', room10: true });
    losingNode({ node }, { next: 'lands' });
  };
  options.stopped = () => {
    if (signatures.length && journalRows(directory).history.some(({ value }) => value.state === 'signed')) killNow();
    return false;
  };
}
const seller = await openSignLineWorld(noCleanup, { directory, stateFile }, options);
if (cut === 'recorded') replyTo(seller.node, 'confirmTx', killNow);
if (cut === 'sent') replyTo(seller.node, 'broadcastTx', killNow);
const authorizeSigning = () => { if (cut === 'before-key' && new Error().stack.includes('signingCheck')) killNow(); return true; };
await writeKind(seller, kind, undefined, { authorizeSigning });
