// Unshipped child for `listing publish` restart and signal cases, over a data directory and chain the parent test made:
// `node listing-publish-command-child.mjs <mode> <data directory> <options JSON>`.
// - `kill`: runs the real command and kills this process (SIGKILL) at `options.at`: `scan` (the history scan, before the intent),
//   `presentation` and `listing` (right before that key signature), `approval` (the CREATE approval ask), `signed-create` (the
//   `options.requests`-th node request after the CREATE's transaction signature), `confirmed` (the `options.requests`-th node
//   request after the node answered the run's first confirmation), `broadcast-applied` and `broadcast-unapplied`
//   (the node's broadcast, after or before it applies the CREATE) or `stage5` (the stage-5 link).
// - `signal`: runs the real command and sends this process `options.signal` (SIGINT by default) at `options.at`, any of the
//   points above but `scan` and `stage5`.
// With `options.links` the node answers the seller's account record with these domain links.
// The outcome is one `RESULT <JSON>` line: the refusal's code, detail and reason, the published stdout, the key and transaction
// signatures, and the node's confirmations and broadcasts.
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { childContext, commandWorld, serveDomainLinks } from './listing-publish-command-world.mjs';

const [mode, dataDirectory, optionsText] = process.argv.slice(2);
const options = JSON.parse(optionsText);
const kill = () => process.kill(process.pid, 'SIGKILL');
const cut = mode === 'kill' ? kill : () => process.kill(process.pid, options.signal ?? 'SIGINT');
const w = await commandWorld(childContext, { dataDirectory, onKeySign: (kind) => { if (kind === options.at) cut(); } });

// Arms the cut at `options.at` on the world's hooks and node.
function armCut() {
  if (options.at === 'scan') w.onScan = cut;
  if (options.at === 'approval') w.onAsk = cut;
  // Kills this process at the `options.requests`-th node request from now.
  const killAfter = () => {
    let left = options.requests ?? 1;
    w.node.reply = () => { left -= 1; if (left === 0) kill(); };
  };
  if (options.at === 'signed-create') w.onTransactionSigned = killAfter;
  if (options.at === 'confirmed') w.node.reply = (row) => { if (row.body?.params[0].extra === 'confirmTx') killAfter(); };
  if (options.at.startsWith('broadcast')) {
    w.node.reply = (row) => {
      const call = row.body?.params[0];
      if (call?.extra !== 'broadcastTx') return undefined;
      if (options.at !== 'broadcast-unapplied') {
        const tx = call.data.response.data.transaction;
        w.node.applied.set(tx.hash, structuredClone(tx));
        w.node.nonce = tx.content.nonce;
        w.node.save();
      }
      cut();
      return undefined;
    };
  }
  if (options.at === 'stage5') {
    const link = fsp.link;
    fsp.link = async (existing, newPath) => { if (String(newPath).endsWith('5-published.json')) kill(); return link(existing, newPath); };
    syncBuiltinESMExports();
  }
}

if (options.links) serveDomainLinks(w.node, options.links);
const result = {};
try {
  armCut();
  try { result.stdout = await w.run(); } catch (error) { Object.assign(result, { code: error?.code, detail: error?.detail, reason: error?.reason ?? null }); }
} finally {
  Object.assign(result, { keySignatures: w.keySignatures, transactions: w.signatures.length, confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length });
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
}
