// The record writer for release-candidate archives: `node scripts/release-candidate-records.mjs <directory> <sourceCommit>`
// writes `<directory>/candidate-records.json` naming the core, client and node archives it holds. It writes nothing and exits 1
// on any other archive set, an unreadable archive or a source commit that is not 40 lowercase hex characters.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The candidate packages, in record order. */
const CANDIDATES = ["@kynesyslabs/dacs", "@kynesyslabs/dacs-client", "@kynesyslabs/dacs-node"];
const SOURCE_COMMIT = /^[0-9a-f]{40}$/;
export const RECORDS_FILE = "candidate-records.json";

// The archive's own manifest, read from its untouched bytes.
function manifestOf(directory, archive) {
  const read = spawnSync("tar", ["-xzOf", join(directory, archive), "package/package.json"], { encoding: "utf8" });
  if (read.status !== 0) throw new Error(`release candidate records: ${archive} is unreadable`);
  return JSON.parse(read.stdout);
}

/**
 * Writes `candidate-records.json` in `directory` and returns `{ sourceCommit, records }`: one record for each of the core,
 * client and node archives, in that order, each exactly `{ name, version, integrity, archive }`, where `name` and `version`
 * come from the archive's `package/package.json`, `integrity` is `sha512-<base64>` of the archive bytes and `archive` is its
 * file name in the directory. Throws, writing nothing, unless `sourceCommit` is 40 lowercase hex characters and the directory
 * holds exactly the three candidate `.tgz` archives, each readable.
 */
export function writeCandidateRecords(directory, sourceCommit) {
  if (typeof sourceCommit !== "string" || !SOURCE_COMMIT.test(sourceCommit)) throw new TypeError("release candidate records: sourceCommit must be 40 lowercase hex characters");
  const archives = readdirSync(directory).filter((name) => name.endsWith(".tgz"));
  const read = archives.map((archive) => ({ archive, manifest: manifestOf(directory, archive) }));
  const names = read.map(({ manifest }) => manifest.name).sort();
  if (archives.length !== CANDIDATES.length || names.join() !== [...CANDIDATES].sort().join()) {
    throw new Error(`release candidate records: expected exactly the archives of ${CANDIDATES.join(", ")}, found ${archives.join(", ") || "none"}`);
  }
  const records = CANDIDATES.map((name) => {
    const { archive, manifest } = read.find((entry) => entry.manifest.name === name);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(join(directory, archive))).digest("base64")}`;
    return { name, version: manifest.version, integrity, archive };
  });
  const written = { sourceCommit, records };
  writeFileSync(join(directory, RECORDS_FILE), `${JSON.stringify(written, null, 2)}\n`);
  return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    writeCandidateRecords(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
