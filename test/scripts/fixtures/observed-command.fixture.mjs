import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import files from "node:fs/promises";
import nodeModule from "node:module";
import { tmpdir } from "node:os";
import { resultFileName } from "../../../scripts/produce-qualification-manifest.mjs";
import * as plugin from "../../../scripts/qualification-plugin.mjs";
import { regressionRunner } from "../../../scripts/qualification-plugin-run.mjs";
import { qualificationGraphIdentities, readFrozenIdentities } from "../../../scripts/qualification-producer.mjs";
import { main, QUALIFICATION_COMMANDS } from "../../../scripts/run-qualification.mjs";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { gitBlobId, PLUGIN_FOLDERS } from "../../../scripts/qualification-plugin-tree.mjs";
import { observeRunnerForTest } from "../../../scripts/qualification-observer.mjs";
import { createEvidenceFsModel } from "./evidence-fs-model.mjs";
import { frozenSet } from "./qualification-fixtures.mjs";
import { createNodePorts, createRunCommandRecorder, fixedClock } from "./qualification-run-doubles.mjs";
import { ownerView, passingReport, runnerFixture } from "./observed-runner.fixture.mjs";
import { createScratchSdkRoot } from "./scratch-sdk-root.fixture.mjs";

const sdk = resolve(import.meta.dirname, "../../..");
const output = () => ({ text: "", write(line) { this.text += line; } });

/** Returns the evidence writes attempted since the model log was cleared. */
export const writes = model => model.operations.filter(({ operation, flags }) =>
  flags === "wx" || ["mkdir", "write", "fsync", "link", "unlink"].includes(operation));

/** Makes a frozen set and a matching checkout in the model. Git replies describe the original checkout. */
export async function observedCommand(kind = "r1", root = sdk) {
  const model = createEvidenceFsModel(), set = await frozenSet({ model });
  const { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions, fs } = set;
  const frozen = { provenancePath, nodeRecordPath, receiptsDirectory, evidenceDirectory, pluginRevisions };
  const path = `scripts/qualification-suites/${kind}.json`, suiteBytes = readFileSync(join(sdk, path));
  const suite = JSON.parse(suiteBytes);
  const files = [path, ...suite.files, "scripts/qualification-test-reporter.mjs", "scripts/qualification-observer.mjs",
    "scripts/qualification-observation.mjs", "scripts/release-policy.json"];
  const results = [{ stdout: set.bindings.sourceCommit + "\n" }, { stdout: "" }];
  for (const file of files) {
    const bytes = readFileSync(join(sdk, file));
    set.writeFile(join(root, file), bytes);
    results.push({ stdout: gitBlobId(bytes) + "\n" });
  }
  results.push({ stdout: "H package.json\n" });
  const options = { kind, "run-id": "sample", provenance: relative(".", provenancePath), "node-record": relative(".", nodeRecordPath),
    receipts: relative(".", receiptsDirectory), evidence: relative(".", evidenceDirectory),
    "plugin-revision": Object.entries(pluginRevisions).map(([name, revision]) => name + "=" + revision) };
  const git = createRunCommandRecorder(results);
  const context = { fs, stdout: output(), stderr: output(), execArgv: [], env: {}, runCommand: git.runCommand };
  model.operations.length = 0;
  return { model, set, frozen, path, suite, suiteBytes, files, results, options, git, context };
}

/** Signs the bytes returned by a successful launcher double with the runner fixture's ephemeral key. */
export async function signedObserver(t, kind, report) {
  const { host, input, suite } = await runnerFixture(t, kind);
  host.launcher = async ({ command, args }) => {
    if (command === "prepare") for (const path of args) await mkdir(path, { mode: 0o700 });
    return { exitCode: 0, signal: null, timedOut: false, cause: null, stdout: report ?? passingReport(suite), stderr: Buffer.from("diagnostic") };
  };
  const observe = ({ runId, bindings, suiteSource, suiteBytes }) => observeRunnerForTest({ ...input, runId, bindings, suiteSource, suiteBytes }, host);
  return { observe, trustBytes: host.trustBytes };
}

const recorder = new URL("../../../scripts/qualification-resolution-recorder.mjs", import.meta.url);
const blob = input => execFileSync("git", ["hash-object", "--stdin"], { input, encoding: "utf8" }).trim();
const sdkFiles = ["qualification-test-reporter.mjs", "qualification-observer.mjs", "qualification-observation.mjs",
  "qualification-resolution-recorder.mjs", "qualification-resolution-socket.mjs", "qualification-plugin-run.mjs",
  "release-policy.json"].map(file => "scripts/" + file);

async function temporary(t, prefix) {
  const root = await files.mkdtemp(prefix);
  t.after(() => files.rm(root, { force: true, recursive: true }));
  return files.realpath(root);
}

async function realChildPluginHost(t, { signer, trustBytes, pluginDeps, withoutHooks }) {
  const mask = process.umask(0o022);
  t.after(() => process.umask(mask));
  const temp = await files.realpath(tmpdir());
  const childRoot = await temporary(t, join(temp, "child-"));
  const short = Buffer.byteLength(temp) <= 48 ? join(temp, "dq-") : Buffer.byteLength(temp) <= 51 ? temp + "/" : "/tmp/dq-";
  const socketParent = await temporary(t, short);
  assert.ok(Buffer.byteLength(socketParent) <= 58);
  await files.chmod(socketParent, 0o2710);
  const accounts = { observerUid: process.getuid() + 1, socketGid: process.getgid(), childRoot, socketParent };
  const host = { accounts, fs: ownerView(files, accounts), launchPrefix: [], signer, trustBytes, pluginDeps };
  if (withoutHooks) {
    const source = `import mod from "node:module"; delete mod.registerHooks; await import("${recorder.href}");`;
    host.socketPreloadPath = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  }
  return host;
}

async function mirrorTreeIntoModel(model, roots) {
  for (const dir of roots) {
    model.seedDirectory(dir);
    for (const entry of await files.readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await mirrorTreeIntoModel(model, [path]);
      if (entry.isFile()) model.seedFile(path, await files.readFile(path));
    }
  }
}

async function writePassShape(dir, { kind, variant, load, runner, build, archives }) {
  const file = "regression.fixture-regression." + (runner === "tsx-test" ? "ts" : "mjs");
  const required = ["loads dependencies", "runs local checks"].map(test => ({ file, test }));
  const suite = { kind: "plugin-regression:" + kind, runner, files: [file], required };
  if (build) Object.assign(suite, { build: "build", buildOutput: ["dist"] });
  await files.writeFile(join(dir, "qualification-suite.json"), JSON.stringify(suite));
  await files.writeFile(join(dir, file), `
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import test, { after } from "node:test";
const require = createRequire(import.meta.url);
const { dependencies } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));
for (const name of Object.keys(dependencies)) {
  if (!${JSON.stringify(load ?? archives.map(a => a.name))}.includes(name)) continue;
  await import(name);
  require(name);
}
${variant === "no-report" ? "process.exit(0);" : ""}
test("loads dependencies", () => {});
${variant === "unregistered" ? "" : `test("runs local checks", {skip: ${variant === "skip-one"}}, () => {});`}
${variant === "marker" ? 'after(() => writeFileSync(process.env.DACS_QUALIFICATION_RECORDER_FAILURE, "test-marker", { flag: "wx" }));' : ""}
`);
  return dir;
}

function gitAnswers(checkout, folder, revision, model) {
  const directory = join(checkout, folder);
  const manifest = model.read(join(directory, "package.json")), oid = blob(manifest);
  const text = new TextDecoder("utf8", { fatal: true }).decode(manifest);
  assert.equal(blob(text), oid);
  const listing = model.listVisible(directory).map(name =>
    `100644 blob ${blob(model.read(join(directory, name)))}\t${folder}/${name}\0`).join("");
  const preflight = [revision + "\n", listing, text].map(stdout => ({ stdout }));
  const preflightArgs = [["rev-parse", "HEAD"], ["ls-tree", "-r", "-z", revision, "--", folder], ["cat-file", "blob", oid]]
    .map(args => ["-C", checkout, ...args]);
  return { preflight, preflightArgs, recheck: preflight.slice(1), recheckArgs: preflightArgs.slice(1) };
}

async function writePassTree(t, { kind, shape, frozen, model, runner }) {
  const tsx = runner === "tsx-test", folder = PLUGIN_FOLDERS[kind];
  const receipt = (name, file) => model.read(join(frozen.evidenceDirectory, "graphs/plugin-" + name, file));
  let lock = receipt(kind, "package-lock.json"), manifest;
  if (tsx) {
    const archive = frozen.archives.find(a => a.name === "@kynesyslabs/dacs-seller");
    assert.ok(archive);
    manifest = Buffer.from(JSON.stringify({ name: "dacs-fixture-plugin-stdio", version: "1.0.0",
      dependencies: { [archive.name]: archive.version }, devDependencies: { tsx: "4.0.0" } }));
    const parsed = JSON.parse(lock);
    parsed.packages["node_modules/tsx"] = { version: "4.0.0", integrity: "sha512-" + createHash("sha512").update("tsx").digest("base64") };
    lock = Buffer.from(JSON.stringify(parsed, null, 2) + "\n");
  } else manifest = receipt(kind, "package.json");
  const { dependencies } = JSON.parse(manifest), { packages } = JSON.parse(lock);
  const installed = frozen.archives.filter(a => dependencies[a.name] === a.version);
  assert.ok(installed.length >= (kind === "stdio" ? 1 : 2), "frozen plugin receipt names too few admitted SDK archives");
  for (const { name, version, integrity } of installed) {
    const entry = packages["node_modules/" + name];
    assert.equal(entry.version, version);
    assert.equal(entry.integrity, integrity);
  }
  const root = await temporary(t, join(tmpdir(), "dacs-pass-tree-")), tree = join(root, "tree"), checkout = join(root, "checkout");
  for (const dir of [tree, join(checkout, folder)]) {
    await files.cp(shape, dir, { recursive: true });
    await files.writeFile(join(dir, "package.json"), manifest);
    await files.writeFile(join(dir, "package-lock.json"), lock);
  }
  for (const { name, version } of installed) {
    const dir = join(tree, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await files.writeFile(join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
    await files.writeFile(join(dir, "index.js"), "module.exports = {name:" + JSON.stringify(name) + "};");
  }
  const evidenceDirectory = tsx ? join(root, "evidence") : frozen.evidenceDirectory;
  const record = async (name, dir) => {
    const stdout = output(), stderr = output();
    assert.equal(await main(["record-plugin-graph", "--plugin", name, "--tree", dir, "--evidence", evidenceDirectory,
      "--provenance", frozen.provenancePath], { fs: model.fs, env: {}, execArgv: [], stdout, stderr }), 0, stderr.text);
    for (const file of ["package.json", "package-lock.json"])
      assert.deepEqual(model.read(join(evidenceDirectory, "graphs/plugin-" + name, file)), model.read(join(dir, file)));
    return JSON.parse(stdout.text).graphIdentity;
  };
  if (tsx) {
    const modules = join(tree, "node_modules");
    for (const name of [".bin", "tsx"]) await mkdir(join(modules, name));
    await files.writeFile(join(modules, "tsx/package.json"), JSON.stringify({ name: "tsx", version: "4.0.0" }));
    await files.writeFile(join(modules, "tsx/cli.mjs"), "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
    await files.symlink("../tsx/cli.mjs", join(modules, ".bin/tsx"));
    const other = join(root, "other");
    for (const file of ["package.json", "package-lock.json"]) frozen.writeFile(join(other, file), receipt("http-mcp", file));
    await record("http-mcp", other);
  }
  await mirrorTreeIntoModel(model, [checkout, tree]);
  assert.deepEqual(model.read(join(tree, "package.json")), manifest);
  const identity = await record(kind, tree);
  const { provenance } = await readFrozenIdentities(frozen, model.fs);
  const graphs = await qualificationGraphIdentities({ ...frozen, evidenceDirectory, provenance }, model.fs);
  assert.equal(Object.keys(graphs).length, 9);
  assert.equal(identity, graphs["plugin:" + kind]);
  if (!tsx) assert.deepEqual(graphs, frozen.graphs);
  return { tree, checkout, evidenceDirectory, graphs, git: gitAnswers(checkout, folder, frozen.pluginRevisions[kind], model) };
}

function sdkSourceAnswers({ sourceCommit, sdkRoot, model }) {
  const args = [["rev-parse", "HEAD"], ["status", "--porcelain", "--untracked-files=all"]];
  const results = [{ stdout: sourceCommit + "\n" }, { stdout: "" }];
  const paths = sdkFiles.map(name => join(sdkRoot, name));
  for (const [index, path] of paths.entries()) {
    args.push(["rev-parse", sourceCommit + ":" + sdkFiles[index]]);
    results.push({ stdout: blob(model.read(path)) + "\n" });
  }
  args.push(["ls-files", "-v"]);
  results.push({ stdout: "H package.json\n" });
  return { args, results, paths };
}

function pluginTestContext(model, set, recorder, overrides) {
  const { liveProof: proof, reviewedRebuildSha256, version, chainIdentity } = JSON.parse(model.read(set.nodeRecordPath));
  const build = { commit: proof.commit, artifactSha256: reviewedRebuildSha256, reportedVersion: version,
    qualifiedOperations: proof.qualifiedOperations, chainIdentity, dirty: false };
  const { ports, events } = createNodePorts({ builds: [build], readQualificationObservation: async () => ({ ...build,
    authorityClass: "live", observedAt: proof.observedAt, evidence: { digest: proof.evidenceDigest } }), ...overrides });
  const clock = fixedClock(proof.observedAt);
  return { fs: model.fs, runCommand: recorder.runCommand, nodePorts: ports, events, stdout: output(), stderr: output(),
    env: { DACS_RELEASE_NODE_RPC_URL: "http://node.example/", DACS_RELEASE_SELLER_CLAIM: "sample" }, execArgv: [], now: () => clock.now() };
}

function pluginObserverForTests({ host, checked }) {
  const calls = [];
  return { calls, observe(input) {
    calls.push(input);
    const { suite, tree, roots, identities } = checked;
    const runner = regressionRunner({ suite, tree, rootLock: roots.lock, execPath: process.execPath });
    return observeRunnerForTest({ ...input, checkoutRealPath: tree, runner,
      plugin: { rootManifest: roots.manifest, rootLock: roots.lock, admittedArchives: identities.archives } }, host);
  } };
}

/** Makes one command tree and its mirrored evidence, plus a fresh Git transcript per attempt. */
export async function pluginWorld(t, settings = {}) {
  const { kind = "http-mcp", runner = "node-test", sdkRoot = sdk, model = createEvidenceFsModel() } = settings;
  const set = settings.set ?? await frozenSet({ model });
  const shape = await writePassShape(await temporary(t, join(tmpdir(), "shape-")), { ...settings, kind, runner, archives: set.archives });
  const { tree, checkout, evidenceDirectory, graphs, git } = await writePassTree(t, { kind, shape, frozen: set, model, runner });
  const preflightOptions = { plugin: kind, tree, checkout, evidence: evidenceDirectory, "run-id": "sample",
    provenance: set.provenancePath, "node-record": set.nodeRecordPath,
    "plugin-revision": Object.entries(set.pluginRevisions).map(([name, rev]) => name + "=" + rev) };
  const options = { ...preflightOptions, receipts: set.receiptsDirectory };
  const argv = Object.entries(options).flatMap(([key, values]) => [values].flat().flatMap(value => ["--" + key, value]));
  for (const file of sdkFiles) set.writeFile(join(sdkRoot, file), readFileSync(join(sdk, file)));
  const source = sdkSourceAnswers({ sourceCommit: set.bindings.sourceCommit, sdkRoot, model });
  const expected = [...git.preflightArgs, ...git.recheckArgs, ...source.args];
  const resultKind = "plugin-regression:" + kind;
  const path = join(evidenceDirectory, "runs/sample", resultFileName(resultKind));
  const record = () => JSON.parse(model.read(path));
  function attempt(overrides) {
    const recorder = createRunCommandRecorder([...git.preflight, ...git.recheck, ...source.results]);
    const context = pluginTestContext(model, set, recorder, overrides);
    const preflight = async () => {
      const checked = await plugin.preflightPlugin(preflightOptions, context);
      check(3);
      return checked;
    };
    function check(length = expected.length) {
      assert.deepEqual(recorder.calls.map(c => [c.command, c.args]), expected.slice(0, length).map(args => ["git", args]));
      for (const { args, options } of recorder.calls.slice(5)) {
        assert.equal(options.cwd, sdkRoot);
        assert.equal(options.seconds, 30);
        assert.equal(options.maxOutputBytes, args[0] === "ls-files" ? 8 * 1024 * 1024 : 65536);
      }
    }
    const run = (observe, checked, command = plugin.pluginCommandForTests) => command(options, context, { observe, checked, fs: model.fs });
    return { context, preflight, check, run, calls: recorder.calls };
  }
  async function adapter(ports = {}) {
    const checked = await attempt().preflight();
    const host = await realChildPluginHost(t, { ...settings.signing ?? (await runnerFixture(t)).host, ...ports });
    const input = { kind: resultKind, runId: "sample", suiteBytes: checked.suiteBytes, bindings: { ...set.bindings, graphs },
      suiteSource: { repository: "plugin", revision: set.pluginRevisions[kind], path: PLUGIN_FOLDERS[kind] + "/qualification-suite.json" } };
    return { ...pluginObserverForTests({ host, checked }), checked, host, input };
  }
  model.operations.length = 0;
  return { model, set, source, git, options, argv, preflightOptions, attempt, adapter, path, record, graphs };
}

/** Exercises the shipped dispatcher without any real node configuration. */
export async function shippedPlugin(t) {
  const world = await pluginWorld(t), { model, argv, record } = world;
  assert.equal(QUALIFICATION_COMMANDS.plugin, plugin.observedPluginCommand);
  for (const command of Object.values(QUALIFICATION_COMMANDS)) assert.notEqual(command.run, plugin.pluginCommandForTests);
  const { context, check } = world.attempt();
  for (const name of Object.keys(context.env)) {
    const saved = process.env[name];
    delete process.env[name];
    if (saved !== undefined) t.after(() => { process.env[name] = saved; });
  }
  context.observe = t.mock.fn();
  assert.equal(await main(["plugin", ...argv], context), 1);
  check();
  assert.equal(context.observe.mock.callCount(), 0);
  assert.equal(context.stdout.text, "");
  const error = JSON.parse(context.stderr.text);
  assert.equal(context.stderr.text, JSON.stringify({ code: error.code, message: error.message }) + "\n");
  assert.notEqual(error.code, "plugin_build_refused");
  const failed = record();
  assert.equal(failed.cause.split(" ")[0], error.code);
  assert.equal(failed.authority, "fixture");
  assert.equal(failed.status, "failed");
  assert.equal(failed.testRun.passedRequired, 0);
  assert.deepEqual(failed.evidence.map(e => e.name), ["report", "resolution-log", "suite"]);
  const links = model.operations.filter(op => op.operation === "link").map(op => op.path);
  assert.deepEqual(links, [...["json", "jsonl", "jsonl"].map((ext, i) =>
    join(world.options.evidence, "test-runs", failed.evidence[[2, 0, 1][i]].sha256 + "." + ext)), world.path]);
  for (const path of links.slice(1, 3)) assert.equal(model.read(path).length, 0);
}

/** Proves the import refusal once per process, including on runtimes that have hooks. */
export async function hooksRefusal(t) {
  const world = await pluginWorld(t);
  const { observe, host } = await world.adapter({ withoutHooks: typeof nodeModule.registerHooks === "function" });
  const { run, context, check } = world.attempt();
  await assert.rejects(run(observe), { code: "test_run_unobserved", reason: "process-exit" });
  check();
  const root = host.accounts.childRoot;
  const markers = (await files.readdir(root)).filter(name => name.endsWith("-recorder-failure"));
  assert.equal(markers.length, 1);
  assert.equal(await files.readFile(join(root, markers[0]), "utf8"), "hooks-unavailable");
  assert.equal(host.signer.use.mock.callCount(), 0);
  assert.equal(context.stdout.text, "");
  const failed = world.record();
  assert.equal(failed.status, "failed");
  assert.equal(failed.authority, "fixture");
  assert.deepEqual(failed.evidence.map(e => e.name), ["report", "resolution-log", "suite"]);
  assert.equal(world.model.operations.filter(op => op.operation === "link").length, 4);
}

let replacement;
/** Returns true for hook tests, otherwise verifies the child refused to start. */
export async function hasHooks(t) {
  if (typeof nodeModule.registerHooks === "function") return true;
  assert.ok(Number(process.versions.node.split(".")[0]) < 22, process.version);
  t.diagnostic("Checking the recorder refusal on " + process.version);
  await (replacement ??= hooksRefusal(t));
  return false;
}

/** Publishes the four test-run records through their commands and stages them. Plugin runs use real children.
 * Returns the set and the producer modules of an SDK copy whose trust file names only the keys used here. */
export async function signedSet(t) {
  const model = createEvidenceFsModel(), set = await frozenSet({ model }), trustKeys = [], retained = [];
  const { observeTestRunCommandForTests } = await import("../../../scripts/qualification-observe-command.mjs");
  for (const kind of ["r1", "r2", "plugin-regression:http-mcp", "plugin-regression:stdio"]) {
    if (kind.startsWith("plugin")) {
      const world = await pluginWorld(t, { model, set, kind: kind.split(":")[1] });
      const { observe, host } = await world.adapter(), attempt = world.attempt();
      await attempt.run(observe);
      attempt.check();
      trustKeys.push(...JSON.parse(host.trustBytes).keys);
    } else {
      const world = await observedCommand(kind), { observe, trustBytes } = await signedObserver(t, kind);
      for (const file of world.files) set.writeFile(join(sdk, file), world.model.read(join(sdk, file)));
      assert.equal(await observeTestRunCommandForTests(world.options, { ...world.context, fs: model.fs }, { fs: model.fs, observe }), 0);
      trustKeys.push(...JSON.parse(trustBytes).keys);
    }
    const bytes = model.read(join(set.evidenceDirectory, "runs/sample", resultFileName(kind)));
    model.seedFile(join(set.evidenceDirectory, "results", resultFileName(kind)), bytes);
    const record = set.records[kind] = JSON.parse(bytes);
    retained.push(record.testRun.suiteSha256 + ".json", record.testRun.reportSha256 + ".jsonl");
    for (const { name, sha256 } of record.evidence)
      retained.push(sha256 + { "observed-run": ".json", "runner-stderr": ".log", "resolution-log": ".jsonl" }[name]);
  }
  const entries = ["scripts/qualification-producer.mjs", "scripts/run-qualification.mjs", "scripts/qualification-observation.mjs"];
  const scratch = createScratchSdkRoot({ entries, trustKeys });
  t.after(scratch.remove);
  const [producer, { main }, { recheckObservedTestRun }] = await Promise.all(entries.map(scratch.importModule));
  /** Asserts that every retained file was read once per record and nothing was written, then clears the log. */
  const assertReads = () => {
    const reads = model.operations.filter(op => op.operation === "readFile" && op.path.includes("/test-runs/"));
    assert.deepEqual(reads.map(op => op.path).sort(), retained.map(file => join(set.evidenceDirectory, "test-runs", file)).sort());
    assert.deepEqual(writes(model), []);
    model.operations.length = 0;
  };
  model.operations.length = 0;
  return { model, set, producer, main, recheckObservedTestRun, assertReads };
}

/** Runs the manifest command and checks its one refusal line, its empty output and that nothing was written. */
export async function manifestRefusal({ main, model, set }, code) {
  const stdout = output(), stderr = output();
  const revisions = Object.entries(set.pluginRevisions).flatMap(([name, value]) => ["--plugin-revision", name + "=" + value]);
  assert.equal(await main(["produce-manifest", "--evidence", set.evidenceDirectory, "--provenance", set.provenancePath,
    "--receipts", set.receiptsDirectory, "--node-record", set.nodeRecordPath, ...revisions],
  { fs: model.fs, stdout, stderr, env: {}, execArgv: [] }), 1);
  assert.equal(stdout.text, "");
  const { message } = JSON.parse(stderr.text);
  assert.equal(stderr.text, JSON.stringify({ code, message }) + "\n");
  assert.deepEqual(writes(model), []);
  return message;
}
