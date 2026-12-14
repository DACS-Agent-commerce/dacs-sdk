// Readers of the operator-supplied qualification evidence: one bounded, no-follow file reader, and the closed
// `<evidence>/results/` directory that holds exactly one canonical result record per required kind.
import { constants } from "node:fs";
import { join } from "node:path";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { QualificationEvidenceError, RESULT_RECORD_MAX_BYTES, resultFileName } from "./produce-qualification-manifest.mjs";
import { REQUIRED_QUALIFICATION_RESULTS } from "./qualification-manifest.mjs";

export { resultFileName };

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const RESULTS_DIRECTORY = "results";

const refusal = (code, message, cause) => new QualificationEvidenceError(code, message, cause === undefined ? undefined : { cause });
const sameNode = (one, other) => one.dev === other.dev && one.ino === other.ino;
const unchanged = (opened, read, after) => read.size === opened.size && read.mtimeMs === opened.mtimeMs && after.isFile() && sameNode(opened, after) && after.size === opened.size;

// Reads at most `buffer.length` bytes from the start of `handle`.
async function readInto(handle, buffer) {
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length;
}

/** Reads the regular file `path` through one handle opened without following a link, at most `maxBytes + 1` bytes; it
 * must keep its device, inode, size and modification time until a second `lstat`. Returns the bytes. Throws
 * `evidence_unsafe` (not a regular file, replaced or changed), `evidence_oversized`, or `evidence_unreadable` (cause
 * kept); a failed `close` is `evidence_unreadable` unless an earlier refusal already stands. */
export async function readNoFollowEvidence(fs, path, maxBytes) {
  let handle;
  let refused;
  let bytes;
  try {
    const leaf = await fs.lstat(path);
    if (!leaf.isFile()) throw refusal("evidence_unsafe", `${path} is not a regular file`);
    handle = await fs.open(path, READ_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || !sameNode(leaf, opened)) throw refusal("evidence_unsafe", `${path} was replaced before it was opened`);
    const buffer = Buffer.alloc(maxBytes + 1);
    const length = await readInto(handle, buffer);
    if (length > maxBytes) throw refusal("evidence_oversized", `${path} is over ${maxBytes} bytes`);
    const read = await handle.stat(), after = await fs.lstat(path);
    if (length !== opened.size || !unchanged(opened, read, after)) throw refusal("evidence_unsafe", `${path} changed while it was read`);
    bytes = buffer.subarray(0, length);
  } catch (error) {
    if (error instanceof QualificationEvidenceError) refused = error;
    else if (error?.code === "ELOOP") refused = refusal("evidence_unsafe", `${path} is a symbolic link`, error);
    else refused = refusal("evidence_unreadable", `${path} cannot be read: ${error?.message}`, error);
  }
  // The close runs outside the catch, so a failed close is translated rather than raised from a `finally`.
  let closeFailure;
  if (handle !== undefined) {
    try { await handle.close(); } catch (cause) { closeFailure = cause; }
  }
  if (refused !== undefined) throw refused;
  if (closeFailure !== undefined) throw refusal("evidence_unreadable", `${path} cannot be closed: ${closeFailure?.message}`, closeFailure);
  return bytes;
}

/** The required result kind whose record file is exactly `name`, or undefined for any other name. */
export function kindOfResultFile(name) {
  return REQUIRED_QUALIFICATION_RESULTS.find((kind) => resultFileName(kind) === name);
}

/** Admits result record bytes: at most RESULT_RECORD_MAX_BYTES, an object, exactly its own canonical JSON. Returns
 * `{record, bytes, contentSha256}`, the digest of the bytes. Throws `evidence_oversized` or `result_record_invalid`. */
export function parseResultRecord(bytes) {
  if (bytes.length > RESULT_RECORD_MAX_BYTES) throw refusal("evidence_oversized", `a result record is over ${RESULT_RECORD_MAX_BYTES} bytes`);
  let record;
  try { record = admitRawJson(bytes, { maxBytes: RESULT_RECORD_MAX_BYTES }); } catch (cause) { throw refusal("result_record_invalid", "a result record is not admissible JSON", cause); }
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw refusal("result_record_invalid", "a result record is not an object");
  if (!Buffer.from(canonicalize(record), "utf8").equals(bytes)) throw refusal("result_record_invalid", "a result record is not its canonical bytes");
  return { record, bytes: Buffer.from(bytes), contentSha256: sha256Hex(bytes) };
}

/** Reads `<evidenceDirectory>/results/`: exactly one record file per required kind and nothing else. Returns
 * `[{kind, record, bytes, contentSha256}]` in REQUIRED_QUALIFICATION_RESULTS order. Throws `result_entry_unexpected`,
 * `result_missing`, `result_kind_mismatch` (a record of another kind than its file's) and the reader and parse codes. */
export async function readResultRecords(evidenceDirectory, fs) {
  const directory = join(evidenceDirectory, RESULTS_DIRECTORY);
  let names;
  try { names = await fs.readdir(directory, REQUIRED_QUALIFICATION_RESULTS.length); } catch (cause) {
    throw refusal("evidence_unreadable", `${directory} cannot be listed`, cause);
  }
  if (names.length > REQUIRED_QUALIFICATION_RESULTS.length) throw refusal("result_entry_unexpected", `${directory} holds more entries than result kinds`);
  const unexpected = names.find((name) => kindOfResultFile(name) === undefined);
  if (unexpected !== undefined) throw refusal("result_entry_unexpected", `${join(directory, unexpected)} is not a result record file`);
  const missing = REQUIRED_QUALIFICATION_RESULTS.find((kind) => !names.includes(resultFileName(kind)));
  if (missing !== undefined) throw refusal("result_missing", `${directory} has no ${missing} result`);
  const records = [];
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
    const parsed = parseResultRecord(await readNoFollowEvidence(fs, join(directory, resultFileName(kind)), RESULT_RECORD_MAX_BYTES));
    if (parsed.record.kind !== kind) throw refusal("result_kind_mismatch", `the ${resultFileName(kind)} record is of kind ${String(parsed.record.kind)}`);
    records.push({ kind, ...parsed });
  }
  return records;
}
