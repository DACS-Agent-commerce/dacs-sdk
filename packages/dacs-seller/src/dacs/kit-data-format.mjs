import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
// The kit's data-directory format marker (SA-6). A directory that holds no kit
// state gets the marker first, durably; any other directory must already carry
// the current one, so state from an older kit format is refused and never migrated.
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertRigWrite, readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';
import { codedError } from './coded-error.mjs';
import { DURABLE_SYNC, publishFileExclusive, replaceFile } from '../devnet-demo/durable-file.mjs';

/** The data-directory format this kit reads and writes. */
export const KIT_DATA_FORMAT = 'dacs-kit-data/tp1-1';
const MARKER_FILE = 'kit-format.json';
const markerText = (enabled) => `${JSON.stringify(stampEvidence({ format: KIT_DATA_FORMAT, ...(enabled ? { commitOnSignature: true } : {}) }))}\n`;
const MAX_MARKER_BYTES = 256;
const STATE_ENTRIES = Object.freeze(['seller', 'transport', 'wire-journal']);
const FORMAT_REFUSED = 'kit_store_format_unsupported';

const refuse = (reason, detail, cause) => codedError(FORMAT_REFUSED, detail, { cause, reason });
/** Makes the Error with code `kit_store_format_unsupported`, the `reason` and `detail` given, and `cause` when one is passed. */
export { refuse as kitFormatRefusal };

// The entry's stat, or null when it is absent; any other failure refuses with its cause.
async function statOrNull(directory, name) {
  try { return await lstat(join(directory, name)); }
  catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw refuse('unreadable', `${name} cannot be inspected`, cause);
  }
}

async function readMarker(directory) {
  const stat = await statOrNull(directory, MARKER_FILE);
  if (stat === null) return null;
  if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) throw refuse('unknown-format', `${MARKER_FILE} is not a small regular file`);
  try { return await readFile(join(directory, MARKER_FILE), 'utf8'); }
  catch (cause) { throw refuse('unreadable', `${MARKER_FILE} cannot be read`, cause); }
}

function isCurrentMarker(text, enabled) {
  try {
    const marker = readEvidence(JSON.parse(text));
    return marker !== null && typeof marker === 'object' && !Array.isArray(marker) && marker.format === KIT_DATA_FORMAT
      && (enabled ? Object.keys(marker).length === 2 && marker.commitOnSignature === true : Object.keys(marker).length === 1);
  } catch { return false; }
}

/**
 * Checks the format of the kit's data directory, writing the marker first when the directory holds
 * no `seller/`, `transport/` or `wire-journal/`. The marker is published whole (synced file, link,
 * synced directory), through `sync` (DURABLE_SYNC by default). In two-sided mode an unset `commitOnSignature` keeps the
 * saved choice on an existing directory and defaults to false on a new one. Switching an existing
 * directory from false to true replaces the marker atomically once, forward only (under the caller's
 * folder lock); switching from true to false is refused with `commit_on_signature_invalid`.
 * An ordinary build only knows the original marker: it resolves undefined and refuses a saved choice as `unknown-format`.
 * Throws an Error with code `kit_store_format_unsupported` and a `reason`: `missing-marker` (state
 * without a marker), `unknown-format` (another, malformed or non-regular marker) or `unreadable`
 * (an entry that cannot be inspected or read; the error is its `cause`). Nothing else is migrated.
 */
export async function assertKitDataFormat(dataDirectory, sync = DURABLE_SYNC, commitOnSignature) {
  const directed = TP1_PROFILE_REVISION !== 'TP-1';
  if (directed && commitOnSignature !== undefined && typeof commitOnSignature !== 'boolean') {
    throw Object.assign(new TypeError('commitOnSignature must be boolean'), { code: 'commit_on_signature_invalid' });
  }
  const marker = await readMarker(dataDirectory);
  if (marker !== null) {
    const savedOn = isCurrentMarker(marker, true);
    const savedOff = isCurrentMarker(marker, false);
    if (!savedOff && !(directed && savedOn)) throw refuse('unknown-format', `${MARKER_FILE} names another format than ${KIT_DATA_FORMAT}`);
    if (!directed) return undefined;
    if (commitOnSignature === undefined || commitOnSignature === savedOn) return savedOn;
    if (!commitOnSignature) throw Object.assign(new Error('commitOnSignature differs from the saved setting'), { code: 'commit_on_signature_invalid' });
    assertRigWrite();
    await replaceFile(join(dataDirectory, MARKER_FILE), markerText(true), sync);
    return true;
  }
  for (const entry of STATE_ENTRIES) {
    if (await statOrNull(dataDirectory, entry) !== null) throw refuse('missing-marker', `${entry}/ exists without ${MARKER_FILE}: this directory is from an older kit format`);
  }
  const enabled = directed && commitOnSignature === true;
  assertRigWrite();
  if (!await publishFileExclusive(join(dataDirectory, MARKER_FILE), markerText(enabled), sync)) throw refuse('unknown-format', `${MARKER_FILE} appeared while it was being written`);
  return directed ? enabled : undefined;
}
