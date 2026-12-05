// Module-customization hook behind cli-fixture-loader.mjs. Registered after every substituting hook, it sees each module as
// those hooks serve it and appends one JSON line to the loader's transcript for every file whose served source is not the
// file's own bytes, so a test can list exactly which modules a child ran substituted.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let transcriptFile = null;

/** Receives the transcript path a `register(..., { data })` call gives. */
export async function initialize(data) {
  transcriptFile = data.transcriptFile;
}

/** Loads `url` through the later hooks and records it when the source served differs from the file on disk. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url.startsWith('file:') && loaded.source != null && String(loaded.source) !== readFileSync(fileURLToPath(url), 'utf8')) {
    appendFileSync(transcriptFile, `${JSON.stringify({ kind: 'module', pid: process.pid, url })}\n`);
  }
  return loaded;
}
