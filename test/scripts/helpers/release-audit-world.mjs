// The seven retained SDK dependency graphs as the gated publish job leaves them before its dependency audit: a release
// set of five packed archives with SBOM files and provenance, one retained SBOM consumer per package, both strict-consume
// receipts, and the environment carrying a qualification manifest that records every graph identity. Every release
// depends on `dep-a`, which depends on `vuln`, so an advisory on `vuln` is transitive and one on `dep-a` is direct.
// Also a recording `npm` that answers each audit from a reply chosen by the consumer's package name.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { dependencyGraphIdentity } from "../../../scripts/qualification-manifest.mjs";
import { packages, plannedVersion, RELEASE_PACKAGE_LABELS } from "../../../scripts/release-checks.mjs";
import { admissionFixture } from "./release-admission-fixture.mjs";

export const NAMES = packages.map(({ name }) => name);
export const PHASE_RELEASES = { "without-native": NAMES.slice(0, 3), "with-native": NAMES };
export const SEVEN = [...NAMES.map((name) => `sbom:${name}`), "consume:without-native", "consume:with-native"];
const SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const DEPENDENCY = { "dep-a": "^1.0.0" };
const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A gzip tar holding only `manifest` as package/package.json, in the header form npm pack writes. */
export function packedArchive(manifest) {
  const body = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0);
  header.write("0000644\0", 100);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\u000000", 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]));
}

/** npm audit's report for `advisories` ({name, id, severity, range}), in the shape npm 11 writes. */
export function auditReport(advisories) {
  const vulnerabilities = {};
  for (const { name, id, severity, range } of advisories) {
    const entry = vulnerabilities[name] ??= { name, severity, isDirect: false, via: [], effects: [], range, nodes: [], fixAvailable: false };
    entry.via.push({ source: 1, name, dependency: name, title: "test advisory", url: `https://github.com/advisories/${id}`, severity, cwe: [], cvss: {}, range });
    if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(entry.severity)) entry.severity = severity;
  }
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  for (const { severity } of Object.values(vulnerabilities)) counts[severity] += 1;
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { ...counts, total: Object.keys(vulnerabilities).length } } };
}

// The lock of a consumer named `name` with `releases` installed at its root, each with dep-a and vuln below it.
function lockOf(name, releases, archives) {
  const root = { name, version: "1.0.0", dependencies: Object.fromEntries(releases.map((release) => [release, `file:../${release}.tgz`])) };
  const entries = { "": root };
  for (const release of releases) {
    entries[`node_modules/${release}`] = { version: plannedVersion, resolved: `file:../${release}.tgz`, integrity: archives[release].integrity, dependencies: DEPENDENCY };
  }
  entries["node_modules/dep-a"] = { version: "1.0.0", resolved: "https://registry.npmjs.org/dep-a/-/dep-a-1.0.0.tgz", integrity: integrityOf("TEST dep-a"), dependencies: { vuln: "^1.0.0" } };
  entries["node_modules/vuln"] = { version: "1.0.0", resolved: "https://registry.npmjs.org/vuln/-/vuln-1.0.0.tgz", integrity: integrityOf("TEST vuln") };
  return { name, version: "1.0.0", lockfileVersion: 3, requires: true, packages: entries };
}

const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

/**
 * Writes the seven graphs under `root`: `release-set/` (archives, SBOM files, provenance, `sbom-consumers/<label>/`) and
 * `receipts/<phase>/`. Returns the paths, the archives, each graph's lock and identity, the provenance, `retained(graph)`
 * (the directory of a graph's retained manifest and lock) and the `environment(edit)` that carries the manifest;
 * `edit(pieces)` changes the manifest pieces before the manifest is assembled, so the written files stay.
 */
export function auditWorld(root) {
  const releaseSet = join(root, "release-set"), receipts = join(root, "receipts");
  const archives = Object.fromEntries(NAMES.map((name) => {
    const bytes = packedArchive({ name, version: plannedVersion, dependencies: DEPENDENCY });
    return [name, { bytes, integrity: integrityOf(bytes) }];
  }));
  const admitted = NAMES.map((name) => ({ name, version: plannedVersion, integrity: archives[name].integrity }));
  const locks = {};
  for (const name of NAMES) locks[`sbom:${name}`] = lockOf(`sbom-${RELEASE_PACKAGE_LABELS[name]}`, [name], archives);
  for (const [phase, releases] of Object.entries(PHASE_RELEASES)) locks[`consume:${phase}`] = lockOf(`consume-${phase}`, releases, archives);
  const graphs = Object.fromEntries(SEVEN.map((graph) => [graph, dependencyGraphIdentity(locks[graph], admitted)]));
  const pieces = (edit) => (base) => {
    for (const name of NAMES) base.archives[name].bytes = archives[name].bytes;
    Object.assign(base.manifest.dependencyGraphs, graphs);
    edit(base);
  };
  const environment = (edit = () => {}) => admissionFixture({ edit: pieces(edit) }).environment;
  const fixture = admissionFixture({ edit: pieces(() => {}) });
  mkdirSync(releaseSet, { recursive: true });
  for (const name of NAMES) {
    const recorded = fixture.provenance.packages[name], label = RELEASE_PACKAGE_LABELS[name];
    recorded.sbomGraph = graphs[`sbom:${name}`];
    writeFileSync(join(releaseSet, recorded.filename), archives[name].bytes);
    writeFileSync(join(releaseSet, recorded.sbom), fixture.sbomFiles[name]);
    const lock = locks[`sbom:${name}`];
    writeJson(join(releaseSet, "sbom-consumers", label, "package.json"), { name: lock.name, version: "1.0.0", dependencies: lock.packages[""].dependencies });
    writeJson(join(releaseSet, "sbom-consumers", label, "package-lock.json"), lock);
  }
  writeJson(join(releaseSet, "release-provenance.json"), fixture.provenance);
  for (const [phase, releases] of Object.entries(PHASE_RELEASES)) {
    const lock = locks[`consume:${phase}`], directory = join(receipts, phase);
    writeJson(join(directory, "package.json"), { name: lock.name, version: "1.0.0", dependencies: lock.packages[""].dependencies });
    writeJson(join(directory, "package-lock.json"), lock);
    writeJson(join(directory, "receipt.json"), { node: fixture.manifest.toolchain.node, npm: fixture.manifest.toolchain.npm, platform: process.platform,
      arch: process.arch, artifacts: releases.map((name) => ({ name, version: plannedVersion, sha512: createHash("sha512").update(archives[name].bytes).digest("hex") })),
      resolved: lock.packages });
  }
  // The directory holding `graph`'s retained manifest and lock.
  const retained = (graph) => (graph.startsWith("sbom:") ? join(releaseSet, "sbom-consumers", RELEASE_PACKAGE_LABELS[graph.slice("sbom:".length)])
    : join(receipts, graph.slice("consume:".length)));
  return { root, releaseSet, receipts, archives, locks, graphs, provenance: fixture.provenance, environment, retained };
}

/** The consumer package name of `graph` in the world, which the recording npm keys its replies by. */
export const consumerName = (graph) => (graph.startsWith("sbom:") ? `sbom-${RELEASE_PACKAGE_LABELS[graph.slice("sbom:".length)]}` : graph.replace(":", "-"));

/** The affected tuple of `id` for `releasePackage` at `location`@1.0.0 in `graph`. */
export const affectedTuple = (id, graph, releasePackage, location = "node_modules/vuln") => ({ id, graph, releasePackage, location, version: "1.0.0" });

/** Every affected tuple an advisory `id` on `vuln` makes across the seven graphs. */
export const everyVulnTuple = (id) => SEVEN.flatMap((graph) => (graph.startsWith("sbom:") ? [graph.slice("sbom:".length)] : PHASE_RELEASES[graph.slice("consume:".length)])
  .map((release) => affectedTuple(id, graph, release)));

let globalRoot;
// The real npm's global root, which the advisory reader loads npm's own semver from.
const npmGlobalRoot = () => (globalRoot ??= execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim());

/**
 * Writes a recording `npm` into `directory/bin` and returns `{PATH, calls()}`. Each call appends `{args, cwd, files,
 * lockSha256}` to the log; `npm root` answers the real npm's global root, and an audit answers with `replies[<consumer name>]` or `replies.default`: `{stdout, exitCode,
 * stderr, rewriteLock, removeLock}` where `rewriteLock` appends a newline to the lock and `removeLock` deletes it before
 * answering.
 */
export function recordingNpm(directory, replies) {
  const bin = join(directory, "bin"), log = join(directory, "npm-calls.jsonl"), answers = join(directory, "npm-replies.json");
  mkdirSync(bin, { recursive: true });
  writeFileSync(answers, JSON.stringify(replies));
  writeFileSync(join(bin, "npm-recorder.mjs"), `import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
const lock = existsSync("package-lock.json") ? readFileSync("package-lock.json") : null;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: readdirSync(".").sort(),
  lockSha256: lock && createHash("sha256").update(lock).digest("hex") }) + "\\n");
if (process.argv[2] === "root") { process.stdout.write(${JSON.stringify(`${npmGlobalRoot()}\n`)}); process.exit(0); }
const replies = JSON.parse(readFileSync(${JSON.stringify(answers)}, "utf8"));
const name = existsSync("package.json") ? JSON.parse(readFileSync("package.json", "utf8")).name : "";
const reply = replies[name] ?? replies.default;
if (reply.rewriteLock) appendFileSync("package-lock.json", "\\n");
if (reply.removeLock) unlinkSync("package-lock.json");
process.stderr.write(reply.stderr ?? "");
process.stdout.write(reply.stdout, () => { process.exitCode = reply.exitCode; });
`);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "npm-recorder.mjs")}" "$@"\n`);
  chmodSync(join(bin, "npm"), 0o700);
  return {
    PATH: [bin, dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
  };
}

/** A reply that writes `report` with npm's exit code for it at the low audit level, or `exitCode` when given. */
export const reportReply = (report, exitCode) => ({ stdout: JSON.stringify(report),
  exitCode: exitCode ?? (Object.entries(report.metadata.vulnerabilities).some(([severity, count]) => severity !== "info" && severity !== "total" && count > 0) ? 1 : 0) });

export { sha256 };
