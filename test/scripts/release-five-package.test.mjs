import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { RELEASE_PACKAGE_LABELS, packages as policyPackages, prepare } from "../../scripts/release-checks.mjs";
import { discoverTests } from "../../packages/dacs-client/scripts/test.mjs";
import { FILE_DEADLINES_MS } from "../release/two-process/case-files.mjs";
import { CLIENT, CORE, FIVE, GENERATOR, HOST, PLANNED, SELLER, publish, publisherFixture } from "./fixtures/publisher-harness.mjs";
import {
  DIRECTORIES, RELEASE_SET_TEST_TIMEOUT_MS, fixtureManifest, releaseFixture, releaseSet, releaseSetAgainstRegistry, repoRoot, tempDirectory,
} from "./fixtures/release-set-harness.mjs";

function assertRefusedBeforeNetwork(result, pattern) {
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, pattern);
  assert.equal(result.fetchCalls.length, 0);
  assert.equal(result.npmCalls.length, 0);
}

test("the release set refuses missing, extra and misplaced arguments with its usage and creates no output directory", () => {
  const output = join(tempDirectory("dacs-release-set-usage-"), "release-set");
  for (const args of [
    [], ["--output-dir"], ["--output-dir", "--strict"], [output], [output, "--output-dir"],
    ["--output-dir", output, "extra"], ["extra", "--output-dir", output], ["--output-dir", output, "--strict", "extra"],
  ]) {
    const result = spawnSync(process.execPath, [join(repoRoot, "scripts/verify-release-set.mjs"), ...args], { encoding: "utf8", timeout: 60_000 });
    const named = JSON.stringify(args);
    assert.equal(result.status, 1, `${named}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /Error: usage: node scripts\/verify-release-set\.mjs --output-dir <new-directory> \[--strict\]/, named);
    assert.equal(existsSync(output), false, named);
  }
});

test("the publisher refuses provenance missing one of the five packages before any registry read or publish", () => {
  for (const missing of FIVE) {
    const result = publish(publisherFixture({ names: FIVE.filter((name) => name !== missing) }));
    assertRefusedBeforeNetwork(result, new RegExp(`provenance is missing ${missing.replaceAll("/", "\\/")}\\s`));
  }
});

test("the publisher refuses provenance naming an unknown sixth package", () => {
  const result = publish(publisherFixture({ names: [...FIVE, "@kynesyslabs/dacs-extra"] }));
  assertRefusedBeforeNetwork(result, /provenance names unknown @kynesyslabs\/dacs-extra\s/);
});

test("the publisher refuses provenance not produced by strict admission", () => {
  for (const admission of ["preparation", null, "strict-three"]) {
    assertRefusedBeforeNetwork(publish(publisherFixture({ admission })), /strict five-package admission/);
  }
});

test("the publisher refuses provenance listing the five out of policy order", () => {
  const result = publish(publisherFixture({ names: [CORE, CLIENT, HOST, SELLER, GENERATOR] }));
  assertRefusedBeforeNetwork(result, /not in policy order/);
});

test("the publisher publishes the five in policy order: core, dacs-node, client, seller, generator", () => {
  const result = publish(publisherFixture());
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.publishedNames, [
    "@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client", "@kynesyslabs/dacs-seller", "create-dacs-agent",
  ]);
});

test("an existing exact version is skipped and the remaining packages publish in order", () => {
  const result = publish(publisherFixture({ existing: { [CORE]: "same", [HOST]: "same" } }));
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.publishedNames, [CLIENT, SELLER, GENERATOR]);
  assert.match(result.output, new RegExp(`@kynesyslabs/dacs@${PLANNED.replaceAll('.', '\\.')} already matches`));
});

test("a conflicting existing version of the last package refuses before the first publish", () => {
  const result = publish(publisherFixture({ existing: { [GENERATOR]: "other" } }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /existing_release_conflict for create-dacs-agent/);
  assert.equal(result.fetchCalls.length, 5);
  assert.equal(result.npmCalls.length, 0);
});

test("a publish that fails midway leaves the earlier packages published and a rerun resumes after them", () => {
  const fixture = publisherFixture();
  const failed = publish(fixture, { NPM_FAIL_ON: `${basename(CLIENT)}-${PLANNED}.tgz` });
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /publish_outcome_unknown for @kynesyslabs\/dacs-client/);
  assert.deepEqual(failed.publishedNames, [CORE, HOST]);
  const rerun = publish(fixture);
  assert.equal(rerun.status, 0, rerun.output);
  // The log accumulates: no package appears twice, so the rerun sent only the remaining three.
  assert.deepEqual(rerun.publishedNames, FIVE);
});

test("the publisher refuses an artifact directory with no provenance before any registry read", () => {
  const fixture = publisherFixture();
  rmSync(join(fixture.artifactDirectory, "release-provenance.json"));
  assertRefusedBeforeNetwork(publish(fixture), /release-provenance\.json/);
});

test("the publisher refuses to run outside GitHub Actions or without the exact confirmation", () => {
  assertRefusedBeforeNetwork(publish(publisherFixture(), { GITHUB_ACTIONS: null }), /restricted to the reviewed GitHub workflow/);
  assertRefusedBeforeNetwork(publish(publisherFixture(), { DACS_NPM_PUBLISH_CONFIRM: null }), /confirmation is absent/);
  assertRefusedBeforeNetwork(publish(publisherFixture(), { DACS_NPM_PUBLISH_CONFIRM: `publish:${PLANNED}:latest` }), /confirmation is absent/);
});

// ---- The release set, run on a fixture checkout holding the real scripts ----

let strictRun;
const strictRunOnFiveReleasablePackages = () => (strictRun ??= releaseSet(releaseFixture(), { strict: true }));

test("the strict release set records strict-five admission and the policy order", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = strictRunOnFiveReleasablePackages();
  assert.equal(run.status, 0, run.output);
  assert.equal(run.provenance.admission, "strict-five");
  assert.deepEqual(run.provenance.order, FIVE);
  assert.deepEqual(Object.keys(run.provenance.packages), FIVE);
});

test("the strict release set refuses a package whose internal dependency comes later in policy order", { timeout: 150_000 }, () => {
  const root = releaseFixture({ changes: { [HOST]: { peerDependencies: { [CORE]: PLANNED, [SELLER]: PLANNED } } } });
  const run = releaseSet(root, { strict: true });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /@kynesyslabs\/dacs-node depends on @kynesyslabs\/dacs-seller, which comes later in policy order/);
  assert.equal(run.provenance, undefined);
});

test("the strict release set refuses a root whose policy file is invalid before it packs anything", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  assert.equal(strictRunOnFiveReleasablePackages().status, 0, "the valid control passes");
  const build = "node -e \"require('node:fs').writeFileSync('build-ran', '')\"";
  const root = releaseFixture({ changes: { [CORE]: { scripts: { build, "host:build": "node -e 0", "generator:build": "node -e 0" } } } });
  const policyPath = join(root, "scripts/release-policy.json"), policy = JSON.parse(readFileSync(policyPath, "utf8"));
  writeFileSync(policyPath, JSON.stringify({ ...policy, preparationBlockers: ["private package is not releasable"] }));
  const run = releaseSet(root, { strict: true });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /release policy refused: invalid: preparation field is not allowed: preparationBlockers/);
  assert.equal(existsSync(join(root, "build-ran")), false);
  assert.equal(existsSync(run.outputDirectory), false);
});

// An `npm` first on PATH that runs the real one and, for a pack in `packageDirectory`, flips the first byte of `member`
// inside the produced archive and reports the new archive's integrity, as npm would had it packed those bytes. It changes
// every pack the same way, so the two packs still agree.
function byteFlippingNpm(packageDirectory, member) {
  const directory = tempDirectory("dacs-npm-wrapper-");
  writeFileSync(join(directory, "npm"), `#!${process.execPath}
const { spawnSync } = require("node:child_process"), { readFileSync, writeFileSync } = require("node:fs"), { join } = require("node:path");
const { createHash } = require("node:crypto"), { gunzipSync, gzipSync } = require("node:zlib");
const args = process.argv.slice(2), PATH = process.env.PATH.split(":").slice(1).join(":");
const result = spawnSync("npm", args, { encoding: "utf8", env: { ...process.env, PATH } });
process.stderr.write(result.stderr ?? "");
let stdout = result.stdout ?? "";
if (result.status === 0 && args[0] === "pack" && process.cwd() === ${JSON.stringify(realpathSync(packageDirectory))}) {
  const metadata = JSON.parse(stdout), archive = join(args[args.indexOf("--pack-destination") + 1], metadata[0].filename);
  const tar = gunzipSync(readFileSync(archive));
  for (let offset = 0; offset < tar.length && tar[offset] !== 0; ) {
    const name = tar.subarray(offset, offset + 100).toString("utf8").replace(/\\0.*$/s, "");
    const size = parseInt(tar.subarray(offset + 124, offset + 136).toString("utf8").replace(/\\0.*$/s, "").trim(), 8);
    if (name === ${JSON.stringify(`package/${member}`)}) tar[offset + 512] ^= 1;
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const bytes = gzipSync(tar);
  writeFileSync(archive, bytes);
  metadata[0].integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  stdout = JSON.stringify(metadata);
}
process.stdout.write(stdout);
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  return directory;
}

test("the strict release set refuses, before it writes anything, a required packed file whose bytes differ from its source, a required packed file that is missing, and a forbidden packed file", { timeout: 600_000 }, () => {
  const guarded = (extra = {}) => ({
    [CORE]: { policy: { packedContent: { required: ["docs/tp1-fixture.md", ...(extra.required ?? [])] } }, files: { "docs/tp1-fixture.md": "The testnet profile.\n" } },
    [SELLER]: { policy: { packedContent: { forbidden: ["src/devnet-demo/operator-custody.mjs"] } }, files: extra.sellerFiles ?? {} },
  });
  const control = releaseSet(releaseFixture({ packed: guarded() }), { strict: true });
  assert.equal(control.status, 0, control.output);
  assert.equal(control.provenance.admission, "strict-five");
  assert.ok(existsSync(control.outputDirectory));
  const custody = { "src/devnet-demo/operator-custody.mjs": "export const custody = true;\n" };
  const cases = [
    ["different bytes", guarded(), (root) => byteFlippingNpm(root, "docs/tp1-fixture.md"), /core packed content refused: packed file differs from source: docs\/tp1-fixture\.md/],
    ["missing member", guarded({ required: ["docs/absent.md"] }), undefined, /core packed content refused: missing required packed file: docs\/absent\.md/],
    ["forbidden member", guarded({ sellerFiles: custody }), undefined, /seller packed content refused: forbidden packed file: src\/devnet-demo\/operator-custody\.mjs/],
  ];
  for (const [label, packed, wrapper, pattern] of cases) {
    const root = releaseFixture({ packed });
    const run = releaseSet(root, { strict: true, pathPrefix: wrapper?.(root) });
    assert.notEqual(run.status, 0, `${label}\n${run.output}`);
    assert.match(run.output, pattern, label);
    assert.equal(existsSync(run.outputDirectory), false, label);
    assert.equal(run.provenance, undefined, label);
  }
  const preparation = releaseSet(releaseFixture({ packed: guarded({ sellerFiles: custody }) }), { strict: false });
  assert.equal(preparation.status, 0, preparation.output);
  assert.equal(preparation.provenance.admission, "preparation");
});

test("the strict release set refuses unless all five are releasable at the planned version, even when the subset installs", { timeout: 300_000 }, () => {
  const cases = [
    [{ changes: { [CLIENT]: { private: true } } }, /@kynesyslabs\/dacs-client: private package is not releasable/],
    [{ changes: { [SELLER]: null } }, /@kynesyslabs\/dacs-seller: missing package manifest/],
    [{ version: "0.1.0-alpha.0" }, new RegExp(`release versions differ: 0\\.1\\.0-alpha\\.0 vs ${PLANNED.replaceAll('.', '\\.')}`)],
  ];
  for (const [options, pattern] of cases) {
    const run = releaseSet(releaseFixture(options), { strict: true });
    assert.notEqual(run.status, 0);
    assert.match(run.output, pattern);
    assert.equal(run.provenance, undefined);
  }
});

test("the preparation release set reports private or absent packages not ready and still packs the others", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = releaseSet(releaseFixture({ changes: { [CLIENT]: { private: true }, [SELLER]: null } }), { strict: false });
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /not ready: @kynesyslabs\/dacs-client: private package is not releasable/);
  assert.match(run.output, /not ready: @kynesyslabs\/dacs-seller: missing package manifest/);
  assert.equal(run.provenance.admission, "preparation");
  assert.deepEqual(Object.keys(run.provenance.packages), [CORE, HOST, GENERATOR]);
});

test("the preparation release set still fails on a package that is neither private nor absent", { timeout: 150_000 }, () => {
  const run = releaseSet(releaseFixture({ changes: { [CLIENT]: { license: "UNLICENSED" } } }), { strict: false });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /@kynesyslabs\/dacs-client: release identity or publish policy is invalid/);
});

// An `npm` first on PATH that runs the real one and appends each call's folder and arguments to `log`.
function recordingNpm(log) {
  const directory = tempDirectory("dacs-npm-recorder-");
  writeFileSync(join(directory, "npm"), `#!${process.execPath}
const { spawnSync } = require("node:child_process"), { appendFileSync } = require("node:fs");
const args = process.argv.slice(2), PATH = process.env.PATH.split(":").slice(1).join(":");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
const result = spawnSync("npm", args, { encoding: "utf8", env: { ...process.env, PATH } });
process.stderr.write(result.stderr ?? "");
process.stdout.write(result.stdout ?? "");
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  return directory;
}

test("only the core SBOM consumer omits optional packages during install and SBOM generation", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const log = join(tempDirectory("dacs-npm-log-"), "calls.jsonl");
  const run = releaseSet(releaseFixture(), { strict: true, pathPrefix: recordingNpm(log) });
  assert.equal(run.status, 0, run.output);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const label of ["core", "client", "seller"]) {
    const own = calls.filter((call) => basename(call.cwd) === `sbom-${label}`);
    for (const command of [["install", "--package-lock-only"], ["sbom", "--package-lock-only"]]) {
      const [call] = own.filter((item) => item.args[0] === command[0] && item.args.includes(command[1]));
      assert.ok(call, `${label} runs npm ${command[0]}`);
      assert.equal(call.args.includes("--omit=optional"), label === "core", `${label}: npm ${command[0]} optional scope`);
    }
  }
});

test("client and kit SBOM consumers resolve internal packages from the set's own archives", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = strictRunOnFiveReleasablePackages();
  assert.equal(run.status, 0, run.output);
  const sha512Hex = (name) => createHash("sha512").update(readFileSync(join(run.outputDirectory, run.provenance.packages[name].filename))).digest("hex");
  for (const [label, own] of [["client", CLIENT], ["seller", SELLER]]) {
    const sbom = JSON.parse(readFileSync(join(run.outputDirectory, `${label}.cdx.json`), "utf8"));
    assert.equal(sbom.metadata.component.name, own, `${label} SBOM is rooted at its own archive`);
    assert.deepEqual(sbom.metadata.component.hashes, [{ alg: "SHA-512", content: sha512Hex(own) }], label);
    const core = sbom.components.find((component) => component.name === CORE);
    assert.ok(core, `${label} SBOM lists ${CORE}`);
    assert.deepEqual(core.hashes, [{ alg: "SHA-512", content: sha512Hex(CORE) }], `${label} SBOM resolves core from the set's archive`);
    assert.deepEqual(core.externalReferences.map(({ url }) => url), [run.provenance.packages[CORE].filename], label);
  }
});

test("an SBOM consumer names the external peers of the release packages it includes", { timeout: 150_000 }, async () => {
  const peer = "semver";
  const version = "7.7.4";
  const registry = await nativeRegistry(version, peer);
  try {
    const root = releaseFixture({ changes: { [CORE]: {
      peerDependencies: { [peer]: version }, peerDependenciesMeta: { [peer]: { optional: true } },
    } } });
    const run = await releaseSetAgainstRegistry(root, registry.url);
    assert.equal(run.status, 0, run.output);
    for (const label of ["client", "seller"]) {
      const sbom = JSON.parse(readFileSync(join(run.outputDirectory, `${label}.cdx.json`), "utf8"));
      assert.ok(sbom.components.some((component) => component.name === peer), `${label} SBOM lists the core package's external peer`);
    }
    const coreSbom = JSON.parse(readFileSync(join(run.outputDirectory, "core.cdx.json"), "utf8"));
    assert.equal(coreSbom.components.some((component) => component.name === peer), false, "the core SBOM keeps only its own install");
  } finally {
    await registry.close();
  }
});

// A registry that knows one package at the version it is asked for.
function nativeRegistry(version, name = "better-sqlite3") {
  const server = createServer((request, response) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (request.url !== `/${name}`) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      name,
      "dist-tags": { latest: version },
      versions: { [version]: { name, version, dist: { tarball: `${base}/${name}/-/${name}-${version}.tgz` } } },
    }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  })));
}

test("the host SBOM resolves better-sqlite3 from the pin in the host's packed manifest", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, async () => {
  const pinnedVersion = "7.7.7";
  const withoutPin = JSON.parse(readFileSync(join(strictRunOnFiveReleasablePackages().outputDirectory, "host.cdx.json"), "utf8"));
  assert.equal(withoutPin.components.some((component) => component.name === "better-sqlite3"), false);

  const registry = await nativeRegistry(pinnedVersion);
  try {
    const root = releaseFixture({ changes: { [HOST]: { optionalDependencies: { "better-sqlite3": pinnedVersion } } } });
    const run = await releaseSetAgainstRegistry(root, registry.url);
    assert.equal(run.status, 0, run.output);
    const host = JSON.parse(readFileSync(join(run.outputDirectory, "host.cdx.json"), "utf8"));
    assert.equal(host.components.find((component) => component.name === "better-sqlite3")?.version, pinnedVersion);
    const client = JSON.parse(readFileSync(join(run.outputDirectory, "client.cdx.json"), "utf8"));
    assert.equal(client.components.some((component) => component.name === "better-sqlite3"), false);
  } finally {
    await registry.close();
  }
});

test("the release package label map has one label per policy package and names the SBOM files the strict release set writes", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  assert.deepEqual(Object.keys(RELEASE_PACKAGE_LABELS), policyPackages.map(({ name }) => name));
  assert.equal(new Set(Object.values(RELEASE_PACKAGE_LABELS)).size, FIVE.length);
  const run = strictRunOnFiveReleasablePackages();
  assert.equal(run.status, 0, run.output);
  const written = readdirSync(run.outputDirectory).filter((file) => file.endsWith(".cdx.json")).sort();
  assert.deepEqual(written, FIVE.map((name) => `${RELEASE_PACKAGE_LABELS[name]}.cdx.json`).sort());
  for (const name of FIVE) assert.equal(run.provenance.packages[name].sbom, `${RELEASE_PACKAGE_LABELS[name]}.cdx.json`, name);
});

test("each strict release SBOM matches its provenance digest, is rooted at its own archive and carries the archive's SHA-512 in hex", { timeout: RELEASE_SET_TEST_TIMEOUT_MS }, () => {
  const run = strictRunOnFiveReleasablePackages();
  assert.equal(run.status, 0, run.output);
  for (const name of FIVE) {
    const label = RELEASE_PACKAGE_LABELS[name], recorded = run.provenance.packages[name];
    const bytes = readFileSync(join(run.outputDirectory, `${label}.cdx.json`));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), recorded.sbomSha256, name);
    const sbom = JSON.parse(bytes.toString("utf8"));
    assert.deepEqual([sbom.metadata.component.name, sbom.metadata.component.version], [name, run.provenance.version], name);
    const sha512 = sbom.metadata.component.hashes.filter((hash) => hash.alg === "SHA-512");
    assert.equal(sha512.length, 1, name);
    assert.match(sha512[0].content, /^[0-9a-f]{128}$/, name);
    assert.ok(Buffer.from(sha512[0].content, "hex").equals(Buffer.from(recorded.integrity.slice("sha512-".length), "base64")), name);
  }
});

test("the release set script takes its package labels from the shared release checks module", () => {
  const source = readFileSync(join(repoRoot, "scripts/verify-release-set.mjs"), "utf8");
  assert.match(source, /^import \{[^}]*\bRELEASE_PACKAGE_LABELS\b[^}]*\} from "\.\/release-checks\.mjs";$/m);
  assert.doesNotMatch(source, /\blabel:\s*["'`]/);
});

test("a policy package without a label is refused by the release set script before anything is built", { timeout: 150_000 }, () => {
  const build = "node -e \"require('node:fs').writeFileSync('build-ran', '')\"";
  const root = releaseFixture({ changes: { [CORE]: { scripts: { build, "host:build": "node -e 0", "generator:build": "node -e 0" } } } });
  const policyPath = join(root, "scripts/release-policy.json"), policy = JSON.parse(readFileSync(policyPath, "utf8"));
  policy.packages.push({ ...policy.packages[0], name: "TEST-sixth-package", directory: "packages/sixth" });
  writeFileSync(policyPath, JSON.stringify(policy));
  const run = releaseSet(root, { strict: true });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /release policy refused: invalid: packages must list exactly the 5 release packages/);
  assert.equal(existsSync(join(root, "build-ran")), false);
  assert.equal(run.provenance, undefined);
});

// ---- Existing checks that make up the phase-0 integration receipt (O1) ----

// The core package alone, under a copy of the checked-in policy, with the core files that policy requires packed.
function coreTree({ dropExport, extraFile } = {}) {
  const root = tempDirectory("dacs-receipt-");
  mkdirSync(join(root, "scripts"));
  cpSync(join(repoRoot, "scripts/release-policy.json"), join(root, "scripts/release-policy.json"));
  const core = JSON.parse(readFileSync(join(repoRoot, "scripts/release-policy.json"), "utf8")).packages[0];
  for (const path of core.packedContent.required) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `${path}\n`);
  }
  const keys = core.requiredExports.filter((key) => key !== dropExport);
  mkdirSync(join(root, "dist"));
  const exports = {};
  keys.forEach((key, index) => {
    exports[key] = { types: `./dist/e${index}.d.ts`, import: `./dist/e${index}.js` };
    writeFileSync(join(root, `dist/e${index}.js`), "export {};\n");
    writeFileSync(join(root, `dist/e${index}.d.ts`), "export {};\n");
  });
  writeFileSync(join(root, "LICENSE"), "MIT\n");
  if (extraFile) writeFileSync(join(root, extraFile), "outside the allow-list\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({
    ...fixtureManifest(CORE, "0.1.0-alpha.0"), exports, files: ["dist", "docs", "conformance", ...(extraFile ? [extraFile] : [])],
  }));
  return root;
}

const preparationErrors = async (root) => (await prepare(root, join(root, "scratch"), () => {})).errors;

test("the existing checks refuse an integrated phase-0 fixture with a missing or mismatching receipt item: a path outside the allow-list or a missing required export fails 377's real exported preparation validation (the `release:dry-run` path); each refuses before OP-2 pinning and is repaired in phase 0", { timeout: 120_000 }, async () => {
  assert.deepEqual((await preparationErrors(coreTree())).filter((error) => error.startsWith(`${CORE}:`)), []);
  assert.ok((await preparationErrors(coreTree({ extraFile: "internal-notes.txt" })))
    .includes(`${CORE}: outside allow-list: internal-notes.txt`));
  assert.ok((await preparationErrors(coreTree({ dropExport: "./rails" })))
    .includes(`${CORE}: missing public export ./rails`));
  const clientRoot = coreTree();
  mkdirSync(join(clientRoot, "packages/dacs-client/src"), { recursive: true });
  writeFileSync(join(clientRoot, "packages/dacs-client/src/index.mjs"), "export {};\n");
  writeFileSync(join(clientRoot, "packages/dacs-client/package.json"), JSON.stringify({
    name: CLIENT, version: "0.1.0-alpha.0", private: true, files: ["src"], exports: { ".": "./src/index.mjs" },
  }));
  assert.ok((await preparationErrors(clientRoot)).includes(`${CLIENT}: release identity or publish policy is invalid`));
});

// ---- Every node:test file is selected by some command ----

const testFilesUnder = (directory) => readdirSync(join(repoRoot, directory), { withFileTypes: true }).flatMap((entry) => {
  if (entry.name === "node_modules") return [];
  const path = `${directory}/${entry.name}`;
  if (entry.isDirectory()) return testFilesUnder(path);
  return entry.name.endsWith(".test.mjs") ? [path] : [];
});
const expandGlob = (pattern) => {
  const matcher = new RegExp(`^${basename(pattern).replace(/[.]/gu, "\\.").replace(/\*/gu, ".*")}$`, "u");
  return readdirSync(join(repoRoot, dirname(pattern))).filter((name) => matcher.test(name)).map((name) => `${dirname(pattern)}/${name}`);
};

function selectingCommands() {
  const scripts = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts;
  const commands = new Map();
  for (const [name, command] of Object.entries(scripts)) {
    const files = (command.match(/\S+\.test\.mjs/gu) ?? []).flatMap((argument) => argument.includes("*") ? expandGlob(argument) : [argument]);
    if (files.length > 0) commands.set(`npm run ${name}`, files);
  }
  // The kit's runners take no file arguments; each one's --list output is its selection.
  for (const [script, directory] of [["seller:test", "packages/dacs-seller/test"], ["seller:templates-test", "packages/dacs-seller/test/templates"]]) {
    const listed = spawnSync(process.execPath, [join(repoRoot, scripts[script].replace(/^node /u, "")), "--list"], { encoding: "utf8" });
    commands.set(`npm run ${script}`, JSON.parse(listed.stdout).map((name) => `${directory}/${name}`));
  }
  commands.set("npm test --workspace @kynesyslabs/dacs-client",
    discoverTests(join(repoRoot, "packages/dacs-client")).map((file) => `packages/dacs-client/${file}`));
  // The fixture runner takes no file arguments; it runs the files of case-files.mjs.
  assert.equal(scripts["release:qualification:test"], "node test/release/two-process/run.mjs");
  commands.set("npm run release:qualification:test", Object.keys(FILE_DEADLINES_MS).map((name) => `test/release/${name}`));
  return commands;
}

test("every test/**/*.test.mjs and packages/*/test/**/*.test.mjs file is selected by release:test, a kit script (seller:test, or P06's kit-client:test), or release:qualification:test; discover files and derive command arguments from package.json, with one table row per file × eligible command, and fail when no command selects a file, including seller-transport-auth.test.mjs; for `seller:test`, whose command `node scripts/run-seller-tests.mjs` takes no file arguments, the selected files are the runner's `--list` output", () => {
  const commands = selectingCommands();
  const discovered = [
    ...testFilesUnder("test"),
    ...readdirSync(join(repoRoot, "packages"))
      .filter((name) => existsSync(join(repoRoot, "packages", name, "test")))
      .flatMap((name) => testFilesUnder(`packages/${name}/test`)),
  ];
  assert.ok(discovered.includes("packages/dacs-seller/test/seller-wire-client-auth.test.mjs"));
  assert.ok(discovered.includes("test/scripts/release-five-package.test.mjs"));
  const rows = discovered.flatMap((file) => [...commands].filter(([, files]) => files.includes(file)).map(([command]) => [file, command]));
  const unselected = discovered.filter((file) => !rows.some(([selected]) => selected === file));
  assert.deepEqual(unselected, []);
});

// ---- #987: unconditional packed-file policy validation across compiled packages ----

for (const [pkg, label] of [[CORE, "core"], [HOST, "host"], [GENERATOR, "generator"]]) {
  for (const strict of [true, false]) {
    test(`refuses packed file outside allow-list in ${label} (${strict ? "strict" : "preparation"})`, { timeout: 150_000 }, () => {
      const root = releaseFixture();
      writeFileSync(join(root, DIRECTORIES[pkg], "dist/leak.env"), "SECRET=not-packed\n");
      const run = releaseSet(root, { strict });
      assert.notEqual(run.status, 0);
      assert.match(run.output, /outside allow-list: dist\/leak\.env/);
      assert.equal(run.provenance, undefined);
      assert.equal(existsSync(join(run.outputDirectory, "release-provenance.json")), false);
    });
  }
}

test("refuses missing packed export target on compiled package in strict and preparation modes", { timeout: 150_000 }, () => {
  for (const strict of [true, false]) {
    const root = releaseFixture({
      changes: {
        [CORE]: {
          // Keep the core subpaths the staged qualification module imports, so this case fails on its missing target.
          exports: {
            ...fixtureManifest(CORE, PLANNED).exports,
            "./missing": { types: "./dist/missing.d.ts", import: "./dist/missing.js" },
          },
        },
      },
    });
    const run = releaseSet(root, { strict });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /missing packed target: \.\/dist\/missing\.d\.ts/);
    assert.equal(run.provenance, undefined);
  }
});

test("retains requiredFiles check for host dist/sqlite.js and generator dist/bin.js", { timeout: 150_000 }, () => {
  for (const [pkg, missingPath, pattern] of [
    [HOST, "dist/sqlite.js", /host packed artifact is missing dist\/sqlite\.js/],
    [GENERATOR, "dist/bin.js", /generator packed artifact is missing dist\/bin\.js/],
  ]) {
    for (const strict of [true, false]) {
      const root = releaseFixture();
      rmSync(join(root, DIRECTORIES[pkg], missingPath));
      const run = releaseSet(root, { strict });
      assert.notEqual(run.status, 0);
      assert.match(run.output, pattern);
      assert.equal(run.provenance, undefined);
    }
  }
});

test("allows valid extra compiled dist/*.js files in strict and preparation modes", { timeout: 150_000 }, () => {
  for (const strict of [true, false]) {
    const root = releaseFixture();
    writeFileSync(join(root, DIRECTORIES[CORE], "dist/helper.js"), "export const ok = true;\n");
    const run = releaseSet(root, { strict });
    assert.equal(run.status, 0, run.output);
    assert.equal(run.provenance.admission, strict ? "strict-five" : "preparation");
  }
});
