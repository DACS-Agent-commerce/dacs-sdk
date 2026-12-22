import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { RECORDS_FILE, writeCandidateRecords } from "../../scripts/release-candidate-records.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/release-candidate-records.mjs", import.meta.url));
const workflow = parse(readFileSync(new URL("../../.github/workflows/package-artifact.yml", import.meta.url), "utf8"));
const SOURCE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GZIP_MTIME_BYTE = 4;
const CANDIDATES = [["node.tgz", "@kynesyslabs/dacs-node", "0.3.0"], ["core.tgz", "@kynesyslabs/dacs", "0.1.0"], ["client.tgz", "@kynesyslabs/dacs-client", "0.2.0"]];

// Writes one archive made with `tar -czf` holding only `package/package.json` for `name` and `version`.
function archive(directory, file, name, version) {
  const source = mkdtempSync(join(tmpdir(), "TEST-release-candidate-record-source-"));
  mkdirSync(join(source, "package"));
  writeFileSync(join(source, "package", "package.json"), JSON.stringify({ name, version }));
  const packed = spawnSync("tar", ["-czf", join(directory, file), "-C", source, "package"], { encoding: "utf8" });
  rmSync(source, { recursive: true, force: true });
  assert.equal(packed.status, 0, packed.stderr);
}
// A temporary directory holding the archives of `candidates` (by default the three, written in a shuffled order).
function directoryOf(t, candidates = CANDIDATES) {
  const directory = mkdtempSync(join(tmpdir(), "TEST-release-candidate-records-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [file, name, version] of candidates) archive(directory, file, name, version);
  return directory;
}
const sha512 = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const command = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("the candidate record writer lists the core, client and node archives in that order with their names, versions, sha512 integrity values, archive paths and the source commit, and refuses a missing, extra or unreadable archive", t => {
  const directory = directoryOf(t);
  const returned = writeCandidateRecords(directory, SOURCE_COMMIT);
  const written = JSON.parse(readFileSync(join(directory, RECORDS_FILE), "utf8"));
  assert.deepEqual(written, returned);
  const expected = [["core.tgz", "@kynesyslabs/dacs", "0.1.0"], ["client.tgz", "@kynesyslabs/dacs-client", "0.2.0"], ["node.tgz", "@kynesyslabs/dacs-node", "0.3.0"]]
    .map(([file, name, version]) => ({ name, version, integrity: sha512(readFileSync(join(directory, file))), archive: file }));
  assert.deepEqual(written, { sourceCommit: SOURCE_COMMIT, records: expected });
  for (const record of written.records) assert.deepEqual(Object.keys(record), ["name", "version", "integrity", "archive"]);
  // One changed byte of one archive changes that archive's integrity only. The byte is in the gzip header's modification
  // time (bytes 4 to 7), so the archive stays readable.
  const client = readFileSync(join(directory, "client.tgz"));
  client[GZIP_MTIME_BYTE] ^= 1;
  writeFileSync(join(directory, "client.tgz"), client);
  const rerun = writeCandidateRecords(directory, SOURCE_COMMIT);
  assert.deepEqual(rerun.records.map(record => record.integrity), [expected[0].integrity, sha512(client), expected[2].integrity]);

  // A missing, a fourth or an unreadable archive: the command and the function refuse and write no records file.
  const unreadable = directoryOf(t, CANDIDATES.slice(0, 2));
  writeFileSync(join(unreadable, "client.tgz"), "TEST not an archive");
  const fourth = directoryOf(t);
  archive(fourth, "extra.tgz", "@kynesyslabs/dacs-extra", "0.4.0");
  for (const [label, refused] of [["missing", directoryOf(t, CANDIDATES.slice(1))], ["fourth", fourth], ["unreadable", unreadable]]) {
    assert.throws(() => writeCandidateRecords(refused, SOURCE_COMMIT), Error, label);
    assert.equal(command(refused, SOURCE_COMMIT).status, 1, label);
    assert.equal(existsSync(join(refused, RECORDS_FILE)), false, `${label}: no records file`);
  }
  // A source commit that is not 40 lowercase hex characters: refused through both the command and the function, nothing written.
  for (const sourceCommit of [SOURCE_COMMIT.slice(0, 12), SOURCE_COMMIT.toUpperCase(), "refs/heads/main", ""]) {
    const clean = directoryOf(t);
    assert.throws(() => writeCandidateRecords(clean, sourceCommit), TypeError, sourceCommit);
    assert.equal(command(clean, sourceCommit).status, 1, sourceCommit);
    assert.equal(existsSync(join(clean, RECORDS_FILE)), false, `${sourceCommit}: no records file`);
  }
  // The workflow writes the records before it checks the content and before it uploads.
  const steps = workflow.jobs["release-candidate"].steps.map(step => step.run ?? step.uses ?? "");
  const records = steps.findIndex(run => run.includes("scripts/release-candidate-records.mjs")), content = steps.findIndex(run => run.includes("scripts/release-candidate-content.mjs"));
  assert.ok(records >= 0 && records < content, "the record step runs before the content check");
});
