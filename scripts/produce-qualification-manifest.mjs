// Crash-safe, exclusive publication of qualification evidence.
//
// Every entry is published by linking a synchronized staging file to its final name. The link fails
// if the name exists, so the file system decides which of two producers wins a name, and no lock
// file is left behind by a crash. Both link outcomes synchronize the target directory, and every
// directory's parent is synchronized after the directory is ensured.
//
// This module imports Node built-ins only, so it loads without the built SDK; publishing a run record
// loads the canonical encoder when it is called. Run directly, it is the qualification runner's
// `produce-manifest` command.
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STAGING_PREFIX = ".staging-";
const INDEX_DIRECTORY = "index";
const MANIFESTS_DIRECTORY = "manifests";
const RUNS_DIRECTORY = "runs";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_KIND_LENGTH = 64;
const READ_EXISTING_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The largest result record or run record file, in bytes. */
export const RESULT_RECORD_MAX_BYTES = 32 * 1024;
/** The two plugins whose candidate installs and regression runs the qualification records. */
export const PLUGIN_NAMES = Object.freeze(["http-mcp", "stdio"]);
/** The largest retained plugin `package.json`, in bytes. */
export const PLUGIN_PACKAGE_MAX_BYTES = 256 * 1024;

/** The file name of the record of result `kind`: the kind percent-encoded, then `.json`. */
export const resultFileName = (kind) => `${encodeURIComponent(kind)}.json`;

/** A refused publication or qualification input. `code` is the refusal code: `result_content_changed`,
 * `evidence_sync_failed`, `evidence_write_failed`, `run_id_invalid`, `run_record_invalid` and
 * `run_record_conflict` here; `qualification_usage`, `plugin_graph_input_invalid` and
 * `graph_receipt_conflict` in the qualification commands; and the readers' and producer's own codes.
 * `cause` holds the underlying error when there is one. */
export class QualificationEvidenceError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "QualificationEvidenceError";
    this.code = code;
  }
}

/** The file operations the publisher and the evidence readers use, bound to `node:fs/promises`.
 * `open` returns a handle with `close()`; `lstat` does not follow a link at the leaf; `readFile(path,
 * maxBytes, options)` returns at most `maxBytes` bytes of a regular file and refuses a link at the leaf only
 * when `noFollow` is set. `readdir(path, maxEntries)` returns at
 * most `maxEntries + 1` names, so a caller can tell a directory over its bound. */
export const nodeEvidenceFs = {
  open: (path, flags) => fsPromises.open(path, flags),
  lstat: (path) => fsPromises.lstat(path),
  write: (handle, bytes) => handle.writeFile(bytes),
  fsync: (handle) => handle.sync(),
  link: (existing, path) => fsPromises.link(existing, path),
  unlink: (path) => fsPromises.unlink(path),
  mkdir: (path) => fsPromises.mkdir(path),
  async readFile(path, maxBytes, { noFollow = false } = {}) {
    const handle = await fsPromises.open(path, noFollow ? READ_EXISTING_FLAGS : "r");
    try {
      if (!(await handle.stat()).isFile()) throw new Error(`${path} is not a regular file`);
      const buffer = Buffer.alloc(maxBytes);
      let length = 0;
      while (length < maxBytes) {
        const { bytesRead } = await handle.read(buffer, length, maxBytes - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return buffer.subarray(0, length);
    } finally { await handle.close(); }
  },
  async readdir(path, maxEntries) {
    const names = [];
    // Leaving the loop closes the directory.
    for await (const entry of await fsPromises.opendir(path)) {
      names.push(entry.name);
      if (names.length > maxEntries) break;
    }
    return names;
  },
};

/** Resolves a command context: `stdout`, `stderr`, `fs`, `env` and the clock `now` (epoch milliseconds)
 * default to the process's own; every other member is passed through as it is. Returns a new object. */
export function resolveQualificationContext(context = {}) {
  return {
    ...context,
    stdout: context.stdout ?? process.stdout,
    stderr: context.stderr ?? process.stderr,
    fs: context.fs ?? nodeEvidenceFs,
    env: context.env ?? process.env,
    now: context.now ?? (() => Date.now()),
  };
}

async function guarded(code, action, operation) {
  try { return await operation(); } catch (cause) {
    if (cause instanceof QualificationEvidenceError) throw cause;
    throw new QualificationEvidenceError(code, `${action} failed: ${cause.message}`, { cause });
  }
}

/**
 * Creates a publisher over the file operations `fs`. Each publisher is one invocation: its staging
 * files are `.staging-<invocationId>-<n>`, and it removes only those. Staging files of other
 * invocations may belong to a live producer and are never read, linked or removed.
 * Call `ensureDirectories` before publishing.
 */
export function createEvidencePublisher(fs, invocationId = randomUUID()) {
  let stagingCount = 0;

  async function syncDirectory(path) {
    await guarded("evidence_sync_failed", `synchronizing ${path}`, async () => {
      const handle = await fs.open(path, "r");
      try { await fs.fsync(handle); } finally { await handle.close(); }
    });
  }

  async function ensureDirectory(path) {
    await guarded("evidence_write_failed", `creating ${path}`, async () => {
      try { await fs.mkdir(path); } catch (error) { if (error.code !== "EEXIST") throw error; }
    });
    // Synchronized whether or not this run created it: an earlier run may have died before its sync.
    await syncDirectory(dirname(path));
  }

  async function writeStagingFile(directory, bytes) {
    const path = join(directory, `${STAGING_PREFIX}${invocationId}-${stagingCount++}`);
    const handle = await guarded("evidence_write_failed", `creating ${path}`, () => fs.open(path, "wx"));
    try {
      await guarded("evidence_write_failed", `writing ${path}`, () => fs.write(handle, bytes));
      await guarded("evidence_sync_failed", `synchronizing ${path}`, () => fs.fsync(handle));
    } catch (error) {
      await removeOwnFile(path);
      throw error;
    } finally { await handle.close().catch(() => {}); }
    return path;
  }

  // A file that cannot be removed is left for the manual removal in the runbook; it must not hide the
  // outcome of the publication.
  async function removeOwnFile(path) {
    await fs.unlink(path).catch(() => {});
  }

  async function linkOrReadExisting(staging, finalPath, bytes) {
    try {
      await fs.link(staging, finalPath);
      return undefined;
    } catch (cause) {
      if (cause.code !== "EEXIST") {
        throw new QualificationEvidenceError("evidence_write_failed", `linking ${finalPath} failed: ${cause.message}`, { cause });
      }
    }
    // One byte more than the new entry: an existing entry of any other length differs.
    return guarded("evidence_write_failed", `reading ${finalPath}`, () => fs.readFile(finalPath, bytes.length + 1, { noFollow: true }));
  }

  async function publishExclusive(directory, name, bytes) {
    const staging = await writeStagingFile(directory, bytes);
    try {
      const existing = await linkOrReadExisting(staging, join(directory, name), bytes);
      if (existing !== undefined && !existing.equals(bytes)) return { outcome: "different", existing };
      await syncDirectory(directory);
      return { outcome: existing === undefined ? "created" : "identical" };
    } finally { await removeOwnFile(staging); }
  }

  return {
    /** Creates `<evidenceDirectory>`, its `index` and its `manifests` directory, and synchronizes each
     * parent. Throws `evidence_write_failed` or `evidence_sync_failed`. */
    async ensureDirectories(evidenceDirectory) {
      await ensureDirectory(evidenceDirectory);
      await ensureDirectory(join(evidenceDirectory, INDEX_DIRECTORY));
      await ensureDirectory(join(evidenceDirectory, MANIFESTS_DIRECTORY));
    },

    /** Creates the directory `path` if it is missing and synchronizes its parent, also when it was
     * already there. Throws `evidence_write_failed` or `evidence_sync_failed`. */
    ensureDirectory,

    /**
     * Publishes `bytes` as `<directory>/<name>` if the name is free. Returns `{ outcome: "created" }`
     * once the name is linked and the directory synchronized; `{ outcome: "identical" }` when the name
     * holds exactly these bytes, after synchronizing the directory (another producer may have linked
     * it and not yet synchronized); or `{ outcome: "different", existing }` with the bytes already
     * there, which are left as they are. Throws `evidence_write_failed` or `evidence_sync_failed`.
     */
    publishExclusive,

    /**
     * Records that result `id` has content hash `contentSha256` in
     * `<evidenceDirectory>/index/<sha256(id)>.json`. Returns `{ outcome: "created" | "identical" }`
     * after the entry is durable. Throws `result_content_changed` when the id already holds another
     * hash, `evidence_write_failed` when the existing entry is not one this producer wrote, and
     * `evidence_sync_failed` when a synchronization fails.
     */
    async publishIndexAssociation(evidenceDirectory, id, contentSha256) {
      const name = `${createHash("sha256").update(id).digest("hex")}.json`;
      const directory = join(evidenceDirectory, INDEX_DIRECTORY);
      const result = await publishExclusive(directory, name, Buffer.from(JSON.stringify({ id, contentSha256 })));
      if (result.outcome !== "different") return result;
      const recorded = parseIndexEntry(result.existing);
      if (recorded?.id !== id || recorded.contentSha256 === contentSha256) {
        throw new QualificationEvidenceError("evidence_write_failed", `index entry ${name} is not an entry this producer wrote for the id`);
      }
      throw new QualificationEvidenceError("result_content_changed", `result ${id} is already recorded with different content`);
    },
  };
}

// The canonical bytes of a run record: an object with a `kind` of 1 to 64 characters, encodable and
// within the result record limit, so the producer's reader can read it back.
function runRecordBytes(record, canonicalize) {
  const invalid = (message, cause) => new QualificationEvidenceError("run_record_invalid", message, cause === undefined ? undefined : { cause });
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw invalid("a run record must be an object");
  if (typeof record.kind !== "string" || record.kind.length === 0 || record.kind.length > MAX_KIND_LENGTH) {
    throw invalid(`a run record needs a kind of 1 to ${MAX_KIND_LENGTH} characters`);
  }
  let bytes;
  try { bytes = Buffer.from(canonicalize(record), "utf8"); } catch (cause) { throw invalid("the run record has no canonical JSON form", cause); }
  if (bytes.length > RESULT_RECORD_MAX_BYTES) throw invalid(`the run record is over ${RESULT_RECORD_MAX_BYTES} bytes`);
  return bytes;
}

/** Publishes `record` once, durably and exclusively, as `<evidenceDirectory>/runs/<runId>/<resultFileName(kind)>`; it
 * grants nothing until the producer admits it. Resolves `{path, contentSha256, outcome}` (`created`, or `identical` after
 * a directory sync). Throws `run_id_invalid` and `run_record_invalid` before any file operation, `run_record_conflict`
 * when the file holds other bytes (left as they are), and the publisher's codes. Needs the built SDK. */
export async function publishRunRecord(publisher, evidenceDirectory, runId, record) {
  const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
  if (typeof runId !== "string" || !RUN_ID.test(runId) || runId === "." || runId === "..") {
    throw new QualificationEvidenceError("run_id_invalid", `run id ${String(runId)} is not 1 to 64 letters, digits, dots, dashes or underscores`);
  }
  const bytes = runRecordBytes(record, canonicalize);
  const runs = join(evidenceDirectory, RUNS_DIRECTORY);
  const directory = join(runs, runId);
  const name = resultFileName(record.kind);
  await publisher.ensureDirectories(evidenceDirectory);
  await publisher.ensureDirectory(runs);
  await publisher.ensureDirectory(directory);
  const { outcome } = await publisher.publishExclusive(directory, name, bytes);
  if (outcome === "different") throw new QualificationEvidenceError("run_record_conflict", `${join(directory, name)} already holds another record; it is left as it was`);
  return { path: join(directory, name), contentSha256: createHash("sha256").update(bytes).digest("hex"), outcome };
}

function parseIndexEntry(bytes) {
  try {
    const entry = JSON.parse(bytes.toString("utf8"));
    return typeof entry?.id === "string" && SHA256_HEX.test(entry.contentSha256) ? entry : undefined;
  } catch { return undefined; }
}

// The runner imports this module, so it is imported lazily and not awaited here: a module-level await
// on a module that imports this one would never settle.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  import("./run-qualification.mjs")
    .then(({ main }) => main(["produce-manifest", ...process.argv.slice(2)]))
    .then((code) => { process.exitCode = code; }, (error) => { console.error(error); process.exitCode = 1; });
}
