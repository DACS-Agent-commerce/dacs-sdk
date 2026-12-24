// Unshipped child for the publication's stop windows and kills, over a data directory with its intent stored by the parent test:
// `node listing-publish-effects-child.mjs <mode> <data directory> <options JSON>`. It opens the publication's effects, signs the
// stored presentation and, unless `options.target` is `presentation`, publishes the draft. With `options.retained` it instead
// sends the retained CREATE of the stored stages through the effects' retained dispatch.
// - `stop`: the stop check stops at its `options.at`-th call (`options.window` `pending`: the stop arrives while that check is
//   awaited; `after`: `options.depth` microtasks after it answered false). The stop flag is process-wide, so each case runs in
//   its own process.
// - `kill`: this process is killed (SIGKILL) as the stage file `options.stage` is linked into place, after its signer answered.
// The outcome is one `RESULT <JSON>` line: the refusal's code, detail and reason, the codes and messages of its causes, and the
// key and transaction signatures and the node's confirmations and broadcasts.
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { childContext, commandWorld, openedPublication, stopCallKind, storeDraft } from './listing-publish-command-world.mjs';

const { requestStop } = await import('../../src/devnet-demo/stop-request.mjs');
const { readListingPublication } = await import('../../src/cli/listing-publication-record.mjs');
const { attachListingSignature, logicalListingAddress } = await import('../../src/dacs/listing.mjs');

const [mode, dataDirectory, optionsText] = process.argv.slice(2);
const options = JSON.parse(optionsText);
const w = await commandWorld(childContext, { dataDirectory });

// The stop check: KILL is never present; its `options.at`-th call stops in `options.window`.
function stopAt() {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls !== options.at) return false;
    if (stopCallKind(new Error().stack) === 'hold') throw new Error('TEST the stop window is an approval hold\'s synchronous read');
    if (options.window === 'after') {
      let queued = requestStop;
      for (let depth = 1; depth < (options.depth ?? 1); depth += 1) { const next = queued; queued = () => queueMicrotask(next); }
      queueMicrotask(queued);
      return false;
    }
    return new Promise((resolve) => { requestStop(); setImmediate(() => resolve(false)); });
  };
}

// Kills this process as the stage file `options.stage` is linked into place.
function killAtStageLink() {
  const link = fsp.link;
  fsp.link = async (existing, newPath) => { if (String(newPath).endsWith(options.stage)) process.kill(process.pid, 'SIGKILL'); return link(existing, newPath); };
  syncBuiltinESMExports();
}

// Sends the retained CREATE of the stored draft and Listing signature once through `effects`.
async function dispatchStoredCreate(effects) {
  const [, , { draft }, { signature }] = await readListingPublication(dataDirectory, w.config.listing.listingId);
  return effects.dispatchRetained(await effects.readCreateHistory(logicalListingAddress(attachListingSignature(draft, signature.value))));
}

// A refusal's code, detail and reason, and the codes and messages of its cause chain.
const refusalOf = (error) => {
  const causes = [];
  for (let cause = error?.cause; cause !== undefined && cause !== null && causes.length < 4; cause = cause.cause) causes.push(`${cause.code}: ${cause.message}`);
  return { code: error?.code, detail: error?.detail, reason: error?.reason ?? null, message: String(error?.message), causes };
};

const result = {};
try {
  if (mode === 'kill') killAtStageLink();
  const opened = await openedPublication(w, mode === 'stop' ? { isStopped: stopAt() } : {});
  try {
    if (options.retained) await dispatchStoredCreate(opened.effects);
    else {
      await opened.effects.signPresentation(opened.intent);
      if (options.target !== 'presentation') await opened.effects.publisher(await storeDraft(w));
    }
  } catch (error) {
    Object.assign(result, refusalOf(error));
  }
  await opened.close();
} finally {
  Object.assign(result, { keySignatures: w.keySignatures, transactions: w.signatures.length, confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length });
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
}
