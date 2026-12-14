// Module-customization hook behind delegated-seller-start.mjs. Only the CLI start call changes.
// The fixed 32-byte test key lets a restarted seller reopen its sessions.
const KEY = 'TESTTESTTESTTESTTESTTESTTESTTEST';
const START_CALL = 'host = await startSellerHost({ dataDirectory, buildCapabilities, signal: startup.signal, abortDeadlineMs: START_DRAIN_DEADLINE_MS, beforeListen });';
let startUrl = null;

/** Receives the URL of the installed CLI start module. */
export async function initialize({ start }) {
  startUrl = start;
}

// `source` with its one match of `before` replaced by `after`; throws TEST-delegated-seller-start:<where> unless it occurs once.
function replaceOnce(source, before, after, where) {
  if (source.split(before).length !== 2) throw new Error(`TEST-delegated-seller-start:${where}`);
  return source.replace(before, after);
}

/** Enables delegated sessions in CLI start; every other module loads unchanged. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url === startUrl) {
    const source = replaceOnce(String(loaded.source), START_CALL, `host = await startSellerHost({ dataDirectory, buildCapabilities, signal: startup.signal,
      abortDeadlineMs: START_DRAIN_DEADLINE_MS, beforeListen, delegatedSessions: { encryptionKey: Uint8Array.from(Buffer.from('${KEY}', 'utf8')) } });`, 'start-call');
    return { ...loaded, source };
  }
  return loaded;
}
