// Unshipped child for the operator-stop cases of a Listing publication, over a data directory whose intent the parent test stored:
// `node listing-operator-stop-child.mjs <data directory> <options JSON>`. It opens the publication's effects with the real KILL
// check, wrapped so the cut lands at a chosen read, and runs `options.flow`:
// `presentation` (signs the stored presentation), `publish` (also stores the draft and publishes it) or `retained` (sends the
// retained CREATE of the stored stages through the effects' retained dispatch, as the signed-held first send when
// `options.signedHeld`). With `options.exit` `broadcastTx` the process exits while the node holds that request, before it is
// applied or answered: a crash during the send. With `options.exit` `signedHeld` the process exits the moment the command's
// refusal reaches it, which is right after the client's durable `signed-held` append and before anything else is recorded or
// closed: a crash after the Listing CREATE was held and before any dispatch mark.
// The cut lands at the `options.nth` stop read of `options.read` that comes after `options.after` (null: from the start;
// `presentation` or `listing`: that key signature; `transaction`: the first transaction signature). The reads are `kit` (the kit
// boundary's), `wallet-final` (the wallet's final stop of a session pass) and `client-held` (the client boundary's check that
// decides whether a signature it just recorded is held), and also `confirmTx` and `broadcastTx` (while the node's answer to that
// request is held) and `publisher` (right before the publisher is called, after the draft is stored). `options.window` `pending`
// cuts while that read is awaited; `after` cuts
// once it answered false, `options.depth` microtasks later. `options.cut` is `signal` (the command's SIGINT or SIGTERM stop,
// `options.signal`), `kill` (a KILL entry written into the data directory) or `both`. The stop flag is process-wide, so each
// case runs in its own process.
// The outcome is one `RESULT <JSON>` line: the refusal's code, detail and own reason, each error of its cause chain with its own
// reason, the key and transaction signatures, the node's confirmations and broadcasts, and how many times the wallet's
// synchronous gate ran the local hook after the cut, and how many approvals the operator was asked.
import fs, { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { childContext, commandWorld, openedPublication, storeDraft } from './listing-publish-command-world.mjs';

const { requestStop, stopRequested } = await import('../../src/devnet-demo/stop-request.mjs');
const { readListingPublication } = await import('../../src/cli/listing-publication-record.mjs');
const { attachListingSignature, logicalListingAddress } = await import('../../src/dacs/listing.mjs');
const { createStopCheck } = await import('../../src/kill-switch.mjs');

const [dataDirectory, optionsText] = process.argv.slice(2);
const options = JSON.parse(optionsText);
const MAX_CAUSES = 8;
let counting = options.after === null || options.after === undefined;
const w = await commandWorld(childContext, { dataDirectory, onKeySign: (kind) => { if (kind === options.after) counting = true; } });
if (options.after === 'transaction') w.onTransactionSigned = () => { counting = true; };

// Which read a stop check call is, from its stack.
function readOf(stack) {
  if (stack.includes('approval-hold.mjs')) return 'hold';
  if (stack.includes('create-pass.mjs')) return 'wallet-final';
  if (stack.includes('/dacs-client/')) return stack.includes('authorizeOrHold') ? 'client-held' : 'client';
  return 'kit';
}

// After the cut, counts the local hook's KILL reads made by the wallet's synchronous gate: one shows the gate ran past its final stop.
let cutDone = false, gateHookRuns = 0;
const { lstatSync } = fs;
fs.lstatSync = function countedLstat(path, ...rest) {
  if (cutDone && String(path).endsWith('/KILL') && new Error().stack.includes('admitSynchronously')) gateHookRuns += 1;
  return Reflect.apply(lstatSync, this, [path, ...rest]);
};
syncBuiltinESMExports();

// The command's own signal handling, as runListingPublish installs it.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, requestStop);

// The cut: `kill` writes KILL; `signal` sends this process `options.signal` (SIGINT by default) in the pending window and
// calls the handler's requestStop itself in the `after` window, where a microtask must place it; `both` does both.
const cutNow = (window) => {
  cutDone = true;
  if (options.cut !== 'signal') writeFileSync(join(dataDirectory, 'KILL'), '');
  if (options.cut === 'kill') return;
  if (window === 'after') requestStop();
  else process.kill(process.pid, options.signal ?? 'SIGINT');
};

// The stop check: the real KILL check's answer (createStopCheck), with the cut at the chosen read in the chosen window. In the
// pending window the read answers once the stop was delivered.
function stopCheck() {
  const isStopped = createStopCheck(dataDirectory);
  let seen = 0;
  return () => {
    if (!counting || cutDone || readOf(new Error().stack) !== options.read) return isStopped();
    seen += 1;
    if (seen !== options.nth) return isStopped();
    if (options.window === 'after') {
      let queued = () => cutNow('after');
      for (let depth = 1; depth < (options.depth ?? 1); depth += 1) { const next = queued; queued = () => queueMicrotask(next); }
      queueMicrotask(queued);
      return isStopped();
    }
    return new Promise((resolve) => {
      cutNow('pending');
      const answer = () => (options.cut === 'kill' || stopRequested() ? resolve(isStopped()) : setImmediate(answer));
      setImmediate(answer);
    });
  };
}

// An error's code, detail and own reason.
const describe = (error) => ({ code: error?.code ?? null, detail: error?.detail ?? null, reason: Object.hasOwn(Object(error), 'reason') ? error.reason : null,
  message: String(error?.message) });

// The `confirmTx` and `broadcastTx` reads: the cut lands while the node's answer to that request is held, and the node then gives
// its own answer (the broadcast applied), once the stop was delivered.
if (['confirmTx', 'broadcastTx'].includes(options.read)) {
  w.node.reply = async (row) => {
    if (cutDone || row.body?.params[0].extra !== options.read) return undefined;
    cutNow('pending');
    while (options.cut !== 'kill' && !stopRequested()) await new Promise((resolve) => { setImmediate(resolve); });
    return undefined;
  };
}

// The crash: the RESULT line is written synchronously, as the process ends at once.
if (options.exit === 'broadcastTx') {
  w.node.reply = async (row) => {
    if (row.body?.params[0].extra !== 'broadcastTx') return undefined;
    fs.writeSync(1, `RESULT ${JSON.stringify({ cut: true, exited: true, asked: w.asked.length })}\n`);
    process.exit(0);
  };
}

const result = { cut: false };
const outcome = () => ({ cut: cutDone, gateHookRuns, keySignatures: w.keySignatures, transactions: w.signatures.length, confirms: w.node.confirms.length,
  broadcasts: w.node.broadcasts.length, asked: w.asked.length });
try {
  const opened = await openedPublication(w, { isStopped: stopCheck() });
  try {
    if (options.flow === 'retained') {
      const [, , { draft }, { signature }] = await readListingPublication(dataDirectory, w.config.listing.listingId);
      const history = await opened.effects.readCreateHistory(logicalListingAddress(attachListingSignature(draft, signature.value)));
      await opened.effects.dispatchRetained(history, { signedHeldListingCreate: options.signedHeld === true });
    } else {
      await opened.effects.signPresentation(opened.intent);
      const draft = options.flow === 'publish' ? await storeDraft(w) : null;
      // The `publisher` read: the cut lands right before the publisher's first early check.
      if (options.read === 'publisher') cutNow('after');
      if (draft !== null) await opened.effects.publisher(draft);
    }
  } catch (error) {
    const causes = [];
    for (let cause = error?.cause; cause !== undefined && cause !== null && causes.length < MAX_CAUSES; cause = cause.cause) causes.push(describe(cause));
    Object.assign(result, describe(error), { causes });
    if (options.exit === 'signedHeld') {
      fs.writeSync(1, `RESULT ${JSON.stringify({ ...result, ...outcome(), exited: true })}\n`);
      process.exit(0);
    }
  }
  await opened.close();
} finally {
  Object.assign(result, outcome());
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
}
