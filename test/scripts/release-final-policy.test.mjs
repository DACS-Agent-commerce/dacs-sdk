import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { parse } from "yaml";
import { createBoundedSourceReader, loadPolicy, readBoundedFile, validateManifest } from "../../scripts/release-checks.mjs";
import { validateExactExports, validatePackedContent } from "../../scripts/release-policy-rules.mjs";

const CLIENT_EXPORTS = [
  ".", "./wallet/durable-journal", "./node-wallet", "./substrate/demos", "./purchase/evidence-recorder", "./rpc-endpoint",
  "./purchase/wallet-bridge", "./wallet/effect-history", "./wallet/devnet-delivery-transport", "./dacs/sr2-receipts",
  "./listing/read-only", "./effect-sources",
];
const CLIENT_TARGETS = {
  "./purchase/evidence-recorder": "./src/passive-evidence-recorder.mjs",
  "./effect-sources": "./src/wallet/keyless-effect-sources.mjs",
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
