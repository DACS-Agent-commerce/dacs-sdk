// The five release manifests, the version constants, the lock and the CI archive names all follow one planned version,
// and each manifest passes the release validator as checked in.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import npa from "npm-package-arg";
import semver from "semver";
import { parse } from "yaml";
import { fileURLToPath } from "node:url";
import { loadPolicy, manifestSha256, packages, plannedVersion, validateManifest } from "../../scripts/release-checks.mjs";
import { validateReleaseIdentity } from "../../scripts/release-identity.mjs";

const repository = new URL("../../", import.meta.url);
const policy = await loadPolicy(fileURLToPath(repository));
const readText = path => readFileSync(new URL(path, repository), "utf8");
const readJson = path => JSON.parse(readText(path));
const manifestPath = directory => directory === "." ? "package.json" : `${directory}/package.json`;
const manifests = packages.map(definition => ({ definition, manifest: readJson(manifestPath(definition.directory)) }));
const manifestNamed = name => manifests.find(({ definition }) => definition.name === name).manifest;
const releaseNames = packages.map(definition => definition.name);
const dependencySections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const PACKAGE_ENGINES = "^20.19.0 || >=22.12.0";
const LINK_MEMBER = "packages/dev-workspace-links";

// Each version constant, with the source file it is declared in.
const VERSION_CONSTANTS = [
  ["src/version.ts", /^export const VERSION = "([^"]+)";$/m],
  ["packages/create-dacs-agent/src/index.ts", /^export const CREATE_DACS_AGENT_VERSION = "([^"]+)";$/m],
  ["packages/create-dacs-agent/src/templates.ts", /^const SDK_VERSION = "([^"]+)";$/m],
  ["packages/create-dacs-agent/src/liveTemplates.ts", /^const SDK_VERSION = "([^"]+)";$/m],
];

test("the five manifests and the version constants all equal the planned version", () => {
  assert.equal(manifests.length, 5);
  for (const { definition, manifest } of manifests) assert.equal(manifest.version, plannedVersion, definition.name);
  for (const [path, declaration] of VERSION_CONSTANTS) assert.equal(declaration.exec(readText(path))?.[1], plannedVersion, path);
});

test("every internal dependency, peer and optional pin across the five manifests is the exact planned version", () => {
  const pins = manifests.flatMap(({ definition, manifest }) => ["dependencies", "peerDependencies", "optionalDependencies"].flatMap(section =>
    Object.entries(manifest[section] ?? {}).filter(([name]) => releaseNames.includes(name)).map(([name, spec]) => [definition.name, section, name, spec])));
  assert.deepEqual(pins, [
    ["@kynesyslabs/dacs-node", "peerDependencies", "@kynesyslabs/dacs", plannedVersion],
    ["@kynesyslabs/dacs-client", "dependencies", "@kynesyslabs/dacs-node", plannedVersion],
    ["@kynesyslabs/dacs-client", "peerDependencies", "@kynesyslabs/dacs", plannedVersion],
    ["@kynesyslabs/dacs-seller", "dependencies", "@kynesyslabs/dacs-client", plannedVersion],
    ["@kynesyslabs/dacs-seller", "dependencies", "@kynesyslabs/dacs-node", plannedVersion],
    ["@kynesyslabs/dacs-seller", "peerDependencies", "@kynesyslabs/dacs", plannedVersion],
  ]);
});

test("client and seller are public, and all five manifests declare publishConfig access public with provenance true and no other key", () => {
  for (const name of ["@kynesyslabs/dacs-client", "@kynesyslabs/dacs-seller"]) assert.equal(Object.hasOwn(manifestNamed(name), "private"), false, name);
  for (const { definition, manifest } of manifests) assert.deepEqual(manifest.publishConfig, { access: "public", provenance: true }, definition.name);
});

test("all five manifests declare the same engines range, which admits 20.19.0, 22.12.0, 22.22.2, 23.0.0 and 24.15.0 and refuses 20.18.0, 20.18.9, 21.7.0 and 22.11.0", () => {
  for (const { definition, manifest } of manifests) assert.deepEqual(manifest.engines, { node: PACKAGE_ENGINES }, definition.name);
  for (const version of ["20.19.0", "22.12.0", "22.22.2", "23.0.0", "24.15.0"]) assert.equal(semver.satisfies(version, PACKAGE_ENGINES), true, version);
  for (const version of ["20.18.0", "20.18.9", "21.7.0", "22.11.0"]) assert.equal(semver.satisfies(version, PACKAGE_ENGINES), false, version);
});

test("no released manifest has a local dependency spec, and the node package has no link to the core", () => {
  for (const { definition, manifest } of manifests) for (const section of dependencySections) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      assert.ok(["version", "range", "tag"].includes(npa.resolve(name, spec).type), `${definition.name} ${section} ${name}: ${spec}`);
    }
  }
  const host = manifestNamed("@kynesyslabs/dacs-node");
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) assert.equal(Object.hasOwn(host[section] ?? {}, "@kynesyslabs/dacs"), false, section);
});

test("the development link member holds only the link to the core, packs nothing and is not a release package", () => {
  const member = readJson(`${LINK_MEMBER}/package.json`);
  assert.equal(releaseNames.includes(member.name), false);
  assert.deepEqual(Object.keys(member).sort(), ["description", "devDependencies", "files", "name", "private", "version"]);
  assert.equal(member.private, true);
  assert.deepEqual(member.files, []);
  assert.deepEqual(member.devDependencies, { "@kynesyslabs/dacs": "file:../.." });
});

test("the lock file records the version, pins and engines of the root and of every workspace package", () => {
  const lock = readJson("package-lock.json");
  const workspaces = readdirSync(new URL("packages/", repository)).filter(name => existsSync(new URL(`packages/${name}/package.json`, repository)));
  assert.ok(workspaces.includes("dev-workspace-links"));
  const fields = ["version", ...dependencySections, "engines"];
  const root = readJson("package.json");
  assert.equal(lock.version, root.version);
  for (const [key, manifest] of [["", root], ...workspaces.map(name => [`packages/${name}`, readJson(`packages/${name}/package.json`)])]) {
    const entry = lock.packages[key];
    assert.ok(entry, `lock entry ${key || "(root)"}`);
    for (const field of fields) assert.deepEqual(entry[field], manifest[field], `${key || "(root)"} ${field}`);
    if (releaseNames.includes(manifest.name)) {
      for (const section of dependencySections) for (const spec of Object.values(entry[section] ?? {})) assert.equal(spec.startsWith("file:"), false, `${key || "(root)"} ${section}`);
    }
  }
  assert.deepEqual(lock.packages["node_modules/@kynesyslabs/dacs"], { resolved: "", link: true });
});

// The archive names each converted step installs or lists, by the package that `npm pack` writes them for.
const ARCHIVE_STEPS = [
  ["Package smoke (core install without live peers)", ["@kynesyslabs/dacs"]],
  ["Package smoke (Node host kit boundary)", ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node"]],
  ["Packed SQLite host smoke", ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node"]],
  ["Packed generator clean-project acceptance", ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "create-dacs-agent"]],
];
const VERSION_FROM_MANIFEST = `PACKAGE_VERSION="$(node -p 'require("./package.json").version')"`;
const archiveName = (name, version) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

test("workflow archive names and expected generated-project pins come from package.json and name no version", () => {
  const text = readText(".github/workflows/ci.yml");
  const steps = parse(text).jobs["build-test-main"].steps;
  const version = readJson("package.json").version;
  for (const [stepName, names] of ARCHIVE_STEPS) {
    const run = steps.find(step => step.name === stepName)?.run;
    assert.ok(run?.includes(VERSION_FROM_MANIFEST), stepName);
    const resolved = run.replaceAll('"$PACKAGE_VERSION"', version).replaceAll("$PACKAGE_VERSION", version);
    for (const name of names) assert.ok(resolved.includes(archiveName(name, version)), `${stepName}: ${archiveName(name, version)}`);
  }
  assert.deepEqual(text.match(/-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\.tgz/g), null);
  assert.deepEqual(text.match(/"@kynesyslabs\/dacs[^"]*"\s*:\s*"\d/g), null);
});

test("the release manifest validator and identity check accept all five source manifests", () => {
  for (const { definition, manifest } of manifests) {
    assert.doesNotThrow(() => validateManifest(manifest, definition, policy), definition.name);
    assert.doesNotThrow(() => validateReleaseIdentity(manifest, definition.name), definition.name);
  }
});

test("the client policy pin matches the checked-in client manifest", () => {
  const client = packages.find(definition => definition.name === "@kynesyslabs/dacs-client");
  const { manifest } = manifests.find(entry => entry.definition === client);
  assert.match(client.preparationManifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(client.preparationManifestSha256, manifestSha256(manifest));
});
