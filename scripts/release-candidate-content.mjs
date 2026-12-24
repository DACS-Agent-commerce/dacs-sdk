// The publishable-content check for release-candidate archives. A candidate archive holds only testnet packages packed from
// public source: no key, no env file, no internal host name and no report. Run as
// `node scripts/release-candidate-content.mjs <directory>` before any upload; it exits 0 when every `.tgz` in the directory
// passes, 1 when a problem is found and 2 when the directory argument is missing or is not a directory.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// A member is read whole only up to this size; a larger one is refused as unreadable.
const MEMBER_LIMIT_BYTES = 1024 * 1024;
const CORE_PACKAGE = "@kynesyslabs/dacs";
// The core archive's export every candidate must carry.
const WRITE_ATTEMPT_GUARD_EXPORT = "./write-attempt-guard";
const KEY_NAME = /^(?:.*\.(?:pem|key|p12|pfx|jks|keystore)|id_rsa.*|id_ed25519.*|keystore.*\.json)$/i;
const PRIVATE_KEY_HEADER = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/;
const URL_HOST = /[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@'"`<>]*@)?([a-z0-9.-]+)/gi;
const INTERNAL_SUFFIXES = [".internal", ".corp", ".lan", ".local", ".intranet", ".home.arpa"];
const PRIVATE_IPV4 = /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/;
const REPORT_DIRECTORIES = new Set(["report", "reports", ".scratch", ".fix-tmp"]);
const REPORT_MEMBER = /report[^/]*\.(?:md|txt|json|html|log)$/i;
const USAGE = "usage: node scripts/release-candidate-content.mjs <directory holding the candidate .tgz archives>";

const isEnvFile = (name) => name === ".env" || name.startsWith(".env.") || name.endsWith(".env");
const isInternalHost = (host) => INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix)) || PRIVATE_IPV4.test(host);
const hasInternalHost = (text) => [...text.matchAll(URL_HOST)].some(([, host]) => isInternalHost(host.toLowerCase().replace(/\.$/, "")));

function regularFiles(directory) {
  return readdirSync(directory, { recursive: true }).map(String).filter((path) => lstatSync(join(directory, path)).isFile()).sort();
}

// The problems of one member, read from the extracted tree under `root`.
function memberProblems(root, member) {
  const name = basename(member), kinds = [];
  if (KEY_NAME.test(name)) kinds.push("key");
  if (isEnvFile(name)) kinds.push("env-file");
  if (member.split("/").slice(0, -1).some((part) => REPORT_DIRECTORIES.has(part)) || REPORT_MEMBER.test(name)) kinds.push("report");
  if (statSync(join(root, member)).size > MEMBER_LIMIT_BYTES) return [...kinds, "unreadable"];
  // Every member, text or binary, is scanned as bytes decoded one to one.
  const text = readFileSync(join(root, member)).toString("latin1");
  if (!kinds.includes("key") && PRIVATE_KEY_HEADER.test(text)) kinds.push("key");
  if (hasInternalHost(text)) kinds.push("internal-host");
  return kinds;
}

// The core archive's manifest must export the write-attempt guard.
function exportProblems(root) {
  const manifest = JSON.parse(readFileSync(join(root, "package", "package.json"), "utf8"));
  return manifest.name === CORE_PACKAGE && !Object.hasOwn(manifest.exports ?? {}, WRITE_ATTEMPT_GUARD_EXPORT)
    ? [{ member: `package/package.json#exports["${WRITE_ATTEMPT_GUARD_EXPORT}"]`, kind: "missing-export" }] : [];
}

function archiveProblems(directory, archive) {
  const scratch = mkdtempSync(join(tmpdir(), "release-candidate-content-"));
  try {
    const listed = spawnSync("tar", ["-tzf", join(directory, archive)], { encoding: "utf8" });
    const extracted = listed.status === 0 && spawnSync("tar", ["-xzf", join(directory, archive), "-C", scratch], { encoding: "utf8" }).status === 0;
    if (!extracted) return [{ archive, member: null, kind: "unreadable" }];
    const members = regularFiles(scratch).map((path) => path.split(sep).join("/"));
    const problems = members.flatMap((member) => memberProblems(scratch, member).map((kind) => ({ archive, member, kind })));
    return [...problems, ...(members.includes("package/package.json") ? exportProblems(scratch).map((problem) => ({ archive, ...problem })) : [])];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Lists and extracts every `.tgz` archive in `directory` and resolves the array of problems found, each
 * `{ archive, member, kind }`, with `kind` one of 'key', 'env-file', 'internal-host', 'report', 'unreadable' (an archive tar
 * cannot list or extract, a member over 1 MiB, or a directory with no archive) and 'missing-export' (a core archive whose
 * manifest has no './write-attempt-guard' export). Resolves [] when every archive passes.
 */
export async function candidateContentProblems(directory) {
  const archives = readdirSync(directory).filter((name) => name.endsWith(".tgz")).sort();
  if (archives.length === 0) return [{ archive: null, member: null, kind: "unreadable" }];
  return archives.flatMap((archive) => archiveProblems(directory, archive));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const directory = process.argv[2];
  const isDirectory = (() => { try { return typeof directory === "string" && statSync(directory).isDirectory(); } catch { return false; } })();
  if (!isDirectory) {
    console.error(USAGE);
    process.exit(2);
  }
  const problems = await candidateContentProblems(directory);
  for (const { archive, member, kind } of problems) console.error(`release candidate content: ${kind}: ${archive ?? relative(process.cwd(), directory)}${member ? ` ${member}` : ""}`);
  if (problems.length > 0) process.exit(1);
  console.log(`release candidate content: ok (${readdirSync(directory).filter((name) => name.endsWith(".tgz")).length} archives)`);
}
