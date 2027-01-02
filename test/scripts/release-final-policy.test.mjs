import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { parse } from "yaml";
import { admitQualifiedRelease, dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import { checkGenerator, createBoundedSourceReader, loadPolicy, readBoundedFile, release, validateManifest } from "../../scripts/release-checks.mjs";
import { admittedNativeDriver } from "../../scripts/release-consumer-commands.mjs";
import { assertFinalInstallLock, finalInstallRecipe } from "../../scripts/release-install-recipe.mjs";
import { validateExactExports, validatePackedContent } from "../../scripts/release-policy-rules.mjs";
import { CORE, FIVE, PLANNED, publish, publisherFixture, registryLock } from "./fixtures/publisher-harness.mjs";
import { nativeFixtureExecutor, sourceTree } from "./fixtures/release-source-tree.mjs";
import { admissionFixture } from "./helpers/release-admission-fixture.mjs";

const CLIENT_EXPORTS = [
  ".", "./wallet/durable-journal", "./node-wallet", "./substrate/demos", "./purchase/evidence-recorder", "./rpc-endpoint",
  "./purchase/wallet-bridge", "./wallet/effect-history", "./wallet/devnet-delivery-transport", "./dacs/sr2-receipts",
  "./listing/read-only", "./effect-sources", "./host/verified-enrollment-reader", "./host/buyer-protocol-inputs",
  "./host/buyer-talk",
];
const CLIENT_TARGETS = {
  "./purchase/evidence-recorder": "./src/passive-evidence-recorder.mjs",
  "./effect-sources": "./src/wallet/keyless-effect-sources.mjs",
  "./host/verified-enrollment-reader": "./src/host/verified-enrollment-reader.mjs",
  "./host/buyer-protocol-inputs": "./src/host/buyer-protocol-inputs.mjs",
};
const CORE_RELEASE_DOCUMENTS = ["docs/testnet-profile-tp1.md", "docs/about-the-testnet-release.md", "conformance/tp1-register.json"];

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const policy = await loadPolicy(repositoryRoot);
const definitionOf = name => policy.packages.find(definition => definition.name === name);
const manifestOf = definition => JSON.parse(readFileSync(join(repositoryRoot, definition.directory, "package.json"), "utf8"));
const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

// Packs the real package with npm, extracts it and returns its members and the extracted package root.
function packed(definition) {
  const directory = mkdtempSync(join(tmpdir(), "dacs-final-policy-"));
  scratch.push(directory);
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory],
    { cwd: join(repositoryRoot, definition.directory), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  execFileSync("tar", ["-xzf", join(directory, pack.filename), "-C", directory]);
  return { files: pack.files.map(file => file.path), packageRoot: join(directory, "package") };
}

const checkPackedContent = (definition, files, packageRoot) =>
  validatePackedContent(definition, files, path => readBoundedFile(packageRoot, path), createBoundedSourceReader(repositoryRoot, definition));

test("core's packed archive contains both TP-1 documents and the register, byte-equal to the source", { timeout: 120_000 }, async () => {
  const core = definitionOf("@kynesyslabs/dacs");
  assert.deepEqual(core.packedContent.required, CORE_RELEASE_DOCUMENTS);
  const { files, packageRoot } = packed(core);
  for (const document of CORE_RELEASE_DOCUMENTS) assert.ok(files.includes(document), document);
  await checkPackedContent(core, files, packageRoot);
});

test("the kit's packed archive contains no operator-custody.mjs and no guard-bypass module", { timeout: 120_000 }, async () => {
  const seller = definitionOf("@kynesyslabs/dacs-seller");
  const { files, packageRoot } = packed(seller);
  assert.ok(files.includes("src/kit-operation-guard.mjs"), "the shipped guard module is packed");
  assert.deepEqual(files.filter(file => /operator-custody|seller-issuance|bypass|for-?test|^test\//i.test(file)), []);
  await checkPackedContent(seller, files, packageRoot);
  await assert.rejects(checkPackedContent(seller, [...files, "test/deep/nested/b.mjs"], packageRoot),
    /forbidden packed file: test\/deep\/nested\/b\.mjs/);
});

test("all five manifests and the policy declare the same engines range, which admits and refuses the named Node versions", () => {
  for (const definition of policy.packages) assert.deepEqual(manifestOf(definition).engines, policy.engines, definition.name);
  for (const version of ["20.19.0", "20.20.0", "22.12.0", "22.22.2", "24.15.0"]) assert.ok(semver.satisfies(version, policy.engines.node), version);
  for (const version of ["18.20.4", "20.18.3", "21.7.3", "22.11.0"]) assert.ok(!semver.satisfies(version, policy.engines.node), version);
  const core = definitionOf("@kynesyslabs/dacs");
  assert.throws(() => validateManifest({ ...manifestOf(core), engines: { node: ">=22.12.0" } }, core, policy), /engines\.node must be the release range/);
});

test("every client export in the installed inventory is a required export, and no unlisted export ships", () => {
  const client = definitionOf("@kynesyslabs/dacs-client"), manifest = manifestOf(client);
  assert.deepEqual(Object.keys(manifest.exports).sort(), [...CLIENT_EXPORTS].sort());
  assert.deepEqual([...client.requiredExports].sort(), [...CLIENT_EXPORTS].sort());
  assert.equal(client.exactExports, true);
  for (const [key, target] of Object.entries(CLIENT_TARGETS)) assert.equal(manifest.exports[key], target, key);
  assert.doesNotThrow(() => validateManifest(manifest, client, policy));
  const withoutRecorder = { ...client, requiredExports: client.requiredExports.filter(key => key !== "./purchase/evidence-recorder") };
  assert.throws(() => validateExactExports(withoutRecorder, manifest), /missing \[\], unlisted \[\.\/purchase\/evidence-recorder\]/);
  const { ["./purchase/evidence-recorder"]: removed, ...exports } = manifest.exports;
  assert.equal(removed, CLIENT_TARGETS["./purchase/evidence-recorder"]);
  assert.throws(() => validateManifest({ ...manifest, exports }, client, policy), /missing public export \.\/purchase\/evidence-recorder/);
});

// Asserts that `run()` (sync or async) throws `expected`: a message pattern, or an error code, with a kept cause when
// `withCause`.
async function assertMissingEvidenceRefused(label, run, expected, withCause = false) {
  let outcome;
  try { outcome = await run(); } catch (error) { outcome = error; }
  assert.ok(outcome instanceof Error, `${label}: refused, not ${JSON.stringify(outcome)?.slice(0, 200)}`);
  if (expected instanceof RegExp) assert.match(outcome.message, expected, label);
  else assert.equal(outcome.code, expected, `${label}: ${outcome.message}`);
  if (withCause) assert.ok(outcome.cause instanceof Error, `${label}: the cause is kept`);
}

test("one table-driven missing-evidence matrix runs validateManifest exports, checkGenerator pins, the final-install lock check, dependencyGraphIdentity and manifest-versus-provenance fields with the required item absent, undefined on both sides, empty and root-only where the input is a lock; every case refuses with no success or passing record and pre-publication cases make 0 publish calls. Use each owner's real exported validator and valid composition-specific controls; no copied validator", { timeout: 240_000 }, async () => {
  const core = definitionOf("@kynesyslabs/dacs"), seller = definitionOf("@kynesyslabs/dacs-seller"), node = definitionOf("@kynesyslabs/dacs-node");
  // validateManifest: one required export of the real core manifest.
  const [requiredExport] = core.requiredExports.filter(key => key !== ".");
  assert.doesNotThrow(() => validateManifest(manifestOf(core), core, policy), "control");
  for (const [label, edit] of [["absent", exports => { delete exports[requiredExport]; }], ["undefined", exports => { exports[requiredExport] = undefined; }],
    ["empty", exports => { exports[requiredExport] = ""; }]]) {
    const manifest = structuredClone(manifestOf(core));
    edit(manifest.exports);
    await assertMissingEvidenceRefused(`export ${label}`, () => validateManifest(manifest, core, policy), /export/);
  }
  // checkGenerator: the seller's and dacs-node's driver pins, refused before the generator runs.
  const pinned = () => [seller, node].map(definition => ({ manifest: structuredClone(manifestOf(definition)) }));
  const [sellerPin, nodePin] = [a => a[0].manifest.dependencies, a => a[1].manifest.optionalDependencies];
  assert.deepEqual(admittedNativeDriver(pinned()), { name: "better-sqlite3", version: manifestOf(seller).dependencies["better-sqlite3"] }, "control");
  for (const [label, edit] of [
    ["seller pin absent", a => { delete sellerPin(a)["better-sqlite3"]; }], ["seller pin empty", a => { sellerPin(a)["better-sqlite3"] = ""; }],
    ["node pin absent", a => { delete nodePin(a)["better-sqlite3"]; }], ["node pin empty", a => { nodePin(a)["better-sqlite3"] = ""; }],
    ["both pins undefined", a => { sellerPin(a)["better-sqlite3"] = undefined; nodePin(a)["better-sqlite3"] = undefined; }],
  ]) {
    const artifacts = pinned();
    edit(artifacts);
    await assertMissingEvidenceRefused(label, () => checkGenerator("/no-generated-consumer", artifacts, () => {}), /native dependency must use an exact version/);
  }
  // release('check') on a source tree: a valid control passes, and each missing required item blocks the result with no
  // receipt for the consumer phase that would have installed it.
  const checked = async (label, edit, expected) => {
    const root = mkdtempSync(join(tmpdir(), "dacs-final-policy-")), outputDirectory = join(root, "results");
    try {
      await sourceTree(root, policy.plannedVersion, true);
      edit(root);
      const attempt = release("check", { root, outputDirectory, log: () => {}, execute: nativeFixtureExecutor() });
      if (!expected) {
        assert.equal((await attempt).ready, true, `${label}: control passes`);
        const [run] = readdirSync(outputDirectory);
        assert.equal(JSON.parse(readFileSync(join(outputDirectory, run, "result.json"), "utf8")).status, "passed", label);
        assert.ok(existsSync(join(outputDirectory, run, "with-native", "receipt.json")), `${label}: receipt kept`);
        return;
      }
      await assert.rejects(attempt, expected, label);
      const [run] = readdirSync(outputDirectory);
      assert.equal(JSON.parse(readFileSync(join(outputDirectory, run, "result.json"), "utf8")).status, "blocked", label);
      assert.equal(existsSync(join(outputDirectory, run, "with-native", "receipt.json")), false, `${label}: no passing receipt`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const editManifest = (definitionName, edit) => root => {
    const path = join(root, definitionOf(definitionName).directory, "package.json"), value = JSON.parse(readFileSync(path, "utf8"));
    edit(value);
    writeFileSync(path, JSON.stringify(value));
  };
  await checked("control", () => {});
  await checked("core export absent", editManifest("@kynesyslabs/dacs", value => { delete value.exports[requiredExport]; }), /export/);
  await checked("core export empty", editManifest("@kynesyslabs/dacs", value => { value.exports[requiredExport] = ""; }), /export/);
  await checked("seller pin absent", editManifest("@kynesyslabs/dacs-seller", value => { delete value.dependencies["better-sqlite3"]; }), /native dependency must use an exact version/);
  await checked("seller pin empty", editManifest("@kynesyslabs/dacs-seller", value => { value.dependencies["better-sqlite3"] = ""; }), /native dependency must use an exact version/);
  // The final-install lock check and the graph identity, on the registry lock of the five releases.
  const receipts = Object.fromEntries(FIVE.map(name => [name, { integrity: `sha512-${Buffer.from(`TEST ${name}`).toString("base64")}` }]));
  const archives = FIVE.map(name => ({ name, version: PLANNED, integrity: receipts[name].integrity }));
  const recipe = finalInstallRecipe(FIVE.map(name => ({ name, version: PLANNED })), FIVE.map(name => `${name}@${PLANNED}`),
    { cache: "/final-install-cache", source: "registry" });
  const lock = registryLock(receipts), bytesOf = value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  const rootOnly = { ...lock, packages: { "": lock.packages[""] } };
  assert.equal(assertFinalInstallLock({ lockBytes: bytesOf(lock), recipe, archives }), dependencyGraphIdentity(lock, archives), "control");
  for (const [label, input, withCause] of [
    ["lock absent", { recipe, archives }], ["lock undefined", { lockBytes: undefined, recipe, archives }],
    ["lock empty", { lockBytes: bytesOf(""), recipe, archives }, true], ["lock root-only", { lockBytes: bytesOf(rootOnly), recipe, archives }, true],
    ["recipe absent", { lockBytes: bytesOf(lock), archives }], ["archives absent", { lockBytes: bytesOf(lock), recipe }],
    ["archives empty", { lockBytes: bytesOf(lock), recipe, archives: [] }],
    ["an SDK entry from a file", { lockBytes: bytesOf({ ...lock, packages: { ...lock.packages, [`node_modules/${CORE}`]: { ...lock.packages[`node_modules/${CORE}`], resolved: "file:../core.tgz" } } }), recipe, archives }],
  ]) await assertMissingEvidenceRefused(label, () => assertFinalInstallLock(input), "final_install_lock_invalid", withCause);
  for (const [label, value] of [["absent", undefined], ["no packages", {}], ["undefined packages", { packages: undefined }],
    ["empty packages", { packages: {} }], ["root-only", rootOnly]]) {
    await assertMissingEvidenceRefused(`graph of a lock ${label}`, () => dependencyGraphIdentity(value, archives), "graph_lock_malformed");
  }
  // Manifest against provenance: the admission core refuses before any node read, and the publisher before any publish.
  const admitted = admissionFixture(), reads = [];
  const admit = provenance => admitQualifiedRelease({ ...admitted, provenance, deadlineMs: 5_000, readNodeBuild: async () => { reads.push(1); } });
  for (const [label, provenance] of [["provenance absent", undefined], ["provenance empty", {}],
    ["provenance toolchain undefined", { ...admitted.provenance, toolchain: undefined }], ["provenance source empty", { ...admitted.provenance, source: {} }]]) {
    const outcome = await admit(provenance);
    assert.equal(outcome.ok, false, label);
  }
  assert.equal(reads.length, 0);
  for (const [label, fixture, env, code] of [
    ["admission absent", publisherFixture({ admission: null }), {}, /strict five-package admission/],
    ["admission empty", publisherFixture({ admission: "" }), {}, /strict five-package admission/],
    ["manifest absent", publisherFixture(), { DACS_QUALIFICATION_MANIFEST: null }, /qualification_manifest_digest/],
    ["manifest empty", publisherFixture(), { DACS_QUALIFICATION_MANIFEST: "" }, /qualification_manifest_digest|manifest_/],
  ]) {
    const result = publish(fixture, env);
    assert.notEqual(result.status, 0, `${label}: ${result.output}`);
    assert.match(result.output, code, label);
    assert.deepEqual(result.npmCalls, [], `${label}: no publish`);
    assert.deepEqual(result.installCalls, [], `${label}: no install`);
    assert.doesNotMatch(result.output, /all five packages are at/, label);
  }
});

test("validateExactExports names every required export as missing when a manifest has no export map", () => {
  const client = definitionOf("@kynesyslabs/dacs-client");
  const missing = `export keys differ from the policy: missing [${client.requiredExports.join(", ")}], unlisted []`;
  for (const exports of [undefined, null, [], "./src/index.mjs", 7]) {
    assert.throws(() => validateExactExports(client, { exports }), error => error.message === missing, JSON.stringify(exports));
  }
  assert.throws(() => validateExactExports(client, {}), { message: missing });
});

test("validateExactExports names an export key that is not a subpath as unlisted", () => {
  const client = definitionOf("@kynesyslabs/dacs-client"), manifest = manifestOf(client);
  const missing = `export keys differ from the policy: missing [${client.requiredExports.join(", ")}], unlisted [bad]`;
  assert.throws(() => validateExactExports(client, { exports: { bad: "./index.mjs" } }), { message: missing });
  assert.throws(() => validateExactExports(client, { exports: { ...manifest.exports, bad: "./index.mjs" } }),
    { message: "export keys differ from the policy: missing [], unlisted [bad]" });
});

test("workflow tarball names follow package.json, so a version change edits no workflow", () => {
  const ci = parse(readFileSync(join(repositoryRoot, ".github/workflows/ci.yml"), "utf8"));
  const runs = Object.values(ci.jobs).flatMap(job => (job.steps ?? []).map(step => step.run ?? ""));
  assert.deepEqual(runs.filter(run => /\d+\.\d+\.\d+(?:-[\w.]+)?\.tgz/.test(run)), []);
  const naming = runs.filter(run => run.includes("$PACKAGE_VERSION") || run.includes("${PACKAGE_VERSION}"));
  assert.ok(naming.length > 0);
  for (const run of naming) assert.ok(run.includes(`PACKAGE_VERSION="$(node -p 'require("./package.json").version')"`), run.slice(0, 200));
});
