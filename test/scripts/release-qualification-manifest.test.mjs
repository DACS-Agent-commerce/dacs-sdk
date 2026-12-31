import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RawJsonAdmissionError, canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { QUALIFICATION_OPERATIONS } from "../../packages/dacs-seller/src/devnet-demo/qualification-operations.mjs";
import { PINNED_ACCEPTANCE_NPM_VERSION } from "../../scripts/publish-exact-local-registry.mjs";
import {
  CONSUME_RECEIPT_LOCK_MAX_BYTES, QUALIFICATION_GRAPH_NAMES, QUALIFICATION_MANIFEST_MAX_BYTES, QualificationManifestError,
  REQUIRED_QUALIFICATION_RESULTS, admitConsumedGraphs, admitQualifiedRelease, admittedArchivesOf, assertFinalInstallGraph, dependencyGraphIdentity,
  lockEntryName, readQualificationLock, validateQualificationManifest,
} from "../../scripts/qualification-manifest.mjs";
import { credentialFreeNpmEnvironment, runReleaseCommand, withoutCredentials } from "../../scripts/release-command.mjs";
import { packages } from "../../scripts/release-checks.mjs";
import { consumerPackages, externalPeers } from "../../scripts/release-consumer-commands.mjs";
import { assertFinalInstallLock, finalInstallRecipe } from "../../scripts/release-install-recipe.mjs";
import { registryClosureOf, startLoopbackNpmRegistry } from "./fixtures/loopback-npm-registry.mjs";
import { createConsumeIntegrationWorld, installedEntries, mutatedScriptModule } from "./fixtures/release-consume-integration.mjs";
import { RELEASE_SET_TEST_TIMEOUT_MS, releaseFixture, releaseSet } from "./fixtures/release-set-harness.mjs";
import { admissionFixture } from "./helpers/release-admission-fixture.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
const MODULE_PATH = join(REPOSITORY, "scripts", "qualification-manifest.mjs");
const INSTALL_SECONDS = 900;
// The publisher's final-install deadline (its own constant in scripts/publish-release-set.mjs is not exported).
const FINAL_INSTALL_SECONDS = 300;
// Two real installs, a real native build from headers and a real final registry install.
const CONSUME_INTEGRATION_TIMEOUT_MS = 1_500_000;
const VERSION = "0.1.0-alpha.4.1";
const TEST_RUN_KINDS = ["r1", "r2", "plugin-regression:http-mcp", "plugin-regression:stdio"];
const SDK_NAMES = packages.map(({ name }) => name);
const EDGE_MAPS = ["dependencies", "optionalDependencies", "peerDependencies"];

const directories = [];
after(async () => { await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))); });
async function temporaryDirectory(prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

const hex = (seed, length = 64) => createHash("sha256").update(seed).digest("hex").slice(0, length);
const sha512Integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const clone = (value) => structuredClone(value);
const bytesOf = (manifest) => Buffer.from(canonicalize(manifest), "utf8");

function rehash(manifest) {
  for (const result of manifest.results) result.contentSha256 = sha256Hex(canonicalize(result.record));
  return manifest;
}

function sortResults(manifest) {
  manifest.results.sort((left, right) => (left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0));
  return manifest;
}

function recordFor(manifest, kind, id = `result-${kind}`) {
  const record = {
    id, kind, status: "passed", authority: "production",
    bindings: {
      sourceCommit: manifest.source.commit,
      archives: admittedArchivesOf(manifest),
      graphs: { "consume:with-native": manifest.dependencyGraphs["consume:with-native"], "consume:without-native": manifest.dependencyGraphs["consume:without-native"] },
      pluginRevisions: { ...manifest.pluginRevisions },
      nodeRecordSha256: manifest.node.recordSha256,
    },
    evidence: [{ name: "log", sha256: hex(`evidence log ${id}`) }, { name: "summary", sha256: hex(`evidence summary ${id}`) }],
    cause: null,
  };
  if (TEST_RUN_KINDS.includes(kind)) record.testRun = { suiteSha256: hex(`suite ${id}`), reportSha256: hex(`report ${id}`), requiredChecks: 3, passedRequired: 3 };
  if (kind === "two-process-run") Object.assign(record, { scope: "full", skipped: 0, seller: "seller-id", sellerOrigin: "https://seller.test", jobId: "job-1", driverSha256: hex(`driver ${id}`) });
  if (kind === "empty-directory-install") record.nodeVersions = ["v22.22.2", "v24.15.0"];
  return record;
}

/** A valid manifest object holding one passed production result per required kind. */
function validManifest({ nodeRecordSha256 = hex("verified payload") } = {}) {
  const manifest = {
    schema: "dacs-qualification-manifest/v1",
    source: { repository: "example/dacs-sdk", commit: hex("commit", 40), tree: hex("tree", 40), lockfileSha256: hex("lockfile") },
    toolchain: { node: "v22.22.2", npm: PINNED_ACCEPTANCE_NPM_VERSION },
    packages: SDK_NAMES.map((name) => ({ name, version: VERSION, sha256: hex(`archive ${name}`), integrity: sha512Integrity(`archive ${name}`), sbomSha256: hex(`sbom ${name}`) })),
    dependencyGraphs: Object.fromEntries(QUALIFICATION_GRAPH_NAMES.map((name) => [name, hex(`graph ${name}`)])),
    pluginRevisions: { "http-mcp": hex("plugin http-mcp", 40), stdio: hex("plugin stdio", 40) },
    node: { recordSha256: nodeRecordSha256, version: "0.9.0", buildIdentity: "node-build-1", chainIdentity: "testnet" },
    results: [],
  };
  manifest.results = REQUIRED_QUALIFICATION_RESULTS.map((kind) => ({ record: recordFor(manifest, kind) }));
  return rehash(sortResults(manifest));
}

const resultOf = (manifest, kind) => manifest.results.find(({ record }) => record.kind === kind);
const indexOf = (manifest, kind) => manifest.results.findIndex(({ record }) => record.kind === kind);

/** Canonical bytes of a valid manifest after `change`; changed records are rehashed unless `rehashRecords` is false. */
function mutatedBytes(change, { rehashRecords = true } = {}) {
  const manifest = validManifest();
  change(manifest);
  if (rehashRecords) rehash(manifest);
  return bytesOf(manifest);
}

function assertRefused(action, code, path, label = "") {
  assert.throws(action, (error) => {
    assert.ok(error instanceof QualificationManifestError, `${label} expected QualificationManifestError, got ${error}`);
    assert.equal(error.code, code, `${label} ${error.message}`);
    if (path !== undefined) assert.equal(error.detail?.path, path, `${label} ${error.message}`);
    return true;
  });
}

async function assertRejected(promise, code, check = () => {}) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof QualificationManifestError, `expected QualificationManifestError, got ${error}`);
    assert.equal(error.code, code, error.message);
    check(error);
    return true;
  });
}

const assertManifestRefused = (bytes, code, path, label) => assertRefused(() => validateQualificationManifest(bytes), code, path, label);

function replaceOnce(bytes, from, to) {
  const text = bytes.toString("utf8");
  assert.ok(text.includes(from), `fixture holds ${from}`);
  return Buffer.from(text.replace(from, to), "utf8");
}

// Locks generated by the pinned npm: the same five local archives installed by file path, through the loopback
// registry, and by file path under another parent directory; and the locks of strict consume's two installs and of the
// publisher's final registry install. Generated once per run.
let generatedLocks;
const npmGeneratedLocks = () => (generatedLocks ??= generateLocks());

// The loopback registry keeps a refused upstream read, so npm gains nothing from retrying.
async function run(command, args, cwd, cache) {
  const env = { ...withoutCredentials(process.env), npm_config_cache: cache, npm_config_fetch_retries: "0" };
  const result = await runReleaseCommand(command, args, { cwd, env, seconds: INSTALL_SECONDS });
  if (result.exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.slice(-4000)}`, { cause: result.cause });
  return result.stdout;
}

async function generateLocks() {
  const work = await temporaryDirectory("qualification-locks-");
  const npmVersion = (await run("npm", ["--version"], work, join(work, "cache-version"))).trim();
  if (npmVersion !== PINNED_ACCEPTANCE_NPM_VERSION) {
    throw new Error(`npm ${npmVersion} is not PINNED_ACCEPTANCE_NPM_VERSION ${PINNED_ACCEPTANCE_NPM_VERSION}; put the pinned npm first on PATH`);
  }
  const packs = join(work, "packs");
  await mkdir(packs);
  const archives = [];
  for (const { directory } of packages) {
    const [{ filename }] = JSON.parse(await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packs], join(REPOSITORY, directory), join(work, "cache-pack")));
    const path = join(packs, filename);
    const manifest = JSON.parse(await run("tar", ["-xzOf", path, "package/package.json"], work, join(work, "cache-pack")));
    archives.push({ path, manifest, bytes: await readFile(path) });
  }
  const rootLock = JSON.parse(await readFile(join(REPOSITORY, "package-lock.json"), "utf8"));
  const registry = await startLoopbackNpmRegistry({ archives, upstream: registryClosureOf(rootLock) });
  const lockOf = async (consumer) => JSON.parse(await readFile(join(consumer, "package-lock.json"), "utf8"));
  const npmInstall = (consumer, args, cache) => run("npm", ["install", "--registry", registry.url, "--ignore-scripts", "--no-audit", "--no-fund", ...args], consumer, join(work, cache));
  const install = async (consumer, args, cache) => {
    await mkdir(consumer, { recursive: true });
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "qualification-consumer", version: "1.0.0", private: true }));
    await npmInstall(consumer, args, cache);
    return lockOf(consumer);
  };
  try {
    const files = archives.map(({ path }) => path);
    const registrySpecs = archives.map(({ manifest }) => `${manifest.name}@${manifest.version}`);
    const archiveForm = await install(join(work, "archive", "consumer"), files, "cache-archive");
    const registryForm = await install(join(work, "registry", "consumer"), registrySpecs, "cache-registry");
    const otherParent = await install(join(work, "elsewhere", "nested", "consumer"), files, "cache-elsewhere");
    // Strict consume's two installs (scripts/release-checks.mjs consume): core, dacs-node and the client with their
    // peers, and all five from the archive form of the final install recipe; and the publisher's final registry install,
    // the registry form of the same recipe.
    const artifacts = archives.map(({ manifest }) => ({ manifest }));
    const plain = consumerPackages(artifacts, "without-native").map(({ manifest }) => manifest.name);
    const plainPeers = externalPeers(consumerPackages(artifacts, "without-native"), SDK_NAMES);
    const recipeInstall = async (consumer, targets, source, cache) => {
      const { args } = finalInstallRecipe(archives.map(({ manifest }) => manifest), targets, { cache: join(work, cache), source });
      await mkdir(consumer, { recursive: true });
      await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "qualification-consumer", version: "1.0.0", private: true }));
      await run("npm", [...args, "--registry", registry.url], consumer, join(work, cache));
      return lockOf(consumer);
    };
    const strictWithoutNative = await install(join(work, "strict-without-native", "consumer"),
      ["--omit=optional", ...archives.filter(({ manifest }) => plain.includes(manifest.name)).map(({ path }) => path), ...plainPeers], "cache-strict-without");
    const strictWithNative = await recipeInstall(join(work, "strict-with-native", "consumer"), files, "archive", "cache-strict-with");
    const finalInstall = await recipeInstall(join(work, "final", "consumer"), registrySpecs, "registry", "cache-final");
    return {
      registryUrl: registry.url,
      admitted: archives.map(({ manifest, bytes }) => ({ name: manifest.name, version: manifest.version, integrity: sha512Integrity(bytes) })),
      archiveForm, registryForm, otherParent, strictWithoutNative, strictWithNative, finalInstall,
    };
  } catch (error) {
    if (registry.failures.length > 0) error.message += `\nregistry refusals:\n${registry.failures.join("\n")}`;
    throw error;
  } finally { await registry.close(); }
}

/** A validated manifest whose packages are `admitted` (by default the generated locks' archives) and whose consume graphs are those of the locks. */
async function manifestForLocks({ withoutNative, withNative }, given) {
  const admitted = given ?? (await npmGeneratedLocks()).admitted;
  const manifest = validManifest();
  manifest.packages.forEach((entry, index) => Object.assign(entry, { version: admitted[index].version, integrity: admitted[index].integrity }));
  manifest.dependencyGraphs["consume:without-native"] = dependencyGraphIdentity(withoutNative, admitted);
  manifest.dependencyGraphs["consume:with-native"] = dependencyGraphIdentity(withNative, admitted);
  for (const { record } of manifest.results) {
    record.bindings.archives = admittedArchivesOf(manifest);
    record.bindings.graphs = { "consume:with-native": manifest.dependencyGraphs["consume:with-native"], "consume:without-native": manifest.dependencyGraphs["consume:without-native"] };
  }
  return validateQualificationManifest(bytesOf(rehash(manifest)));
}

async function writeReceipts(locks) {
  const receiptsDirectory = await temporaryDirectory("qualification-receipts-");
  for (const [phase, lock] of Object.entries(locks)) {
    await mkdir(join(receiptsDirectory, phase));
    await writeFile(join(receiptsDirectory, phase, "package-lock.json"), typeof lock === "string" ? lock : JSON.stringify(lock, null, 2));
  }
  return receiptsDirectory;
}

const isSdkLocation = (location) => SDK_NAMES.some((name) => location === `node_modules/${name}` || location.endsWith(`/node_modules/${name}`));
const externalLocation = (lock, accepts = () => true) => Object.keys(lock.packages).find((location) => location !== "" && !isSdkLocation(location) && accepts(lock.packages[location]));
const hasEntries = (map) => map !== undefined && Object.keys(map).length > 0;

test("non-canonical bytes, unknown keys, duplicate result ids or a manifest above the size limit are refused", () => {
  const canonical = bytesOf(validManifest());
  assert.deepEqual(validateQualificationManifest(canonical), JSON.parse(canonical.toString("utf8")));

  const notCanonicalForm = {
    "reordered keys": Buffer.from(JSON.stringify(validManifest())),
    "trailing newline": Buffer.concat([canonical, Buffer.from("\n")]),
  };
  for (const [name, bytes] of Object.entries(notCanonicalForm)) assertManifestRefused(bytes, "manifest_not_canonical", undefined, name);
  const notAdmissible = {
    "duplicate key": replaceOnce(canonical, "{", '{"dependencyGraphs":{},'),
    "byte-order mark": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]),
    "invalid UTF-8 inside a string": (() => { const copy = Buffer.from(canonical); copy[copy.indexOf("example/dacs-sdk") + 3] = 0xff; return copy; })(),
  };
  for (const [name, bytes] of Object.entries(notAdmissible)) {
    assert.throws(() => validateQualificationManifest(bytes), (error) => error.code === "manifest_not_canonical" && error.cause instanceof RawJsonAdmissionError, name);
  }

  const unknownMember = [
    [(m) => { m.extra = 1; }, "manifest.extra"],
    [(m) => { m.source.extra = 1; }, "source.extra"],
    [(m) => { m.toolchain.extra = 1; }, "toolchain.extra"],
    [(m) => { m.packages[0].extra = 1; }, "packages[0].extra"],
    [(m) => { m.pluginRevisions.extra = 1; }, "pluginRevisions.extra"],
    [(m) => { m.node.extra = 1; }, "node.extra"],
    [(m) => { m.results[0].extra = 1; }, "results[0].extra"],
    [(m) => { m.results[0].record.extra = 1; }, "results[0].record.extra"],
    [(m) => { m.results[0].record.bindings.extra = 1; }, "results[0].record.bindings.extra"],
    [(m) => { m.results[0].record.bindings.archives[0].extra = 1; }, "results[0].record.bindings.archives[0].extra"],
    [(m) => { m.results[0].record.bindings.pluginRevisions.extra = 1; }, "results[0].record.bindings.pluginRevisions.extra"],
    [(m) => { m.results[0].record.evidence[0].extra = 1; }, "results[0].record.evidence[0].extra"],
    [(m) => { delete m.source.repository; }, "source.repository"],
    [(m) => { m.packages.reverse(); }, "packages[0].name"],
    [(m) => { m.results.reverse(); }, "results"],
    [(m) => { m.packages = Object.fromEntries(m.packages.map((entry) => [entry.name, entry])); }, "packages"],
  ];
  for (const [change, path] of unknownMember) assertManifestRefused(mutatedBytes(change), "manifest_malformed", path);

  assertManifestRefused(mutatedBytes((m) => { m.dependencyGraphs["sbom:another-package"] = hex("another"); }), "manifest_graph_name_unknown");
  assertManifestRefused(mutatedBytes((m) => { m.results[1] = clone(m.results[0]); }), "manifest_result_duplicate", "results[1].record.id");

  const padded = validManifest();
  padded.source.repository += "x".repeat(QUALIFICATION_MANIFEST_MAX_BYTES - bytesOf(padded).length);
  assert.equal(bytesOf(padded).length, 32_768);
  assert.ok(validateQualificationManifest(bytesOf(padded)));
  padded.source.repository += "x";
  assert.equal(bytesOf(padded).length, 32_769);
  assertManifestRefused(bytesOf(padded), "manifest_oversized");
});

test("a manifest cannot name the node to read; an extra endpoint key is refused as unknown", () => {
  for (const key of ["endpoint", "url", "rpcUrl", "host"]) {
    assertManifestRefused(mutatedBytes((m) => { m.node[key] = "https://node.example"; }), "manifest_malformed", `node.${key}`);
    assertManifestRefused(mutatedBytes((m) => { m[key] = "https://node.example"; }), "manifest_malformed", `manifest.${key}`);
  }
});

test("one external resolution changed in a strict-consume receipt, with all five archive hashes and the source lock unchanged, refuses with qualification_dependency_graph_changed; 0 publish calls", async () => {
  const { archiveForm, registryForm } = await npmGeneratedLocks();
  const manifest = await manifestForLocks({ withoutNative: archiveForm, withNative: registryForm });
  const drifted = clone(registryForm);
  const location = externalLocation(drifted);
  drifted.packages[location].resolved = `${drifted.packages[location].resolved}?changed`;
  const receiptsDirectory = await writeReceipts({ "without-native": archiveForm, "with-native": drifted });
  const publishCalls = [];
  const publish = async () => { publishCalls.push("publish"); };
  await assertRejected((async () => { await admitConsumedGraphs({ manifest, receiptsDirectory }); await publish(); })(),
    "qualification_dependency_graph_changed", (error) => assert.equal(error.detail.graph, "consume:with-native"));
  assert.equal(publishCalls.length, 0);
});

test("two matching regular strict-consume receipt locks are admitted", async () => {
  const { archiveForm, registryForm, admitted } = await npmGeneratedLocks();
  const withoutNativeIdentity = dependencyGraphIdentity(archiveForm, admitted);
  const withNativeIdentity = dependencyGraphIdentity(registryForm, admitted);
  const manifest = await manifestForLocks({ withoutNative: archiveForm, withNative: registryForm });
  const receiptsDirectory = await writeReceipts({ "without-native": archiveForm, "with-native": registryForm });
  assert.deepEqual(await admitConsumedGraphs({ manifest, receiptsDirectory }),
    { "consume:without-native": withoutNativeIdentity, "consume:with-native": withNativeIdentity });

  const drifted = clone(archiveForm);
  const location = externalLocation(drifted);
  drifted.packages[location].resolved = `${drifted.packages[location].resolved}?changed`;
  const driftedDirectory = await writeReceipts({ "without-native": drifted, "with-native": registryForm });
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory: driftedDirectory }), "qualification_dependency_graph_changed", (error) => {
    assert.equal(error.detail.graph, "consume:without-native");
    assert.equal(error.detail.expected, withoutNativeIdentity);
    assert.equal(error.detail.observed, dependencyGraphIdentity(drifted, admitted));
  });
});

test("a real final registry install of the five, with optional dependencies omitted, has the graph of the real five-package strict-consume install, and the final-install check admits it", async () => {
  const { admitted, strictWithoutNative, strictWithNative, finalInstall } = await npmGeneratedLocks();
  const manifest = await manifestForLocks({ withoutNative: strictWithoutNative, withNative: strictWithNative });
  const receiptsDirectory = await writeReceipts({ "without-native": strictWithoutNative, "with-native": strictWithNative });
  await admitConsumedGraphs({ manifest, receiptsDirectory });
  assert.equal(dependencyGraphIdentity(finalInstall, admitted), dependencyGraphIdentity(strictWithNative, admitted));
  assert.equal(assertFinalInstallGraph({ manifest, lockBytes: Buffer.from(JSON.stringify(finalInstall)) }), manifest.dependencyGraphs["consume:with-native"]);
});

test("the final-install check refuses a lock with the graph of the three-package install, where the driver is only an omitted optional entry", async () => {
  const { strictWithoutNative, strictWithNative, finalInstall } = await npmGeneratedLocks();
  const manifest = await manifestForLocks({ withoutNative: strictWithoutNative, withNative: strictWithNative });
  const expected = manifest.dependencyGraphs["consume:with-native"];
  assert.notEqual(manifest.dependencyGraphs["consume:without-native"], expected);
  assert.equal(strictWithoutNative.packages["node_modules/better-sqlite3"].optional, true);
  assert.equal(strictWithoutNative.packages["node_modules/@kynesyslabs/dacs-seller"], undefined);
  assert.equal(strictWithNative.packages["node_modules/better-sqlite3"].optional, undefined, "the seller's driver is installed");
  assert.equal(assertFinalInstallGraph({ manifest, lockBytes: Buffer.from(JSON.stringify(finalInstall)) }), expected);
  assert.throws(() => assertFinalInstallGraph({ manifest, lockBytes: Buffer.from(JSON.stringify(strictWithoutNative)) }), (error) => {
    assert.equal(error.code, "qualification_dependency_graph_changed");
    assert.deepEqual(error.detail, { graph: "consume:with-native", expected, observed: manifest.dependencyGraphs["consume:without-native"] });
    return true;
  });
});

const requestedPaths = (requests) => new Set(requests.map(({ path }) => decodeURIComponent(new URL(path, "http://127.0.0.1/").pathname)));
const resolvedPath = (resolved) => decodeURIComponent(new URL(resolved).pathname);

// Every entry npm installs, apart from the admitted packages, resolves to the public registry.
function assertRegistryResolutions(lock, admitted, label) {
  for (const [location, { resolved }] of installedEntries(lock, admitted)) {
    assert.ok(typeof resolved === "string" && resolved.startsWith("https://registry.npmjs.org/"), `${label}: ${location} resolves to ${resolved}`);
  }
}

test("a real final registry install matches the five-package consume receipt and refuses the three-package graph", { timeout: CONSUME_INTEGRATION_TIMEOUT_MS }, async () => {
  const directory = await temporaryDirectory("release-consume-integration-");
  const world = await createConsumeIntegrationWorld(directory);
  try {
    await world.consume(join(directory, "consume-scratch"), join(directory, "receipts"));
    const { graphs, lockBytes: receiptBytes } = await world.receiptGraphs(join(directory, "receipts"));
    const [withoutNative, withNative] = ["consume:without-native", "consume:with-native"].map((graph) => JSON.parse(receiptBytes[graph].toString("utf8")));
    const manifest = await manifestForLocks({ withoutNative, withNative }, world.admitted);
    for (const [graph, identity] of Object.entries(graphs)) assert.equal(manifest.dependencyGraphs[graph], identity);

    // The publisher's final registry install: its consumer manifest, recipe, environment and deadline.
    const consumer = join(directory, "final", "consumer");
    await mkdir(consumer, { recursive: true });
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "dacs-final-install", version: "1.0.0", private: true }));
    const recipe = finalInstallRecipe(world.manifests, world.admitted.map(({ name, version }) => `${name}@${version}`),
      { cache: join(directory, "final", "npm-cache"), source: "registry" });
    const installed = await world.withEnvironment(() => runReleaseCommand("npm", recipe.args,
      { cwd: consumer, env: credentialFreeNpmEnvironment(process.env), seconds: FINAL_INSTALL_SECONDS }));
    assert.deepEqual([installed.exitCode, installed.signal, installed.timedOut, installed.cause], [0, null, false, undefined], installed.stderr.slice(-4000));
    const lockBytes = await readQualificationLock(join(consumer, "package-lock.json"));
    const finalLock = JSON.parse(lockBytes.toString("utf8"));

    const npmCalls = world.takeNpmCalls().filter((args) => args[0] !== "--version");
    assert.deepEqual(npmCalls.map((args) => args[0]), ["install", "install", "rebuild", "install"]);
    assert.deepEqual(npmCalls[3], recipe.args);
    const requested = requestedPaths(await world.takeRequests());
    for (const { name, version } of world.admitted) {
      assert.ok(requested.has(`/${name}`), `the packument of ${name} was requested`);
      assert.ok(requested.has(`/${name}/-/${name.split("/").pop()}-${version}.tgz`), `the canonical tarball of ${name} was requested`);
    }
    for (const [location, { resolved }] of installedEntries(finalLock, world.admitted)) {
      assert.ok(requested.has(resolvedPath(resolved)), `${location}: ${resolved} was requested`);
    }
    assert.deepEqual(await world.failures(), []);
    assertRegistryResolutions(finalLock, world.admitted, "final install");
    assertRegistryResolutions(withoutNative, world.admitted, "without-native receipt");
    assertRegistryResolutions(withNative, world.admitted, "with-native receipt");

    const expected = graphs["consume:with-native"];
    assert.equal(assertFinalInstallLock({ lockBytes, recipe, archives: world.admitted }), expected);
    assert.equal(dependencyGraphIdentity(finalLock, world.admitted), expected);
    assert.notEqual(expected, graphs["consume:without-native"]);
    const finalGraphIsFivePackage = (assertGraph) => {
      assert.equal(assertGraph({ manifest, lockBytes }), expected);
      assert.notEqual(expected, graphs["consume:without-native"]);
    };
    finalGraphIsFivePackage(assertFinalInstallGraph);
    assert.throws(() => assertFinalInstallGraph({ manifest, lockBytes: receiptBytes["consume:without-native"] }), (error) => {
      assert.ok(error instanceof QualificationManifestError);
      assert.equal(error.code, "qualification_dependency_graph_changed");
      assert.deepEqual(error.detail, { graph: "consume:with-native", expected, observed: graphs["consume:without-native"] });
      return true;
    });

    // A copy of the check that compares with the three-package graph fails the same positive assertion.
    const copied = await mutatedScriptModule(directory, "qualification-manifest.mjs", 'const graph = "consume:with-native"', 'const graph = "consume:without-native"');
    assert.throws(() => finalGraphIsFivePackage(copied.assertFinalInstallGraph));
  } finally { await world.close(); }
});

test("a result whose contentSha256 does not hash its embedded record, or whose record's status or bindings disagree with the manifest's identities, is refused", () => {
  assertManifestRefused(mutatedBytes((m) => { m.results[0].record.cause = "changed after hashing"; }, { rehashRecords: false }), "manifest_result_content_mismatch", "results[0].contentSha256");
  assertManifestRefused(mutatedBytes((m) => { m.results[0].record.status = "skipped"; }), "manifest_malformed", "results[0].record.status");
  const bindings = (m) => m.results[0].record.bindings;
  const mismatches = [
    [(m) => { bindings(m).sourceCommit = hex("another commit", 40); }, "sourceCommit"],
    [(m) => { bindings(m).archives[2].integrity = sha512Integrity("another archive"); }, "archives[2]"],
    [(m) => { bindings(m).archives[1].version = "0.1.0-alpha.9"; }, "archives[1]"],
    [(m) => { bindings(m).graphs["consume:with-native"] = hex("another graph"); }, "graphs.consume:with-native"],
    [(m) => { bindings(m).pluginRevisions.stdio = hex("another plugin", 40); }, "pluginRevisions.stdio"],
    [(m) => { bindings(m).nodeRecordSha256 = hex("another node record"); }, "nodeRecordSha256"],
  ];
  for (const [change, member] of mismatches) {
    assertManifestRefused(mutatedBytes(change), "manifest_result_binding_mismatch", `results[0].record.bindings.${member}`);
  }
});

test("only the verified-payload digest binds the node record", () => {
  const fileDigest = hex("raw saved node record file");
  const envelopeDigest = hex("signed node record envelope");
  const payloadDigest = hex("verified node evidence payload");
  assert.equal(new Set([fileDigest, envelopeDigest, payloadDigest]).size, 3);
  const accepted = validateQualificationManifest(bytesOf(validManifest({ nodeRecordSha256: payloadDigest })));
  assert.equal(accepted.node.recordSha256, payloadDigest);
  assert.ok(accepted.results.every(({ record }) => record.bindings.nodeRecordSha256 === payloadDigest));
  for (const digest of [fileDigest, envelopeDigest]) {
    const manifest = validManifest({ nodeRecordSha256: payloadDigest });
    manifest.node.recordSha256 = digest;
    assertManifestRefused(bytesOf(rehash(manifest)), "manifest_result_binding_mismatch", "results[0].record.bindings.nodeRecordSha256");
  }
});

test("npm-generated locks with name absent have one identity across forms and parents: archive form and registry form of the same graph, and two archive-form installs under different parent directories, including a scoped admitted package and a nested node_modules location", async () => {
  const { registryUrl, admitted, archiveForm, registryForm, otherParent } = await npmGeneratedLocks();
  const locks = { archiveForm, registryForm, otherParent };
  for (const [form, lock] of Object.entries(locks)) {
    assert.equal(lock.lockfileVersion, 3, form);
    assert.equal(lock.packages[""].name, "qualification-consumer", form);
    for (const name of SDK_NAMES) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.ok(entry, `${form} installs ${name}`);
      assert.equal(Object.hasOwn(entry, "name"), false, `${form} ${name} carries no name`);
    }
    assert.equal(lock.packages["node_modules/@scure/bip39"]?.version, "2.2.0", form);
    assert.equal(lock.packages["node_modules/@aptos-labs/ts-sdk/node_modules/@scure/bip39"]?.version, "1.6.0", form);
  }
  for (const { name, version } of admitted) {
    assert.equal(registryForm.packages[`node_modules/${name}`].resolved, `${registryUrl}${encodeURIComponent(name)}/-/${version}.tgz`);
    assert.match(archiveForm.packages[`node_modules/${name}`].resolved, /^file:/);
  }
  assert.notEqual(archiveForm.packages["node_modules/@kynesyslabs/dacs"].resolved, otherParent.packages["node_modules/@kynesyslabs/dacs"].resolved);

  const externals = (lock) => Object.entries(lock.packages).filter(([location]) => location !== "" && !isSdkLocation(location))
    .map(([location, entry]) => `${lockEntryName(location, entry)}@${entry.version} ${entry.integrity}`).sort();
  assert.deepEqual(externals(registryForm), externals(archiveForm));
  assert.deepEqual(externals(otherParent), externals(archiveForm));

  const identity = dependencyGraphIdentity(archiveForm, admitted);
  assert.match(identity, /^[0-9a-f]{64}$/);
  assert.equal(dependencyGraphIdentity(registryForm, admitted), identity);
  assert.equal(dependencyGraphIdentity(otherParent, admitted), identity);
});

test("table-driven identity mutations change one retained field at a time: location, effective name, version, resolved, integrity, dependency/optional/peer edge maps, and optional/peer flags; each changes dependencyGraphIdentity and assertFinalInstallGraph refuses qualification_dependency_graph_changed with no success line. For each edge map, add and remove an edge while every version and integrity stays fixed. An SDK entry with another version or integrity keeps its raw resolution; one changed external resolution also differs", async () => {
  const { archiveForm, registryForm, admitted } = await npmGeneratedLocks();
  const base = dependencyGraphIdentity(archiveForm, admitted);
  const manifest = await manifestForLocks({ withoutNative: archiveForm, withNative: registryForm });
  const finalGraph = (lock) => assertFinalInstallGraph({ manifest, lockBytes: Buffer.from(JSON.stringify(lock)) });
  assert.equal(finalGraph(archiveForm), base, "the unchanged archive-form graph is the qualified with-native graph, which the registry form gave");
  const external = externalLocation(archiveForm);
  const mutations = {
    location: (lock) => {
      lock.packages[`node_modules/relocated/${external}`] = lock.packages[external];
      delete lock.packages[external];
    },
    "effective name": (lock) => { lock.packages[external].name = "renamed-package"; },
    version: (lock) => { lock.packages[external].version = "99.0.0"; },
    "external resolved": (lock) => { lock.packages[external].resolved = `${lock.packages[external].resolved}?changed`; },
    integrity: (lock) => { lock.packages[external].integrity = sha512Integrity("another tarball"); },
    "optional flag": (lock) => { const entry = lock.packages[externalLocation(lock, (e) => e.optional !== true)]; entry.optional = true; },
    "peer flag": (lock) => { const entry = lock.packages[externalLocation(lock, (e) => e.peer !== true)]; entry.peer = true; },
    "SDK version": (lock) => { lock.packages["node_modules/@kynesyslabs/dacs"].version = "0.1.0-alpha.9"; },
    "SDK integrity": (lock) => { lock.packages["node_modules/@kynesyslabs/dacs"].integrity = sha512Integrity("another SDK archive"); },
  };
  for (const edges of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    mutations[`${edges} added`] = (lock) => { const entry = lock.packages[external]; entry[edges] = { ...entry[edges], "added-edge": "^1.0.0" }; };
    mutations[`${edges} removed`] = (lock) => {
      const location = Object.keys(lock.packages).find((key) => key !== "" && hasEntries(lock.packages[key][edges]));
      assert.ok(location, `the generated lock has an entry with ${edges}`);
      const entry = lock.packages[location];
      delete entry[edges][Object.keys(entry[edges])[0]];
    };
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const lock = clone(archiveForm);
    mutate(lock);
    const observed = dependencyGraphIdentity(lock, admitted);
    assert.notEqual(observed, base, name);
    assert.throws(() => finalGraph(lock), (error) => {
      assert.ok(error instanceof QualificationManifestError && error.code === "qualification_dependency_graph_changed", `${name}: ${error}`);
      assert.deepEqual(error.detail, { graph: "consume:with-native", expected: base, observed }, name);
      return error.message.includes(base) && error.message.includes(observed);
    }, name);
    const receiptsDirectory = await writeReceipts({ "without-native": lock, "with-native": registryForm });
    await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory }), "qualification_dependency_graph_changed",
      (error) => assert.equal(error.detail.graph, "consume:without-native", name));
  }
  const otherSdk = clone(archiveForm);
  otherSdk.packages["node_modules/@kynesyslabs/dacs"].version = "0.1.0-alpha.9";
  const { resolved } = otherSdk.packages["node_modules/@kynesyslabs/dacs"];
  const rawIdentity = dependencyGraphIdentity(otherSdk, admitted);
  otherSdk.packages["node_modules/@kynesyslabs/dacs"].resolved = "admitted:@kynesyslabs/dacs@0.1.0-alpha.9";
  assert.notEqual(dependencyGraphIdentity(otherSdk, admitted), rawIdentity, `the unmatched SDK entry kept its raw resolution ${resolved}`);
});

test("the error constructor preserves an operation error cause", () => {
  const originalOperationError = new Error("connection refused");
  const plain = new QualificationManifestError("qualification_node_unavailable", "node unavailable", { cause: originalOperationError });
  assert.equal(plain.code, "qualification_node_unavailable");
  assert.equal(plain.message, "node unavailable");
  assert.equal(plain.cause, originalOperationError);
  assert.equal(Object.hasOwn(plain, "detail"), false);
  const both = new QualificationManifestError("qualification_node_unavailable", "node unavailable", { detail: { graph: "consume:with-native" }, cause: originalOperationError });
  assert.deepEqual(both.detail, { graph: "consume:with-native" });
  assert.equal(both.cause, originalOperationError);
});

test("lockEntryName keeps an alias's explicit name, derives scoped and unscoped names from nested locations, gives the same identity with or without a redundant name, and refuses an unnamed entry outside node_modules with graph_entry_name_unknown; dependencyGraphIdentity refuses an absent lock, {}, a missing/undefined/empty packages map and a root-only lock with graph_lock_malformed, while valid composition-specific graphs with fewer than five SDK packages remain accepted", async () => {
  assert.equal(lockEntryName("node_modules/bitcoinjs-ecpair", { name: "bitcoinjs-lib", version: "6.1.7" }), "bitcoinjs-lib");
  assert.equal(lockEntryName("node_modules/a/node_modules/@s/b", {}), "@s/b");
  assert.equal(lockEntryName("node_modules/a/node_modules/b", {}), "b");
  assert.equal(lockEntryName("packages/dacs-seller/node_modules/@kynesyslabs/demosdk", {}), "@kynesyslabs/demosdk");
  for (const location of ["packages/x", "node_modules/@s", "", "node_modules/a/b", "my_node_modules/a"]) {
    assertRefused(() => lockEntryName(location, {}), "graph_entry_name_unknown");
  }

  const { archiveForm, admitted } = await npmGeneratedLocks();
  const named = clone(archiveForm);
  for (const [location, entry] of Object.entries(named.packages)) if (location !== "") entry.name ??= lockEntryName(location, entry);
  assert.equal(dependencyGraphIdentity(named, admitted), dependencyGraphIdentity(archiveForm, admitted));

  const root = archiveForm.packages[""];
  for (const lock of [undefined, null, {}, { packages: undefined }, { lockfileVersion: 3 }, { packages: {} }, { packages: { "": root } }, { packages: [] }]) {
    assertRefused(() => dependencyGraphIdentity(lock, admitted), "graph_lock_malformed");
  }
  const outside = { packages: { "": root, "packages/x": { version: "1.0.0" } } };
  assertRefused(() => dependencyGraphIdentity(outside, admitted), "graph_entry_name_unknown");

  const withoutClientAndSeller = clone(archiveForm);
  delete withoutClientAndSeller.packages["node_modules/@kynesyslabs/dacs-client"];
  delete withoutClientAndSeller.packages["node_modules/@kynesyslabs/dacs-seller"];
  assert.match(dependencyGraphIdentity(withoutClientAndSeller, admitted), /^[0-9a-f]{64}$/);
  const onlyCore = { packages: { "": {}, "node_modules/@kynesyslabs/dacs": clone(archiveForm.packages["node_modules/@kynesyslabs/dacs"]) } };
  assert.match(dependencyGraphIdentity(onlyCore, admitted), /^[0-9a-f]{64}$/);
  assert.throws(() => dependencyGraphIdentity(onlyCore, [{ name: "@kynesyslabs/dacs" }]), TypeError);
});

test("a missing or unknown member of a record or its testRun is reported at the member's own path", () => {
  const at = (manifest, kind) => `results[${manifest.results.indexOf(resultOf(manifest, kind))}].record`;
  for (const kind of REQUIRED_QUALIFICATION_RESULTS) {
    const probe = validManifest();
    const path = at(probe, kind);
    assertManifestRefused(mutatedBytes((m) => { delete resultOf(m, kind).record.cause; }), "manifest_malformed", `${path}.cause`, kind);
    assertManifestRefused(mutatedBytes((m) => { resultOf(m, kind).record.extra = 1; }), "manifest_malformed", `${path}.extra`, kind);
  }
  for (const kind of TEST_RUN_KINDS) {
    const path = `${at(validManifest(), kind)}.testRun`;
    assertManifestRefused(mutatedBytes((m) => { resultOf(m, kind).record.testRun.extra = 1; }), "manifest_test_run_invalid", `${path}.extra`, kind);
    assertManifestRefused(mutatedBytes((m) => { delete resultOf(m, kind).record.testRun.reportSha256; }), "manifest_test_run_invalid", `${path}.reportSha256`, kind);
  }
});

test("an r1, r2 or plugin-regression record without its testRun binding, with unknown testRun keys, or passed with zero required checks or fewer passed than required, is refused", () => {
  for (const kind of TEST_RUN_KINDS) {
    const testRun = (m) => resultOf(m, kind).record.testRun;
    const cases = [
      (m) => { delete resultOf(m, kind).record.testRun; },
      (m) => { testRun(m).extra = 1; },
      (m) => { delete testRun(m).reportSha256; },
      (m) => { resultOf(m, kind).record.testRun = "passed"; },
      (m) => { Object.assign(testRun(m), { requiredChecks: 0, passedRequired: 0 }); },
      (m) => { Object.assign(testRun(m), { requiredChecks: 3, passedRequired: 2 }); },
    ];
    for (const change of cases) assertManifestRefused(mutatedBytes(change), "manifest_test_run_invalid");
    const failed = mutatedBytes((m) => { resultOf(m, kind).record.status = "failed"; Object.assign(testRun(m), { requiredChecks: 3, passedRequired: 2 }); });
    assert.ok(validateQualificationManifest(failed), `${kind} may record a failed run`);
  }
});

test("the validator admits the shared producer shape and refuses missing or misplaced kind-specific members", () => {
  const produced = validManifest();
  const bytes = bytesOf(produced);
  const admitted = validateQualificationManifest(bytes);
  assert.deepEqual(admitted, produced);
  assert.deepEqual(bytesOf(admitted), bytes);
  assert.equal(admitted.source.repository, "example/dacs-sdk");
  assert.deepEqual(admitted.packages.map(({ name }) => name), SDK_NAMES);
  assert.equal(resultOf(admitted, "r1").record.bindings.graphs["consume:with-native"], admitted.dependencyGraphs["consume:with-native"]);

  const twoProcess = (m) => resultOf(m, "two-process-run").record;
  const emptyDirectory = (m) => resultOf(m, "empty-directory-install").record;
  const cases = [
    [(m) => { delete twoProcess(m).scope; }, `results[${indexOf(produced, "two-process-run")}].record.scope`],
    [(m) => { delete twoProcess(m).skipped; }, `results[${indexOf(produced, "two-process-run")}].record.skipped`],
    [(m) => { delete twoProcess(m).seller; }, `results[${indexOf(produced, "two-process-run")}].record.seller`],
    [(m) => { delete twoProcess(m).sellerOrigin; }, `results[${indexOf(produced, "two-process-run")}].record.sellerOrigin`],
    [(m) => { delete twoProcess(m).jobId; }, `results[${indexOf(produced, "two-process-run")}].record.jobId`],
    [(m) => { delete twoProcess(m).driverSha256; }, `results[${indexOf(produced, "two-process-run")}].record.driverSha256`],
    [(m) => { twoProcess(m).seller = ""; }, `results[${indexOf(produced, "two-process-run")}].record.seller`],
    [(m) => { twoProcess(m).seller = null; }, `results[${indexOf(produced, "two-process-run")}].record.seller`],
    [(m) => { twoProcess(m).sellerOrigin = "http://seller.test"; }, `results[${indexOf(produced, "two-process-run")}].record.sellerOrigin`],
    [(m) => { twoProcess(m).sellerOrigin = "https://seller.test/path"; }, `results[${indexOf(produced, "two-process-run")}].record.sellerOrigin`],
    [(m) => { twoProcess(m).jobId = ""; }, `results[${indexOf(produced, "two-process-run")}].record.jobId`],
    [(m) => { twoProcess(m).jobId = null; }, `results[${indexOf(produced, "two-process-run")}].record.jobId`],
    [(m) => { twoProcess(m).driverSha256 = null; }, `results[${indexOf(produced, "two-process-run")}].record.driverSha256`],
    [(m) => { twoProcess(m).scope = "partial"; }, `results[${indexOf(produced, "two-process-run")}].record.scope`],
    [(m) => { twoProcess(m).nodeVersions = ["v22.22.2", "v24.15.0"]; }, `results[${indexOf(produced, "two-process-run")}].record.nodeVersions`],
    [(m) => { delete emptyDirectory(m).nodeVersions; }, `results[${indexOf(produced, "empty-directory-install")}].record.nodeVersions`],
    [(m) => { Object.assign(emptyDirectory(m), { scope: "full", skipped: 0 }); }, `results[${indexOf(produced, "empty-directory-install")}].record.scope`],
    [(m) => { resultOf(m, "node-operation:fee").record.testRun = clone(resultOf(m, "r1").record.testRun); }, `results[${indexOf(produced, "node-operation:fee")}].record.testRun`],
  ];
  for (const [change, path] of cases) assertManifestRefused(mutatedBytes(change), "manifest_malformed", path);
  assert.ok(validateQualificationManifest(mutatedBytes((m) => {
    Object.assign(twoProcess(m), { status: "failed", seller: null, sellerOrigin: null, jobId: null, driverSha256: null });
  })));
  assertManifestRefused(mutatedBytes((m) => {
    Object.assign(twoProcess(m), { status: "failed", driverSha256: "bad" });
  }), "manifest_malformed", `results[${indexOf(produced, "two-process-run")}].record.driverSha256`);
});

test("required node-operation kinds come from the seller kit's exported operation list", () => {
  assert.deepEqual(REQUIRED_QUALIFICATION_RESULTS.filter((kind) => kind.startsWith("node-operation:")), QUALIFICATION_OPERATIONS.map((operation) => `node-operation:${operation}`));
});

test("the manifest module imports and uses the seller kit's operation list", async () => {
  const source = await readFile(MODULE_PATH, "utf8");
  assert.match(source, /^import \{ QUALIFICATION_OPERATIONS \} from "\.\.\/packages\/dacs-seller\/src\/devnet-demo\/qualification-operations\.mjs";$/m);
  const construction = /export const REQUIRED_QUALIFICATION_RESULTS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(source);
  assert.ok(construction, "REQUIRED_QUALIFICATION_RESULTS is built in one expression");
  assert.match(construction[1], /\.\.\.QUALIFICATION_OPERATIONS\.map\(/);
  for (const operation of QUALIFICATION_OPERATIONS) {
    assert.doesNotMatch(source, new RegExp(`["'\`](?:node-operation:)?${operation}["'\`]`), `no copied ${operation} entry`);
  }
});

test("a receipt lock that is missing, a symbolic link, or over its byte limit is refused before parsing, with its cause", async () => {
  const manifest = validateQualificationManifest(bytesOf(validManifest()));
  const missing = await temporaryDirectory("qualification-receipts-");
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory: missing }), "graph_receipt_unreadable", (error) => assert.equal(error.cause.code, "ENOENT"));

  const linked = await temporaryDirectory("qualification-receipts-");
  await mkdir(join(linked, "without-native"));
  await writeFile(join(linked, "target-lock.json"), JSON.stringify({ packages: {} }));
  await symlink(join(linked, "target-lock.json"), join(linked, "without-native", "package-lock.json"));
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory: linked }), "graph_receipt_unreadable", (error) => assert.ok(error.cause instanceof Error));

  const oversized = await writeReceipts({ "without-native": "x".repeat(CONSUME_RECEIPT_LOCK_MAX_BYTES + 1) });
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory: oversized }), "graph_receipt_oversized");
});

test("each wrong-typed retained lock member, or a receipt lock with a duplicate member, is refused with graph_lock_malformed", async () => {
  const { archiveForm, registryForm, admitted } = await npmGeneratedLocks();
  const location = externalLocation(archiveForm, (entry) => EDGE_MAPS.every((edges) => hasEntries(entry[edges])))
    ?? externalLocation(archiveForm, (entry) => hasEntries(entry.dependencies));
  const cases = [
    (entry) => { entry.version = 1; },
    (entry) => { entry.resolved = 1; },
    (entry) => { entry.integrity = 1; },
    (entry) => { entry.optional = "true"; },
    (entry) => { entry.peer = "true"; },
  ];
  for (const edges of EDGE_MAPS) {
    cases.push((entry) => { entry[edges] = "a@1.0.0"; });
    cases.push((entry) => { entry[edges] = { ...entry[edges], "edge-with-number": 1 }; });
  }
  for (const change of cases) {
    const lock = clone(archiveForm);
    change(lock.packages[location]);
    assert.throws(() => dependencyGraphIdentity(lock, admitted), (error) => error.code === "graph_lock_malformed" && error.detail?.location === location);
  }

  const manifest = await manifestForLocks({ withoutNative: archiveForm, withNative: registryForm });
  const duplicate = replaceOnce(Buffer.from(JSON.stringify(archiveForm)), `"${location}":{`, `"${location}":{"resolved":"https://registry.npmjs.org/repeated/-/repeated-1.0.0.tgz",`).toString("utf8");
  const receiptsDirectory = await writeReceipts({ "without-native": duplicate, "with-native": registryForm });
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory }), "graph_lock_malformed", (error) => assert.ok(error.cause instanceof RawJsonAdmissionError));
});

test("schema bounds and graph refusals are individually enforced", async () => {
  const r1 = (m) => resultOf(m, "r1").record;
  const r1Path = `results[${indexOf(validManifest(), "r1")}].record`;
  const emptyDirectory = (m) => resultOf(m, "empty-directory-install").record;
  const emptyDirectoryPath = `results[${indexOf(validManifest(), "empty-directory-install")}].record`;
  const cases = [
    [(m) => { r1(m).evidence.reverse(); }, `${r1Path}.evidence`],
    [(m) => { r1(m).evidence = Array.from({ length: 17 }, (_, index) => ({ name: `evidence-${String(index).padStart(2, "0")}`, sha256: hex(`e${index}`) })); }, `${r1Path}.evidence`],
    [(m) => { r1(m).id = "result r1"; }, `${r1Path}.id`],
    [(m) => { r1(m).id = `result-r1-${"x".repeat(119)}`; }, `${r1Path}.id`],
    [(m) => { emptyDirectory(m).nodeVersions.reverse(); }, `${emptyDirectoryPath}.nodeVersions`],
    [(m) => { emptyDirectory(m).nodeVersions = ["v22.22.2", "v22.22.2"]; }, `${emptyDirectoryPath}.nodeVersions`],
  ];
  assert.equal(`result-r1-${"x".repeat(119)}`.length, 129);
  for (const [change, path] of cases) assertManifestRefused(mutatedBytes(change), "manifest_malformed", path);

  const { archiveForm, admitted } = await npmGeneratedLocks();
  const location = externalLocation(archiveForm);
  for (const replacement of ["scalar entry", { ...archiveForm.packages[location], link: true }]) {
    const lock = clone(archiveForm);
    lock.packages[location] = replacement;
    assert.throws(() => dependencyGraphIdentity(lock, admitted), (error) => error.code === "graph_lock_malformed" && error.detail?.location === location);
  }
});

test("each required schema, graph, package and result-count boundary refuses independently", () => {
  assertManifestRefused(mutatedBytes((m) => { m.schema = "dacs-qualification-manifest/v2"; }), "manifest_malformed", "schema");
  for (const name of QUALIFICATION_GRAPH_NAMES) {
    assertManifestRefused(mutatedBytes((m) => { delete m.dependencyGraphs[name]; }), "manifest_malformed", `dependencyGraphs.${name}`);
  }
  SDK_NAMES.forEach((_, index) => {
    assertManifestRefused(mutatedBytes((m) => { m.packages[index].name = "@kynesyslabs/dacs-other"; }), "manifest_malformed", `packages[${index}].name`);
  });
  const full = validManifest();
  assert.equal(full.results.length, REQUIRED_QUALIFICATION_RESULTS.length);
  assert.ok(validateQualificationManifest(bytesOf(full)));
  full.results.push({ record: recordFor(full, "r1", "result-r1-repeat") });
  const overCount = bytesOf(rehash(sortResults(full)));
  assert.ok(overCount.length <= QUALIFICATION_MANIFEST_MAX_BYTES);
  assertManifestRefused(overCount, "manifest_malformed", "results");
});

test("each testRun count must be a non-negative safe integer", () => {
  const index = indexOf(validManifest(), "r1");
  for (const count of ["requiredChecks", "passedRequired"]) {
    for (const value of [-1, 0.5]) {
      assertManifestRefused(mutatedBytes((m) => { resultOf(m, "r1").record.testRun[count] = value; }), "manifest_test_run_invalid", `results[${index}].record.testRun.${count}`);
    }
    const unsafe = replaceOnce(bytesOf(validManifest()), `"${count}":3`, `"${count}":9007199254740992`);
    assert.throws(() => validateQualificationManifest(unsafe), (error) => error.code === "manifest_not_canonical" &&
      error.cause instanceof RawJsonAdmissionError && error.cause.code === "NUMBER-OUTSIDE-DACS-MAGNITUDE");
  }
});

test("a result cannot bind an unrecorded graph name", () => {
  assertManifestRefused(mutatedBytes((m) => { m.results[0].record.bindings.graphs.unrecorded = hex("unrecorded graph"); }), "manifest_result_binding_mismatch", "results[0].record.bindings.graphs.unrecorded");
});

test("an invalid explicit lock-entry name is refused", () => {
  const lock = { packages: { "": {}, "node_modules/left-pad": { version: "1.3.0", resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" } } };
  assert.match(dependencyGraphIdentity(lock, []), /^[0-9a-f]{64}$/);
  for (const name of ["", "@scope", "a/b", "..", 42]) {
    assertRefused(() => lockEntryName("node_modules/left-pad", { name }), "graph_entry_name_unknown");
    const named = clone(lock);
    named.packages["node_modules/left-pad"].name = name;
    assertRefused(() => dependencyGraphIdentity(named, []), "graph_entry_name_unknown");
  }
});

test("typed and bounded schema fields each reject independently", () => {
  const recordAt = (kind) => [(m) => resultOf(m, kind).record, `results[${indexOf(validManifest(), kind)}].record`];
  const [r1, r1Path] = recordAt("r1");
  const [twoProcess, twoProcessPath] = recordAt("two-process-run");
  const digests = [
    [(m) => m.source, "commit", "source.commit", 40],
    [(m) => m.source, "tree", "source.tree", 40],
    [(m) => m.source, "lockfileSha256", "source.lockfileSha256", 64],
    [(m) => m.packages[1], "sha256", "packages[1].sha256", 64],
    [(m) => m.packages[1], "sbomSha256", "packages[1].sbomSha256", 64],
    [(m) => m.dependencyGraphs, "consume:with-native", "dependencyGraphs.consume:with-native", 64],
    [(m) => m.pluginRevisions, "http-mcp", "pluginRevisions.http-mcp", 40],
    [(m) => m.pluginRevisions, "stdio", "pluginRevisions.stdio", 40],
    [(m) => m.node, "recordSha256", "node.recordSha256", 64],
    [(m) => r1(m).bindings, "sourceCommit", `${r1Path}.bindings.sourceCommit`, 40],
    [(m) => r1(m).bindings.graphs, "consume:with-native", `${r1Path}.bindings.graphs.consume:with-native`, 64],
    [(m) => r1(m).bindings.pluginRevisions, "http-mcp", `${r1Path}.bindings.pluginRevisions.http-mcp`, 40],
    [(m) => r1(m).bindings.pluginRevisions, "stdio", `${r1Path}.bindings.pluginRevisions.stdio`, 40],
    [(m) => r1(m).bindings, "nodeRecordSha256", `${r1Path}.bindings.nodeRecordSha256`, 64],
    [(m) => r1(m).evidence[0], "sha256", `${r1Path}.evidence[0].sha256`, 64],
    [(m) => r1(m).testRun, "suiteSha256", `${r1Path}.testRun.suiteSha256`, 64],
    [(m) => r1(m).testRun, "reportSha256", `${r1Path}.testRun.reportSha256`, 64],
    [(m) => twoProcess(m), "driverSha256", `${twoProcessPath}.driverSha256`, 64],
  ];
  const cases = [[(m) => { m.source.repository = ""; }, "source.repository"]];
  for (const [owner, key, path, length] of digests) {
    cases.push([(m) => { owner(m)[key] = "Z".repeat(length); }, path]);
    cases.push([(m) => { owner(m)[key] = owner(m)[key].slice(1); }, path]);
  }
  cases.push(
    [(m) => { m.packages[2].version = 1; }, "packages[2].version"],
    [(m) => { m.packages[2].integrity = "sha256-abc"; }, "packages[2].integrity"],
    [(m) => { r1(m).bindings.archives[3].version = 1; }, `${r1Path}.bindings.archives[3].version`],
    [(m) => { r1(m).bindings.archives[3].integrity = 1; }, `${r1Path}.bindings.archives[3].integrity`],
    [(m) => { twoProcess(m).skipped = "0"; }, `${twoProcessPath}.skipped`],
    [(m) => { m.toolchain.node = 22; }, "toolchain.node"],
    [(m) => { m.toolchain.node = "22.22.2"; }, "toolchain.node"],
    [(m) => { m.toolchain.npm = 11; }, "toolchain.npm"],
    [(m) => { m.toolchain.npm = "v11.19.0"; }, "toolchain.npm"],
    [(m) => { r1(m).evidence[0].name = ""; }, `${r1Path}.evidence[0].name`],
    [(m) => { r1(m).evidence[0].name = "a".repeat(129); }, `${r1Path}.evidence[0].name`],
    [(m) => { r1(m).cause = "c".repeat(513); }, `${r1Path}.cause`],
    [(m) => { r1(m).cause = 1; }, `${r1Path}.cause`],
  );
  for (const key of ["version", "buildIdentity", "chainIdentity"]) {
    cases.push([(m) => { m.node[key] = ""; }, `node.${key}`], [(m) => { m.node[key] = 1; }, `node.${key}`]);
  }
  for (const [change, path] of cases) assertManifestRefused(mutatedBytes(change), "manifest_malformed", path);
  for (const contentSha256 of ["Z".repeat(64), hex("short").slice(1)]) {
    assertManifestRefused(mutatedBytes((m) => { m.results[0].contentSha256 = contentSha256; }, { rehashRecords: false }), "manifest_malformed", "results[0].contentSha256");
  }
  assert.ok(validateQualificationManifest(mutatedBytes((m) => { r1(m).cause = "c".repeat(512); })));
});

test("raw JSON number and depth limits refuse before schema validation", () => {
  const canonical = bytesOf(validManifest());
  const unsafe = replaceOnce(canonical, '"skipped":0', '"skipped":9007199254740992');
  const deep = replaceOnce(canonical, '"cause":null', `"cause":${"[".repeat(125)}${"]".repeat(125)}`);
  assert.ok(deep.length < QUALIFICATION_MANIFEST_MAX_BYTES);
  for (const [bytes, code] of [[unsafe, "NUMBER-OUTSIDE-DACS-MAGNITUDE"], [deep, "JSON-NESTING-TOO-DEEP"]]) {
    assert.throws(() => validateQualificationManifest(bytes), (error) => error.code === "manifest_not_canonical" &&
      error.cause instanceof RawJsonAdmissionError && error.cause.code === code);
  }
});

test("the module writes no file", async () => {
  const { archiveForm, registryForm, admitted } = await npmGeneratedLocks();
  const manifest = await manifestForLocks({ withoutNative: archiveForm, withNative: registryForm });
  const receiptsDirectory = await writeReceipts({ "without-native": archiveForm, "with-native": registryForm });
  const snapshot = async (directory) => Promise.all((await readdir(directory, { recursive: true })).sort().map(async (name) => {
    const { size, mtimeMs } = await stat(join(directory, name));
    return `${name} ${size} ${mtimeMs}`;
  }));
  const watched = [receiptsDirectory, join(REPOSITORY, "scripts")];
  const before = await Promise.all(watched.map(snapshot));
  validateQualificationManifest(bytesOf(manifest));
  dependencyGraphIdentity(archiveForm, admitted);
  await admitConsumedGraphs({ manifest, receiptsDirectory });
  await assertRejected(admitConsumedGraphs({ manifest, receiptsDirectory: join(receiptsDirectory, "absent") }), "graph_receipt_unreadable");
  assert.deepEqual(await Promise.all(watched.map(snapshot)), before);
});

test("the loopback registry answers a pinned upstream package from the pinned version's own document only", async () => {
  const name = "example-upstream";
  const base = "https://registry.npmjs.org/";
  const pinnedIntegrity = `sha512-${"A".repeat(86)}==`;
  const version = (number, integrity) => ({ name, version: number, dist: { integrity, tarball: `${base}${name}/-/${name}-${number}.tgz` } });
  const documents = { "1.0.0": version("1.0.0", pinnedIntegrity), "2.0.0": version("2.0.0", `sha512-${"B".repeat(86)}==`) };
  const realFetch = globalThis.fetch;
  const upstreamReads = [];
  globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith(base)) return realFetch(url, options);
    upstreamReads.push(String(url));
    const document = documents[String(url).slice(`${base}${name}/`.length)];
    return document ? new Response(JSON.stringify(document)) : new Response("{}", { status: 404 });
  };
  const registry = await startLoopbackNpmRegistry({ upstream: [{ name, version: "1.0.0", resolved: `${base}${name}/-/${name}-1.0.0.tgz`, integrity: pinnedIntegrity }] });
  try {
    const answer = await realFetch(`${registry.url}${name}`);
    assert.equal(answer.status, 200);
    const served = await answer.json();
    assert.deepEqual(Object.keys(served.versions), ["1.0.0"]);
    assert.equal(served.versions["1.0.0"].dist.tarball, `${registry.url}${name}/-/1.0.0.tgz`);
    assert.deepEqual(upstreamReads, [`${base}${name}/1.0.0`]);
    assert.deepEqual(registry.failures, []);
  } finally {
    globalThis.fetch = realFetch;
    await registry.close();
  }
});

test("the loopback registry refuses an upstream version document above its 8 MiB limit and serves one of exactly the limit", async () => {
  const name = "example-large";
  const base = "https://registry.npmjs.org/";
  const limit = 8 * 1024 * 1024;
  const integrity = `sha512-${"A".repeat(86)}==`;
  const stream = (bytes) => new ReadableStream({
    start(controller) {
      for (let sent = 0; sent < bytes; sent += 1024 * 1024) controller.enqueue(new Uint8Array(Math.min(1024 * 1024, bytes - sent)).fill(32));
      controller.close();
    },
  });
  const document = JSON.stringify({ name, version: "1.0.0", dist: { integrity, tarball: `${base}${name}/-/${name}-1.0.0.tgz` } });
  const padded = Buffer.concat([Buffer.from(document), Buffer.alloc(limit - document.length, 32)]);
  const realFetch = globalThis.fetch;
  let answerBytes;
  globalThis.fetch = async (url, options) => (String(url).startsWith(base) ? new Response(answerBytes) : realFetch(url, options));
  const registry = await startLoopbackNpmRegistry({ upstream: [{ name, version: "1.0.0", resolved: `${base}${name}/-/${name}-1.0.0.tgz`, integrity }] });
  try {
    answerBytes = stream(limit + 1);
    assert.equal((await realFetch(`${registry.url}${name}`)).status, 502);
    assert.deepEqual(registry.failures, [`${base}${name}/1.0.0 is over ${limit} bytes`]);
    answerBytes = padded;
    // A document of exactly the limit is served; a new registry reads it afresh.
    const second = await startLoopbackNpmRegistry({ upstream: [{ name, version: "1.0.0", resolved: `${base}${name}/-/${name}-1.0.0.tgz`, integrity }] });
    try {
      assert.equal((await realFetch(`${second.url}${name}`)).status, 200);
      assert.deepEqual(second.failures, []);
    } finally {
      await second.close();
    }
  } finally {
    globalThis.fetch = realFetch;
    await registry.close();
  }
});

test("the loopback registry serves a version document only when it matches every integrity the lock pins for that name and version", async () => {
  const name = "example-dual";
  const base = "https://registry.npmjs.org/";
  const sha512 = `sha512-${"A".repeat(86)}==`;
  const sha1 = `sha1-${Buffer.alloc(20, 1).toString("base64")}`;
  const sha1Hex = "01".repeat(20);
  const resolved = `${base}${name}/-/${name}-1.0.0.tgz`;
  const realFetch = globalThis.fetch;
  let dist;
  globalThis.fetch = async (url, options) => (String(url).startsWith(base)
    ? new Response(JSON.stringify({ name, version: "1.0.0", dist }))
    : realFetch(url, options));
  const answerFor = async (integrities) => {
    const registry = await startLoopbackNpmRegistry({ upstream: integrities.map((integrity) => ({ name, version: "1.0.0", resolved, integrity })) });
    try {
      return { status: (await realFetch(`${registry.url}${name}`)).status, failures: [...registry.failures] };
    } finally {
      await registry.close();
    }
  };
  try {
    dist = { integrity: sha512, shasum: sha1Hex };
    assert.deepEqual(await answerFor([sha512, sha1]), { status: 200, failures: [] });
    assert.deepEqual(await answerFor([sha1]), { status: 200, failures: [] });
    dist = { integrity: sha512, shasum: "02".repeat(20) };
    assert.equal((await answerFor([sha512, sha1])).status, 502);
    assert.equal((await answerFor([sha1])).status, 502);
    assert.equal((await answerFor([sha512])).status, 200);
    dist = { integrity: `sha512-${"B".repeat(86)}==`, shasum: sha1Hex };
    assert.equal((await answerFor([sha512, sha1])).status, 502);
    dist = { integrity: sha512 };
    const missing = await answerFor([sha512, sha1]);
    assert.equal(missing.status, 502);
    assert.deepEqual(missing.failures, [`${name}@1.0.0: registry integrity differs from the lock`]);
    assert.equal((await answerFor([`sha256-${"C".repeat(43)}=`])).status, 502);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the loopback registry answers a path with an invalid percent-escape 404, not 502", async () => {
  const registry = await startLoopbackNpmRegistry({ upstream: [{ name: "example-pinned", version: "1.0.0", resolved: "https://registry.npmjs.org/example-pinned/-/example-pinned-1.0.0.tgz", integrity: `sha512-${"A".repeat(86)}==` }] });
  try {
    for (const path of ["%", "example%ZZ", "%E0%A4%A", "%2/-/1.0.0.tgz", "example-pinned%/-/1.0.0.tgz"]) {
      const answer = await fetch(`${registry.url}${path}`);
      assert.equal(answer.status, 404, path);
      await answer.arrayBuffer();
    }
    assert.deepEqual(registry.failures, []);
  } finally {
    await registry.close();
  }
});

test("release admission admits the normalized SBOMs a strict release set writes, and refuses a wrong subject SHA-512, npm's synthetic root or a changed SBOM byte", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, async () => {
  const run = releaseSet(releaseFixture(), { strict: true });
  assert.equal(run.status, 0, run.output);
  const written = Object.fromEntries(await Promise.all(SDK_NAMES.map(async (name) => {
    const record = run.provenance.packages[name];
    return [name, { record, archive: await readFile(join(run.outputDirectory, record.filename)), sbom: await readFile(join(run.outputDirectory, record.sbom)) }];
  })));
  // Admission inputs around the written archives and SBOMs; the fixture derives every digest and the manifest from them.
  const inputsWith = ({ edit = () => {}, tamper } = {}) => admissionFixture({ tamper, edit: (pieces) => {
    for (const name of SDK_NAMES) {
      pieces.archives[name].bytes = written[name].archive;
      pieces.sboms[name] = JSON.parse(written[name].sbom.toString("utf8"));
    }
    edit(pieces);
  } });
  const admit = (inputs) => admitQualifiedRelease({ ...inputs, readNodeBuild: async () => inputs.manifest.node, deadlineMs: 10_000 });
  const inputs = inputsWith();
  for (const name of SDK_NAMES) {
    assert.ok(inputs.sbomFiles[name].equals(written[name].sbom), `${name} SBOM is admitted as written`);
    for (const field of ["sha256", "integrity", "sbomSha256", "sbomSubjectSha512"]) {
      assert.equal(inputs.provenance.packages[name][field], written[name].record[field], `${name} ${field}`);
    }
  }
  assert.deepEqual(await admit(inputs), { ok: true });
  const [core] = SDK_NAMES;
  const refusals = {
    "a wrong subject SHA-512": inputsWith({ edit: (pieces) => { pieces.sboms[core].metadata.component.hashes[0].content = "ab".repeat(64); } }),
    "npm's synthetic root": inputsWith({ edit: (pieces) => { pieces.sboms[core].metadata.component.name = "sbom-core"; } }),
    "a changed SBOM byte": inputsWith({ tamper: (set) => { set.sbomFiles[core] = Buffer.from(set.sbomFiles[core]); set.sbomFiles[core][0] ^= 1; } }),
  };
  for (const [label, refused] of Object.entries(refusals)) {
    const result = await admit(refused);
    assert.deepEqual([result.ok, result.codes], [false, ["qualification_sbom_changed"]], label);
  }
});
