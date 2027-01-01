// `dacs-seller backup`: a copy of a stopped seller's stores in a new private directory, kept as recovery evidence. There is no
// restore. The copy holds the seller state lock from before the first store is read until every source database has closed.
// The walk enters only the directories the start inventory names or patterns lead to, copies only what the backup allowlist
// classifies as a store, and refuses a linked, nonregular or changing source. Every output file is 0600 and synced, every
// output directory 0700 and synced, before MANIFEST.json is renamed into place; the output and its parent are synced after.
// MANIFEST.json is the completion marker: a directory without it is incomplete, and nothing here ever removes or rewrites it.
import { createHash, randomBytes } from 'node:crypto';
import { stampEvidence } from '@kynesyslabs/dacs/rig';
import { constants, chmod, lstat, mkdir, open, opendir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import Database from 'better-sqlite3';
import { MAX_RECORDS_PER_LANE, SUSPENSIONS_ROOT } from '../dacs/effect-history.mjs';
import { acquireSellerBackupLock } from '../devnet-demo/seller-state-lock.mjs';
import { classifyDataDirectoryEntry } from './backup-allowlist.mjs';
import { readBoundSellerConfig } from './config.mjs';
import { filesystemCause } from './report-limits.mjs';
import { START_SOURCE_STORE_INVENTORY } from './start-source-stores.mjs';
import { PARTY_VET_STORE_FILE } from './testnet-capabilities.mjs';

const BACKUP_MANIFEST_FILE = 'MANIFEST.json';
const BACKUP_MANIFEST_FORMAT = 'dacs-seller-backup/v1';
const BACKUP_STATEMENT = 'recovery evidence only; no supported restore';
// The kit's data-format marker, which a start writes before its stores; with it present, the after-marker stores are required.
const FORMAT_MARKER_FILE = 'kit-format.json';
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const PERMISSION_BITS = 0o777;
const COPY_CHUNK_BYTES = 65_536;
const NEW_FILE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
// A link is ELOOP and a FIFO never blocks the open.
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const READ_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY;
const NOT_FOUND = new Set(['ENOENT', 'ENOTDIR']);

// The names a directory segment of an inventory pattern stands for, as its writer validates them.
const DIRECTORY_SEGMENTS = Object.freeze({
  lane: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  listingId: /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/,
  key: /^[0-9a-f]{64}$/,
});

// An inventory path with each `{a,b}` choice expanded, so `seller/sdk-receipts/{x,y}` gives two exact paths.
function expandChoices(path) {
  const choice = /\{([^}]*)\}/.exec(path);
  if (choice === null) return [path];
  const [before, after] = [path.slice(0, choice.index), path.slice(choice.index + choice[0].length)];
  return choice[1].split(',').flatMap((name) => expandChoices(before + name + after));
}

// The directories a backup never enters, requires or lists, whatever the inventory's rows for them say: the approval channel, whose
// asks and decisions belong to one host run, and the resume proof ledger, which the backup allowlist excludes.
const SKIPPED_ROOTS = Object.freeze(['approvals', 'resume-proofs']);
const isSkipped = (path) => SKIPPED_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
// The directory an interrupted party Vet store creation leaves beside the store: an unpublished candidate, never a store.
const isInterruptedPartyVetStore = (path) => path.startsWith(`${PARTY_VET_STORE_FILE}.init-`) && !path.includes('/');

const INVENTORY_PATHS = START_SOURCE_STORE_INVENTORY.flatMap(({ path, kind, requirement }) => expandChoices(path).map((expanded) => ({ path: expanded, kind, requirement })));
// The inventory's exact paths: the ones a backup can find missing, and with the marker present, require.
const EXACT_PATHS = INVENTORY_PATHS.filter(({ path }) => !path.includes('<') && !isSkipped(path));

// One segment of a directory the walk may enter: a literal name, or a placeholder this module knows. Throws at load for any
// other placeholder, so an inventory change cannot open the walk to unchecked names.
function segmentMatcher(segment) {
  const name = /^<([^>]+)>$/.exec(segment)?.[1];
  if (name === undefined && !segment.includes('<')) return (value) => value === segment;
  if (!Object.hasOwn(DIRECTORY_SEGMENTS, name ?? '')) throw new TypeError(`the start inventory has an unknown directory segment ${segment}`);
  return (value) => DIRECTORY_SEGMENTS[name].test(value);
}

// The directories a walk enters, each a list of segment matchers: the inventory's directory rows and the proper directory
// prefixes of every inventory path.
const TRAVERSABLE_PREFIXES = [...new Set(INVENTORY_PATHS.flatMap(({ path, kind }) => {
  const segments = path.replace(/\/$/, '').split('/');
  const prefixes = segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'));
  return kind === 'directory' ? [...prefixes, segments.join('/')] : prefixes;
}))].map((prefix) => prefix.split('/').map(segmentMatcher));

const isTraversable = (segments) => TRAVERSABLE_PREFIXES.some((matchers) => matchers.length === segments.length
  && matchers.every((matches, index) => matches(segments[index])));
// An effect lane's directory, whose published records are bounded like the lane writer bounds them. The suspensions directory
// holds one directory per suspended operation and is not a lane.
const isEffectLane = (segments) => segments.length === 2 && segments[0] === SUSPENSIONS_ROOT[0] && segments[1] !== SUSPENSIONS_ROOT[1];

// What the walk does with one entry: 'excluded' or 'unclassified' (left alone), 'directory' (entered), 'plain' or 'sqlite'
// (copied). The skipped directories and an interrupted party Vet store's directory are excluded first; then a directory the
// inventory leads to is entered whatever its name, so an operator-chosen name that looks like a temporary or a side file never
// hides its records; the allowlist classifies only the other entries, by their record paths.
function entryDisposition(segments) {
  const path = segments.join('/');
  if (isSkipped(path) || isInterruptedPartyVetStore(path)) return 'excluded';
  if (isTraversable(segments)) return 'directory';
  const asRecord = classifyDataDirectoryEntry(path);
  return asRecord.disposition === 'copy' ? asRecord.kind : asRecord.disposition;
}

const failure = (step, cause) => Object.assign(new Error(`backup failed at ${step}: ${cause}`), { code: 'backup_failed', step, cause });
const uncertain = ({ step, cause }) => Object.assign(new Error(`backup published its manifest but did not finish ${step}: ${cause}`),
  { code: 'backup_durability_uncertain', step, cause });
const invalidOutput = (reason) => Object.assign(new Error(`backup output refused: ${reason}`), { code: 'backup_output_invalid', reason });

// The bounded cause of an error: a SQLite label, a named filesystem code, or 'unknown-error'. The error's text is never kept.
function causeOf(error) {
  const code = error?.code;
  if (typeof code !== 'string') return 'unknown-error';
  if (code === 'SQLITE_READONLY_ROLLBACK') return 'sqlite-readonly-rollback';
  if (code.startsWith('SQLITE_')) return 'sqlite-error';
  return /^E[A-Z0-9]+$/.test(code) ? filesystemCause(error) : 'unknown-error';
}

// Runs `action`, reporting any failure as backup_failed at `step` with its bounded cause; a backup failure passes unchanged.
async function at(step, action) {
  try { return await action(); } catch (error) {
    throw error?.code === 'backup_failed' ? error : failure(step, causeOf(error));
  }
}

async function existing(path) {
  try { return await lstat(path); } catch (error) {
    if (NOT_FOUND.has(error.code)) return null;
    throw error;
  }
}

// Refuses an output that is not a new directory beside, never inside, the data directory, before anything is created.
async function assertNewOutput(output, dataDirectory) {
  if (typeof output !== 'string' || !isAbsolute(output) || output.includes('\0') || output.endsWith(sep)) throw invalidOutput('not-absolute');
  const parent = dirname(output);
  let realParent;
  // The trailing separator makes a parent that is not a directory ENOTDIR.
  try { realParent = await realpath(`${parent}${sep}`); } catch (error) {
    if (NOT_FOUND.has(error.code)) throw invalidOutput('parent-missing');
    throw failure('mkdir', causeOf(error));
  }
  if (realParent !== parent) throw invalidOutput('not-canonical-parent');
  if (output === dataDirectory || output.startsWith(dataDirectory + sep)) throw invalidOutput('inside-data-directory');
  if (await at('mkdir', () => existing(output)) !== null) throw invalidOutput('exists');
}

async function assertMode(path, isType, mode) {
  const stat = await at('chmod', () => lstat(path));
  if (!isType(stat) || (stat.mode & PERMISSION_BITS) !== mode) throw failure('chmod', 'output-mode-invalid');
}

// Creates one output directory, never over an existing path, and makes it exactly 0700.
async function makePrivateDirectory(run, path) {
  try { await mkdir(path, PRIVATE_DIRECTORY_MODE); } catch (error) {
    if (error.code === 'EEXIST' && path === run.output) throw invalidOutput('exists');
    throw failure('mkdir', causeOf(error));
  }
  run.directories.push(path);
  // The output directory itself reports a mode it could not set; a directory inside it reports the filesystem's own code.
  try { await chmod(path, PRIVATE_DIRECTORY_MODE); } catch (error) {
    throw failure('chmod', path === run.output ? 'output-mode-invalid' : causeOf(error));
  }
  await assertMode(path, (stat) => stat.isDirectory(), PRIVATE_DIRECTORY_MODE);
}

async function syncDirectory(path, step) {
  await at(step, async () => {
    const handle = await open(path, READ_DIRECTORY);
    try { await handle.sync(); } finally { await handle.close(); }
  });
}

// Makes an open output file exactly 0600 and syncs it.
async function settleFile(handle) {
  await at('chmod', () => handle.chmod(PRIVATE_FILE_MODE));
  await at('file-sync', () => handle.sync());
}

// The byte length and lower-case SHA-256 of the closed output file at `path`, read in bounded chunks.
async function hashFile(path) {
  return at('hash', async () => {
    const hash = createHash('sha256'), buffer = Buffer.alloc(COPY_CHUNK_BYTES);
    const handle = await open(path, READ_FILE);
    let bytes = 0;
    try {
      for (let read; (read = (await handle.read(buffer, 0, buffer.length, bytes)).bytesRead) > 0; bytes += read) hash.update(buffer.subarray(0, read));
    } finally { await handle.close(); }
    return { bytes, sha256: hash.digest('hex') };
  });
}

// A source file the walk may copy: a regular file with one link. Anything else (a link, a device, a hard-linked or interrupted
// publication) is refused.
const assertSourceFile = (stat) => { if (!stat.isFile() || stat.nlink !== 1) throw failure('copy', 'source-invalid'); };

async function copyBytes(from, to) {
  const source = await at('copy', () => open(from, READ_FILE));
  try {
    assertSourceFile(await at('copy', () => source.stat()));
    const target = await at('copy', () => open(to, NEW_FILE, PRIVATE_FILE_MODE));
    try {
      const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
      for (let read; (read = (await at('copy', () => source.read(buffer, 0, buffer.length))).bytesRead) > 0;) {
        // One write may take fewer bytes than offered.
        for (let written = 0; written < read;) written += (await at('copy', () => target.write(buffer, written, read - written))).bytesWritten;
      }
      await settleFile(target);
    } finally { await at('copy', () => target.close()); }
  } finally { await at('copy', () => source.close()); }
}

// Copies a SQLite store with SQLite's online backup, which carries rows committed only in the WAL, into a destination made
// first as an empty 0600 file. The source opens read-only and closes before this returns; a close that fails is recorded on
// `run` so the lock stays held.
async function backupDatabase(run, from, to) {
  const target = await at('copy', () => open(to, NEW_FILE, PRIVATE_FILE_MODE));
  try { await at('chmod', () => target.chmod(PRIVATE_FILE_MODE)); } finally { await at('copy', () => target.close()); }
  let database = null;
  // The backup's own failure is kept until the source has closed; a failed close is reported instead.
  const backupFailure = await at('sqlite-backup', async () => {
    database = new Database(from, { readonly: true, fileMustExist: true });
    await database.backup(to);
  }).then(() => null, (error) => error);
  try { database?.close(); } catch (error) {
    run.sourceCloseFailed = true;
    throw failure('sqlite-close', causeOf(error));
  }
  if (backupFailure !== null) throw backupFailure;
  await assertMode(to, (stat) => stat.isFile(), PRIVATE_FILE_MODE);
  const written = await at('file-sync', () => open(to, READ_FILE));
  try { await settleFile(written); } finally { await at('file-sync', () => written.close()); }
}

async function copyFile(run, segments, kind) {
  const path = segments.join('/'), from = join(run.source, path), to = join(run.output, path);
  assertSourceFile(await at('copy', () => lstat(from)));
  if (kind === 'sqlite') await backupDatabase(run, from, to); else await copyBytes(from, to);
  await assertMode(to, (stat) => stat.isFile(), PRIVATE_FILE_MODE);
  run.files.push({ path, kind, ...(await hashFile(to)) });
}

// The entries of one source directory the walk enters or copies, name to disposition. The first listing counts the
// unclassified entries and bounds an effect lane's published records.
async function admittedEntries(run, segments, { first }) {
  const admitted = new Map();
  await at('copy', async () => {
    for await (const entry of await opendir(join(run.source, ...segments))) {
      const disposition = entryDisposition([...segments, entry.name]);
      if (disposition === 'unclassified' && first) run.unclassified += 1;
      else if (disposition !== 'unclassified' && disposition !== 'excluded') admitted.set(entry.name, disposition);
    }
  });
  if (first && isEffectLane(segments) && admitted.size > MAX_RECORDS_PER_LANE) throw failure('copy', 'source-invalid');
  return admitted;
}

const sameEntries = (left, right) => left.size === right.size && [...left].every(([name, disposition]) => right.get(name) === disposition);

// Copies one source directory (the data directory itself at no segments): it must be a real directory, and keep its identity
// and its admitted entries from the first listing to the last copy.
async function copyDirectory(run, segments) {
  const from = join(run.source, ...segments);
  const before = await at('copy', () => lstat(from));
  if (!before.isDirectory()) throw failure('copy', 'source-invalid');
  if (segments.length > 0) await makePrivateDirectory(run, join(run.output, ...segments));
  const admitted = await admittedEntries(run, segments, { first: true });
  for (const [name, disposition] of admitted) {
    if (disposition === 'directory') await copyDirectory(run, [...segments, name]);
    else await copyFile(run, [...segments, name], disposition);
  }
  const after = await at('copy', () => lstat(from));
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) throw failure('copy', 'source-changed');
  if (!sameEntries(admitted, await admittedEntries(run, segments, { first: false }))) throw failure('copy', 'source-changed');
}

// The sorted inventory paths missing from the source; throws required-store-missing when a required one is missing.
async function absentPaths(source) {
  const marker = await at('copy', () => existing(join(source, FORMAT_MARKER_FILE))) !== null;
  const absent = [];
  for (const { path, requirement } of EXACT_PATHS) {
    if (await at('copy', () => existing(join(source, path))) !== null) continue;
    if (requirement === 'always' || (marker && requirement === 'after-marker')) throw failure('copy', 'required-store-missing');
    absent.push(path);
  }
  return absent.sort();
}

const byPath = (left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

// Writes the manifest to a synced private temporary and renames it into place; `run.published` is set once the marker is
// visible, including after a rename that failed at an ambiguous point.
async function publishManifest(run, manifest) {
  const final = join(run.output, BACKUP_MANIFEST_FILE);
  const temporary = `${final}.${randomBytes(8).toString('hex')}.tmp`;
  const handle = await at('manifest', () => open(temporary, NEW_FILE, PRIVATE_FILE_MODE));
  try {
    await at('manifest', () => handle.writeFile(`${JSON.stringify(stampEvidence(manifest))}\n`));
    await settleFile(handle);
  } finally { await at('manifest', () => handle.close()); }
  await assertMode(temporary, (stat) => stat.isFile(), PRIVATE_FILE_MODE);
  try { await rename(temporary, final); } catch (error) {
    run.published = await existing(final).then((stat) => stat !== null, () => true);
    throw failure('rename', causeOf(error));
  }
  run.published = true;
}

async function writeSnapshot(run) {
  const absent = await absentPaths(run.source);
  await makePrivateDirectory(run, run.output);
  await copyDirectory(run, []);
  for (const directory of run.directories.toReversed()) await syncDirectory(directory, 'dir-sync');
  const files = run.files.toSorted(byPath);
  await publishManifest(run, { format: BACKUP_MANIFEST_FORMAT, statement: BACKUP_STATEMENT, createdAt: new Date().toISOString(),
    files, absent, unclassified: run.unclassified });
  await syncDirectory(run.output, 'output-sync');
  await syncDirectory(dirname(run.output), 'parent-sync');
  return { files: files.length, unclassified: run.unclassified };
}

// Resolves once `stdout` has taken `line`; rejects with the write's error. A stream reports a failed write to the callback and
// then as an 'error' event, so the listener stays on to keep that event from ending the process unhandled.
const writeLine = (stdout, line) => new Promise((resolve, reject) => {
  stdout.once('error', reject);
  stdout.write(line, (error) => (error ? reject(error) : resolve()));
});

/**
 * Copies the seller's allowlisted stores from the canonical `dataDirectory` into `output`, a new directory beside it, and writes
 * one JSON line to `stdout`: `{ format, manifest, files, unclassified }`. It reads seller.json bound to the directory, then
 * holds the seller state lock until every source database has closed. Resolves only after MANIFEST.json is published, the
 * output and its parent are synced, and the lock is released.
 * Rejects seller.json's own refusals and `seller_state_locked` unchanged; `backup_output_invalid{reason}` (`not-absolute`,
 * `exists`, `inside-data-directory`, `parent-missing`, `not-canonical-parent`) before anything is created;
 * `backup_failed{step, cause}` before the manifest is published; and `backup_durability_uncertain{step, cause}` once it is.
 * A source database that fails to close keeps the lock held for the rest of the process.
 */
export async function runBackup({ dataDirectory, output, stdout }) {
  await readBoundSellerConfig(dataDirectory);
  await assertNewOutput(output, dataDirectory);
  const lock = await acquireSellerBackupLock(dataDirectory);
  const run = { source: dataDirectory, output, files: [], directories: [], unclassified: 0, published: false, sourceCloseFailed: false };
  let summary;
  try {
    summary = await writeSnapshot(run);
  } catch (error) {
    if (!run.sourceCloseFailed) { try { lock.release(); } catch { /* the failure already being reported explains the run */ } }
    throw run.published ? uncertain(error) : error;
  }
  try { lock.release(); } catch (error) { throw uncertain({ step: 'lock-release', cause: causeOf(error) }); }
  try {
    await writeLine(stdout, `${JSON.stringify(stampEvidence({ format: BACKUP_MANIFEST_FORMAT, manifest: BACKUP_MANIFEST_FILE, ...summary }))}\n`);
  } catch (error) { throw uncertain({ step: 'response', cause: causeOf(error) }); }
}
