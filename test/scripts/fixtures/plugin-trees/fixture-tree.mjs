import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { main } from "../../../../scripts/run-qualification.mjs";
import { frozenSet } from "../qualification-fixtures.mjs";
import { createNodePorts, fixedClock } from "../qualification-run-doubles.mjs";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
});

function reviewedFiles(checkout, folder, tree, plugin, { buildOutput, fileBytes, suiteSize, dependencies, scenario, checks }) {
  const source = join(checkout, folder);
  cpSync(join(import.meta.dirname, `${plugin}-shape`), source, { recursive: true });
  const manifest = join(source, "package.json");
  if (scenario === "self") {
    const name = Object.keys(json(manifest).dependencies)[0];
    writeFileSync(manifest, JSON.stringify({ ...json(manifest), name, exports: "./shadow.cjs" }));
    writeModule(join(source, "shadow.cjs"), name, false);
  }
  if (dependencies) writeFileSync(manifest, JSON.stringify({ ...json(manifest), dependencies }));
  const suitePath = join(source, "qualification-suite.json"), suite = json(suitePath);
  const [file] = suite.files;
  if (buildOutput) Object.assign(suite, { build: "build", buildOutput });
  if (checks) suite.required.push(...["the SDK loads by name", "a local import stays in the tree"].map(test => ({ file, test })));
  if (buildOutput || suiteSize || checks) writeFileSync(suitePath, JSON.stringify(suite).padEnd(suiteSize));
  if (fileBytes) writeFileSync(join(source, file), fileBytes);
  cpSync(source, tree, { recursive: true });
  const ids = Object.fromEntries(readdirSync(source).map(name => [name, git(source, "hash-object", "--no-filters", name).trim()]));
  const listing = Object.entries(ids).map(([name, id]) => `100644 blob ${id}\t${folder}/${name}\0`).join("");
  return { file, suite, listing, oid: ids["package.json"], reviewed: readFileSync(manifest, "utf8") };
}

function writeModule(path, name, withManifest = true) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "module.exports = __filename;\n");
  if (withManifest) writeFileSync(join(dirname(path), "package.json"), JSON.stringify({ name, main: "index.cjs" }));
}

/** installResolution(tree, checkout, manifest, packages, scenario) builds the target loaded by
 * regression.fixture-regression.mjs or regression.fixture-regression.ts and returns its specifier
 * and real resolved path. The default uses the direct install. The table places index.cjs under
 * the indicated package, linked redirects a nested scope to copies, self exports shadow.cjs from
 * the tree root and outside loads a sibling script. Bundled and alias have mismatching lock rows. */
function installResolution(tree, checkout, manifest, packages, scenario) {
  const name = Object.keys(manifest.dependencies)[0];
  const direct = `node_modules/${name}`;
  if (scenario === "self") return { specifier: name, resolved: join(tree, "shadow.cjs") };
  if (scenario === "outside") {
    const resolved = join(checkout, "sibling.cjs");
    writeModule(resolved, name, false);
    return { specifier: resolved, resolved };
  }
  const locations = {
    stale: join(checkout, direct), nested: `node_modules/a/${direct}`,
    deep: `node_modules/a/node_modules/b/${direct}`, bin: "node_modules/.bin",
    linked: `node_modules/copies/${name}`, unlisted: "node_modules/copy",
    bundled: `node_modules/bundle/${direct}`, alias: "node_modules/alias",
  };
  const location = locations[scenario] ?? direct;
  if (scenario === "bundled") packages[location] = { ...packages[direct], inBundle: true, version: "0.0.1" };
  if (scenario === "alias") packages[location] = { ...packages[direct], name, integrity: "other" };
  const resolved = join(scenario === "stale" ? "" : tree, location, "index.cjs");
  writeModule(resolved, name);
  if (scenario === "linked") {
    const modules = join(tree, "node_modules/a/node_modules");
    mkdirSync(modules, { recursive: true });
    symlinkSync(dirname(dirname(resolved)), join(modules, "@kynesyslabs"));
    return { specifier: join(modules, name, "index.cjs"), resolved };
  }
  return { specifier: location === direct ? name : "./" + relative(tree, resolved), resolved };
}

/** installTsx(tree, packages, form) provides .bin/tsx for regression.fixture-regression.ts.
 * It resolves to tsx/cli.mjs and exits cleanly without a report, or points outside for the link case. */
function installTsx(tree, packages, form) {
  const cli = join(tree, "node_modules/tsx/cli.mjs"), bin = join(tree, "node_modules/.bin");
  mkdirSync(dirname(cli), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
  symlinkSync(form === "outside" ? process.execPath : cli, join(bin, "tsx"));
  if (form !== "missing") packages["node_modules/tsx"] = { name: form === "other" ? "other" : "tsx", version: "1.0.0" };
}

function candidate(tree, archives, checkout, { scenario, tsx }) {
  const path = join(tree, "package.json"), manifest = json(path);
  const packages = {};
  for (const { name, version, integrity } of archives) {
    const resolved = `../archives/${name.split("/").at(-1)}.tgz`;
    packages[`node_modules/${name}`] = { version, integrity, resolved };
    if (name in manifest.dependencies) manifest.dependencies[name] = resolved;
  }
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    packages[`node_modules/${name}`] ??= { version, integrity: "shared-integrity" };
  }
  const lock = { lockfileVersion: 3, packages };
  mkdirSync(join(tree, "node_modules"));
  if (tsx) installTsx(tree, packages, tsx);
  if (scenario) for (const { name } of archives) writeModule(join(tree, "node_modules", name, "index.cjs"), name);
  const target = scenario && installResolution(tree, checkout, manifest, packages, scenario);
  writeFileSync(path, JSON.stringify(manifest));
  writeFileSync(join(tree, "package-lock.json"), JSON.stringify(lock));
  return { manifest, lock, target };
}

function nodeWitness(path) {
  const record = json(path), proof = record.liveProof;
  const build = { commit: proof.commit, artifactSha256: record.reviewedRebuildSha256, reportedVersion: record.version,
    qualifiedOperations: proof.qualifiedOperations, chainIdentity: record.chainIdentity, dirty: false };
  const observation = { ...build, authorityClass: "live", observedAt: proof.observedAt, evidence: { digest: proof.evidenceDigest } };
  const portsFor = (overrides = {}) => createNodePorts({ builds: [build], readQualificationObservation: async () => observation, ...overrides });
  return { portsFor, observation, now: fixedClock(proof.observedAt).now };
}

/** Creates an isolated candidate and records its graph. Throws if Git or the graph command fails. */
export async function pluginFixture(root, plugin, settings = {}) {
  const set = await frozenSet({ root });
  const checkout = join(root, "adapter"), tree = join(root, "adapter-installed"), evidence = join(root, "run");
  const folder = plugin === "stdio" ? "stdio-mcp" : "http-mcp";
  mkdirSync(checkout);
  const files = reviewedFiles(checkout, folder, tree, plugin, settings);
  if (settings.real) {
    git(checkout, "init", "--quiet", "--object-format=sha1");
    git(checkout, "add", folder);
    git(checkout, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Review adapter");
    set.pluginRevisions[plugin] = git(checkout, "rev-parse", "HEAD").trim();
  }
  const roots = candidate(tree, set.archives, checkout, settings);
  const revision = set.pluginRevisions[plugin];
  const options = { plugin, tree, checkout, evidence, "run-id": "check", provenance: set.provenancePath,
    "node-record": set.nodeRecordPath, "plugin-revision": Object.entries(set.pluginRevisions).map(entry => entry.join("=")) };
  let line = "", message = "";
  const code = await main(["record-plugin-graph", "--plugin", plugin, "--tree", tree, "--evidence", evidence, "--provenance", options.provenance], {
    execArgv: [], env: {}, fs: set.fs, stdout: { write: text => { line += text; } }, stderr: { write: text => { message += text; } },
  });
  assert.equal(code, 0, message);
  const results = [{ stdout: revision + "\n" }, { stdout: files.listing }, { stdout: files.reviewed }];
  return { root, plugin, checkout, tree, evidence, receipt: join(evidence, "graphs", `plugin-${plugin}`), folder, revision,
    archives: set.archives, options, results, graphIdentity: JSON.parse(line).graphIdentity, ...files, ...roots, ...nodeWitness(set.nodeRecordPath) };
}
