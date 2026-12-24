import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir, realpath, cp, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as releaseChecks from "../../scripts/release-checks.mjs";
import {
  packages, plannedVersion, validateFiles, publicEntries, loadPolicy, readBoundedFile, createBoundedSourceReader,
  validateLock, prepare, consume, dryRun, release, checkGenerator, expectedNode20Rejection,
} from "../../scripts/release-checks.mjs";
import { MAX_ARCHIVE_BYTES, readArchive, readPackedArchive } from "../../scripts/publish-exact-local-registry.mjs";
import { CONSUME_RECEIPT_LOCK_MAX_BYTES } from "../../scripts/qualification-manifest.mjs";
import { admittedNativeDriver, externalPeers } from "../../scripts/release-consumer-commands.mjs";
import { finalInstallRecipe } from "../../scripts/release-install-recipe.mjs";
import { validatePackedContent, validatePolicy } from "../../scripts/release-policy-rules.mjs";
import { IMPORT_CHECK_PACKAGE, writeImportCheckFixture } from "./helpers/import-check-fixture.mjs";
import {
  FIXTURE_PEER, NATIVE_DRIVER_VERSION, fixturePolicy, manifest, materializeInstall, nativeFixtureExecutor, repositoryPolicy, sourceTree,
  writePolicy,
} from "./fixtures/release-source-tree.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
// The existing cases check against the repository's own policy.
const validateManifest = (p, definition) => releaseChecks.validateManifest(p, definition, repositoryPolicy);
const validateArtifactSet = (artifacts, planned) => releaseChecks.validateArtifactSet(artifacts, planned, repositoryPolicy);
const checkInstalled = (consumer, artifacts) => releaseChecks.checkInstalled(consumer, artifacts, repositoryPolicy);

const definitionOf = (policy, name) => policy.packages.find(definition => definition.name === name);

const core = packages[0];
// Strict consume's two consumer directories and the packages of the one without the native driver.
const PLAIN = "consumer-without-native", NATIVE = "consumer-with-native";
const PLAIN_NAMES = packages.slice(0, 3).map(p => p.name);
const members = (p) => ["package.json", ...Object.values(p.exports).flatMap(v =>
  typeof v === "string" ? [v.slice(2)] : Object.values(v).map(s => s.slice(2)))];

// These assertions exercise the gate with independently damaged package inputs.
test("the external peers of the release manifests are named, and internal release packages are not", () => {
  const internalNames = packages.map((p) => p.name);
  const peers = externalPeers([
    { manifest: { name: core.name, peerDependencies: { "@kynesyslabs/dacs-node": plannedVersion, viem: "^2.55.19" } } },
    // The internal peer is in the set, so it is resolved from the consumer's own archives rather than named as external.
    { manifest: { name: packages[1].name } },
    { manifest: { name: client.name, peerDependencies: { "@kynesyslabs/dacs": plannedVersion, "@x402/core": "^2.15.0" } } },
  ], internalNames);
  assert.deepEqual(peers, ["viem@^2.55.19", "@x402/core@^2.15.0"]);
  assert.deepEqual(externalPeers([{ manifest: { name: core.name, dependencies: { viem: "^2.55.19" } } }], internalNames), []);
});

test("the release inventory names all five packages and the next planned version", () => {
  assert.deepEqual(packages.map(p => p.name), [
    "@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client",
    "@kynesyslabs/dacs-seller", "create-dacs-agent",
  ]);
  assert.equal(plannedVersion, "0.1.0-alpha.2");
});

test("only the core SBOM consumer omits optional packages", () => {
  assert.deepEqual([...releaseChecks.SBOM_OMITS_OPTIONAL].sort(), ["core"]);
});

test("private packages, empty exports and removed public paths fail closed", () => {
  assert.throws(() => validateManifest({ ...manifest(), private: true }, core), /private/);
  assert.throws(() => validateManifest({ ...manifest(), exports: {} }, core), /export/);
  const p = manifest(); delete p.exports["./rails"];
  assert.throws(() => validateManifest(p, core), /rails/);
});

test("all dependency sections allow only registry specs, including aliases and nested overrides", () => {
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"]) {
    for (const spec of ["file:../core", "git+file:///tmp/core", "workspace:*", "link:../core", "../core", "/tmp/core",
      ".", "..", "~/core", "portal:../core", "github:org/core", "org/core",
      "git+ssh://git@example.invalid/core", "git://example.invalid/core", "https://example.invalid/core.tgz",
      "npm:core@file:../core", "npm:core@github:org/core", "not a spec"]) {
      assert.throws(() => validateManifest({ ...manifest(), [section]: { core: spec } }, core), /non-registry dependency/g);
    }
  }
  assert.throws(() => validateManifest({ ...manifest(), overrides: { outer: { inner: "file:../core" } } }, core), /non-registry dependency/g);
  for (const spec of ["1.2.3", "^1.0.0", ">=1 <3", "*", "next", "npm:external@^1.0.0", "npm:@scope/external@next"]) {
    assert.doesNotThrow(() => validateManifest({ ...manifest(), dependencies: { external: spec } }, core));
  }
  assert.throws(() => validateManifest({ ...manifest(), overrides: { outer: { inner: "github:org/core" } } }, core), /non-registry/);
});

test("file policy rejects extra files and requires every export, type and binary target", () => {
  const p = manifest(); const files = members(p);
  assert.doesNotThrow(() => validateFiles(core, p, files));
  for (const extra of [".env", "src/internal.ts", "test/fixture.json", "../outside.js", "dist/../../outside.js", "dist/fixture.txt"]) {
    assert.throws(() => validateFiles(core, p, [...files, extra]), /allow-list|path/);
  }
  assert.throws(() => validateFiles(core, p, files.filter(f => f !== "dist/entry0.js")), /missing/);
  assert.throws(() => validateFiles(core, p, files.filter(f => f !== "dist/entry0.d.ts")), /missing/);
  assert.throws(() => validateFiles(core, { ...p, bin: { dacs: "./dist/bin.js" } }, files), /missing/);
  assert.throws(() => validateFiles(core, { ...p, exports: { ...p.exports, "./bad": "../outside.js" } }, files), /target/);
});

test("every document the root manifest ships is on the core allow-list", () => {
  const shipped = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).files;
  const documents = shipped.filter(file => file.startsWith("docs/"));
  assert.ok(documents.includes("docs/pay-dem-execution.md"));
  const p = manifest(); const files = members(p);
  for (const document of documents) assert.doesNotThrow(() => validateFiles(core, p, [...files, document]), document);
  assert.throws(() => validateFiles(core, p, [...files, "docs/not-shipped.md"]), /outside allow-list/);
});

test("wildcard exports enumerate packed files, JSON exports carry their type, empty patterns fail", () => {
  const p = { exports: { ".": "./src/index.mjs", "./src/*": "./src/*", "./package.json": "./package.json" } };
  const files = ["src/index.mjs", "src/nested/helper.mjs", "src/schema.json", "package.json"];
  const entries = publicEntries(p, files);
  assert.deepEqual(entries.map(e => e.subpath), [".", "./src/index.mjs", "./src/nested/helper.mjs", "./src/schema.json", "./package.json"]);
  assert.equal(entries.find(e => e.subpath === "./src/schema.json").json, true);
  assert.throws(() => publicEntries({ exports: { "./empty/*": "./empty/*.js" } }, files), /no packed/);
});

test("consumer lock refuses links and directory dependencies but admits the input tarballs", () => {
  const allowed = [{ name: core.name, tarball: "/tmp/core.tgz" }];
  assert.doesNotThrow(() => validateLock({ packages: { [`node_modules/${core.name}`]: { resolved: "file:/tmp/core.tgz" } } }, allowed));
  assert.doesNotThrow(() => validateLock({ packages: { [`node_modules/${core.name}`]: { resolved: "file:../core.tgz" } } }, allowed, "/tmp/consumer"));
  for (const value of [{ link: true }, { resolved: "file:../core" }, { resolved: "workspace:*" }]) {
    assert.throws(() => validateLock({ packages: { [`node_modules/${core.name}`]: value } }, allowed), /link|local|internal.*tarball/);
  }
});

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), "dacs-release-test-"));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("installed package directories cannot resolve through workspace symlinks", () => fixture(async root => {
  const outside = join(root, "outside"); const consumer = join(root, "consumer");
  await mkdir(outside); await mkdir(join(consumer, "node_modules", "@kynesyslabs"), { recursive: true });
  await symlink(outside, join(consumer, "node_modules", core.name));
  await assert.rejects(checkInstalled(consumer, [{ manifest: manifest(), definition: core }]), /link|outside/);
}));

test("compiled builds, direct-source packs, JSON imports and five dry-runs work without a registry", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true); const logs = [];
  const buildPath = join(root, "build.mjs");
  await writeFile(buildPath, (await readFile(buildPath, "utf8")) +
    "if(process.env.npm_config_fetch_retries !== '2' || process.env.npm_config_fetch_timeout !== '20000') throw Error('bounded npm retry policy missing');");
  await writeFile(join(root, "dist/stale.js"), "throw Error('stale output');");
  const result = await prepare(root, join(root, "scratch"), message => logs.push(message));
  assert.equal(result.errors.length, 0, result.errors.join("\n"));
  assert.equal(result.artifacts.length, 5);
  assert.ok(!result.artifacts[0].files.includes("dist/stale.js"), "build must clean stale output before pack");
  await consume(result.artifacts, join(root, "scratch"), message => logs.push(message),
    { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() });
  await dryRun(result.artifacts, message => logs.push(message));
  for (const p of packages) assert.ok(logs.some(line => line.includes(p.name) && line.includes("dry-run")));
  assert.ok(logs.some(line => line.includes("@kynesyslabs/dacs-node") && line.includes("peerDependencies")));
  assert.ok(logs.some(line => line.includes(`planned ${plannedVersion}, not applied`)));
  const installed = JSON.parse(await readFile(join(root, "scratch", "consumer-with-native", "node_modules", core.name, "package.json")));
  assert.equal(installed.version, plannedVersion);
  assert.ok(logs.includes("imported @kynesyslabs/dacs-seller"));
  assert.deepEqual([...new Set(logs.filter(line => line.startsWith("imported @kynesyslabs/dacs-seller")))],
    ["imported @kynesyslabs/dacs-seller", "imported @kynesyslabs/dacs-seller/package.json", "imported @kynesyslabs/dacs-seller/PROFILE.json"],
    "the seller's source files are not imported by package specifier");
  assert.ok(logs.some(line => line.includes("imported @kynesyslabs/dacs-node/vectors/dacs-http-envelope-v1.json")));
}));

test("every publish invocation is offline, dry-run only, with lifecycle hooks disabled", async () => {
  const calls = [];
  await dryRun(packages.map(definition => ({ manifest: manifest(definition), tarball: `/tmp/${definition.directory.replaceAll("/", "-")}.tgz` })), () => {}, (...args) => { calls.push(args); return "dry-run output"; });
  assert.equal(calls.length, 5);
  for (const [command, args, , env] of calls) {
    assert.equal(command, "npm");
    assert.equal(args[0], "publish");
    for (const flag of ["--dry-run", "--ignore-scripts", "--provenance=false"]) assert.ok(args.includes(flag));
    assert.equal(env.npm_config_offline, "true");
  }
});

test("one failed npm dry-run preserves its cause and still attempts the other packages", async () => {
  let calls = 0;
  await assert.rejects(dryRun(packages.map(definition => ({ manifest: manifest(definition), tarball: "/tmp/fixture.tgz" })), () => {}, () => {
    if (++calls === 1) throw new Error("fixture refusal");
    return "dry-run output";
  }), /fixture refusal/);
  assert.equal(calls, 5);
});

test("an internal runtime dependency must come from the packages of its consumer", () => {
  const internalNames = packages.map(p => p.name);
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const p = { ...manifest(client), [section]: { [seller.name]: plannedVersion } };
    assert.throws(() => externalPeers([{ manifest: manifest(core) }, { manifest: p }], internalNames), /missing packed internal dependency: @kynesyslabs\/dacs-seller/);
    assert.deepEqual(externalPeers([{ manifest: p }, { manifest: manifest(seller) }], internalNames), []);
  }
});

test("missing packages stay not ready while the other packages are packed", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await rm(join(root, packages[3].directory), { recursive: true });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.equal(result.artifacts.length, 4);
  assert.ok(result.notReady.some(e => e.includes("dacs-seller")));
}));

test("a shipped module with an unresolved import fails from the clean consumer", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true);
  const path = join(root, "build.mjs");
  await writeFile(path, (await readFile(path, "utf8")) + "\nfs.appendFileSync('dist/entry0.js', \"import 'missing-release-dependency';\");");
  const result = await prepare(root, join(root, "scratch"), () => {});
  const logs = [];
  await assert.rejects(consume(result.artifacts, join(root, "scratch"), message => logs.push(message),
    { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() }), /missing-release-dependency/);
  assert.ok(logs.some(line => line.includes("imported @kynesyslabs/dacs-client")), "later imports must still run");
}));


for (const [name, body] of [
  ["without its completion line", "process.exit(0);"],
  ["after printing its completion line", "console.log('imported @kynesyslabs/dacs'); process.exit(0);"],
]) {
  test(`a public export that exits its importer ${name} is refused even with a zero exit status`, { timeout: 120_000 }, () => fixture(async root => {
    await sourceTree(root, plannedVersion, true);
    const path = join(root, "build.mjs");
    await writeFile(path, (await readFile(path, "utf8")) + `\nfs.appendFileSync('dist/entry0.js', ${JSON.stringify(body)});`);
    const result = await prepare(root, join(root, "scratch"), () => {});
    await assert.rejects(consume(result.artifacts, join(root, "scratch"), () => {}, { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() }),
      /exited before finishing/);
  }));
}

test("all five packages enforce the existing release identity and publish policy", () => {
  for (const definition of packages) {
    for (const damage of [
      { name: "wrong-name" }, { license: "UNLICENSED" }, { repository: { url: "https://example.invalid/repo" } },
      { publishConfig: { access: "restricted", provenance: true } }, { publishConfig: { access: "public" } },
      { publishConfig: { access: "public", provenance: false } },
    ]) assert.throws(() => validateManifest({ ...manifest(definition), ...damage }, definition), error =>
      error.message.includes(definition.name) && /identity|publish policy/.test(error.message));
  }
});

test("release versions use strict semver", () => {
  for (const version of ["1.0.0-pre_release", "01.2.3", "1.2.3-01", "v1.2.3"]) {
    assert.throws(() => validateManifest({ ...manifest(), version }, core), /version/);
  }
  assert.doesNotThrow(() => validateManifest({ ...manifest(), version: "1.2.3-rc.1+build.5" }, core));
});

test("wildcard exports pair every condition with the same concrete subpath", () => {
  const p = { exports: { "./feature/*": { types: "./dist/*.d.ts", import: "./dist/*.js" } } };
  assert.throws(() => validateFiles(core, p, ["package.json", "dist/a.js", "dist/b.d.ts"]), /missing.*target/);
  assert.throws(() => validateFiles(core, p, ["package.json", "dist/a.js", "dist/a.d.ts", "dist/b.js"]), /missing.*target/);
  assert.doesNotThrow(() => validateFiles(core, p, ["package.json", "dist/a.js", "dist/a.d.ts", "dist/nested/b.js", "dist/nested/b.d.ts"]));
  assert.throws(() => validateFiles(core, p, ["package.json", "dist/a.d.ts"]), /missing|no packed/);
});

test("nested internal lock entries must resolve to supplied tarballs", () => {
  const name = `node_modules/${packages[1].name}/node_modules/${core.name}`;
  for (const resolved of ["https://registry.npmjs.org/@kynesyslabs/dacs/-/dacs-0.1.0-alpha.0.tgz", undefined, "file:/tmp/other.tgz"]) {
    assert.throws(() => validateLock({ packages: { [name]: { resolved } } }, [{ name: core.name, tarball: "/tmp/core.tgz" }]), /internal.*tarball/);
  }
  assert.doesNotThrow(() => validateLock({ packages: { [name]: { resolved: "file:/tmp/core.tgz" } } }, [{ name: core.name, tarball: "/tmp/core.tgz" }]));
});

test("mutating an installed package identity fails", () => fixture(async root => {
  const dir = join(root, "node_modules", core.name);
  await mkdir(dir, { recursive: true });
  for (const damage of [{ name: "impostor" }, { version: "9.9.9" }]) {
    await writeFile(join(dir, "package.json"), JSON.stringify({ ...manifest(), ...damage }));
    await assert.rejects(checkInstalled(root, [{ manifest: manifest() }]), /installed identity mismatch/);
  }
}));

async function changeManifest(root, definition, damage) {
  const path = join(root, definition.directory, "package.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path)), ...damage }));
}

test("mixed release versions and ranged internal peers fail preparation", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await changeManifest(root, packages[2], { version: "0.1.0-alpha.9" });
  await changeManifest(root, packages[3], { peerDependencies: { [core.name]: "^0.1.0-alpha.0" } });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.ok(result.notReady.some(e => e.includes("release versions differ")));
  assert.ok(result.notReady.some(e => e.includes("internal dependency must use exact release version")));
}));

test("strict release rejects a private package and installs none of the surviving subset", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true);
  await changeManifest(root, packages[2], { private: true });
  const logs = [], execute = nativeFixtureExecutor();
  await assert.rejects(release("check", { root, log: line => logs.push(line), execute }), /private package/);
  assert.equal(execute.calls.length, 0, "the four surviving packages are not installed");
  assert.ok(!logs.some(line => line.startsWith("imported ")));
  assert.ok(!logs.some(line => line.includes("Release checks passed")));
}));

test("a dry run refuses private packages, names each one and publishes none of them", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await changeManifest(root, packages[2], { private: true });
  await changeManifest(root, packages[3], { private: true });
  const logs = [], blocked = [packages[2], packages[3]].map(definition => `${definition.name}: private package is not releasable`);
  await assert.rejects(release("dry-run", { root, log: line => logs.push(line) }), error =>
    error.message.startsWith("Release checks blocked") && blocked.every(blocker => error.message.includes(blocker)));
  for (const blocker of blocked) assert.ok(logs.includes(`not ready: ${blocker}`), blocker);
  const published = logs.filter(line => line.includes(": npm publish --dry-run")).map(line => line.split(":")[0]);
  assert.deepEqual(published, [core.name, packages[1].name, packages[4].name]);
}));

test("preparation dry run still fails on build defects", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await writeFile(join(root, "build.mjs"), "throw Error('fixture build failure');");
  const logs = [];
  await assert.rejects(release("dry-run", { root, log: line => logs.push(line) }), /fixture build failure/);
}));

// Keep registry/native ABI qualification explicit; default regressions use local artifacts.
for (const integration of [false, true]) {
test(integration ? "native sqlite integration qualifies the real registry driver" :
  "native sqlite uses its exact pin; root and sqlite entries import with only its build allowed (offline fixture)",
  { timeout: 240_000, skip: integration && process.env.DACS_RELEASE_NATIVE_INTEGRATION !== "1" }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true);
  const def = packages[1];
  const coreManifest = JSON.parse(await readFile(join(root, "package.json")));
  await changeManifest(root, core, { scripts: { ...coreManifest.scripts, postinstall: "node -e \"throw Error('unrelated install script ran')\"" } });
  const path = join(root, def.directory, "build.mjs");
  await writeFile(path, (await readFile(path, "utf8")) + "\nfs.appendFileSync('dist/entry2.js', \"import 'better-sqlite3';\");");
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.notReady, []);
  const logs = [];
  await consume(result.artifacts, join(root, "scratch"), line => logs.push(line), {
    sourceRoot: root, policy: result.policy, outputDirectory: join(root, "receipts"), execute: integration ? undefined : nativeFixtureExecutor(),
  });
  assert.ok(logs.indexOf("imported @kynesyslabs/dacs-node") < logs.findIndex(line => line.includes("native sqlite ready")));
  const beforeNative = logs.slice(0, logs.findIndex(line => line.includes("native sqlite ready")));
  for (const artifact of result.artifacts.filter(a => PLAIN_NAMES.includes(a.manifest.name))) for (const entry of publicEntries(artifact.manifest, artifact.files)) {
    if (artifact.manifest.name === def.name && entry.subpath === "./sqlite") continue;
    const spec = artifact.manifest.name + (entry.subpath === "." ? "" : entry.subpath.slice(1));
    assert.ok(beforeNative.includes(`imported ${spec}`), `${spec} must import without the optional driver`);
  }
  const before = JSON.parse(await readFile(join(root, "receipts/without-native/package-lock.json")));
  const after = JSON.parse(await readFile(join(root, "receipts/with-native/package-lock.json")));
  assert.equal(before.packages["node_modules/better-sqlite3"], undefined);
  assert.equal(after.packages["node_modules/better-sqlite3"].version, "12.6.2");
  assert.equal(after.packages[""].dependencies?.["better-sqlite3"], undefined, "the driver comes with the seller, not as a root dependency");
  assert.ok(logs.some(line => line.includes("native sqlite ready: better-sqlite3@12.6.2")));
  assert.ok(logs.some(line => line.includes("imported @kynesyslabs/dacs-node/sqlite")));
  assert.ok(logs.some(line => line === "imported @kynesyslabs/dacs-node"));
  assert.ok(!logs.some(line => line.includes("not imported")));
  const installed = join(root, "scratch/consumer-with-native/node_modules", def.name);
  await writeFile(join(installed, "dist/entry2.js"), "import 'better-sqlite3-extra';");
  await assert.rejects(consumeImports(join(root, "scratch/consumer-with-native"), result.artifacts), /better-sqlite3-extra/);
}));

}

// Recheck public imports after mutating the installed consumer.
const consumeImports = (consumer, artifacts) => releaseChecks.consumeImports(consumer, artifacts, () => {}, undefined, repositoryPolicy);

const node20SqliteRefusal = () => Object.assign(new Error("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });

test("on Node 20 only the exact node:sqlite refusal of a listed subpath is accepted, and any other Node version, subpath, error code, message or thrown value is refused", () => {
  const listed = ["./wallet/durable-journal"], subpath = "./wallet/durable-journal";
  const refusedError = (overrides) => Object.assign(node20SqliteRefusal(), overrides);
  const cases = [
    [listed, subpath, node20SqliteRefusal(), "20.19.0", true],
    [listed, subpath, node20SqliteRefusal(), "20.0.0", true],
    ...["21.7.0", "22.22.2", "24.15.0", "19.9.0", "2.0.0", "200.1.0", "", undefined].map(node => [listed, subpath, node20SqliteRefusal(), node, false]),
    [listed, "./other-sqlite", node20SqliteRefusal(), "20.19.0", false],
    [subpath, subpath, node20SqliteRefusal(), "20.19.0", false],
    [undefined, subpath, node20SqliteRefusal(), "20.19.0", false],
    [listed, subpath, refusedError({ code: "ERR_MODULE_NOT_FOUND" }), "20.19.0", false],
    [listed, subpath, refusedError({ message: "No such built-in module: node:fs" }), "20.19.0", false],
    [listed, subpath, new Error("No such built-in module: node:sqlite"), "20.19.0", false],
    [listed, subpath, Object.defineProperty({}, "code", { get() { throw new Error("TEST-getter"); } }), "20.19.0", false],
    ...[undefined, null, "No such built-in module: node:sqlite", {}].map(error => [listed, subpath, error, "20.19.0", false]),
  ];
  // The source text alone, evaluated where no module variable exists, gives the same answers: the import child runs it.
  const bare = new Function(`return (${expectedNode20Rejection.toString()});`)();
  for (const predicate of [expectedNode20Rejection, bare]) {
    for (const [index, [rejections, entry, error, node, accepted]] of cases.entries()) {
      assert.equal(predicate(rejections, entry, error, node), accepted, `case ${index}: ${JSON.stringify(rejections)} ${entry} ${node}`);
    }
  }
});

test("the import child applies the rejection list: a listed subpath that throws the node:sqlite refusal is accepted on Node 20 and fails the import check on every newer Node, and an unlisted subpath that throws it always fails", { timeout: 120_000 }, () => fixture(async root => {
  const { consumer, artifacts } = await writeImportCheckFixture(root, { sqliteMode: "thrown" });
  const logged = [];
  const error = await releaseChecks.consumeImports(consumer, artifacts, line => logged.push(line), undefined, repositoryPolicy)
    .then(() => "", failure => failure.message);
  const journal = `${IMPORT_CHECK_PACKAGE}/wallet/durable-journal`;
  assert.ok(logged.includes(`imported ${IMPORT_CHECK_PACKAGE}`), logged.join("\n"));
  for (const refused of ["other-sqlite", "exits-early"]) {
    assert.ok(error.includes(`${IMPORT_CHECK_PACKAGE}/${refused}: `), error);
    assert.ok(!logged.some(line => line.endsWith(`/${refused}`) || line.includes(`/${refused}:`)), logged.join("\n"));
  }
  if (process.versions.node.split(".")[0] === "20") {
    assert.ok(logged.includes(`rejected ${journal}: node:sqlite is not available on Node 20`), logged.join("\n"));
    assert.ok(!error.includes(`${journal}: `), error);
  } else {
    assert.ok(error.includes(`${journal}: `), error);
    assert.deepEqual(logged.filter(line => line.includes(journal)), []);
  }
}));

test("a malformed rejection list, or a listed subpath the package does not export, fails the import check before any child runs", () => fixture(async root => {
  const withList = list => fixturePolicy(policy => { definitionOf(policy, IMPORT_CHECK_PACKAGE).node20ImportRejections = list; });
  const malformed = [
    ["not-an-array", withList("./wallet/durable-journal"), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["null", withList(null), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["false", withList(false), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["empty-object", withList({}), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["not-a-string", withList([7]), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["no-dot-slash", withList(["wallet/durable-journal"]), /release policy refused: invalid: .*node20ImportRejections must be/],
    ["not-exported", repositoryPolicy, new RegExp(`^${IMPORT_CHECK_PACKAGE}: node20ImportRejections item "\\./wallet/durable-journal" is not a public export`)],
  ];
  for (const [label, policy, message] of malformed) {
    const { consumer, artifacts, manifest, files, marker } = await writeImportCheckFixture(join(root, label), { sqliteMode: "thrown" });
    const { "./wallet/durable-journal": journal, ...exports } = manifest.exports;
    assert.ok(journal);
    const second = { manifest: { ...manifest, exports }, files };
    await assert.rejects(releaseChecks.consumeImports(consumer, [...artifacts, second], () => {}, undefined, policy), error => {
      assert.match(error.message, message);
      return true;
    });
    assert.equal(existsSync(marker), false, `${label}: no child imported the root`);
  }
}));

test("public imports accept a symlinked scratch root and reject exports escaping node_modules", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true);
  const scratch = join(root, "scratch");
  const result = await prepare(root, scratch, () => {});
  const alias = join(root, "alias"); await symlink(scratch, alias);
  await consume(result.artifacts, alias, () => {}, { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() });
  for (const phase of [PLAIN, NATIVE]) assert.equal(existsSync(join(scratch, phase, "node_modules", core.name, "package.json")), true, phase);
  const dir = join(scratch, NATIVE, "node_modules", core.name);
  await symlink(join(root, "outside.mjs"), join(dir, "dist/outside.js"));
  await writeFile(join(root, "outside.mjs"), "export const outside = true;");
  const p = result.artifacts[0].manifest;
  await writeFile(join(dir, "package.json"), JSON.stringify({ ...p, exports: { ...p.exports, ".": "./dist/outside.js" } }));
  await assert.rejects(consumeImports(join(alias, NATIVE), result.artifacts), /export resolves outside consumer/);
}));

const execute = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("archive file lists must agree with npm pack metadata", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  const result = await prepare(root, join(root, "scratch"), () => {}, (command, args, cwd) => {
    const output = execute(command, args, cwd);
    if (command !== "npm" || args[0] !== "pack") return output;
    const pack = JSON.parse(output); pack[0].files.pop(); return JSON.stringify(pack);
  });
  assert.equal(result.artifacts.length, 0);
  assert.equal(result.errors.length, 5);
  assert.ok(result.errors.every(e => e.includes("archive members disagree")));
}));

test("a damaged packed manifest does not poison the following extraction directory", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  const result = await prepare(root, join(root, "scratch"), () => {}, (command, args, cwd) => {
    const output = execute(command, args, cwd);
    if (command === "tar" && args[0] === "-xzf" && args[1].endsWith("kynesyslabs-dacs-0.1.0-alpha.0.tgz")) {
      execFileSync(process.execPath, ["-e", "const fs=require('fs');const p=JSON.parse(fs.readFileSync(process.argv[1]));p.name='damaged';fs.writeFileSync(process.argv[1],JSON.stringify(p));", join(args[3], "package/package.json")]);
    }
    return output;
  });
  assert.equal(result.errors.length, 1, result.errors.join("\n"));
  assert.equal(result.artifacts.length, 4);
}));

test("a package whose archive filename repeats another's cannot replace an archive already accepted", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  const generator = packages.find(p => p.name === "create-dacs-agent");
  await changeManifest(root, generator, { name: core.name });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.ok(result.errors.some(e => e.startsWith("create-dacs-agent: ")), result.errors.join("\n"));
  const accepted = result.artifacts.find(a => a.definition.name === core.name);
  assert.ok(accepted);
  assert.deepEqual(execute("tar", ["-tzf", accepted.tarball], root).trim().split("\n").map(path => path.slice(8)).filter(path => path && !path.endsWith("/")).sort(), [...accepted.files].sort());
}));

test("lock checks distinguish omitted optional metadata from installed dependencies", () => {
  const lock = { packages: { "node_modules/external": {
    optional: true, resolved: "git+ssh://example.invalid/external.git#commit",
  } } };
  assert.doesNotThrow(() => validateLock(lock, [], ".", true));
  assert.throws(() => validateLock(lock, []), /non-registry/);
  lock.packages["node_modules/external"].optional = false;
  assert.throws(() => validateLock(lock, [], ".", true), /non-registry/);
  assert.throws(() => validateLock({ packages: {
    [`node_modules/${core.name}`]: { optional: true, resolved: "https://registry.npmjs.org/core.tgz" },
  } }, [], ".", true), /internal.*tarball/);
});

test("internal aliases are refused in every dependency section and aliased lock identity", () => {
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"]) {
    assert.throws(() => validateManifest({ ...manifest(), [section]: { compat: `npm:${core.name}@0.1.0-alpha.0` } }, core), /non-registry/);
    assert.doesNotThrow(() => validateManifest({ ...manifest(), [section]: { compat: "npm:external@1.0.0" } }, core));
  }
  for (const path of ["node_modules/compat", "node_modules/external/node_modules/compat"]) {
    assert.throws(() => validateLock({ packages: { [path]: { name: core.name, resolved: "https://registry.npmjs.org/core.tgz" } } }, []), /internal.*tarball/);
    assert.doesNotThrow(() => validateLock({ packages: { [path]: { name: "external", resolved: "https://registry.npmjs.org/external.tgz" } } }, []));
  }
});

test("registry override references and root export shorthand remain supported", () => {
  const def = packages[4];
  for (const exports of ["./dist/index.js", { types: "./dist/index.d.ts", import: "./dist/index.js" }]) {
    const p = { ...manifest(def), exports, dependencies: { external: "1.0.0" }, overrides: { external: "$external" } };
    assert.doesNotThrow(() => validateManifest(p, def));
    assert.deepEqual(publicEntries(p, ["dist/index.js", "dist/index.d.ts"]), [{ subpath: ".", json: false }]);
  }
  assert.throws(() => validateManifest({ ...manifest(), overrides: { other: "$missing" } }, core), /non-registry/);
});

test("null exclusions and more specific export overrides follow Node resolution", () => {
  const exports = { "./feature/*": { import: "./dist/*.js", types: "./dist/*.d.ts" },
    "./feature/private/*": null, "./feature/private/public": "./dist/special.js", "./disabled": null };
  const files = ["package.json", "dist/a.js", "dist/a.d.ts", "dist/private/hidden.js", "dist/special.js", "dist/special.d.ts"];
  assert.doesNotThrow(() => validateFiles(core, { exports }, files));
  const paths = publicEntries({ exports }, files).map(e => e.subpath);
  assert.ok(paths.includes("./feature/a"));
  assert.ok(paths.includes("./feature/private/public"));
  assert.ok(!paths.includes("./feature/private/hidden"));
});

test("packed export exclusions admit public imports while private files remain inaccessible", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true);
  const p = JSON.parse(await readFile(join(root, "package.json")));
  p.exports["./feature/*"] = "./dist/feature/*.js";
  p.exports["./feature/private/*"] = null;
  await writeFile(join(root, "package.json"), JSON.stringify(p));
  await writeFile(join(root, "build.mjs"), (await readFile(join(root, "build.mjs"), "utf8")) +
    "fs.mkdirSync('dist/feature/private',{recursive:true});fs.writeFileSync('dist/feature/public.js','export const ready=true;');fs.writeFileSync('dist/feature/private/hidden.js',\"throw Error('private module imported');\");");
  const scratch = join(root, "scratch"); const result = await prepare(root, scratch, () => {});
  assert.deepEqual(result.errors, []);
  await consume(result.artifacts, scratch, () => {}, { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() });
  const code = `await import('${core.name}/feature/public');try {await import('${core.name}/feature/private/hidden');throw Error('private exported');}catch(e){if(e.code!=='ERR_PACKAGE_PATH_NOT_EXPORTED')throw e;}`;
  execute(process.execPath, ["--input-type=module", "-e", code], join(scratch, NATIVE));
}));

test("build-time changes to packed versions and internal pins fail preparation", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  const def = packages[4], path = join(root, def.directory, "build.mjs");
  const original = await readFile(path, "utf8");
  for (const [damage, expected] of [[{ version: "9.9.9" }, /packed version changed/],
    [{ peerDependencies: { [core.name]: "^0.1.0-alpha.0" } }, /internal dependency must use exact release version/]]) {
    await changeManifest(root, def, { version: "0.1.0-alpha.0", peerDependencies: { [core.name]: "0.1.0-alpha.0" } });
    await writeFile(path, original + `const p=JSON.parse(fs.readFileSync('package.json'));Object.assign(p,${JSON.stringify(damage)});fs.writeFileSync('package.json',JSON.stringify(p));`);
    const result = await prepare(root, await mkdtemp(join(root, "scratch-")), () => {});
    assert.ok(result.errors.some(e => expected.test(e)), result.errors.join("\n"));
    assert.equal(result.artifacts.length, 4);
  }
}));

test("strict release requires the planned version and admits a coherent complete set", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await assert.rejects(release("check", { root, log: () => {} }), /planned release version/);
  await sourceTree(root, plannedVersion, true);
  const result = await release("check", { root, log: () => {}, execute: nativeFixtureExecutor() });
  assert.equal(result.ready, true);
  assert.deepEqual(result.errors, []);
  const receipts = join(root, "package-artifacts/five-package", `node-${process.versions.node}`);
  const runs = await readdir(receipts);
  assert.equal(runs.length, 2, "each check must retain a separate run without stale receipts");
  const statuses = await Promise.all(runs.map(async run => JSON.parse(await readFile(join(receipts, run, "result.json")))));
  assert.deepEqual(statuses.map(s => s.status).sort(), ["blocked", "passed"]);
  assert.ok(statuses.find(s => s.status === "passed").artifacts.every(a => a.version === plannedVersion));
  const passedRun = runs[statuses.findIndex(s => s.status === "passed")];
  const receiptNames = async phase => JSON.parse(await readFile(join(receipts, passedRun, phase, "receipt.json"))).artifacts.map(a => a.name);
  assert.deepEqual(await receiptNames("with-native"), packages.map(p => p.name), "success must consume all five artifacts");
  assert.deepEqual(await receiptNames("without-native"), PLAIN_NAMES);
}));

// Runs each command for real and counts `npm pack` per package directory.
function countingExecute() {
  const packs = new Map();
  return {
    execute: (command, args, cwd) => {
      if (command === "npm" && args[0] === "pack") packs.set(cwd, (packs.get(cwd) ?? 0) + 1);
      return execute(command, args, cwd);
    },
    packs: (root, definition) => packs.get(join(root, definition.directory)) ?? 0,
  };
}

test("packages with blockers still build and pack, every blocker is an error, and none of those packages is handed on", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await changeManifest(root, packages[1], { devDependencies: { [core.name]: "file:../.." } });
  await changeManifest(root, packages[2], { private: true });
  const counted = countingExecute();
  const result = await prepare(root, join(root, "scratch"), () => {}, counted.execute);
  assert.equal(result.errors.length, 2);
  assert.deepEqual(result.errors, result.notReady);
  assert.deepEqual(result.artifacts.map(a => a.manifest.name), [core.name, packages[3].name, packages[4].name]);
  for (const definition of packages) assert.equal(counted.packs(root, definition), 1, definition.name);
  await changeManifest(root, packages[1], { devDependencies: { [core.name]: "file:../..", extra: "github:org/extra" } });
  const masked = await prepare(root, join(root, "masked"), () => {});
  assert.ok(masked.errors.some(e => e.includes("github:org/extra")), "an expected blocker must not hide a second defect");
  const path = join(root, packages[1].directory, "build.mjs");
  await writeFile(path, "throw Error('blocked package build still runs');");
  const broken = await prepare(root, join(root, "broken"), () => {});
  assert.ok(broken.errors.some(e => e.includes("blocked package build still runs")));
  await changeManifest(root, core, { dependencies: { external: "github:org/external" }, files: ["dist", "tools"] });
  await mkdir(join(root, "tools")); await writeFile(join(root, "tools/leak.mjs"), "export {};");
  const invalid = await prepare(root, join(root, "invalid"), () => {});
  assert.ok(invalid.errors.some(e => e.includes("non-registry")));
  assert.ok(invalid.errors.some(e => e.includes("outside allow-list: tools/leak.mjs")));
  assert.deepEqual(invalid.notReady, invalid.errors, "a packed-file refusal is also a not-ready reason");
}));

test("consumer retains locks, resolutions, artifact hashes and toolchain after scratch removal", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true); const scratch = join(root, "scratch"), outputDirectory = join(root, "receipt");
  const result = await prepare(root, scratch, () => {});
  const expectedHash = createHash("sha512").update(await readFile(result.artifacts[0].tarball)).digest("hex");
  await consume(result.artifacts, scratch, () => {}, { sourceRoot: root, policy: result.policy, outputDirectory, execute: nativeFixtureExecutor() });
  await rm(scratch, { recursive: true });
  const receipt = JSON.parse(await readFile(join(outputDirectory, "without-native/receipt.json")));
  const lock = JSON.parse(await readFile(join(outputDirectory, "without-native/package-lock.json")));
  assert.equal(receipt.node, process.version);
  assert.match(receipt.npm, /^\d+\.\d+\.\d+/);
  assert.deepEqual(receipt.artifacts.map(a => a.name), PLAIN_NAMES);
  assert.equal(receipt.artifacts.find(a => a.name === core.name).sha512, expectedHash);
  assert.ok(receipt.artifacts.every(a => /^[a-f0-9]{128}$/.test(a.sha512)));
  assert.deepEqual(receipt.resolved, lock.packages);
  assert.equal(lock.packages[`node_modules/${core.name}`].version, plannedVersion);
}));

test("packed generator rejects stale exported version, offline pins, live pins and metadata", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true); const scratch = join(root, "scratch");
  const result = await prepare(root, scratch, () => {});
  await consume(result.artifacts, scratch, () => {}, { sourceRoot: root, policy: result.policy, execute: nativeFixtureExecutor() });
  const consumer = join(scratch, NATIVE), entry = join(consumer, "node_modules/create-dacs-agent/dist/entry0.js");
  const original = await readFile(entry, "utf8");
  for (const [source, pattern] of [
    [original.replace(JSON.stringify(plannedVersion), '"9.9.9"'), /generator version mismatch/],
    [original.replace("dependencies: {'@kynesyslabs/dacs': CREATE_DACS_AGENT_VERSION", "dependencies: {'@kynesyslabs/dacs': '9.9.9'"), /generated dependency mismatch: offline/],
    [original.replace("dependencies: {'@kynesyslabs/dacs': CREATE_DACS_AGENT_VERSION", "dependencies: {'@kynesyslabs/dacs': mode === 'live-demos' ? '9.9.9' : CREATE_DACS_AGENT_VERSION"), /generated dependency mismatch: live-demos/],
    [original.replace("generatorVersion: CREATE_DACS_AGENT_VERSION", "generatorVersion: '9.9.9'"), /generated metadata version mismatch/],
  ]) {
    await rm(join(consumer, "generated-offline"), { recursive: true, force: true });
    await rm(join(consumer, "generated-live-demos"), { recursive: true, force: true });
    await writeFile(entry, source);
    await assert.rejects(checkGenerator(consumer, result.artifacts, () => {}), pattern);
  }
}));

const client = packages[2];

// The other packages come from the fixture tree, at the real package's version; the named one is the real package. The
// fixture policy holds the checked-in entries of the client and the seller.
async function treeWithRealPackage(root, definition) {
  const real = new URL(`../../${definition.directory}/`, import.meta.url);
  await sourceTree(root, JSON.parse(readFileSync(new URL("package.json", real), "utf8")).version);
  const dir = join(root, definition.directory);
  await rm(dir, { recursive: true });
  await cp(real, dir, { recursive: true });
  return dir;
}
const treeWithRealClient = root => treeWithRealPackage(root, client);

// A changed license is a release identity defect; a changed description is not, since no manifest hash is pinned.
async function changedRealManifest(root, definition) {
  for (const [damage, errors, count] of [[{ license: "UNLICENSED" }, [`${definition.name}: release identity or publish policy is invalid`], 4],
    [{ description: "changed description" }, [], 5]]) {
    const caseRoot = join(root, Object.keys(damage)[0]);
    await treeWithRealPackage(caseRoot, definition);
    await changeManifest(caseRoot, definition, damage);
    const result = await prepare(caseRoot, join(caseRoot, "scratch"), () => {});
    assert.deepEqual(result.errors, errors, JSON.stringify(damage));
    assert.equal(result.artifacts.length, count, JSON.stringify(damage));
  }
}

test("the public client package prepares with no blocker", { timeout: 120_000 }, () => fixture(async root => {
  await treeWithRealClient(root);
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, []);
  assert.equal(result.artifacts.length, 5);
  assert.deepEqual(result.notReady, []);
  assert.equal(result.artifacts.find(a => a.manifest.name === client.name).releasable, true);
}));

test("a client manifest with a changed license is refused and one with a changed description is admitted", { timeout: 120_000 },
  () => fixture(root => changedRealManifest(root, client)));

test("files beside the client that its manifest does not list are not packed", { timeout: 120_000 }, () => fixture(async root => {
  const dir = await treeWithRealClient(root);
  await writeFile(join(dir, "unreviewed.mjs"), "export const extra = true;");
  await writeFile(join(dir, "src/unreviewed.mjs"), "export const extra = true;");
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, []);
  const packed = result.artifacts.find(a => a.manifest.name === client.name).files;
  assert.ok(!packed.some(file => file.includes("unreviewed")));
}));

test("a client manifest that lists a path outside the allow-list cannot pack it", { timeout: 120_000 }, () => fixture(async root => {
  const dir = await treeWithRealClient(root);
  await writeFile(join(dir, "unreviewed.mjs"), "export const extra = true;");
  const listed = JSON.parse(await readFile(join(dir, "package.json"), "utf8")).files;
  await changeManifest(root, client, { files: [...listed, "unreviewed.mjs"] });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.ok(result.errors.includes(`${client.name}: outside allow-list: unreviewed.mjs`));
  assert.equal(result.artifacts.length, 4);
}));

const seller = packages[3];
const treeWithRealSeller = root => treeWithRealPackage(root, seller);

test("the public seller package prepares with no blocker and its real files", { timeout: 120_000 }, () => fixture(async root => {
  await treeWithRealSeller(root);
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, []);
  assert.equal(result.artifacts.length, 5);
  assert.deepEqual(result.notReady, []);
  const packed = result.artifacts.find(a => a.manifest.name === seller.name);
  assert.equal(packed.releasable, true);
  for (const file of ["PROFILE.json", "ADMISSION.md", "SOURCES.md", "src/index.mjs"]) assert.ok(packed.files.includes(file), `${file} is packed`);
  assert.ok(!packed.files.includes("src/devnet-demo/operator-custody.mjs"), "excluded demo custody module stays out");
}));

test("a seller manifest with a changed license is refused and one with a changed description is admitted", { timeout: 120_000 },
  () => fixture(root => changedRealManifest(root, seller)));

test("a missing seller manifest is an error, not an accepted blocker", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await rm(join(root, seller.directory), { recursive: true });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, [`${seller.name}: missing package manifest`]);
}));

test("files beside the seller that its manifest does not list are not packed", { timeout: 120_000 }, () => fixture(async root => {
  const dir = await treeWithRealSeller(root);
  await writeFile(join(dir, "unreviewed.mjs"), "export const extra = true;");
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.deepEqual(result.errors, []);
  const packed = result.artifacts.find(a => a.manifest.name === seller.name).files;
  assert.ok(!packed.includes("unreviewed.mjs"));
}));

test("a seller source file outside the allow-list cannot be packed", { timeout: 120_000 }, () => fixture(async root => {
  const dir = await treeWithRealSeller(root);
  await writeFile(join(dir, "src/unreviewed.json"), "{}");
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.ok(result.errors.includes(`${seller.name}: outside allow-list: src/unreviewed.json`));
  assert.equal(result.artifacts.length, 4);
}));

function packedCorePaths() {
  const root = new URL("../../", import.meta.url);
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }));
  return pack.files.map(f => f.path);
}

test("every path the core package packs is inside the core allow-list", () => {
  const outside = packedCorePaths().filter(file => {
    try { validateFiles(core, { exports: {} }, [file]); return false; } catch (error) { return /outside allow-list/.test(error.message); }
  });
  assert.deepEqual(outside, []);
});

test("the core allow-list names the shipped conformance records exactly, not by pattern", () => {
  for (const shipped of ["conformance/tp1-register.json", "conformance/tp1-provenance-ids.json"]) {
    assert.doesNotThrow(() => validateFiles(core, { exports: {} }, ["package.json", shipped]));
  }
  for (const sibling of ["conformance/other.json", "vectors/other.json", "docs/other.md"]) {
    assert.throws(() => validateFiles(core, { exports: {} }, [sibling]), /outside allow-list/);
  }
});

test("the core allow-list does not admit node observation records, which the package no longer ships", () => {
  for (const record of ["manifest.json", "manifest-2026-10-20.json", "block0-2026-10-20.json", "missing-tx.json", "other.json"]) {
    assert.throws(() => validateFiles(core, { exports: {} }, [`conformance/tp1-node-observations/${record}`]), /outside allow-list/);
  }
});

test("requiredExports names every public subpath of the core and node manifests", () => {
  for (const definition of packages.filter(p => p.name === "@kynesyslabs/dacs" || p.name === "@kynesyslabs/dacs-node")) {
    const { exports } = JSON.parse(readFileSync(new URL(`../../${definition.directory}/package.json`, import.meta.url), "utf8"));
    assert.deepEqual([...definition.requiredExports].sort(), Object.keys(exports).sort(), definition.name);
  }
});


test("generator admission preserves the cause when a required packed dependency is missing", async () => {
  const driver = { name: "better-sqlite3", version: NATIVE_DRIVER_VERSION };
  await assert.rejects(checkGenerator("/unused", [{ manifest: manifest(packages[4]) }], () => {}, driver), /missing packed generator dependency: @kynesyslabs\/dacs/);
});


test("a build-time private blocker cannot approve a four-package consumer", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion);
  const path = join(root, packages[2].directory, "build.mjs");
  await writeFile(path, (await readFile(path, "utf8")) +
    "const p=JSON.parse(fs.readFileSync('package.json'));p.private=true;fs.writeFileSync('package.json',JSON.stringify(p));");
  const logs = [], outputDirectory = join(root, "results");
  await assert.rejects(release("check", { root, outputDirectory, log: line => logs.push(line) }), /private package/);
  assert.ok(!logs.some(line => line.includes("Release checks passed")));
  const [run] = await readdir(outputDirectory);
  const result = JSON.parse(await readFile(join(outputDirectory, run, "result.json")));
  assert.equal(result.status, "blocked");
  assert.ok(result.notReady.some(e => e.includes("private package")));
  assert.ok(result.errors.some(e => e.includes("all five")));
  assert.deepEqual((await readdir(join(outputDirectory, run))).sort(), ["result.json"], "the four packages are not installed");
}));

test("known blockers do not mask independent source or packed manifest defects", { timeout: 240_000 }, () => fixture(async root => {
  for (const packed of [false, true]) {
    for (const [damage, expected] of [
      [{ license: "UNLICENSED" }, /identity or publish policy/],
      [{ version: "9.9.9" }, /release versions differ|packed version changed/],
      [{ version: "not-semver" }, /invalid package version/],
      [{ exports: {} }, /missing public export/],
      [{ peerDependencies: { [core.name]: "^0.1.0-alpha.0" } }, /internal dependency must use exact release version/],
    ]) {
      await sourceTree(root);
      for (const [definition, blocker] of [
        [packages[1], { devDependencies: { [core.name]: "file:../.." } }],
        [packages[2], { private: true }],
      ]) {
        await changeManifest(root, definition, blocker);
        if (packed) {
          const path = join(root, definition.directory, "build.mjs");
          await writeFile(path, (await readFile(path, "utf8")) +
            `const p=JSON.parse(fs.readFileSync('package.json'));Object.assign(p,${JSON.stringify(damage)});fs.writeFileSync('package.json',JSON.stringify(p));`);
        } else await changeManifest(root, definition, damage);
      }
      const result = await prepare(root, await mkdtemp(join(root, "manifest-case-")), () => {});
      for (const definition of [packages[1], packages[2]]) {
        assert.ok(result.errors.some(e => e.includes(definition.name) && expected.test(e)),
          `${packed ? "packed" : "source"} ${definition.name}: ${JSON.stringify(damage)}: ${result.errors.join("\n")}`);
        assert.ok(!result.artifacts.some(a => a.manifest.name === definition.name && a.releasable));
      }
    }
  }
}));

test("a known development link cannot excuse a different dependency with the same spec", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root);
  await changeManifest(root, packages[1], { devDependencies: { other: "file:../.." } });
  const result = await prepare(root, join(root, "scratch"), () => {});
  assert.ok(result.errors.some(e => e.includes("non-registry") && e.includes("other")));
}));


test("strict artifact inventory admits exactly the five public identities", () => {
  const artifacts = packages.map(definition => ({ manifest: { ...manifest(definition), version: plannedVersion }, releasable: true }));
  assert.doesNotThrow(() => validateArtifactSet(artifacts, true));
  for (const damaged of [
    artifacts.slice(1),
    [...artifacts, { ...artifacts[0], manifest: { ...artifacts[0].manifest, name: "other" } }],
    [...artifacts.slice(0, -1), artifacts[0]],
    [...artifacts.slice(0, -1), { ...artifacts[4], manifest: { ...artifacts[4].manifest, name: "other" } }],
    artifacts.map((a, i) => i === 2 ? { ...a, releasable: false } : a),
  ]) assert.throws(() => validateArtifactSet(damaged, true), /all five/);
  assert.throws(() => validateArtifactSet(artifacts.map((a, i) => i === 2 ?
    { ...a, manifest: { ...a.manifest, private: true } } : a), true), /private package/);
});

test("dependency maps reject malformed sections and leaves", () => {
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"]) {
    for (const value of [null, 42, [], "1.0.0", true]) {
      assert.throws(() => validateManifest({ ...manifest(), [section]: value }, core), /dependency/);
    }
    for (const value of [null, 42, [], true, ["1.0.0"]]) {
      assert.throws(() => validateManifest({ ...manifest(), [section]: { external: value } }, core), /dependency/);
    }
  }
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    assert.throws(() => validateManifest({ ...manifest(), [section]: { external: { nested: "1.0.0" } } }, core), /dependency/);
  }
  for (const section of ["overrides", "resolutions"]) {
    assert.doesNotThrow(() => validateManifest({ ...manifest(), [section]: { outer: { ".": "1.0.0", inner: "^2.0.0" } } }, core));
    assert.throws(() => validateManifest({ ...manifest(), [section]: { outer: { inner: null } } }, core), /dependency/);
  }
});

test("export trees reject malformed conditions even with a valid fallback", () => {
  const def = packages[4];
  for (const invalid of [42, true, false, { import: 42, default: "./dist/index.js" }, ["./dist/index.js", false]]) {
    const p = { ...manifest(def), exports: { ".": invalid } };
    assert.throws(() => validateManifest(p, def), /export/);
    assert.throws(() => validateFiles(def, p, ["package.json", "dist/index.js"]), /export/);
  }
  const p = { ...manifest(def), exports: { ".": { browser: null, import: "./dist/index.js" }, "./private": null } };
  assert.doesNotThrow(() => validateManifest(p, def));
  assert.doesNotThrow(() => validateFiles(def, p, ["package.json", "dist/index.js"]));
});

test("export targets reject encoded forbidden segments in actual npm pack inventories", async () => {
  const root = await mkdtemp(join(tmpdir(), "dacs-export-policy-"));
  try {
    const def = packages[4];
    for (const segment of ["%2e%2e", "%2E", "%6eode_modules", "node%5fmodules", "%2f", "%5C"]) {
      const target = `./dist/${segment}/index.js`;
      const p = { ...manifest(def), exports: { ".": target }, files: ["dist"] };
      await mkdir(join(root, "dist", segment), { recursive: true });
      await writeFile(join(root, target), "export {};\n");
      await writeFile(join(root, "package.json"), JSON.stringify(p));
      const packed = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--dry-run", "--json"], { cwd: root, encoding: "utf8" }));
      const files = packed[0].files.map(file => file.path);
      assert.ok(files.includes(target.slice(2)));
      assert.throws(() => validateManifest(p, def), /export target/);
      assert.throws(() => validateFiles(def, p, files), /export target/);
    }
    for (const target of ["./dist/node_modules/index.js", "./dist/NODE_MODULES/index.js", "dist/index.js"]) {
      assert.throws(() => validateManifest({ ...manifest(def), exports: target }, def), /export target/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("artifact versions agree and strict mode requires the planned version", () => {
  const artifacts = packages.map(definition => ({ manifest: { ...manifest(definition), version: plannedVersion }, releasable: true }));
  assert.doesNotThrow(() => validateArtifactSet(artifacts, true));
  assert.throws(() => validateArtifactSet(artifacts.map((a, i) => i ? a :
    { ...a, manifest: { ...a.manifest, version: "9.9.9" } })), /release versions differ/);
  assert.throws(() => validateArtifactSet(artifacts.map(a =>
    ({ ...a, manifest: { ...a.manifest, version: "9.9.9" } })), true), /release versions differ/);
});

test("every runtime dependency section requires exact internal release pins", () => {
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const definition of packages) {
      const p = { ...manifest(packages[4]), [section]: { [definition.name]: "0.1.0-alpha.0" } };
      assert.doesNotThrow(() => validateArtifactSet([{ manifest: p }]));
      for (const spec of ["", "^0.1.0-alpha.0", "*", "next", "9.9.9"]) {
        assert.throws(() => validateArtifactSet([{ manifest: { ...p, [section]: { [definition.name]: spec } } }]), /exact release version/);
      }
    }
  }
});

test("internal lock identities must each resolve to their own supplied artifact", () => {
  const artifacts = [{ name: core.name, tarball: "/tmp/core.tgz" }, { name: packages[2].name, tarball: "/tmp/client.tgz" }];
  for (const prefix of ["", "node_modules/outer/"]) {
    const location = `${prefix}node_modules/${core.name}`;
    assert.doesNotThrow(() => validateLock({ packages: {
      [location]: { resolved: "file:/tmp/core.tgz" },
      [`node_modules/${packages[2].name}`]: { resolved: "file:/tmp/client.tgz" },
    } }, artifacts));
    assert.throws(() => validateLock({ packages: { [location]: { resolved: "file:/tmp/client.tgz" } } }, artifacts), /internal.*tarball/);
  }
  assert.throws(() => validateLock({ packages: { "node_modules/compat": { name: core.name, resolved: "file:/tmp/client.tgz" } } }, artifacts), /internal.*tarball/);
});

test("lock evidence requires package maps and installed resolutions with explicit metadata exceptions", () => {
  for (const packages of [undefined, null, [], 42]) {
    assert.throws(() => validateLock({ packages }, []), /lock.*packages/);
  }
  for (const entry of [{}, { resolved: "" }, { resolved: null }, { resolved: 42 }, null, []]) {
    assert.throws(() => validateLock({ packages: { "node_modules/external": entry } }, []), /resolution|lock.*entry/);
  }
  assert.doesNotThrow(() => validateLock({ packages: { "": { name: "consumer", version: "1.0.0" } } }, []));
  assert.doesNotThrow(() => validateLock({ packages: { "node_modules/optional": { optional: true } } }, [], ".", true));
  assert.throws(() => validateLock({ packages: { "node_modules/external": { optional: true } } }, []), /resolution/);
  const bundled = { packages: {
    "node_modules/outer": { resolved: "https://registry.npmjs.org/outer/-/outer-1.0.0.tgz" },
    "node_modules/outer/node_modules/inner": { version: "1.0.0", inBundle: true },
  } };
  assert.doesNotThrow(() => validateLock(bundled, []));
  delete bundled.packages["node_modules/outer"];
  assert.throws(() => validateLock(bundled, []), /resolution/);
});

// Reify only local fixture archives; never ask npm to resolve optional registry metadata.
test("empty internal runtime pins cannot pass strict five-package admission", () => {
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const artifacts = packages.map(definition => ({
      manifest: { ...manifest(definition), version: plannedVersion }, releasable: true,
    }));
    artifacts[4].manifest[section] = { [core.name]: "" };
    assert.throws(() => validateArtifactSet(artifacts, true), /exact release version/);
  }
});

test("URL export syntax in real archives is refused when Node resolves a different filename", async () => {
  const root = await mkdtemp(join(tmpdir(), "dacs-export-url-"));
  try {
    const source = join(root, "source"), installed = join(root, "node_modules", packages[4].name);
    await mkdir(source, { recursive: true });
    for (const filename of ["a%20b.js", "index#v1.js", "index?v1.js", "index%25.js"]) {
      await rm(join(source, "dist"), { recursive: true, force: true });
      await mkdir(join(source, "dist"));
      const p = { ...manifest(packages[4]), exports: { ".": `./dist/${filename}` }, files: ["dist"] };
      await writeFile(join(source, "dist", filename), "export const ready = true;\n");
      await writeFile(join(source, "package.json"), JSON.stringify(p));
      const [packed] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root],
        { cwd: source, encoding: "utf8" }));
      const files = packed.files.map(file => file.path);
      assert.ok(files.includes(`dist/${filename}`));
      await rm(installed, { recursive: true, force: true });
      await mkdir(installed, { recursive: true });
      execFileSync("tar", ["-xzf", join(root, packed.filename), "--strip-components=1", "-C", installed]);
      assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `await import('${p.name}')`],
        { cwd: root, stdio: "pipe" }), /ERR_MODULE_NOT_FOUND/);
      assert.throws(() => validateManifest(p, packages[4]), /export target/);
      assert.throws(() => validateFiles(packages[4], p, files), /export target/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lock evidence must include every expected installed artifact", () => {
  const artifacts = [{ name: core.name, tarball: "/tmp/core.tgz" }, { name: packages[2].name, tarball: "/tmp/client.tgz" }];
  const coreEntry = { [`node_modules/${core.name}`]: { resolved: "file:/tmp/core.tgz" } };
  for (const entries of [
    {}, { "": { name: "consumer", version: "1.0.0" } }, coreEntry,
    { ...coreEntry, [`node_modules/${packages[2].name}`]: { resolved: "file:/tmp/client.tgz", optional: true } },
    { "": { name: core.name, resolved: "file:/tmp/core.tgz" } },
    { "node_modules/compat": { name: core.name, resolved: "file:/tmp/core.tgz" } },
  ]) assert.throws(() => validateLock({ packages: entries }, artifacts, ".", true), /missing.*artifact/);
  const complete = { ...coreEntry, [`node_modules/${packages[2].name}`]: { resolved: "file:/tmp/client.tgz" } };
  assert.doesNotThrow(() => validateLock({ packages: complete }, artifacts, ".", true));
});

test("strict manifests require private to be absent or exactly false", () => {
  const artifacts = packages.map(definition => ({
    manifest: { ...manifest(definition), version: plannedVersion }, releasable: true,
  }));
  assert.doesNotThrow(() => validateArtifactSet(artifacts, true));
  artifacts[0].manifest.private = false;
  assert.doesNotThrow(() => validateArtifactSet(artifacts, true));
  for (const value of [true, "true", "false", 1, 0, null, [], {}]) {
    artifacts[0].manifest.private = value;
    assert.throws(() => validateArtifactSet(artifacts, true), /private/);
  }
});

test("manifest and file admission reject malformed public export subpaths", () => {
  const def = packages[4], files = ["package.json", "dist/index.js"];
  for (const key of ["..", "./", "./../outside", "./a/./b", "./a/../b", "./node_modules/a",
    "./a%2fb", "./a%5Cb", "./%2e%2e/outside", "./a\\b", "./a/**", "./a/*/*", "./a//b", "./a/"]) {
    const p = { ...manifest(def), exports: { ".": "./dist/index.js", [key]: "./dist/index.js" } };
    assert.throws(() => validateManifest(p, def), /export.*subpath|export.*pattern/);
    assert.throws(() => validateFiles(def, p, files), /export.*subpath|export.*pattern/);
  }
  const p = { ...manifest(def), exports: { ".": "./dist/index.js", "./feature/*.js": "./dist/*.js" } };
  assert.doesNotThrow(() => validateManifest(p, def));
  assert.doesNotThrow(() => validateFiles(def, p, files));
});

test("manifest entry fields reject malformed scalars and every non-string bin leaf", () => {
  const def = packages[4], files = ["package.json", "dist/entry0.js", "dist/entry0.d.ts"];
  for (const field of ["bin", "main", "types"]) {
    const invalid = [false, true, null, 42, [], ["./dist/entry0.js"], ""];
    if (field !== "bin") invalid.push({ path: "./dist/entry0.js" });
    for (const value of invalid) {
      const p = { ...manifest(def), [field]: value };
      assert.throws(() => validateManifest(p, def), /bin|main|types/);
      assert.throws(() => validateFiles(def, p, files), /bin|main|types/);
    }
  }
  for (const value of [false, true, null, 42, [], {}, { nested: "./dist/entry0.js" }, ""]) {
    const p = { ...manifest(def), bin: { valid: "./dist/entry0.js", agent: value } };
    assert.throws(() => validateManifest(p, def), /bin/);
    assert.throws(() => validateFiles(def, p, files), /bin/);
  }
  for (const bin of ["./dist/entry0.js", { agent: "./dist/entry0.js" }, {}]) {
    const p = { ...manifest(def), bin, main: "./dist/entry0.js", types: "./dist/entry0.d.ts" };
    assert.doesNotThrow(() => validateManifest(p, def));
    assert.doesNotThrow(() => validateFiles(def, p, files));
  }
});

test("wildcard captures obey the same URL and subpath rules as literal exports", () => {
  const def = packages[4];
  const p = { ...manifest(def), exports: { ".": "./dist/index.js", "./feature/*": "./dist/*.js" } };
  for (const capture of ["a%20b", "index#v1", "index?v1", "node_modules/internal"]) {
    assert.throws(() => validateFiles(def, p, ["package.json", "dist/index.js", `dist/${capture}.js`]), /export target|export subpath/);
  }
});

async function generatorConsumer(root, damage = "") {
  const artifacts = [core, packages[1], packages[3], packages[4]].map(definition => ({ manifest: manifest(definition) }));
  artifacts[1].manifest.optionalDependencies = { "better-sqlite3": "12.6.2" };
  artifacts[2].manifest.dependencies = { "better-sqlite3": "12.6.2" };
  const directory = join(root, "node_modules", packages[4].name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ ...manifest(packages[4]), exports: "./index.js" }));
  await writeFile(join(directory, "index.js"), `
    import { mkdir, writeFile } from 'node:fs/promises';
    export const CREATE_DACS_AGENT_VERSION = '0.1.0-alpha.0';
    export async function createDacsAgentProject({targetDirectory, mode}) {
      const p = {
        dependencies: {'@kynesyslabs/dacs': CREATE_DACS_AGENT_VERSION, '@kynesyslabs/dacs-node': CREATE_DACS_AGENT_VERSION,
          ...(mode === 'live-demos' ? {'better-sqlite3': '12.6.2'} : {})},
        ...(mode === 'live-demos' ? {dacs: {generatorVersion: CREATE_DACS_AGENT_VERSION}} : {})
      };
      ${damage}
      await mkdir(targetDirectory, {recursive: true});
      await writeFile(targetDirectory + '/package.json', JSON.stringify(p));
    }
  `);
  return artifacts;
}

const GENERATED_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"];

test("table-driven generated offline and live projects pin core and dacs-node at the planned version; derive every generated dependency section (dependencies, devDependencies and internal aliases) from package.json and reject file:, link:, git and path specs in each; a live project with both driver pins absent, undefined or empty refuses, never passing on undefined === undefined", { timeout: 120_000 }, () => fixture(async root => {
  const valid = await generatorConsumer(root);
  await assert.doesNotReject(checkGenerator(root, valid, () => {}));
  const inMode = (mode, change) => `if (mode === ${JSON.stringify(mode)}) { ${change} }`;
  for (const mode of ["offline", "live-demos"]) for (const section of GENERATED_SECTIONS) {
    const sectionOf = `(p[${JSON.stringify(section)}] ??= {})`;
    for (const spec of [`npm:${core.name}@0.1.0-alpha.0`, "file:../core", "link:../core", "git+https://example.invalid/core.git", "../core"]) {
      const artifacts = await generatorConsumer(root, inMode(mode, `${sectionOf}.other = ${JSON.stringify(spec)};`));
      await assert.rejects(checkGenerator(root, artifacts, () => {}), /non-registry dependency/, `${mode} ${section} ${spec}`);
    }
    // A direct internal pin at another version, and the same pin as a nested override leaf.
    const pins = [`${sectionOf}[${JSON.stringify(packages[1].name)}] = '9.9.9';`];
    if (["overrides", "resolutions"].includes(section)) pins.push(`${sectionOf}.outer = { [${JSON.stringify(core.name)}]: '9.9.9' };`,
      // The same internal pin under a version-qualified key, as a nested leaf of one, and as the "." leaf of the package itself.
      `${sectionOf}[${JSON.stringify(`${core.name}@^0.1.0`)}] = '9.9.9';`,
      `${sectionOf}.outer = { [${JSON.stringify(`${packages[1].name}@0.1.0-alpha.2`)}]: '9.9.9' };`,
      `${sectionOf}[${JSON.stringify(core.name)}] = { ".": '9.9.9' };`);
    for (const pin of pins) {
      const artifacts = await generatorConsumer(root, inMode(mode, pin));
      await assert.rejects(checkGenerator(root, artifacts, () => {}), new RegExp(`generated dependency mismatch: ${mode}`), `${mode} ${section} ${pin}`);
    }
  }
  for (const malformed of ["p.devDependencies = 'not a map';", "p.overrides = { outer: 1 };"]) {
    const artifacts = await generatorConsumer(root, inMode("offline", malformed));
    await assert.rejects(checkGenerator(root, artifacts, () => {}), /malformed dependency/, malformed);
  }
  // The generated live project names no driver, so an absent pin on either side would compare undefined with undefined.
  const [node, sellerAt] = [1, 2];
  for (const [label, edit] of [
    ["seller pin absent", a => { delete a[sellerAt].manifest.dependencies["better-sqlite3"]; }],
    ["seller pin undefined", a => { a[sellerAt].manifest.dependencies["better-sqlite3"] = undefined; }],
    ["seller pin empty", a => { a[sellerAt].manifest.dependencies["better-sqlite3"] = ""; }],
    ["node pin absent", a => { delete a[node].manifest.optionalDependencies; }],
    ["node pin undefined", a => { a[node].manifest.optionalDependencies["better-sqlite3"] = undefined; }],
    ["node pin empty", a => { a[node].manifest.optionalDependencies["better-sqlite3"] = ""; }],
    ["both pins absent", a => { delete a[node].manifest.optionalDependencies; delete a[sellerAt].manifest.dependencies; }],
  ]) {
    const artifacts = await generatorConsumer(root, inMode("live-demos", "delete p.dependencies['better-sqlite3'];"));
    edit(artifacts);
    await assert.rejects(checkGenerator(root, artifacts, () => {}), /native dependency must use an exact version: better-sqlite3/, label);
  }
}));

test("a generator that exits with status zero before validating every mode is refused", () => fixture(async root => {
  const artifacts = await generatorConsumer(root, `if (mode === 'live-demos') {
    await mkdir(targetDirectory, {recursive: true});
    await writeFile(targetDirectory + '/package.json', JSON.stringify({dependencies: {'better-sqlite3': '12.6.2'}}));
    process.exit(0);
  }`);
  await assert.rejects(checkGenerator(root, artifacts, () => {}), /exited before finishing/);
}));

for (const spec of [undefined, "9.9.9"]) {
  test(`live generated native pin rejects ${spec === undefined ? "an omitted dependency" : "a version differing from the Node artifact"}`, () => fixture(async root => {
    const damage = spec === undefined ? "delete p.dependencies['better-sqlite3'];" :
      `p.dependencies['better-sqlite3'] = ${JSON.stringify(spec)};`;
    const artifacts = await generatorConsumer(root, `if (mode === 'live-demos') { ${damage} }`);
    await assert.rejects(checkGenerator(root, artifacts, () => {}), /generated native dependency mismatch/);
  }));
}

test("live generated driver requires the exact driver pinned equally by the seller and dacs-node", () => fixture(async root => {
  const artifacts = await generatorConsumer(root);
  artifacts[1].manifest.optionalDependencies = { "better-sqlite3": "^12.6.2" };
  await assert.rejects(checkGenerator(root, artifacts, () => {}), /native dependency must use an exact version/);
  artifacts[1].manifest.optionalDependencies["better-sqlite3"] = "11.8.1";
  await assert.rejects(checkGenerator(root, artifacts, () => {}), /native dependency pins differ/);
  artifacts[2].manifest.dependencies["better-sqlite3"] = "11.8.1";
  await generatorConsumer(root, "if (mode === 'live-demos') p.dependencies['better-sqlite3'] = '11.8.1';");
  await assert.doesNotReject(checkGenerator(root, artifacts, () => {}));
}));

test("wildcard exports preserve dollar tokens in literal filenames and Node imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "dacs-export-dollars-"));
  try {
    const def = packages[4], p = { ...manifest(def), exports: {
      ".": "./dist/index.js", "./feature/*": "./dist/*.js",
    } };
    const captures = ["a$&b", "a$`b", "a$'b", "a$$b", "a*b"];
    const files = ["package.json", "dist/index.js", ...captures.map(c => `dist/${c}.js`)];
    validateManifest(p, def);
    validateFiles(def, p, files);
    const subpaths = publicEntries(p, files).map(e => e.subpath);
    for (const capture of captures) assert.ok(subpaths.includes(`./feature/${capture}`), capture);
    const installed = join(root, "node_modules", p.name);
    await mkdir(join(installed, "dist"), { recursive: true });
    await writeFile(join(installed, "package.json"), JSON.stringify(p));
    for (const file of files.filter(f => f.endsWith(".js"))) await writeFile(join(installed, file), "export const ready = true;\n");
    const specs = captures.map(c => `${p.name}/feature/${c}`);
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `for (const spec of ${JSON.stringify(specs)}) if (!(await import(spec)).ready) throw Error(spec);`], { cwd: root });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("expanded wildcard subpaths reject forbidden segments", () => {
  const def = packages[4];
  for (const [key, target, file] of [
    ["./node_*", "./dist/*.js", "dist/modules/a.js"],
    ["./feature/*", "./dist/prefix*.js", "dist/prefix/a.js"],
    ["./feature/*/a", "./dist/*suffix.js", "dist/nested/suffix.js"],
  ]) {
    const p = { ...manifest(def), exports: { ".": "./dist/index.js", [key]: target } };
    validateManifest(p, def);
    assert.throws(() => validateFiles(def, p, ["package.json", "dist/index.js", file]), /invalid export subpath/);
    assert.throws(() => publicEntries(p, ["dist/index.js", file]), /invalid export subpath/);
  }
});

test("required public exports reject unusable runtime trees in manifest and strict admission", () => {
  const js = "./dist/runtime.js", types = "./dist/runtime.d.ts";
  for (const definition of packages) for (const key of definition.requiredExports) {
    for (const target of [[], {}, [null], { types }, { browser: js }, { require: js },
      { node: null, default: js }, { node: { types }, default: null }, [null, { types }],
      { default: types, import: js }, { import: { types } }, { import: [] }]) {
      const p = manifest(definition); p.exports[key] = target;
      assert.throws(() => validateManifest(p, definition), /missing public export|runtime.*export/);
      const artifacts = packages.map(d => ({ manifest: { ...manifest(d), version: plannedVersion }, releasable: true }));
      artifacts[packages.indexOf(definition)].manifest.exports[key] = target;
      assert.throws(() => validateArtifactSet(artifacts, true), /missing public export|runtime.*export/);
    }
  }
});

test("required public exports refuse targets Node cannot import, such as source maps", () => {
  for (const target of ["./dist/index.js.map", "./dist/index.d.ts.map", "./dist/index.node", "./dist/index"]) {
    const p = manifest(); p.exports["."] = { import: target };
    assert.throws(() => validateManifest(p, core), /runtime.*export/);
  }
  const p = manifest(); p.exports["."] = { import: "./dist/index.mjs" };
  assert.doesNotThrow(() => validateManifest(p, core));
});

test("lock file resolutions with a query, fragment or escape cannot name a supplied tarball", () => {
  const allowed = [{ name: core.name, tarball: "/tmp/expected.tgz" }];
  for (const resolved of ["file:../other.tgz?/../expected.tgz", "file:../other.tgz#/../expected.tgz", "file:../other%2f../expected.tgz"]) {
    assert.throws(() => validateLock({ packages: { [`node_modules/${core.name}`]: { resolved } } }, allowed, "/tmp/consumer"), /ambiguous local file/);
  }
});

test("admitted required subpaths resolve and import in Node", async () => {
  const root = await mkdtemp(join(tmpdir(), "dacs-required-imports-"));
  try {
    for (const definition of packages) {
      const p = manifest(definition), files = members(p);
      validateManifest(p, definition); validateFiles(definition, p, files);
      const installed = join(root, "node_modules", p.name);
      for (const file of files) {
        await mkdir(dirname(join(installed, file)), { recursive: true });
        await writeFile(join(installed, file), file === "package.json" ? JSON.stringify(p) :
          file.endsWith(".d.ts") ? "export declare const ready: boolean;\n" : "export const ready = true;\n");
      }
      const specs = definition.requiredExports.map(key => p.name + (key === "." ? "" : key.slice(1)));
      execFileSync(process.execPath, ["--input-type=module", "-e", `for (const spec of ${JSON.stringify(specs)}) {
        import.meta.resolve(spec); if (!(await import(spec)).ready) throw Error(spec);
      }`], { cwd: root });
    }
    const def = packages[4], installed = join(root, "node_modules", def.name);
    for (const target of ["./dist/entry0.js", [null, { types: "./dist/entry0.d.ts" }, "./dist/entry0.js"],
      { browser: null, node: { types: "./dist/entry0.d.ts" }, default: "./dist/entry0.js" },
      { node: { import: "./dist/entry0.js" }, default: null },
      { "node-addons": "./dist/entry0.js", default: null }]) {
      const p = { ...manifest(def), exports: { ".": target } };
      validateManifest(p, def);
      await writeFile(join(installed, "package.json"), JSON.stringify(p));
      execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(p.name)});`], { cwd: root });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("non-strict artifact admission rejects unknown and duplicate identities and invalid release identity", () => {
  const artifacts = packages.map(definition => ({ manifest: manifest(definition) }));
  assert.doesNotThrow(() => validateArtifactSet(artifacts.slice(0, 1)));
  const unknown = { manifest: { ...manifest(), name: "unlisted-sixth" } };
  for (const damaged of [[unknown], [...artifacts, unknown], [artifacts[0], artifacts[0]], [...artifacts, artifacts[0]]]) {
    assert.throws(() => validateArtifactSet(damaged), /unknown|duplicate|identit/);
  }
  for (const damage of [{ license: "UNLICENSED" }, { repository: {} }, { publishConfig: { access: "restricted" } }]) {
    assert.throws(() => validateArtifactSet([{ manifest: { ...manifest(), ...damage } }]), /identity|publish policy/);
  }
});

test("generated runtime sections reject mismatched internal pins", () => fixture(async root => {
  for (const mode of ["offline", "live-demos"]) {
    for (const section of ["optionalDependencies", "peerDependencies", "dependencies"]) {
      for (const definition of packages) {
        const artifacts = await generatorConsumer(root,
          `if (mode === ${JSON.stringify(mode)}) (p[${JSON.stringify(section)}] ??= {})[${JSON.stringify(definition.name)}] = '^0.1.0-alpha.0';`);
        artifacts.push(...packages.filter(d => !artifacts.some(a => a.manifest.name === d.name)).map(d => ({ manifest: manifest(d) })));
        await assert.rejects(checkGenerator(root, artifacts, () => {}), /generated dependency mismatch/);
      }
      const pins = Object.fromEntries(packages.map(d => [d.name, "0.1.0-alpha.0"]));
      const artifacts = await generatorConsumer(root,
        `if (mode === ${JSON.stringify(mode)}) Object.assign(p[${JSON.stringify(section)}] ??= {}, ${JSON.stringify(pins)});`);
      artifacts.push(...packages.filter(d => !artifacts.some(a => a.manifest.name === d.name)).map(d => ({ manifest: manifest(d) })));
      await assert.doesNotReject(checkGenerator(root, artifacts, () => {}));
    }
  }
}));

test("generated native runtime declarations reject mismatched pins", () => fixture(async root => {
  for (const mode of ["live-demos", "offline"]) {
    for (const section of ["optionalDependencies", "peerDependencies", "dependencies"]) {
      for (const spec of ["11.8.1", "^12.6.2"]) {
        const artifacts = await generatorConsumer(root,
          `if (mode === ${JSON.stringify(mode)}) (p[${JSON.stringify(section)}] ??= {})['better-sqlite3'] = ${JSON.stringify(spec)};`);
        await assert.rejects(checkGenerator(root, artifacts, () => {}), /generated native dependency mismatch/);
      }
      const artifacts = await generatorConsumer(root,
        `if (mode === ${JSON.stringify(mode)}) (p[${JSON.stringify(section)}] ??= {})['better-sqlite3'] = '12.6.2';`);
      await assert.doesNotReject(checkGenerator(root, artifacts, () => {}));
    }
    // An override of the driver under a version-qualified key or as a "." leaf is held to the same pin.
    for (const section of ["overrides", "resolutions"]) for (const key of ["(p[S] ??= {})['better-sqlite3@^12'] = '11.8.1'", "(p[S] ??= {})['better-sqlite3'] = { '.': '11.8.1' }"]) {
      const artifacts = await generatorConsumer(root, `if (mode === ${JSON.stringify(mode)}) ${key.replace("[S]", `[${JSON.stringify(section)}]`)};`);
      await assert.rejects(checkGenerator(root, artifacts, () => {}), /generated native dependency mismatch/, `${mode} ${section} ${key}`);
    }
  }
}));

test("packed imports use the selected conditional target's JSON attribute", { timeout: 120_000 }, () => fixture(async root => {
  await sourceTree(root, plannedVersion, true, fixturePolicy(policy => { definitionOf(policy, client.name).requiredExports.push("./metadata", "./fallback"); }));
  const definition = packages[2], path = join(root, definition.directory, "package.json");
  const p = JSON.parse(await readFile(path, "utf8"));
  p.exports["."] = { node: "./src/entry0.mjs", default: "./package.json" };
  p.exports["./metadata"] = { node: "./package.json", default: "./src/entry0.mjs" };
  p.exports["./fallback"] = { browser: "./package.json", import: "./src/entry0.mjs" };
  await writeFile(path, JSON.stringify(p));
  const logs = [], result = await release("check", { root, log: line => logs.push(line), execute: nativeFixtureExecutor() });
  assert.equal(result.ready, true);
  for (const suffix of ["", "/metadata", "/fallback"]) {
    assert.ok(logs.includes(`imported ${definition.name}${suffix}`));
  }
}));

test("a star is a wildcard only in pattern export keys, never in entry fields or literal exports", () => {
  const def = packages[4];
  const base = manifest(def), files = members(base);
  for (const damage of [{ main: "./dist/*.js" }, { types: "./dist/*.d.ts" }, { bin: "./dist/*.js" }, { bin: { agent: "./dist/*.js" } }]) {
    assert.throws(() => validateFiles(def, { ...base, ...damage }, [...files, "dist/.js", "dist/.d.ts"]), /missing packed target/);
  }
  const literal = { ...base, exports: { ".": "./dist/runtime*.js" } };
  assert.throws(() => validateFiles(def, literal, ["package.json", "dist/runtime.js"]), /missing packed target/);
  assert.throws(() => validateFiles(def, { ...base, exports: { ".": "./dist/*.js" } }, ["package.json", "dist/.js"]), /missing packed target/);
  const present = ["package.json", "dist/runtime*.js"];
  assert.doesNotThrow(() => validateFiles(def, literal, present));
  assert.deepEqual(publicEntries(literal, present).map(e => e.subpath), ["."]);
  assert.doesNotThrow(() => validateFiles(def, { ...base, bin: "./dist/a*b.js" }, [...files, "dist/a*b.js"]));
});

test("module-sync export conditions are refused because Node 22 resolves them before default", () => {
  const def = packages[4];
  for (const exports of [
    { ".": { "module-sync": null, default: "./dist/index.js" } },
    { ".": { import: { "module-sync": "./dist/sync.js", default: "./dist/index.js" } } },
    { ".": ["./dist/index.js", { "module-sync": "./dist/sync.js" }] },
  ]) {
    const p = { ...manifest(def), exports };
    assert.throws(() => validateManifest(p, def), /module-sync/);
    assert.throws(() => validateFiles(def, p, ["package.json", "dist/index.js", "dist/sync.js"]), /module-sync/);
  }
});

// ---- The release policy each check is handed ----

// An executor that records every command and runs none.
function recordingExecute() {
  const calls = [];
  return { calls, execute: (...call) => { calls.push(call); return ""; } };
}

test("loadPolicy returns the validated policy of the root it is given, the repository's checked-in policy included, and refuses a missing, symlinked, oversize, unparsable or invalid policy file with its cause before any pack", () => fixture(async root => {
  assert.deepEqual(repositoryPolicy.packages.map(definition => definition.name), packages.map(definition => definition.name));
  assert.ok(definitionOf(repositoryPolicy, seller.name).packedContent.forbidden.includes("test/**/*"));
  assert.ok(!JSON.stringify(repositoryPolicy).includes("preparationBlockers"));
  await writePolicy(root, fixturePolicy());
  assert.deepEqual(await loadPolicy(root), fixturePolicy());
  const policyFile = join(root, "scripts/release-policy.json"), elsewhere = join(root, "elsewhere.json");
  await writeFile(elsewhere, JSON.stringify(fixturePolicy()));
  const cases = [
    ["missing", async () => {}, /release policy refused: source read refused: missing: scripts\/release-policy\.json/],
    ["symlinked", () => symlink(elsewhere, policyFile), /release policy refused: source read refused: symlinked: /],
    ["oversize", () => writeFile(policyFile, Buffer.alloc(MAX_ARCHIVE_BYTES + 1, 0x20)), /release policy refused: source read refused: too-large: /],
    ["a directory", () => mkdir(policyFile), /release policy refused: source read refused: not-regular: /],
    ["invalid UTF-8", () => writeFile(policyFile, Buffer.from([0x7b, 0xff, 0x7d])), /release policy refused: unparsable/],
    ["a trailing comma", () => writeFile(policyFile, '{"plannedVersion": "1.0.0",}'), /release policy refused: unparsable/],
    ["an invalid policy", () => writeFile(policyFile, JSON.stringify({ ...fixturePolicy(), plannedVersion: "next" })),
      /release policy refused: invalid: plannedVersion must be a semver version/],
  ];
  for (const [label, damage, pattern] of cases) {
    await rm(policyFile, { recursive: true, force: true });
    await damage();
    await assert.rejects(loadPolicy(root), error => pattern.test(error.message) && error.cause instanceof Error, label);
    const recorded = recordingExecute();
    await assert.rejects(prepare(root, join(root, "scratch"), () => {}, recorded.execute), pattern, label);
    assert.deepEqual(recorded.calls, [], label);
    assert.equal(existsSync(join(root, "scratch")), false, label);
  }
  await assert.rejects(loadPolicy(join(root, "absent")), /release policy refused: root missing/);
  await assert.rejects(loadPolicy(undefined), /release policy refused: root must be a path/);
}));

test("prepare refuses each single policy defect (unknown key, preparation field, duplicate package, bad path or glob, engine range, packed-content shape, widened import rejection list) with zero pack calls", () => fixture(async root => {
  await sourceTree(root);
  assert.doesNotThrow(() => validatePolicy(fixturePolicy()));
  const rows = [
    ["an unknown key", policy => { policy.extra = true; }, /unknown policy key: extra/],
    ["a preparation field", policy => { policy.packages[2].preparationBlockers = []; }, /preparation field is not allowed: preparationBlockers/],
    ["a duplicate package", policy => { policy.packages[4] = policy.packages[3]; }, /packages\[4\] must be create-dacs-agent in packages\/create-dacs-agent/],
    ["a parent path", policy => { policy.packages[0].allow.push("../outside.js"); }, /entry "\.\.\/outside\.js" is not a relative path/],
    ["a trailing **", policy => { policy.packages[3].packedContent.forbidden.push("test/**"); }, /entry "test\/\*\*" uses \*\* other than as a whole segment/],
    ["a ** inside a segment", policy => { policy.packages[3].packedContent.forbidden.push("te**st/x"); }, /entry "te\*\*st\/x" uses \*\* other than/],
    ["an engine range", policy => { policy.engines.node = "not a range"; }, /engines must hold exactly node, a semver range/],
    ["a packed-content shape", policy => { policy.packages[3].packedContent = { allowed: ["x"] }; }, /packedContent must hold required, forbidden or both/],
    ["a widened import rejection list", policy => { policy.packages[2].node20ImportRejections.push("./node-wallet"); },
      /node20ImportRejections must be \["\.\/wallet\/durable-journal"\]/],
    ["a non-array required export list", policy => { policy.packages[2].requiredExports = 7; },
      /@kynesyslabs\/dacs-client: requiredExports must be a non-empty array of at most 64 entries/],
    ["a malformed manifest pin", policy => { policy.packages[2].preparationManifestSha256 = "not-a-digest"; },
      /@kynesyslabs\/dacs-client: preparationManifestSha256 must be a lowercase 64-character hex digest/],
  ];
  for (const [label, edit, pattern] of rows) {
    await writePolicy(root, fixturePolicy(edit));
    const recorded = recordingExecute();
    await assert.rejects(prepare(root, join(root, "scratch"), () => {}, recorded.execute), error =>
      error.message.startsWith("release policy refused: invalid: ") && pattern.test(error.message), label);
    assert.deepEqual(recorded.calls, [], label);
    assert.equal(existsSync(join(root, "scratch")), false, label);
  }
}));

test("prepare reports a source manifest that does not match its policy pin", { timeout: 120_000 }, () => fixture(async root => {
  const policy = fixturePolicy(edit => { definitionOf(edit, client.name).preparationManifestSha256 = "0".repeat(64); });
  await sourceTree(root, "0.1.0-alpha.0", false, policy);
  const recorded = recordingExecute();
  const result = await prepare(root, join(root, "scratch"), () => {}, recorded.execute);
  assert.ok(result.errors.includes(`${client.name}: manifest hash differs from its release policy pin`));
}));

const checkedInManifest = (definition) => JSON.parse(readFileSync(join(repositoryRoot, definition.directory === "." ? "package.json" : `${definition.directory}/package.json`), "utf8"));

test("each pinned preparation manifest hash matches its package's current manifest", () => {
  const pinned = repositoryPolicy.packages.filter(definition => definition.preparationManifestSha256 !== undefined);
  assert.ok(pinned.some(definition => definition.name === client.name), "the client manifest is pinned");
  for (const definition of pinned) {
    assert.equal(releaseChecks.manifestSha256(checkedInManifest(definition)), definition.preparationManifestSha256, `${definition.name}: update preparationManifestSha256`);
  }
});

test("each private package's recorded preparation manifest hash is the hash of its checked-in manifest", () => {
  const checkedIn = checkedInManifest(client);
  assert.equal(releaseChecks.manifestSha256(checkedIn), client.preparationManifestSha256);
  // A manifest edited after the pin was recorded no longer hashes to it, whichever entry changed.
  assert.notEqual(releaseChecks.manifestSha256({ ...checkedIn, files: checkedIn.files.slice(1) }), client.preparationManifestSha256);
  assert.notEqual(releaseChecks.manifestSha256({ ...checkedIn, files: [...checkedIn.files, "src/dacs/extra.mjs"] }), client.preparationManifestSha256);
});

test("validatePolicy names a non-array required export list and a missing or unexpected import rejection list", () => {
  const numeric = fixturePolicy(policy => { policy.packages[2].requiredExports = 7; });
  assert.throws(() => validatePolicy(numeric), /@kynesyslabs\/dacs-client: requiredExports must be a non-empty array of at most 64 entries/);
  const absent = fixturePolicy(policy => { policy.packages[0].node20ImportRejections = undefined; });
  assert.doesNotThrow(() => validatePolicy(absent));
  const dropped = fixturePolicy(policy => { policy.packages[2].node20ImportRejections = undefined; });
  assert.throws(() => validatePolicy(dropped), /@kynesyslabs\/dacs-client: node20ImportRejections must be \["\.\/wallet\/durable-journal"\]/);
});

test("prepare, the strict set check, the installed check, the import child and release check each use the policy of the root they are given, not the checkout's", { timeout: 240_000 }, () => fixture(async root => {
  const childCode = join(root, "child-code.txt");
  // The root keeps the checked-in package names and planned version, which the five-package install recipe reads, and
  // changes only lists the policy threads through the checks.
  const policyA = fixturePolicy(policy => {
    definitionOf(policy, client.name).requiredExports.push("./extra");
    delete definitionOf(policy, client.name).node20ImportRejections;
  });
  const rootA = join(root, "a");
  await sourceTree(rootA, plannedVersion, true, policyA);
  // The client's journal entry records the code of the import child that loads it.
  const build = join(rootA, client.directory, "build.mjs");
  const journal = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(childCode)}, process.execArgv.at(-1));\n`;
  await writeFile(build, (await readFile(build, "utf8")) + `fs.writeFileSync('src/entry1.mjs', ${JSON.stringify(journal)});`);
  const result = await release("check", { root: rootA, log: () => {}, execute: nativeFixtureExecutor() });
  assert.equal(result.ready, true);
  assert.deepEqual(result.policy, policyA);
  assert.match(await readFile(childCode, "utf8"), /const rejections = \[\];/);
  assert.doesNotThrow(() => releaseChecks.validateArtifactSet(result.artifacts, true, policyA));
  assert.throws(() => validateArtifactSet(result.artifacts, true), /unlisted \[\.\/extra\]/);
  const policyB = structuredClone(policyA);
  definitionOf(policyB, client.name).requiredExports.push("./missing");
  await writePolicy(rootA, policyB);
  const refused = await prepare(rootA, join(rootA, "scratch-b"), () => {});
  assert.ok(refused.errors.includes(`${client.name}: missing public export ./missing`), refused.errors.join("\n"));
  assert.ok(!refused.artifacts.some(artifact => artifact.manifest.name === client.name));
}));

test("validateArtifactSet, checkInstalled, consumeImports and validateManifest each refuse a missing or invalid policy before checking anything, and consume with neither a policy nor a source root refuses before any install", () => fixture(async root => {
  const invalid = { ...repositoryPolicy, preparationBlockers: [] };
  for (const policy of [undefined, invalid]) {
    assert.throws(() => releaseChecks.validateManifest({}, core, policy), /release policy refused/);
    assert.throws(() => releaseChecks.validateArtifactSet([{ manifest: { name: "unknown" } }], true, policy), /release policy refused/);
    await assert.rejects(releaseChecks.checkInstalled("/nonexistent-consumer", [{ manifest: manifest() }], policy), /release policy refused/);
    await assert.rejects(releaseChecks.consumeImports("/nonexistent-consumer", [{ manifest: manifest(), files: [] }], () => {}, undefined, policy),
      /release policy refused/);
  }
  const execute = nativeFixtureExecutor();
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { execute }), /consume requires an existing absolute sourceRoot/);
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { policy: invalid, sourceRoot: repositoryRoot, execute }), /release policy refused/);
  // A supplied policy is validated even when it is null: only an absent policy lets the source root's own policy load.
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { policy: null, sourceRoot: repositoryRoot, execute }),
    /release policy refused: invalid: policy must be an object/);
  await assert.rejects(consume([], root, () => {}, { policy: invalid, sourceRoot: repositoryRoot, execute }), /no release artifacts to install/);
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { policy: invalid, execute }), /consume requires an existing absolute sourceRoot/);
  await assert.rejects(consume([], root, () => {}, { policy: invalid, execute }), /no release artifacts to install/);
  await assert.rejects(consume([], root, () => {}, { sourceRoot: repositoryRoot, execute }), /no release artifacts to install/);
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { sourceRoot: join(root, "nonexistent-root"), execute }), { code: "ENOENT" });
  await assert.rejects(consume([{ manifest: manifest() }], root, () => {}, { policy: invalid, sourceRoot: join(root, "nonexistent-root"), execute }), { code: "ENOENT" });
  assert.equal(execute.calls.length, 0);
  assert.deepEqual(await readdir(root), []);
}));

test("consume refuses an empty artifact list before it requires a source root, and a required source root before a supplied invalid policy", async () => {
  const scratch = "/nonexistent-scratch", execute = nativeFixtureExecutor();
  const invalid = { ...repositoryPolicy, preparationBlockers: [] };
  await assert.rejects(consume([], scratch, () => {}, { execute }), /no release artifacts to install/);
  await assert.rejects(consume([{ manifest: manifest() }], scratch, () => {}, { execute }), /consume requires an existing absolute sourceRoot/);
  await assert.rejects(consume([], scratch, () => {}, { policy: invalid, execute }), /no release artifacts to install/);
  await assert.rejects(consume([{ manifest: manifest() }], scratch, () => {}, { policy: invalid, execute }), /consume requires an existing absolute sourceRoot/);
  await assert.rejects(consume([], scratch, () => {}, { policy: invalid, sourceRoot: scratch, execute }), /no release artifacts to install/);
  assert.equal(execute.calls.length, 0);
});

const VALID_PUBLISH = { access: "public", provenance: true };
const PUBLISH_DAMAGES = [
  ["no publishConfig object", undefined], ["no provenance field", { access: "public" }], ["an array", []],
  ["restricted access", { access: "restricted", provenance: true }], ["provenance off", { access: "public", provenance: false }],
  ["a registry key", { ...VALID_PUBLISH, registry: "https://registry.example.invalid/" }], ["a tag key", { ...VALID_PUBLISH, tag: "next" }],
  ["another key", { ...VALID_PUBLISH, directory: "dist" }],
];
// Build code that sets the package's publishConfig before it is packed, or removes it for undefined.
const buildSetsPublishConfig = value => `const p=JSON.parse(fs.readFileSync('package.json'));` +
  `${value === undefined ? "delete p.publishConfig" : `p.publishConfig=${JSON.stringify(value)}`};fs.writeFileSync('package.json',JSON.stringify(p));`;

test("source and packed manifests independently refuse a missing publishConfig object or field, an array, inherited fields, wrong access or provenance values, and registry, tag or any other extra key", { timeout: 300_000 }, () => fixture(async root => {
  const built = packages.filter(definition => definition !== seller);
  const control = join(root, "control");
  await sourceTree(control);
  assert.deepEqual((await prepare(control, join(control, "scratch"), () => {})).errors, []);
  for (const side of ["source", "packed"]) for (let start = 0; start < PUBLISH_DAMAGES.length; start += built.length) {
    const caseRoot = join(root, `${side}-${start}`);
    await sourceTree(caseRoot);
    const cases = PUBLISH_DAMAGES.slice(start, start + built.length).map((damage, index) => [built[index], ...damage]);
    for (const [definition, , value] of cases) {
      const build = join(caseRoot, definition.directory, "build.mjs");
      await writeFile(build, (await readFile(build, "utf8")) + buildSetsPublishConfig(side === "source" ? VALID_PUBLISH : value));
      if (side === "source") await changeManifest(caseRoot, definition, { publishConfig: value });
    }
    const result = await prepare(caseRoot, join(caseRoot, "scratch"), () => {});
    for (const [definition, label] of cases) {
      assert.ok(result.errors.includes(`${definition.name}: release identity or publish policy is invalid`), `${side}, ${label}: ${result.errors.join("\n")}`);
      assert.ok(!result.artifacts.some(artifact => artifact.manifest.name === definition.name), `${side}, ${label}`);
    }
  }
  const inherited = Object.assign(Object.create({ access: "public" }), { provenance: true });
  assert.throws(() => validateManifest({ ...manifest(), publishConfig: inherited }, core), /release identity or publish policy is invalid/);
}));

test("the final policy has no preparation blockers, and strict admission fails on any blocker", { timeout: 300_000 }, () => fixture(async root => {
  assert.doesNotMatch(readFileSync(new URL("../../scripts/release-policy.json", import.meta.url), "utf8"), /"preparationBlockers/);
  await sourceTree(root);
  const control = countingExecute();
  const valid = await prepare(root, join(root, "control"), () => {}, control.execute);
  assert.deepEqual([valid.errors, valid.notReady, valid.artifacts.length], [[], [], 5]);
  for (const definition of packages) assert.equal(control.packs(root, definition), 1, definition.name);
  await changeManifest(root, packages[1], { devDependencies: { [core.name]: "file:../.." } });
  await changeManifest(root, client, { private: true });
  await rm(join(root, seller.directory, "package.json"));
  const blockers = [`${packages[1].name}: non-registry dependency in devDependencies: file:../.. (@kynesyslabs/dacs)`,
    `${client.name}: private package is not releasable`, `${seller.name}: missing package manifest`];
  const counted = countingExecute();
  const blocked = await prepare(root, join(root, "blocked"), () => {}, counted.execute);
  for (const blocker of blockers) assert.ok(blocked.errors.includes(blocker) && blocked.notReady.includes(blocker), blocker);
  assert.deepEqual([packages[1], client, seller].map(definition => counted.packs(root, definition)), [1, 1, 0]);
  assert.deepEqual(blocked.artifacts.map(artifact => artifact.manifest.name), [core.name, packages[4].name]);
  const outputDirectory = join(root, "results");
  for (const mode of ["check", "dry-run"]) {
    await assert.rejects(release(mode, { root, outputDirectory, log: () => {} }), error =>
      error.message.startsWith("Release checks blocked") && blockers.every(blocker => error.message.includes(blocker)), mode);
  }
  const [run] = await readdir(outputDirectory);
  const result = JSON.parse(await readFile(join(outputDirectory, run, "result.json"), "utf8"));
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), [core.name, packages[4].name]);
}));

test("for client and kit, an extra literal export, a pattern export or a missing listed export fails strict admission on the source manifest and on the packed manifest each on its own", { timeout: 300_000 }, () => fixture(async root => {
  const buildSetsExports = exports => `const p=JSON.parse(fs.readFileSync('package.json'));p.exports=${JSON.stringify(exports)};fs.writeFileSync('package.json',JSON.stringify(p));`;
  const damageExport = (exports, defect) => defect === "literal" ? { ...exports, "./extra": exports["."] }
    : defect === "pattern" ? { ...exports, "./src/*": "./src/*" }
    : Object.fromEntries(Object.entries(exports).slice(0, -1));
  const refusal = (name, exports, defect) => defect === "missing"
    ? `${name}: export keys differ from the policy: missing [${Object.keys(exports).at(-1)}], unlisted []`
    : `${name}: export keys differ from the policy: missing [], unlisted [${defect === "literal" ? "./extra" : "./src/*"}]`;
  const control = join(root, "control");
  await sourceTree(control);
  await changeManifest(control, seller, { scripts: { build: "node build.mjs" } });
  assert.deepEqual((await prepare(control, join(control, "scratch"), () => {})).errors, []);
  for (const side of ["source", "packed"]) for (const definition of [client, seller]) for (const defect of ["literal", "pattern", "missing"]) {
    const caseRoot = join(root, `${side}-${definition.name.replace(/[@/]/g, "-")}-${defect}`);
    await sourceTree(caseRoot);
    await changeManifest(caseRoot, seller, { scripts: { build: "node build.mjs" } });
    const { exports } = JSON.parse(await readFile(join(caseRoot, definition.directory, "package.json"), "utf8"));
    const build = join(caseRoot, definition.directory, "build.mjs");
    // Damage exactly one manifest: the source file itself, or the manifest the build writes before pack.
    if (side === "source") {
      await changeManifest(caseRoot, definition, { exports: damageExport(exports, defect) });
      await writeFile(build, (await readFile(build, "utf8")) + buildSetsExports(exports));
    } else await writeFile(build, (await readFile(build, "utf8")) + buildSetsExports(damageExport(exports, defect)));
    const result = await prepare(caseRoot, join(caseRoot, "scratch"), () => {});
    const message = refusal(definition.name, exports, defect);
    assert.ok(result.errors.includes(message), `${side} / ${definition.name} / ${defect}: ${message}\n${result.errors.join("\n")}`);
  }
}));

test("types-only, empty and null-only packed export trees are each refused by admission and by Node's own resolution", { timeout: 300_000 }, () => fixture(async root => {
  const subpath = "./rpc-endpoint", refusal = /(runtime target required for|missing) public export \.\/rpc-endpoint/;
  const trees = [["types-only", { types: "./src/rpc.d.ts" }], ["empty", {}], ["null-only", { import: null, default: null }]];
  const valid = { ...manifest(client), version: plannedVersion };
  const setWith = clientManifest => packages.map(definition =>
    ({ manifest: definition === client ? clientManifest : { ...manifest(definition), version: plannedVersion }, releasable: true }));
  assert.doesNotThrow(() => validateArtifactSet(setWith(valid), true));
  for (const [label, tree] of trees) {
    const damaged = { ...valid, exports: { ...valid.exports, [subpath]: tree } };
    assert.throws(() => validateManifest(damaged, client), refusal, label);
    assert.throws(() => validateArtifactSet(setWith(damaged), true), refusal, label);
    const consumer = join(root, label), installed = join(consumer, "node_modules", client.name);
    await mkdir(join(installed, "src"), { recursive: true });
    await writeFile(join(installed, "package.json"), JSON.stringify(damaged));
    await writeFile(join(installed, "src/rpc.d.ts"), "export {};");
    const resolved = execFileSync(process.execPath, ["--input-type=module", "-e",
      `try { import.meta.resolve(${JSON.stringify(client.name + subpath.slice(1))}); console.log("resolved"); } catch (error) { console.log(error.code); }`],
    { cwd: consumer, encoding: "utf8" });
    assert.equal(resolved.trim(), "ERR_PACKAGE_PATH_NOT_EXPORTED", label);
  }
  // The same three trees in a packed archive: prepare must refuse each damaged packed manifest, and admit the valid control.
  const archivePolicy = fixturePolicy(edit => { definitionOf(edit, client.name).allow.push("src/**/*.d.ts"); });
  const setPackedTree = tree => `const q=JSON.parse(fs.readFileSync('package.json'));` +
    `q.exports[${JSON.stringify(subpath)}]=${JSON.stringify(tree)};fs.writeFileSync('package.json',JSON.stringify(q));` +
    (tree.types ? "fs.writeFileSync('src/rpc.d.ts','export {};');" : "");
  const control = join(root, "archive-control");
  await sourceTree(control, "0.1.0-alpha.0", false, archivePolicy);
  assert.deepEqual((await prepare(control, join(control, "scratch"), () => {})).errors, []);
  for (const [label, tree] of trees) {
    const caseRoot = join(root, `archive-${label}`);
    await sourceTree(caseRoot, "0.1.0-alpha.0", false, archivePolicy);
    const build = join(caseRoot, client.directory, "build.mjs");
    await writeFile(build, (await readFile(build, "utf8")) + setPackedTree(tree));
    const result = await prepare(caseRoot, join(caseRoot, "scratch"), () => {});
    assert.ok(result.errors.some(error => error.startsWith(`${client.name}: `) && refusal.test(error)), `${label}: ${result.errors.join("\n")}`);
    assert.ok(!result.artifacts.some(artifact => artifact.manifest.name === client.name), label);
  }
}));

// Runs prepare's commands, and after extracting an archive replaces one packed member, so it no longer matches its source.
function exchangeExtractedBytes(member, bytes) {
  return (command, args, cwd, extraEnv = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/token|auth|password/i.test(key)));
    Object.assign(env, { NO_COLOR: "1", NODE_PATH: "", npm_config_userconfig: "/dev/null", ...extraEnv });
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
    if (command === "tar" && args[0] === "-xzf") {
      const target = join(args[args.indexOf("-C") + 1], "package", member);
      if (existsSync(target)) writeFileSync(target, bytes);
    }
    return result.stdout;
  };
}

test("required packed files must exist and equal their source bytes, and forbidden packed paths, nested ones under a forbidden directory included, must be absent", { timeout: 300_000 }, () => fixture(async root => {
  const source = join(root, "source"), packed = join(root, "packed");
  for (const base of [source, packed]) {
    await mkdir(join(base, "docs"), { recursive: true });
    await writeFile(join(base, "docs/profile.md"), "profile\n");
  }
  const definition = { packedContent: { required: ["docs/profile.md"], forbidden: ["test/**/*"] } };
  const check = files => validatePackedContent(definition, files, path => readBoundedFile(packed, path), path => readBoundedFile(source, path));
  await check(["docs/profile.md", "testing/x.mjs", "src/test.mjs"]);
  await assert.rejects(check(["src/index.mjs"]), /missing required packed file: docs\/profile\.md/);
  for (const member of ["test/a.mjs", "test/deep/nested/b.mjs"]) {
    await assert.rejects(check(["docs/profile.md", member]), error => error.message === `forbidden packed file: ${member}`, member);
  }
  await writeFile(join(packed, "docs/profile.md"), "Profile\n");
  await assert.rejects(check(["docs/profile.md"]), error => error.message === "packed file differs from source: docs/profile.md");
  // The same rules on a real archive through prepare: a valid control, then a changed, a missing and a forbidden packed member.
  const archivePolicy = required => fixturePolicy(edit => { edit.packages[0].packedContent = { required, forbidden: ["dist/forbidden.js"] }; });
  const prepareArchive = async (label, required, execute) => {
    const caseRoot = join(root, `prepare-${label}`);
    await sourceTree(caseRoot, "0.1.0-alpha.0", false, archivePolicy(required));
    return prepare(caseRoot, join(caseRoot, "scratch"), () => {}, execute);
  };
  assert.deepEqual((await prepareArchive("control", ["dist/entry0.js"])).errors, []);
  assert.deepEqual((await prepareArchive("changed", ["dist/entry0.js"],
    exchangeExtractedBytes("dist/entry0.js", "export const ready = false;"))).errors,
  [`${core.name}: packed file differs from source: dist/entry0.js`]);
  assert.deepEqual((await prepareArchive("missing", ["dist/entry0.js", "dist/absent.js"])).errors,
    [`${core.name}: missing required packed file: dist/absent.js`]);
  const forbiddenRoot = join(root, "prepare-forbidden");
  await sourceTree(forbiddenRoot, "0.1.0-alpha.0", false, archivePolicy(["dist/entry0.js"]));
  const forbiddenBuild = join(forbiddenRoot, core.directory, "build.mjs");
  await writeFile(forbiddenBuild, (await readFile(forbiddenBuild, "utf8")) + "fs.writeFileSync('dist/forbidden.js','export const forbidden = true;');");
  assert.deepEqual((await prepare(forbiddenRoot, join(forbiddenRoot, "scratch"), () => {})).errors,
    [`${core.name}: forbidden packed file: dist/forbidden.js`]);
}));

test("the bounded source reader returns the exact bytes of a regular file and refuses an absolute, parent, symlinked, missing, unreadable, non-regular or out-of-artifact path and a file one byte over the limit, each by name", { timeout: 120_000 }, () => fixture(async root => {
  const base = join(root, "package"), locked = join(base, "docs/locked");
  await mkdir(locked, { recursive: true });
  const bytes = Buffer.from([0, 1, 2, 255]);
  await writeFile(join(base, "docs/file.bin"), bytes);
  await writeFile(join(base, "limit.bin"), Buffer.alloc(MAX_ARCHIVE_BYTES, 1));
  await writeFile(join(base, "over.bin"), Buffer.alloc(MAX_ARCHIVE_BYTES + 1, 1));
  await symlink(join(base, "docs/file.bin"), join(base, "link.bin"));
  await symlink(join(base, "docs"), join(base, "linked-dir"));
  await writeFile(join(locked, "file.txt"), "locked");
  const read = createBoundedSourceReader(root, { directory: "package" });
  assert.ok((await read("docs/file.bin")).equals(bytes));
  assert.equal((await read("limit.bin")).length, MAX_ARCHIVE_BYTES);
  const refusals = [
    ["/etc/hostname", "absolute"], ["\\docs\\file.bin", "absolute"], ["C:/docs/file.bin", "absolute"], ["docs/../docs/file.bin", "parent"],
    ["", "out-of-artifact"], [".", "out-of-artifact"], ["docs\\file.bin", "out-of-artifact"], ["docs/file\0.bin", "out-of-artifact"],
    ["link.bin", "symlinked"], ["linked-dir/file.bin", "symlinked"], ["docs/absent.bin", "missing"], ["docs/file.bin/inner", "missing"],
    ["docs/locked/file.txt", "unreadable"], ["docs", "not-regular"], ["over.bin", "too-large"],
  ];
  await chmod(locked, 0o000);
  try {
    for (const [path, cause] of refusals) {
      await assert.rejects(read(path), error => error.message === `source read refused: ${cause}: ${path}`, `${cause}: ${JSON.stringify(path)}`);
    }
  } finally { await chmod(locked, 0o700); }
  assert.throws(() => createBoundedSourceReader(root, {}), TypeError);
}));

test("prepare refuses a required source file that is a symlink, which npm leaves out of the archive, as a missing packed file, and one over the limit with the reader's named cause, and accepts neither package", { timeout: 240_000 }, () => fixture(async root => {
  const required = "docs/required.txt";
  const policy = fixturePolicy(edited => {
    edited.packages[0].packedContent = { required: [required] };
    edited.packages[0].allow.push(required);
  });
  const prepareWith = async (label, write) => {
    const caseRoot = join(root, label);
    await sourceTree(caseRoot, undefined, false, policy);
    await changeManifest(caseRoot, core, { files: ["dist", "docs"] });
    await mkdir(join(caseRoot, "docs"));
    await write(join(caseRoot, required));
    return prepare(caseRoot, join(caseRoot, "scratch"), () => {});
  };
  assert.deepEqual((await prepareWith("control", path => writeFile(path, "required\n"))).errors, []);
  await writeFile(join(root, "target.txt"), "required\n");
  const linked = await prepareWith("linked", path => symlink(join(root, "target.txt"), path));
  assert.deepEqual(linked.errors, [`${core.name}: missing required packed file: ${required}`]);
  assert.ok(!linked.artifacts.some(artifact => artifact.manifest.name === core.name));
  const large = await prepareWith("large", path => writeFile(path, Buffer.alloc(MAX_ARCHIVE_BYTES + 1, 1)));
  assert.deepEqual(large.errors, [`${core.name}: cannot read ${required}: source read refused: too-large: ${required}`]);
  assert.ok(!large.artifacts.some(artifact => artifact.manifest.name === core.name));
}));

test("the import child receives the rejection list of the policy it is given, and a call without a policy starts no child", { timeout: 120_000 }, () => fixture(async root => {
  const { consumer, artifacts, marker } = await writeImportCheckFixture(root, { sqliteMode: "thrown" });
  const installed = join(consumer, "node_modules", IMPORT_CHECK_PACKAGE), childCode = join(installed, "child-code.txt");
  await writeFile(join(installed, "wallet/durable-journal.mjs"),
    "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../child-code.txt', import.meta.url), process.execArgv.at(-1));\n");
  const journalOnly = (_, entry) => entry.subpath === "./wallet/durable-journal";
  const received = async policy => {
    await releaseChecks.consumeImports(consumer, artifacts, () => {}, journalOnly, policy);
    return JSON.parse(/const rejections = (.*);/.exec(await readFile(childCode, "utf8"))[1]);
  };
  assert.deepEqual(await received(repositoryPolicy), ["./wallet/durable-journal"]);
  assert.deepEqual(await received(fixturePolicy(policy => { delete definitionOf(policy, client.name).node20ImportRejections; })), []);
  await rm(childCode);
  await assert.rejects(releaseChecks.consumeImports(consumer, artifacts, () => {}, undefined, undefined), /release policy refused/);
  assert.equal(existsSync(childCode), false);
  assert.equal(existsSync(marker), false);
}));

test("a release check whose policy is refused writes a blocked result and runs no pack", () => fixture(async root => {
  await sourceTree(root);
  await writePolicy(root, { ...fixturePolicy(), preparationBlockers: [] });
  const outputDirectory = join(root, "results");
  await assert.rejects(release("check", { root, outputDirectory, log: () => {} }), /release policy refused: invalid: preparation field is not allowed: preparationBlockers/);
  const [run] = await readdir(outputDirectory);
  const result = JSON.parse(await readFile(join(outputDirectory, run, "result.json"), "utf8"));
  assert.equal(result.status, "blocked");
  assert.match(result.errors[0], /release policy refused/);
  assert.equal(existsSync(join(root, "dist/entry0.js")), false, "no build ran");
}));

test("a malformed checked-in policy file stops the import of the release checks before any pack", () => fixture(async root => {
  await mkdir(join(root, "scripts"));
  for (const script of ["release-checks.mjs", "release-identity.mjs", "release-policy-rules.mjs", "publish-exact-local-registry.mjs",
    "release-consumer-commands.mjs", "release-command.mjs", "bounded-command.mjs"]) {
    await cp(join(repositoryRoot, "scripts", script), join(root, "scripts", script));
  }
  await symlink(join(repositoryRoot, "node_modules"), join(root, "node_modules"));
  await writeFile(join(root, "scripts/release-policy.json"), '{"plannedVersion": ');
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const { prepare } = await import('./scripts/release-checks.mjs'); await prepare(process.cwd(), 'scratch'); console.log('prepared');"],
  { cwd: root, encoding: "utf8" });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /SyntaxError/);
  assert.equal(child.stdout, "");
  assert.equal(existsSync(join(root, "scratch")), false);
}));

test("the release checks import from a checkout before its build, so the pre-build release-set verifier can load them", () => fixture(async root => {
  await mkdir(join(root, "scripts"));
  for (const script of ["release-checks.mjs", "release-identity.mjs", "release-policy-rules.mjs", "publish-exact-local-registry.mjs",
    "release-consumer-commands.mjs", "release-command.mjs", "bounded-command.mjs", "release-policy.json"]) {
    await cp(join(repositoryRoot, "scripts", script), join(root, "scripts", script));
  }
  await symlink(join(repositoryRoot, "node_modules"), join(root, "node_modules"));
  // The workspace link in node_modules points at a checkout whose dist/ exists only after a build; this fixture holds the
  // package manifest beside no build output, as a clean checkout does.
  const unbuilt = join(root, "scripts", "node_modules", "@kynesyslabs", "dacs");
  await mkdir(unbuilt, { recursive: true });
  await cp(join(repositoryRoot, "package.json"), join(unbuilt, "package.json"));
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    "await import('./scripts/release-checks.mjs'); console.log('loaded');"], { cwd: root, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "loaded");
}));

const npmCalls = (execute, verb) => execute.calls.filter(call => call.command === "npm" && call.args[0] === verb);
const tarballsOf = args => args.filter(arg => arg.endsWith(".tgz"));

// Writes a five-package tree at the planned version under `<root>/tree` and prepares it with no blocker.
async function preparedRelease(root, { policy = fixturePolicy(), externalPeer = false, edit = async () => {} } = {}) {
  const tree = join(root, "tree");
  await sourceTree(tree, plannedVersion, true, policy, { externalPeer });
  await edit(tree);
  const result = await prepare(tree, join(root, "prepare"), () => {});
  assert.deepEqual([...result.errors, ...result.notReady], []);
  return { ...result, tree };
}

// Consumes `artifacts` in a new scratch directory under `root`; resolves { scratch, execute, logs, outcome } where
// `outcome` is undefined on success or the rejection.
async function consumeRun(root, artifacts, options) {
  const scratch = await realpath(await mkdtemp(join(root, "consume-")));
  const execute = options.execute ?? nativeFixtureExecutor(), logs = [];
  const outcome = await consume(artifacts, scratch, line => logs.push(line), { ...options, execute }).then(() => undefined, error => error);
  return { scratch, execute, logs, outcome };
}

const entrySpecs = (artifacts, policy, phaseNames) => artifacts.filter(a => phaseNames.includes(a.manifest.name)).flatMap(artifact =>
  publicEntries(artifact.manifest, artifact.files).map(entry => ({ artifact, entry,
    spec: artifact.manifest.name + (entry.subpath === "." ? "" : entry.subpath.slice(1)) })));

test("the five archives install in two empty directories outside the checkout: without the seller the driver is absent; with all five, only the seller's exact driver is installed", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root), outputDirectory = join(root, "receipts");
  const fixtureExecute = nativeFixtureExecutor(), before = [];
  const execute = Object.assign((command, args, cwd, env) => {
    if (command === "npm" && args[0] === "install") before.push(readdirSync(cwd));
    return fixtureExecute(command, args, cwd, env);
  }, { calls: fixtureExecute.calls });
  const { scratch, outcome } = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy, outputDirectory, execute });
  assert.equal(outcome, undefined);
  const installs = npmCalls(execute, "install");
  assert.deepEqual(installs.map(call => call.cwd), [join(scratch, PLAIN), join(scratch, NATIVE)]);
  assert.deepEqual(before, [["package.json"], ["package.json"]], "each consumer is new, holding only its own manifest");
  for (const { cwd } of installs) assert.ok(relative(repositoryRoot, cwd).startsWith(".."), "consumers are outside the checkout");
  const [plain, native] = installs.map(call => call.args);
  assert.deepEqual(plain.slice(0, 7), ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional", "--cache", join(scratch, "npm-cache-without-native")]);
  assert.equal(native[native.indexOf("--cache") + 1], join(scratch, "npm-cache-with-native"));
  assert.equal(tarballsOf(plain).length, 3);
  assert.equal(tarballsOf(native).length, 5);
  const plainLock = JSON.parse(await readFile(join(outputDirectory, "without-native/package-lock.json")));
  const nativeLock = JSON.parse(await readFile(join(outputDirectory, "with-native/package-lock.json")));
  const drivers = lock => Object.keys(lock.packages).filter(location => location.endsWith("node_modules/better-sqlite3"));
  assert.deepEqual(drivers(plainLock), []);
  assert.deepEqual(drivers(nativeLock), ["node_modules/better-sqlite3"]);
  assert.equal(nativeLock.packages["node_modules/better-sqlite3"].version, NATIVE_DRIVER_VERSION);
  assert.equal(existsSync(join(scratch, PLAIN, "node_modules/better-sqlite3")), false);
  const receiptNames = async phase => JSON.parse(await readFile(join(outputDirectory, phase, "receipt.json"))).artifacts.map(a => a.name);
  assert.deepEqual(await receiptNames("without-native"), PLAIN_NAMES);
  assert.deepEqual(await receiptNames("with-native"), packages.map(p => p.name));
}));

test("with the seller's real mandatory better-sqlite3 dependency, strict consume passes after the split and fails against the single consumer", { timeout: 120_000 }, () => fixture(async root => {
  const realSeller = JSON.parse(readFileSync(join(repositoryRoot, seller.directory, "package.json"), "utf8"));
  const realNode = JSON.parse(readFileSync(join(repositoryRoot, packages[1].directory, "package.json"), "utf8"));
  assert.equal(realSeller.dependencies["better-sqlite3"], NATIVE_DRIVER_VERSION);
  assert.equal(realSeller.optionalDependencies?.["better-sqlite3"], undefined);
  assert.equal(realNode.optionalDependencies["better-sqlite3"], NATIVE_DRIVER_VERSION);
  const result = await preparedRelease(root);
  const sellerArtifact = result.artifacts.find(a => a.manifest.name === seller.name);
  assert.equal(sellerArtifact.manifest.dependencies["better-sqlite3"], realSeller.dependencies["better-sqlite3"]);
  // One consumer holding all five archives gets the seller's driver even under --omit=optional.
  const single = join(root, "single"); await mkdir(single);
  await writeFile(join(single, "package.json"), "{}");
  materializeInstall(single, result.artifacts.map(a => a.tarball));
  assert.equal(existsSync(join(single, "node_modules/better-sqlite3")), true);
  const { outcome, logs } = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy });
  assert.equal(outcome, undefined);
  assert.ok(logs.includes(`native sqlite ready: better-sqlite3@${NATIVE_DRIVER_VERSION}`));
}));

test("the without-native consumer holds core, dacs-node and the client, proves the driver absent and imports every applicable non-SQLite entry; table-driven eager-driver fixtures cover the full policy-derived package x entry set, including core's root and every core subpath, and each fails the consumer", { timeout: 240_000 }, () => fixture(async root => {
  const result = await preparedRelease(root);
  const specs = entrySpecs(result.artifacts, result.policy, PLAIN_NAMES);
  const sqlite = specs.find(({ artifact, entry }) => artifact.manifest.name === packages[1].name && entry.subpath === "./sqlite");
  assert.ok(sqlite, "dacs-node exports ./sqlite");
  assert.ok(specs.some(({ spec }) => spec === core.name), "core's root is in the set");
  const control = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy });
  assert.equal(control.outcome, undefined);
  const beforeNative = control.logs.slice(0, control.logs.findIndex(line => line.startsWith("native sqlite ready")));
  for (const { spec } of specs) {
    if (spec === sqlite.spec) assert.ok(!beforeNative.includes(`imported ${spec}`), "the sqlite entry waits for the driver");
    else assert.ok(beforeNative.includes(`imported ${spec}`), `${spec} imports without the driver`);
  }
  assert.ok(!beforeNative.some(line => line.includes(seller.name) || line.includes("create-dacs-agent")));
  // Every runtime file of the three packages imports the driver eagerly in the without-native consumer.
  const eager = (cwd) => {
    if (!cwd.endsWith(PLAIN)) return;
    for (const name of PLAIN_NAMES) {
      const dir = join(cwd, "node_modules", name);
      for (const file of readdirSync(dir, { recursive: true })) if (/\.m?js$/.test(file)) writeFileSync(join(dir, file), "import 'better-sqlite3';\n");
    }
  };
  const failed = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy, execute: nativeFixtureExecutor({ onInstall: eager }) });
  assert.ok(failed.outcome instanceof Error);
  for (const { spec, entry } of specs) {
    if (entry.json || spec === sqlite.spec) assert.ok(!failed.outcome.message.includes(`${spec}: `), spec);
    else assert.ok(failed.outcome.message.includes(`${spec}: `) && failed.outcome.message.includes("better-sqlite3"), spec);
  }
  assert.equal(npmCalls(failed.execute, "install").length, 1, "the with-native consumer is not reached");
}));

test("the with-native consumer refuses a driver version differing from the seller's exact pin; table-driven absent, undefined or empty seller and dacs-node optional pins, including both absent, refuse before comparison; only the admitted driver rebuilds, its binding is verified before dependent imports, and receipts exist for both phases", { timeout: 240_000 }, () => fixture(async root => {
  const pinned = (sellerPin, nodePin) => [
    { manifest: { ...manifest(seller), dependencies: sellerPin } }, { manifest: { ...manifest(packages[1]), optionalDependencies: nodePin } }];
  const driverPin = { "better-sqlite3": NATIVE_DRIVER_VERSION };
  for (const [label, sellerPin, nodePin, message] of [
    ["seller pin absent", {}, driverPin, /native dependency must use an exact version: better-sqlite3/],
    ["seller pin undefined", { "better-sqlite3": undefined }, driverPin, /native dependency must use an exact version/],
    ["seller pin empty", { "better-sqlite3": "" }, driverPin, /native dependency must use an exact version/],
    ["node pin absent", driverPin, undefined, /native dependency must use an exact version/],
    ["node pin undefined", driverPin, { "better-sqlite3": undefined }, /native dependency must use an exact version/],
    ["node pin empty", driverPin, { "better-sqlite3": "" }, /native dependency must use an exact version/],
    ["both pins absent", undefined, undefined, /native dependency must use an exact version/],
    ["a ranged pin", driverPin, { "better-sqlite3": "^12.6.2" }, /native dependency must use an exact version/],
    ["unequal pins", driverPin, { "better-sqlite3": "12.6.1" }, /native dependency pins differ: better-sqlite3/],
  ]) assert.throws(() => admittedNativeDriver(pinned(sellerPin, nodePin)), message, label);
  assert.deepEqual(admittedNativeDriver(pinned(driverPin, driverPin)), { name: "better-sqlite3", version: NATIVE_DRIVER_VERSION });

  // Through consume: archives with no driver pin on either side refuse before any install.
  const unpinned = join(root, "unpinned");
  await sourceTree(unpinned, plannedVersion, false);
  const plain = await prepare(unpinned, join(root, "prepare-unpinned"), () => {});
  const refused = await consumeRun(root, plain.artifacts, { sourceRoot: unpinned, policy: plain.policy, outputDirectory: join(root, "refused") });
  assert.match(refused.outcome.message, /native dependency must use an exact version: better-sqlite3/);
  assert.equal(refused.execute.calls.length, 0);
  assert.deepEqual(await readdir(refused.scratch), []);

  const result = await preparedRelease(root), options = { sourceRoot: result.tree, policy: result.policy };
  const outputDirectory = join(root, "receipts");
  const passed = await consumeRun(root, result.artifacts, { ...options, outputDirectory });
  assert.equal(passed.outcome, undefined);
  const steps = passed.execute.calls.map(({ command, args, cwd }) => command === "npm" ? `${args[0]} ${cwd.endsWith(NATIVE) ? "with" : "without"}` :
    args.at(-1).includes("from 'better-sqlite3'") ? "smoke" : "other");
  assert.deepEqual(steps.filter(step => step !== "other"), ["install without", "install with", "rebuild with", "smoke"]);
  const ready = passed.logs.indexOf(`native sqlite ready: better-sqlite3@${NATIVE_DRIVER_VERSION}`);
  assert.ok(ready > 0 && ready < passed.logs.indexOf(`imported ${seller.name}`), "the binding is verified before dependent imports");
  assert.ok(passed.logs.indexOf(`imported ${seller.name}`) < passed.logs.indexOf("generator pins verified: live-demos"));
  for (const phase of ["without-native", "with-native"]) assert.equal(existsSync(join(outputDirectory, phase, "receipt.json")), true, phase);

  const otherDriver = cwd => {
    if (cwd.endsWith(NATIVE)) writeFileSync(join(cwd, "node_modules/better-sqlite3/package.json"), JSON.stringify({ name: "better-sqlite3", version: "12.6.1" }));
  };
  const mismatched = await consumeRun(root, result.artifacts, { ...options, outputDirectory: join(root, "mismatch"), execute: nativeFixtureExecutor({ onInstall: otherDriver }) });
  assert.match(mismatched.outcome.message, /native dependency identity mismatch: better-sqlite3/);
  assert.equal(npmCalls(mismatched.execute, "rebuild").length, 0);
  assert.equal(existsSync(join(root, "mismatch/with-native")), false);

  // A generator failure, the last with-native check, leaves no with-native receipt.
  const staleGenerator = cwd => {
    if (!cwd.endsWith(NATIVE)) return;
    const entry = join(cwd, "node_modules/create-dacs-agent/dist/entry0.js");
    writeFileSync(entry, readFileSync(entry, "utf8").replace(JSON.stringify(plannedVersion), '"9.9.9"'));
  };
  const late = await consumeRun(root, result.artifacts, { ...options, outputDirectory: join(root, "late"), execute: nativeFixtureExecutor({ onInstall: staleGenerator }) });
  assert.match(late.outcome.message, /generator version mismatch/);
  assert.equal(existsSync(join(root, "late/without-native/receipt.json")), true);
  assert.equal(existsSync(join(root, "late/with-native")), false);
}));

test("the with-native consumer runs exactly one npm install, whose arguments equal the shared install recipe in its archive form; a change to the recipe's peers or omissions changes them", { timeout: 240_000 }, () => fixture(async root => {
  const result = await preparedRelease(root, { externalPeer: true }), options = { sourceRoot: result.tree, policy: result.policy };
  const run = await consumeRun(root, result.artifacts, options);
  assert.equal(run.outcome, undefined);
  const native = npmCalls(run.execute, "install").filter(call => call.cwd.endsWith(NATIVE));
  assert.equal(native.length, 1);
  const tarballs = await Promise.all(result.artifacts.map(a => realpath(a.tarball)));
  const recipe = finalInstallRecipe(result.artifacts.map(a => a.manifest), tarballs, { cache: join(run.scratch, "npm-cache-with-native"), source: "archive" });
  assert.deepEqual(native[0].args, recipe.args);
  assert.ok(recipe.args.includes("--omit=optional") && recipe.args.includes(`${FIXTURE_PEER.name}@${FIXTURE_PEER.version}`));
  assert.equal(npmCalls(run.execute, "rebuild")[0].env.npm_config_cache, join(run.scratch, "npm-cache-with-native"));

  // A peer only the seller asks for joins the five-package install and not the three-package one.
  const sellerManifest = join(result.tree, seller.directory, "package.json");
  const original = JSON.parse(await readFile(sellerManifest, "utf8"));
  await writeFile(sellerManifest, JSON.stringify({ ...original, peerDependencies: { ...original.peerDependencies, "dacs-fixture-other": "2.0.0" } }));
  const widened = await prepare(result.tree, join(root, "prepare-widened"), () => {});
  const wider = await consumeRun(root, widened.artifacts, options);
  assert.equal(wider.outcome, undefined);
  const [plainArgs, nativeArgs] = npmCalls(wider.execute, "install").map(call => call.args);
  assert.ok(nativeArgs.includes("dacs-fixture-other@2.0.0"));
  assert.ok(!plainArgs.includes("dacs-fixture-other@2.0.0"));

  // A peer range only the seller disagrees on: every earlier check passes, and the recipe refuses before any side effect.
  await writeFile(sellerManifest, JSON.stringify({ ...original, peerDependencies: { ...original.peerDependencies, [FIXTURE_PEER.name]: "2.0.0" } }));
  const conflicting = await prepare(result.tree, join(root, "prepare-conflicting"), () => {});
  assert.deepEqual(conflicting.errors, []);
  const refused = await consumeRun(root, conflicting.artifacts, options);
  assert.equal(refused.outcome?.code, "final_install_recipe_invalid", refused.outcome?.message);
  assert.match(refused.outcome.message, new RegExp(`the peer ${FIXTURE_PEER.name} has the ranges`));
  assert.equal(refused.execute.calls.length, 0);
  assert.deepEqual(await readdir(refused.scratch), []);
}));

// Packs `definition` again from a copy of its source directory with `path` holding `content`, over `tarball`.
async function repackChanged(tree, definition, path, content, tarball) {
  const copy = join(tree, "..", `repack-${definition.name.replace(/\W/g, "-")}`);
  await cp(join(tree, definition.directory), copy, { recursive: true, filter: source => !source.includes("node_modules") });
  await writeFile(join(copy, path), content);
  const destination = await mkdtemp(join(tree, "..", "repacked-"));
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", destination], { cwd: copy, encoding: "utf8" }));
  await cp(join(destination, packed.filename), tarball);
}

test("consume rechecks required packed bytes against the source root before any install, and a changed source or changed archive with the same member list refuses", { timeout: 300_000 }, () => fixture(async root => {
  const node = packages[1];
  const requiring = fixturePolicy(policy => { definitionOf(policy, node.name).packedContent = { required: ["dist/entry0.js"] }; });
  const journalIndex = definitionOf(repositoryPolicy, client.name).requiredExports.indexOf("./wallet/durable-journal");
  const childCode = join(root, "child-code.txt");
  const journal = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(childCode)}, process.execArgv.at(-1));\n`;
  const result = await preparedRelease(root, { policy: requiring, edit: async tree => {
    const build = join(tree, client.directory, "build.mjs");
    await writeFile(build, (await readFile(build, "utf8")) + `fs.writeFileSync('src/entry${journalIndex}.mjs', ${JSON.stringify(journal)});`);
  } });
  const nodeArtifact = result.artifacts.find(a => a.manifest.name === node.name);
  const source = join(result.tree, node.directory, "dist/entry0.js"), original = await readFile(source);
  const refusesBeforeInstall = async (label, artifacts, options, expected) => {
    const run = await consumeRun(root, artifacts, options);
    assert.ok(run.outcome instanceof Error, `${label}: refused`);
    if (expected instanceof RegExp) assert.match(run.outcome.message, expected, label);
    else assert.equal(run.outcome.code, expected, label);
    assert.equal(run.execute.calls.length, 0, `${label}: no command`);
    assert.deepEqual(await readdir(run.scratch), [], `${label}: no consumer`);
  };
  const strict = { sourceRoot: result.tree, policy: result.policy };

  for (const sourceRoot of [undefined, null, 7, "", "relative/root"]) {
    await refusesBeforeInstall(`source root ${sourceRoot}`, result.artifacts, { policy: result.policy, sourceRoot }, /consume requires an existing absolute sourceRoot/);
  }
  await refusesBeforeInstall("absent source root", result.artifacts, { sourceRoot: join(root, "absent") }, "ENOENT");
  await refusesBeforeInstall("source root that is a file", result.artifacts, { sourceRoot: source }, /release policy refused: source read refused/);
  const bare = join(root, "bare"); await mkdir(bare);
  await refusesBeforeInstall("root with no policy file", result.artifacts, { sourceRoot: bare }, /release policy refused: source read refused: missing: scripts\/release-policy.json/);
  await writePolicy(bare, { ...requiring, preparationBlockers: [] });
  await refusesBeforeInstall("root with an invalid policy file", result.artifacts, { sourceRoot: bare }, /release policy refused: invalid/);
  await rm(join(bare, "scripts/release-policy.json"));
  await writeFile(join(bare, "policy-copy.json"), JSON.stringify(requiring));
  await symlink(join(bare, "policy-copy.json"), join(bare, "scripts/release-policy.json"));
  await refusesBeforeInstall("linked policy file", result.artifacts, { sourceRoot: bare }, /release policy refused: source read refused: symlinked/);

  await writeFile(source, "export const ready = false;");
  await refusesBeforeInstall("changed source byte", result.artifacts, strict, /packed file differs from source: dist\/entry0.js/);
  await rm(source); await writeFile(join(root, "entry-copy.js"), original); await symlink(join(root, "entry-copy.js"), source);
  await refusesBeforeInstall("linked source path", result.artifacts, strict, /cannot read dist\/entry0.js: source read refused: symlinked/);
  await rm(source); await writeFile(source, Buffer.alloc(MAX_ARCHIVE_BYTES + 1, 32));
  await refusesBeforeInstall("oversized source file", result.artifacts, strict, /cannot read dist\/entry0.js: source read refused: too-large/);
  await rm(source); await writeFile(source, original);

  const changedArchive = join(root, "changed.tgz");
  await repackChanged(result.tree, node, "dist/entry0.js", "export const ready = 'changed';", changedArchive);
  const withArchive = tarball => result.artifacts.map(a => a === nodeArtifact ? { ...a, tarball } : a);
  assert.deepEqual([...readPackedArchive(readArchive(changedArchive)).files.keys()].sort(),
    nodeArtifact.files.map(path => `package/${path}`).sort(), "same member list");
  await refusesBeforeInstall("changed archive with the same members", withArchive(changedArchive), strict, /packed file differs from source: dist\/entry0.js/);
  const staging = join(root, "staging"); await mkdir(join(staging, "package"), { recursive: true });
  await writeFile(join(staging, "package/package.json"), JSON.stringify(nodeArtifact.manifest));
  await symlink("package.json", join(staging, "package/linked.json"));
  const tarFlags = ["--format=ustar", "--numeric-owner", "--owner=0", "--group=0", "-czf"];
  execFileSync("tar", [...tarFlags, join(root, "linked.tgz"), "package/package.json", "package/linked.json"], { cwd: staging });
  await refusesBeforeInstall("archive with a linked member", withArchive(join(root, "linked.tgz")), strict, /packed tarball has/);
  execFileSync("tar", [...tarFlags, join(root, "duplicate.tgz"), "package/package.json", "package/package.json"], { cwd: staging });
  await refusesBeforeInstall("archive with a duplicate member", withArchive(join(root, "duplicate.tgz")), strict, /packed tarball has/);

  // Another root's own policy is used when none is passed: its packed-content rule and its Node 20 rejection lists.
  const rootB = join(root, "tree-b"); await cp(result.tree, rootB, { recursive: true });
  await writeFile(join(rootB, node.directory, "dist/entry0.js"), "export const ready = 'only in b';");
  await refusesBeforeInstall("another root's packed-content rule", result.artifacts, { sourceRoot: rootB }, /packed file differs from source: dist\/entry0.js/);
  await writeFile(join(rootB, node.directory, "dist/entry0.js"), original);
  await writePolicy(rootB, fixturePolicy(policy => { delete definitionOf(policy, client.name).node20ImportRejections; }));
  assert.equal((await consumeRun(root, result.artifacts, { sourceRoot: rootB })).outcome, undefined);
  assert.match(await readFile(childCode, "utf8"), /const rejections = \[\];/);
  assert.equal((await consumeRun(root, result.artifacts, { sourceRoot: result.tree })).outcome, undefined);
  assert.match(await readFile(childCode, "utf8"), /const rejections = \["\.\/wallet\/durable-journal"\];/);
}));

test("ranged internal pins in any dependency section and unequal external peer ranges refuse before the first install; equal peer ranges give one install argument each", { timeout: 240_000 }, () => fixture(async root => {
  const node = packages[1];
  const result = await preparedRelease(root, { externalPeer: true, edit: async tree => {
    const path = join(tree, node.directory, "package.json"), p = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...p, peerDependencies: { ...p.peerDependencies, [FIXTURE_PEER.name]: FIXTURE_PEER.version } }));
  } });
  const options = { sourceRoot: result.tree, policy: result.policy };
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) for (const range of ["^", "~", "latest", "*"]) {
    const spec = range.length === 1 && range !== "*" ? `${range}${plannedVersion}` : range;
    const artifacts = result.artifacts.map(a => a.manifest.name === client.name ?
      { ...a, manifest: { ...a.manifest, [section]: { ...a.manifest[section], [core.name]: spec } } } : a);
    const run = await consumeRun(root, artifacts, options);
    assert.match(run.outcome?.message ?? "", /internal dependency must use exact release version: @kynesyslabs\/dacs/, `${section} ${spec}`);
    assert.equal(run.execute.calls.length, 0);
  }
  const equal = await consumeRun(root, result.artifacts, options);
  assert.equal(equal.outcome, undefined);
  const [plainArgs] = npmCalls(equal.execute, "install").map(call => call.args);
  assert.deepEqual(plainArgs.filter(arg => arg.startsWith(`${FIXTURE_PEER.name}@`)), [`${FIXTURE_PEER.name}@${FIXTURE_PEER.version}`]);
  await changeManifest(result.tree, node, { peerDependencies: { [core.name]: plannedVersion, [FIXTURE_PEER.name]: "2.0.0" } });
  const unequal = await prepare(result.tree, join(root, "prepare-unequal"), () => {});
  const run = await consumeRun(root, unequal.artifacts, options);
  assert.match(run.outcome?.message ?? "", new RegExp(`peer ranges differ: ${FIXTURE_PEER.name}`));
  assert.equal(run.execute.calls.length, 0);
  assert.deepEqual(await readdir(run.scratch), []);
}));

test("readArchive returns the exact bytes of an archive file at the shared size limit and refuses one byte over it; consume refuses an oversized archive file before any install", { timeout: 120_000 }, () => fixture(async root => {
  for (const size of [5, MAX_ARCHIVE_BYTES]) {
    const bytes = Buffer.alloc(size, "dacs"), path = join(root, `archive-${size}.tgz`);
    await writeFile(path, bytes);
    assert.ok(readArchive(path).equals(bytes), `${size} bytes`);
  }
  const oversized = join(root, "oversized.tgz");
  await writeFile(oversized, Buffer.alloc(MAX_ARCHIVE_BYTES + 1));
  assert.throws(() => readArchive(oversized), /packed archive exceeded byte limit/);
  const result = await preparedRelease(root);
  const artifacts = result.artifacts.map(a => a.manifest.name === core.name ? { ...a, tarball: oversized } : a);
  const run = await consumeRun(root, artifacts, { sourceRoot: result.tree, policy: result.policy });
  assert.match(run.outcome?.message ?? "", /packed archive exceeded byte limit/);
  assert.equal(run.execute.calls.length, 0);
}));

// Pads the without-native consumer's lock with trailing white space to `size` bytes.
const padPlainLock = size => cwd => {
  if (!cwd.endsWith(PLAIN)) return;
  const path = join(cwd, "package-lock.json"), text = readFileSync(path, "utf8");
  writeFileSync(path, text + " ".repeat(size - Buffer.byteLength(text)));
};

test("a consumer lock one byte over the receipt size limit refuses before its checks and leaves no receipt for its phase; a lock exactly at the limit is read", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root), options = { sourceRoot: result.tree, policy: result.policy };
  const over = await consumeRun(root, result.artifacts, { ...options, outputDirectory: join(root, "over"),
    execute: nativeFixtureExecutor({ onInstall: padPlainLock(CONSUME_RECEIPT_LOCK_MAX_BYTES + 1) }) });
  assert.match(over.outcome?.message ?? "", new RegExp(`without-native lock is not a regular file within ${CONSUME_RECEIPT_LOCK_MAX_BYTES} bytes`));
  assert.equal(npmCalls(over.execute, "install").length, 1);
  assert.equal(existsSync(join(root, "over/without-native")), false);
  const at = await consumeRun(root, result.artifacts, { ...options, outputDirectory: join(root, "at"),
    execute: nativeFixtureExecutor({ onInstall: padPlainLock(CONSUME_RECEIPT_LOCK_MAX_BYTES) }) });
  assert.equal(at.outcome, undefined);
  assert.equal((await readFile(join(root, "at/without-native/package-lock.json"))).length, CONSUME_RECEIPT_LOCK_MAX_BYTES);
}));

test("a consumer lock that is not a regular file refuses its phase with no receipt and no further install", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root);
  const linkLock = cwd => {
    if (!cwd.endsWith(PLAIN)) return;
    renameSync(join(cwd, "package-lock.json"), join(cwd, "lock-copy.json"));
    symlinkSync(join(cwd, "lock-copy.json"), join(cwd, "package-lock.json"));
  };
  const run = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy, outputDirectory: join(root, "receipts"),
    execute: nativeFixtureExecutor({ onInstall: linkLock }) });
  assert.match(run.outcome?.message ?? "", /without-native lock is not a regular file within/);
  assert.equal(npmCalls(run.execute, "install").length, 1);
  assert.equal(existsSync(join(root, "receipts/without-native")), false);
}));

test("a consumer install that reports success without writing its lock refuses that phase with the named lock refusal", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root);
  const noLock = cwd => { if (cwd.endsWith(PLAIN)) rmSync(join(cwd, "package-lock.json")); };
  const run = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy, outputDirectory: join(root, "no-lock"),
    execute: nativeFixtureExecutor({ onInstall: noLock }) });
  assert.match(run.outcome?.message ?? "", new RegExp(`without-native lock is not a regular file within ${CONSUME_RECEIPT_LOCK_MAX_BYTES} bytes`));
  assert.equal(npmCalls(run.execute, "install").length, 1);
  assert.equal(existsSync(join(root, "no-lock/without-native")), false);
}));

test("consume compares the packed manifest by its canonical digest, so an undefined property in the artifact manifest is not a difference", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root), options = { sourceRoot: result.tree, policy: result.policy };
  const [first, ...rest] = result.artifacts;
  const same = [{ ...first, manifest: { ...first.manifest, unrepresentable: undefined } }, ...rest];
  assert.equal((await consumeRun(root, same, options)).outcome, undefined);
  const changed = [{ ...first, manifest: { ...first.manifest, unrepresentable: "value" } }, ...rest];
  assert.match((await consumeRun(root, changed, options)).outcome?.message ?? "", /packed manifest differs from the artifact/);
}));

test("an existing consumer directory refuses before any install and leaves no receipt", { timeout: 120_000 }, () => fixture(async root => {
  const result = await preparedRelease(root);
  const scratch = await realpath(await mkdtemp(join(root, "consume-")));
  await mkdir(join(scratch, PLAIN));
  const execute = nativeFixtureExecutor(), outputDirectory = join(root, "receipts");
  await assert.rejects(consume(result.artifacts, scratch, () => {}, { sourceRoot: result.tree, policy: result.policy, outputDirectory, execute }), { code: "EEXIST" });
  assert.equal(execute.calls.length, 0);
  assert.equal(existsSync(join(outputDirectory, "without-native")), false);
}));

test("local commands consume runs, such as the import children, get no credential or user npm configuration from the parent environment", { timeout: 120_000 }, () => fixture(async root => {
  const guard = "if (process.env.NPM_CONFIG_USERCONFIG !== undefined || process.env.DACS_FIXTURE_AUTH !== undefined) throw Error('a credential reached the import child');";
  const result = await preparedRelease(root, { edit: async tree => {
    const build = join(tree, "build.mjs");
    await writeFile(build, (await readFile(build, "utf8")) + `fs.appendFileSync('dist/entry0.js', ${JSON.stringify(guard)});`);
  } });
  process.env.NPM_CONFIG_USERCONFIG = join(root, "user.npmrc");
  process.env.DACS_FIXTURE_AUTH = "fixture-value";
  try {
    const run = await consumeRun(root, result.artifacts, { sourceRoot: result.tree, policy: result.policy });
    assert.equal(run.outcome, undefined, run.outcome?.message);
    assert.ok(run.logs.includes(`imported ${core.name}`));
  } finally {
    delete process.env.NPM_CONFIG_USERCONFIG;
    delete process.env.DACS_FIXTURE_AUTH;
  }
}));
