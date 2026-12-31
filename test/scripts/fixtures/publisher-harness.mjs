// Test-only harness: runs scripts/publish-release-set.mjs as a child process against registry-double.mjs (the registry and
// the node the packaged signed deployment record names) and a stub npm that records its calls.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { assertNodeCurrentForPublication, createReleaseNodeReader, dependencyGraphIdentity, readAdmittedManifestFromEnvironment } from "../../../scripts/qualification-manifest.mjs";
import { createReleaseNodeFixture } from "../../helpers/release-node-fixture.mjs";
import { admissionFixture } from "../helpers/release-admission-fixture.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const registryDouble = join(repoRoot, "test/scripts/fixtures/registry-double.mjs");
export const PLANNED = "0.1.0-alpha.4.1";
export const CORE = "@kynesyslabs/dacs";
export const HOST = "@kynesyslabs/dacs-node";
export const CLIENT = "@kynesyslabs/dacs-client";
export const SELLER = "@kynesyslabs/dacs-seller";
export const GENERATOR = "create-dacs-agent";
export const FIVE = [CORE, HOST, CLIENT, SELLER, GENERATOR];
const NODE = await createReleaseNodeFixture();
/** The virtual wall-clock time at which the registry double starts the publisher: shortly after the signed record's observation. */
export const CLOCK_START_MS = NODE.clock.now();
/** The publication credential the child receives; the final install must not see it. */
export const PUBLISH_CREDENTIAL = "TEST-publish-credential";
/** The external package every default final install lock holds besides the five. */
export const EXTERNAL = "node_modules/test-external";

const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
const lines = (path) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

// The stub npm. An install appends its arguments and the credential it sees to install.log, then answers as install-mode
// says: "fail", "signal", "hang", "flood" (more output than the command limit), "symlink" (links the lock instead of
// writing it), otherwise it copies final-lock.json, when
// present, to its working directory. A publish whose arguments contain NPM_FAIL_ON exits 1 before it is recorded, as a
// failed publish leaves no release.
const STUB_NPM = `#!/bin/sh
if [ "$1" = install ]; then
  echo "$* userconfig=$npm_config_userconfig credential=\${NODE_AUTH_TOKEN:-none}" >> "$REGISTRY_DOUBLE_DIR/install.log"
  echo "npm install" >> "$REGISTRY_DOUBLE_DIR/fetch.log"
  mode=ok
  [ -f "$REGISTRY_DOUBLE_DIR/install-mode" ] && mode=$(cat "$REGISTRY_DOUBLE_DIR/install-mode")
  case "$mode" in
    fail) echo "npm error code E404" >&2; exit 1 ;;
    signal) kill -9 $$ ;;
    flood) head -c 33554433 /dev/zero; exit 0 ;;
    hang) echo $$ > "$REGISTRY_DOUBLE_DIR/hung.pid"; : > "$REGISTRY_DOUBLE_DIR/hung"; exec sleep 600 ;;
    symlink) ln -s "$REGISTRY_DOUBLE_DIR/final-lock.json" package-lock.json ;;
    *) if [ -f "$REGISTRY_DOUBLE_DIR/final-lock.json" ]; then cp "$REGISTRY_DOUBLE_DIR/final-lock.json" package-lock.json; fi ;;
  esac
  exit 0
fi
if [ -n "$NPM_FAIL_ON" ]; then case "$*" in *"$NPM_FAIL_ON"*) exit 1;; esac; fi
echo "$@" >> "$REGISTRY_DOUBLE_DIR/npm.log"
mode=ok
mode_file="$REGISTRY_DOUBLE_DIR/mode.$(basename "$2")"
[ -f "$mode_file" ] && mode=$(cat "$mode_file")
case "$mode" in
  hang) echo $$ > "$REGISTRY_DOUBLE_DIR/hung.pid"; : > "$REGISTRY_DOUBLE_DIR/hung"; exec sleep 600 ;;
  auth) echo "npm error code ENEEDAUTH" >&2; exit 1 ;;
  ack-lost) echo "$2" >> "$REGISTRY_DOUBLE_DIR/accepted.log"; exit 1 ;;
  *) echo "$2" >> "$REGISTRY_DOUBLE_DIR/accepted.log" ;;
esac
`;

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

const registryTarball = (name, version = PLANNED) => `https://registry.npmjs.org/${name}/-/${basename(name)}-${version}.tgz`;

/** The native dependency: optional for the host, required by the seller. */
export const NATIVE = "node_modules/test-native";

/**
 * The lock npm writes for the registry install of `receipts`' five releases with optional dependencies omitted: one
 * external dependency, and the native dependency the seller requires, installed without an optional flag.
 */
export function registryLock(receipts) {
  const packages = { "": { name: "dacs-final-install", version: "1.0.0", dependencies: Object.fromEntries(FIVE.map((name) => [name, PLANNED])) } };
  for (const name of FIVE) packages[`node_modules/${name}`] = { version: PLANNED, resolved: registryTarball(name), integrity: receipts[name].integrity };
  packages[`node_modules/${HOST}`].optionalDependencies = { "test-native": "1.0.0" };
  packages[`node_modules/${SELLER}`].dependencies = { "test-native": "1.0.0" };
  packages[EXTERNAL] = { version: "1.0.0", resolved: registryTarball("test-external", "1.0.0"), integrity: integrityOf("TEST-external 1.0.0") };
  packages[NATIVE] = { version: "1.0.0", resolved: registryTarball("test-native", "1.0.0"), integrity: integrityOf("TEST-native 1.0.0") };
  return { name: "dacs-final-install", version: "1.0.0", lockfileVersion: 3, requires: true, packages };
}

/**
 * The lock of strict consume's three-package install beside a five-package `lock`: core, the host and the client only, so
 * the native dependency is only the host's optional one and keeps its optional flag.
 */
export function withoutNativeLock(lock) {
  const copy = structuredClone(lock);
  for (const name of [SELLER, GENERATOR]) {
    delete copy.packages[`node_modules/${name}`];
    delete copy.packages[""].dependencies[name];
  }
  copy.packages[NATIVE].optional = true;
  return copy;
}

const lockFileBytes = (lock) => (typeof lock === "string" || Buffer.isBuffer(lock) ? lock : JSON.stringify(lock, null, 2));

// The qualified manifest for `bytesOf` (name to archive bytes) whose node is the fixture node, whose consume:with-native
// is the graph of the five-package `qualifiedLock` and whose consume:without-native is the graph of its three-package
// counterpart; returns the environment that carries it.
function qualifiedEnvironment(bytesOf, qualifiedLock) {
  const archives = FIVE.map((name) => ({ name, version: PLANNED, integrity: integrityOf(bytesOf[name]) }));
  return admissionFixture({ edit: (pieces) => {
    for (const name of FIVE) pieces.archives[name].bytes = bytesOf[name];
    pieces.manifest.node = { ...NODE.expectedNode };
    pieces.manifest.dependencyGraphs["consume:with-native"] = dependencyGraphIdentity(qualifiedLock, archives);
    pieces.manifest.dependencyGraphs["consume:without-native"] = dependencyGraphIdentity(withoutNativeLock(qualifiedLock), archives);
  } }).environment;
}

/**
 * Builds a release set, its registry, its qualified manifest and the final install's lock. A null `admission` leaves the
 * field out. `existing` maps a package name to "same" or "other": a registry release whose integrity equals the receipt's,
 * or differs from it. `modes` maps a package name to how the stub npm treats its publish: "hang", "auth" or "ack-lost"
 * (accepted, but exits 1). `registry` adds registry.json fields (see registry-double.mjs). `finalLock(lock)` and
 * `qualifiedLock(lock)` edit a copy of registryLock and return the lock (or raw bytes; null for none) the stub install
 * writes, and the lock whose graph the manifest qualified. `install` is the stub install's mode.
 */
export function publisherFixture({
  names = FIVE, admission = "strict-five", existing = {}, modes = {}, registry = {}, finalLock = (lock) => lock, qualifiedLock = (lock) => lock, install = "ok",
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "dacs-publisher-"));
  scratch.push(directory);
  const artifactDirectory = join(directory, "set");
  mkdirSync(artifactDirectory);
  const receipts = {};
  const archives = {};
  const releases = {};
  const bytesOf = {};
  for (const name of new Set([...FIVE, ...names])) bytesOf[name] = packedArchive({ name, version: PLANNED });
  for (const name of names) {
    const filename = `${basename(name)}-${PLANNED}.tgz`;
    writeFileSync(join(artifactDirectory, filename), bytesOf[name]);
    receipts[name] = { filename, sha256: sha256(bytesOf[name]), integrity: integrityOf(bytesOf[name]) };
    archives[join(artifactDirectory, filename)] = { name, integrity: receipts[name].integrity };
    if (existing[name]) releases[name] = existing[name] === "same" ? receipts[name].integrity : "sha512-other";
    if (modes[name]) writeFileSync(join(directory, `mode.${filename}`), modes[name]);
  }
  writeFileSync(join(artifactDirectory, "release-provenance.json"), JSON.stringify({
    schema: "dacs-release-set/v1", version: PLANNED, admission: admission ?? undefined, source: { clean: true }, packages: receipts,
  }));
  writeFileSync(join(directory, "registry.json"), JSON.stringify({ clockStartMs: CLOCK_START_MS, version: PLANNED, releases, archives, ...registry }));
  const fiveReceipts = Object.fromEntries(FIVE.map((name) => [name, { integrity: integrityOf(bytesOf[name]) }]));
  const lock = finalLock(registryLock(fiveReceipts));
  if (lock !== null) writeFileSync(join(directory, "final-lock.json"), lockFileBytes(lock));
  writeFileSync(join(directory, "install-mode"), install);
  mkdirSync(join(directory, "bin"));
  writeFileSync(join(directory, "bin/npm"), STUB_NPM, { mode: 0o700 });
  const environment = qualifiedEnvironment(bytesOf, qualifiedLock(registryLock(fiveReceipts)));
  return { directory, artifactDirectory, archives, receipts, environment };
}

/** Changes the fixture's registry.json between runs: `change` edits the parsed content in place. */
export function updateRegistry(fixture, change) {
  const path = join(fixture.directory, "registry.json");
  const registry = JSON.parse(readFileSync(path, "utf8"));
  change(registry);
  writeFileSync(path, JSON.stringify(registry));
}

/**
 * Admission's own node check, in this process: the fixture's manifest read from its environment and one read through the
 * production release node reader, answered by the signed-record node at the fixture clock. `t` is the running test.
 */
export async function admitNodeInProcess(t, fixture) {
  const { manifest } = await readAdmittedManifestFromEnvironment(fixture.environment);
  t.mock.method(globalThis, "fetch", NODE.fetchImpl);
  t.mock.timers.enable({ apis: ["Date"], now: NODE.clock.now() });
  try {
    await assertNodeCurrentForPublication({ manifest, readNodeBuild: createReleaseNodeReader().readNodeBuild, deadlineMs: 10_000 });
  } finally {
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
}

/**
 * Runs the publisher with the fixture's manifest environment and a publication credential. `env` entries set to null are
 * removed from the child's environment. `budgetUsedMs` is how much of the job's budget had passed when the publisher
 * started; `jobStartedAt` overrides the computed `--job-started-at` value.
 */
export function publish(fixture, env = {}, { budgetUsedMs = 0, jobStartedAt = String(CLOCK_START_MS - budgetUsedMs) } = {}) {
  const childEnv = {
    ...process.env,
    PATH: `${join(fixture.directory, "bin")}:${process.env.PATH}`,
    REGISTRY_DOUBLE_DIR: fixture.directory,
    GITHUB_ACTIONS: "true",
    DACS_NPM_PUBLISH_CONFIRM: `publish:${PLANNED}:next`,
    NODE_AUTH_TOKEN: PUBLISH_CREDENTIAL,
    ...fixture.environment,
    ...env,
  };
  for (const [key, value] of Object.entries(env)) if (value === null) delete childEnv[key];
  const jobArguments = jobStartedAt === null ? [] : ["--job-started-at", jobStartedAt];
  const result = spawnSync(process.execPath, [
    "--import", registryDouble, join(repoRoot, "scripts/publish-release-set.mjs"),
    "--artifact-dir", fixture.artifactDirectory, "--tag", "next", ...jobArguments,
  ], { encoding: "utf8", env: childEnv, timeout: 60_000 });
  const npmCalls = lines(join(fixture.directory, "npm.log"));
  const events = lines(join(fixture.directory, "fetch.log"));
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    events,
    fetchCalls: events.filter((line) => line.startsWith("https://")),
    nodeReads: events.filter((line) => line === "node getNetworkInfo").length,
    npmCalls,
    installCalls: lines(join(fixture.directory, "install.log")),
    publishedNames: npmCalls.map((call) => fixture.archives[call.split(" ")[1]].name),
    timers: lines(join(fixture.directory, "timers.log")).map(Number),
    clockEndMs: Number(lines(join(fixture.directory, "clock.log")).at(-1)),
  };
}
