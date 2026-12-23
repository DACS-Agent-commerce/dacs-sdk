import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import nodeModule, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs, resultFileName } from "../../scripts/produce-qualification-manifest.mjs";
import { QUALIFICATION_MANIFEST_SCHEMA, validateQualificationManifest } from "../../scripts/qualification-manifest.mjs";
import * as plugin from "../../scripts/qualification-plugin.mjs";
import { produceQualificationManifestForTests, readFrozenIdentities, recordBindings } from "../../scripts/qualification-producer.mjs";
import { QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_SUITE_MAX_ENTRIES } from "../../scripts/qualification-test-run.mjs";
import { recheckTestRunRecord } from "../../scripts/qualification-test-run-files.mjs";
import { RELEASE_COMMAND_OUTPUT_MAX_BYTES, runReleaseCommand } from "../../scripts/release-command.mjs";
import { main } from "../../scripts/run-qualification.mjs";
import { createEvidenceFsModel } from "./fixtures/evidence-fs-model.mjs";
import { frozenSet, REQUIRED_TEST_RUN_CHECK, testRunReport } from "./fixtures/qualification-fixtures.mjs";
import { createRunCommandRecorder } from "./fixtures/qualification-run-doubles.mjs";
import { pluginFixture } from "./fixtures/plugin-trees/fixture-tree.mjs";

const runTools = () => import("../../scripts/qualification-plugin-run.mjs");
const scripts = resolve(import.meta.dirname, "../../scripts");
const reporter = join(scripts, "qualification-test-reporter.mjs");
const recorder = join(scripts, "qualification-resolution-recorder.mjs");
const logInvalid = "plugin_regression_resolution_log_invalid";
const mismatch = "plugin_regression_sdk_mismatch";
const outside = "plugin_regression_outside_tree";
const unresolved = "plugin_regression_no_sdk_resolution";
const incomplete = "test_run_incomplete";
const failed = "plugin_regression_failed";
const env = { PATH: process.env.PATH, DACS_RELEASE_NODE_RPC_URL: "http://node.example/", DACS_RELEASE_SELLER_CLAIM: "sample",
  DACS_FIXTURE_REGISTER_CHECKS: "1" };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const emptyHash = hash("");
const line = value => JSON.stringify(value) + "\n";
const read = path => JSON.parse(readFileSync(path));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const entry = f => join(f.tree, f.file);
const directNames = f => Object.keys(f.manifest.dependencies).filter(name => f.archives.some(a => a.name === name));
const sdkLines = f => directNames(f).map(name => ({
  specifier: name, parent: entry(f), resolved: join(f.tree, "node_modules", name, "index.cjs"),
}));
const passedLines = f => f.suite.required.map(check => ({ ...check, outcome: "passed" }));
const report = (f, tests = passedLines(f)) => testRunReport(tests).toString().replaceAll(REQUIRED_TEST_RUN_CHECK.file, f.file);
const recordPath = f => join(f.options.evidence, "runs", f.options["run-id"], resultFileName(f.suite.kind));
const retained = (f, sha, ext = ".jsonl") => readFileSync(join(f.options.evidence, "test-runs", sha + ext));
const logLines = (f, record) => retained(f, record.evidence[1].sha256).toString().trimEnd().split("\n").map(row => JSON.parse(row));

function fixture(t, settings = {}, name = "http-mcp") {
  const root = mkdtempSync(join(tmpdir(), "plugin-check-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return pluginFixture(root, name, settings);
}

function attempt(f, settings) {
  const git = createRunCommandRecorder([...f.results, settings.listing ?? f.results[1], f.results[2]]);
  const { ports, events } = f.portsFor();
  const stdout = [], stderr = [], calls = [];
  const context = {
    env: { ...env, ...settings.env }, execArgv: [], now: f.now, nodePorts: ports, fs: settings.fs ?? nodeEvidenceFs,
    stdout: { write: text => stdout.push(text) }, stderr: { write: text => stderr.push(text) },
    async runCommand(command, args, options) {
      calls.push({ command, args, options });
      if (command === "git") return git.runCommand(command, args, options);
      if (command === "npm") return settings.build?.() ?? { exitCode: 0 };
      const { DACS_QUALIFICATION_RESOLUTION_LOG: log, DACS_QUALIFICATION_RECORDER_FAILURE: marker } = options.env;
      const paths = { log, marker, report: args[3].slice("--test-reporter-destination=".length) };
      if (settings.real) {
        settings.before?.(paths, options.env);
        const result = await runReleaseCommand(command, args, options);
        await settings.after?.(paths, options.env, result);
        return result;
      }
      writeFileSync(paths.report, settings.report ?? report(f));
      writeFileSync(log, settings.log ?? sdkLines(f).map(line).join(""));
      settings.edit?.(paths);
      return settings.result ?? { exitCode: 0 };
    },
  };
  return { context, calls, stdout, stderr, events };
}

async function invoke(f, settings = {}) {
  const run = attempt(f, settings);
  const argv = Object.entries(f.options).flatMap(([key, value]) => [value].flat().flatMap(item => ["--" + key, item]));
  const status = await main(["plugin", ...argv], run.context);
  const { code, starts = 1, builds = Number(Boolean(f.suite.build)) } = settings;
  assert.equal(status, code ? 1 : 0, run.stderr.join("") || run.stdout.join(""));
  assert.equal(run.calls.filter(c => c.command === "npm").length, builds);
  assert.equal(run.calls.filter(c => c.args[0] === "--test").length, starts);
  assert.equal(run.stdout.length, code ? 0 : 1);
  assert.equal(run.stderr.length, code ? 1 : 0);
  if (code) assert.equal(JSON.parse(run.stderr[0]).code, code, run.stderr[0]);
  else run.success = JSON.parse(run.stdout[0]);
  if (settings.model) return run;
  if (settings.conflict) return run;
  if (!starts && code !== "plugin_build_failed") {
    assert.equal(existsSync(recordPath(f)), false);
    return run;
  }
  const record = read(recordPath(f));
  assert.equal(record.status, code ? "failed" : "passed");
  assert.equal(record.authority, "fixture");
  assert.equal(record.testRun.requiredChecks, f.suite.required.length);
  assert.equal(record.kind, f.suite.kind);
  assert.equal(record.id, record.kind + ":" + f.options["run-id"]);
  if (code) assert.ok(record.cause.startsWith(code), record.cause);
  else assert.equal(record.cause, null);
  if (settings.detail) assert.equal(record.cause, (code + " (" + settings.detail + ")").slice(0, 512));
  return { ...run, record };
}

async function fixtureManifest(f, record) {
  const set = await frozenSet({ model: createEvidenceFsModel() });
  const identities = await readFrozenIdentities(set, set.fs);
  const { source, toolchain, archives, sbom, node, pluginRevisions } = identities;
  return Buffer.from(canonicalize({
    schema: QUALIFICATION_MANIFEST_SCHEMA, source, toolchain, node, pluginRevisions,
    packages: archives.map(archive => ({ ...archive, sbomSha256: sbom[archive.name].sbomSha256 })),
    dependencyGraphs: { ...set.graphs, ["plugin:" + f.plugin]: f.graphIdentity },
    results: [{ record, contentSha256: hash(canonicalize(record)) }],
  }));
}

test("a checked plugin tree runs its suite once through the command runner and records a fixture-authority result bound to the graph, revision, integrities and node identity", async t => {
  const f = await fixture(t);
  const { record, success, stdout, calls } = await invoke(f);
  assert.equal(calls.at(-1).options.cwd, f.tree);
  const { context } = attempt(f, {});
  const checked = await plugin.preflightPlugin(f.options, context);
  assert.deepEqual(record.bindings, JSON.parse(canonicalize(recordBindings(checked.identities, { "plugin:http-mcp": f.graphIdentity }))));
  assert.equal(record.bindings.nodeRecordSha256, f.observation.evidence.digest);
  assert.notEqual(record.bindings.nodeRecordSha256, hash(readFileSync(f.options["node-record"])));
  const suiteSha256 = hash(checked.suiteBytes), reportSha256 = hash(report(f));
  const resolutionLogSha256 = hash(sdkLines(f).map(line).join(""));
  assert.deepEqual(record.evidence, [{ name: "report", sha256: reportSha256 }, { name: "resolution-log", sha256: resolutionLogSha256 },
    { name: "suite", sha256: suiteSha256 }]);
  for (const { name, sha256 } of record.evidence) assert.equal(hash(retained(f, sha256, name === "suite" ? ".json" : ".jsonl")), sha256);
  const requiredChecks = f.suite.required.length;
  assert.deepEqual(record.testRun, { suiteSha256, reportSha256, requiredChecks, passedRequired: requiredChecks });
  assert.equal(recordPath(f), join(f.evidence, "runs/check/plugin-regression%3Ahttp-mcp.json"));
  assert.deepEqual(success, { kind: record.kind, id: record.id, recordSha256: hash(readFileSync(recordPath(f))),
    suiteSha256, reportSha256, resolutionLogSha256, requiredChecks, sdkResolutions: 2 });
  assert.deepEqual(stdout, [line(success)]);
  assert.deepEqual(await plugin.runPluginRegression(checked, f.options, context), success);
  const set = await frozenSet({ model: createEvidenceFsModel() });
  set.writeResult(record);
  await assert.rejects(produceQualificationManifestForTests(set, { fs: set.fs, invocationId: "fixture" }), { code: "result_authority_refused" });
});

test("a regression that times out or cannot start records failed with its own cause and no passing record", async t => {
  for (const [result, detail] of [[{ timedOut: true }, "timeout"], [{ signal: "SIGTERM" }, "signal:SIGTERM"],
    [{ cause: { code: "ENOENT" } }, "spawn:ENOENT"], [{ cause: { code: "output_oversized" }, signal: "SIGKILL" }, "output_oversized"],
    [{ cause: { code: "x".repeat(600) } }, "spawn:" + "x".repeat(600)]]) {
    const { record } = await invoke(await fixture(t), { result, detail, code: failed });
    if (detail.length > 512) assert.equal(record.cause.length, 512);
  }
});

test("the regression command comes from the suite with the qualification reporter and no name, skip or only pattern", async t => {
  const f = await fixture(t);
  const { calls } = await invoke(f, { edit: paths => { f.destination = paths.report; } });
  const { command, args, options } = calls.at(-1);
  assert.equal(command, process.execPath);
  assert.deepEqual(args, ["--test", "--test-concurrency=1", "--test-reporter=" + reporter,
    "--test-reporter-destination=" + f.destination, entry(f)]);
  assert.equal(options.cwd, f.tree);
  assert.equal(options.seconds, 1800);
  assert.equal(options.maxOutputBytes, RELEASE_COMMAND_OUTPUT_MAX_BYTES);
});

test("the regression environment drops the test context and loads only the recorder", async () => {
  const { regressionEnvironment } = await runTools();
  const runner = { pathDirectory: dirname(process.execPath) };
  const child = regressionEnvironment({ runner, tree: "/tree", logPath: "/log", failurePath: "/marker",
    env: { ...env, NODE_TEST_CONTEXT: "child", NODE_OPTIONS: "other", NODE_PATH: "other", PASSWORD: "example" } });
  assert.equal(child.NODE_TEST_CONTEXT, undefined);
  assert.equal(child.PASSWORD, undefined);
  assert.equal(child.NODE_PATH, "");
  assert.equal(child.NODE_OPTIONS, "--import=" + pathToFileURL(recorder).href);
  assert.equal(child.PATH, runner.pathDirectory + ":" + env.PATH);
  assert.equal(child.DACS_QUALIFICATION_TREE, "/tree");
  assert.equal(child.DACS_QUALIFICATION_RESOLUTION_LOG, "/log");
  assert.equal(child.DACS_QUALIFICATION_RECORDER_FAILURE, "/marker");
});

test("tsx-test starts the tree's own checked tsx and otherwise refuses plugin_runner_unavailable", async t => {
  const f = await fixture(t, { tsx: "checked" }, "stdio");
  const { calls } = await invoke(f);
  assert.equal(calls.at(-1).command, join(f.tree, "node_modules/tsx/cli.mjs"));
  for (const tsx of ["outside", "missing", "other"])
    await invoke(await fixture(t, { tsx }, "stdio"), { code: "plugin_runner_unavailable", starts: 0 });
  const { regressionRunner } = await runTools();
  f.lock.packages["node_modules/tsx"].name = "";
  await assert.rejects(async () => regressionRunner({ suite: f.suite, tree: f.tree, rootLock: f.lock, execPath: process.execPath }),
    error => error.code === "plugin_runner_unavailable" && error.cause?.code === "graph_entry_name_unknown");
});

test("a suite with unknown keys, an unknown runner, an unlisted required file or too many entries is refused before any command starts", async t => {
  const f = await fixture(t);
  for (const [reason, change] of [["unknown-key", { only: true }], ["runner-unknown", { runner: "other" }],
    ["required-file-unlisted", { files: ["elsewhere.mjs"] }],
    ["too-many-entries", { files: Array(QUALIFICATION_SUITE_MAX_ENTRIES).fill(f.file) }], ["oversized", {}]]) {
    const bytes = JSON.stringify({ ...f.suite, ...change }).padEnd(reason === "oversized" ? QUALIFICATION_SUITE_MAX_BYTES + 1 : 0);
    writeFileSync(join(f.tree, "qualification-suite.json"), bytes);
    const { calls } = await invoke(f, { code: "suite_invalid", starts: 0 });
    assert.equal(calls.filter(c => c.command !== "git").length, 0);
    await assert.rejects(plugin.preflightPlugin(f.options, attempt(f, {}).context), { code: "suite_invalid", reason });
  }
});

test("the plugin command module statically imports only Node builtins and the two light scripts, so the dispatcher loads without built output", () => {
  const source = readFileSync(join(scripts, "qualification-plugin.mjs"), "utf8");
  const imports = [...source.matchAll(/^import\s+(?:[^;]+?\s+from\s+)?["']([^"']+)["']/gm)].map(match => match[1]);
  assert.ok(imports.length > 0);
  for (const name of imports) assert.ok(name.startsWith("node:") || ["./release-command.mjs", "./qualification-mode-guard.mjs"].includes(name), name);
});

const buildOutput = ["dist"];
const buildTree = t => fixture(t, { buildOutput });
const sourceError = "plugin_tree_source_mismatch";

test("the post-build source check repeats the preflight's Git calls through the preflight's own reader, and a failed Git read refuses plugin_git_failed", async t => {
  const f = await buildTree(t);
  const { calls } = await invoke(f);
  assert.deepEqual(calls.map(c => c.command), ["git", "git", "git", "npm", "git", "git", process.execPath]);
  assert.deepEqual(calls.slice(4, 6), calls.slice(1, 3));
  assert.deepEqual(calls[4].args, ["-C", f.checkout, "ls-tree", "-r", "-z", f.revision, "--", f.folder]);
  for (const [listing, code] of [[{ stdout: f.listing.replace(f.file, "other.mjs") }, sourceError], [{ exitCode: 1 }, "plugin_git_failed"]]) {
    const before = readdirSync(tmpdir()).filter(name => name.startsWith("dacs-plugin-run-"));
    await invoke(await buildTree(t), { listing, code, starts: 0 });
    assert.deepEqual(readdirSync(tmpdir()).filter(name => name.startsWith("dacs-plugin-run-")), before);
  }
});

test("plugin wrapper records failed with the build's cause and starts no regression when the declared build fails, times out or cannot spawn", async t => {
  for (const [result, detail] of [[{ exitCode: 3 }, "exit:3"], [{ timedOut: true }, "timeout"], [{ cause: { code: "ENOENT" } }, "spawn:ENOENT"]]) {
    const f = await buildTree(t);
    const { record } = await invoke(f, { build: () => result, starts: 0, code: "plugin_build_failed", detail });
    assert.equal(record.testRun.reportSha256, emptyHash);
    assert.equal(record.evidence[1].sha256, emptyHash);
    assert.equal(record.testRun.passedRequired, 0);
    await assert.rejects(recheckTestRunRecord(record.kind, record, f.evidence), { code: incomplete, reason: "report-missing" });
    assert.deepEqual(validateQualificationManifest(await fixtureManifest(f, record)).results[0].record, record);
  }
});

test("plugin wrapper rechecks tracked source after build before starting regression", async t => {
  const f = await buildTree(t);
  await invoke(f, { code: sourceError, starts: 0, build: () => writeFileSync(entry(f), "changed") });
});

test("plugin wrapper rechecks the manifest and lock after build before starting regression", async t => {
  const f = await buildTree(t);
  await invoke(f, { code: sourceError, starts: 0, build: () => write(join(f.tree, "package.json"), { ...f.manifest, name: "other" }) });
  const g = await buildTree(t);
  await invoke(g, { code: "plugin_graph_mismatch", starts: 0, build() {
    g.lock.packages["node_modules/shared"].version = "1.1.0";
    write(join(g.tree, "package-lock.json"), g.lock);
  } });
  const both = await buildTree(t);
  await invoke(both, { code: "plugin_graph_mismatch", starts: 0, build() {
    both.lock.packages["node_modules/shared"].version = "1.1.0";
    for (const dir of [both.tree, both.receipt]) write(join(dir, "package-lock.json"), both.lock);
  } });
  const h = await buildTree(t);
  await invoke(h, { code: "plugin_graph_mismatch", starts: 0, build: () => rmSync(join(h.receipt, "package-lock.json")) });
});

test("plugin wrapper rebuilds declared output and refuses a run with no direct SDK resolution", async t => {
  const f = await buildTree(t);
  const output = join(f.tree, "dist");
  mkdirSync(output);
  writeFileSync(join(output, "old"), "old");
  const sibling = join(f.root, "dist");
  mkdirSync(sibling);
  await invoke(f, { code: unresolved, log: line({ specifier: "shared", parent: entry(f), resolved: join(f.tree, "node_modules/shared/index.js") }),
    build() {
      assert.equal(existsSync(output), false);
      assert.ok(existsSync(sibling));
      mkdirSync(output);
      writeFileSync(join(output, "new"), "new");
    } });
  assert.equal(readFileSync(join(output, "new"), "utf8"), "new");
});

test("plugin wrapper deletes only the declared build output folders and refuses a linked one", async t => {
  const { resetBuildOutput } = await runTools();
  const { tree } = await buildTree(t);
  for (const folder of ["dist", "sibling"]) mkdirSync(join(tree, folder));
  await resetBuildOutput(tree, buildOutput);
  assert.deepEqual(readdirSync(tree).filter(name => ["dist", "node_modules", "sibling"].includes(name)), ["node_modules", "sibling"]);
  symlinkSync(join(tree, "sibling"), join(tree, "dist"));
  for (const path of ["dist", "node_modules", "package.json"])
    await assert.rejects(resetBuildOutput(tree, [path]), { code: sourceError, detail: { reason: "build-output-invalid" } });
  assert.ok(existsSync(join(tree, "dist")));
});

test("the build and regression children receive neither the node address nor the seller claim", async t => {
  const f = await buildTree(t);
  const { calls, events } = await invoke(f);
  assert.deepEqual(calls[3].args, ["run", "build"]);
  assert.equal(calls[3].options.cwd, f.tree);
  assert.equal(calls[3].options.seconds, 1800);
  for (const { options } of [calls[3], calls.at(-1)]) {
    assert.equal(options.env.DACS_RELEASE_NODE_RPC_URL, undefined);
    assert.equal(options.env.DACS_RELEASE_SELLER_CLAIM, undefined);
  }
  assert.ok(JSON.stringify(events).includes(env.DACS_RELEASE_NODE_RPC_URL));
});

test("a repeated run id with a different outcome is refused and the first record stays", async t => {
  const f = await fixture(t);
  const first = await invoke(f), bytes = readFileSync(recordPath(f));
  assert.deepEqual((await invoke(f)).success, first.success);
  await invoke(f, { result: { exitCode: 2 }, code: "run_record_conflict", conflict: true });
  assert.deepEqual(readFileSync(recordPath(f)), bytes);
});

test("each run uses a new private run directory outside the tree and the checkout, and a repeated run id never reads earlier log lines", async t => {
  const f = await fixture(t);
  const dirs = [];
  function edit({ log }) {
    const dir = dirname(log);
    assert.equal(dirname(dir), tmpdir());
    assert.equal(statSync(dir).mode & 0o077, 0);
    for (const folder of [f.tree, f.checkout]) assert.ok(relative(folder, dir).startsWith("../"));
    dirs.push(dir);
  }
  await invoke(f, { edit });
  await invoke(f, { edit, log: "", conflict: true, code: "run_record_conflict" });
  assert.notEqual(dirs[0], dirs[1]);
  assert.ok(dirs.every(dir => !existsSync(dir)));
  const { context } = attempt(f, { log: "" });
  const checked = await plugin.preflightPlugin(f.options, context);
  await assert.rejects(plugin.runPluginRegression(checked, f.options, context), error => error.code === "run_record_conflict" && error.cause?.code === logInvalid && error.cause.detail === "empty");
});

test("a run directory inside the tree or checkout, or a log file that already exists, is refused before any command starts", async t => {
  const f = await fixture(t);
  const previous = process.env.TMPDIR;
  const refused = { code: "plugin_run_directory_invalid", starts: 0 };
  try {
    for (const folder of [f.checkout, f.tree]) {
      process.env.TMPDIR = folder;
      const before = readdirSync(folder);
      await invoke(f, refused);
      assert.deepEqual(readdirSync(folder), before);
    }
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  const create = fsPromises.mkdtemp;
  let directory;
  const mock = t.mock.method(fsPromises, "mkdtemp", async prefix => {
    directory = await create(prefix);
    writeFileSync(join(directory, "resolution.jsonl"), "existing");
    return directory;
  });
  syncBuiltinESMExports();
  try { await invoke(f, refused); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(directory && !existsSync(directory));
});

async function modeled(t) {
  const f = await fixture(t), model = createEvidenceFsModel();
  const set = await frozenSet({ model });
  const evidence = set.evidenceDirectory;
  for (const file of readdirSync(f.receipt))
    set.writeFile(join(evidence, "graphs/plugin-http-mcp", file), readFileSync(join(f.receipt, file)));
  Object.assign(f.options, { evidence, provenance: set.provenancePath, "node-record": set.nodeRecordPath });
  const fs = { ...model.fs };
  for (const operation of ["lstat", "open"])
    fs[operation] = (path, ...args) => (path === "/work" || path.startsWith("/work/") ? model.fs : nodeEvidenceFs)[operation](path, ...args);
  return { f, model, fs, evidence };
}

test("a crash before the run record leaves retained files and no record, and a rerun with the same run id publishes it", async t => {
  const { f, model, fs, evidence } = await modeled(t);
  model.intercept = (op, path) => { if (op === "link" && path === recordPath(f)) throw model.kill(); };
  await invoke(f, { model, fs, code: "evidence_write_failed" });
  model.powerLoss();
  model.intercept = undefined;
  const files = model.listDurable(join(evidence, "test-runs"));
  const retainedNames = [hash(readFileSync(join(f.tree, "qualification-suite.json"))) + ".json",
    hash(report(f)) + ".jsonl", hash(sdkLines(f).map(line).join("")) + ".jsonl"];
  // The directory sync precedes removal of the last temporary name.
  assert.deepEqual(files.filter(name => !name.startsWith(".staging-")), retainedNames.sort());
  for (const name of files.filter(name => name.startsWith(".staging-")))
    assert.equal(hash(await fs.readFile(join(evidence, "test-runs", name), 32768)), hash(sdkLines(f).map(line).join("")));
  assert.deepEqual(model.listDurable(dirname(recordPath(f))), []);
  const { success } = await invoke(f, { model, fs });
  assert.equal(hash(await fs.readFile(recordPath(f), 32768)), success.recordSha256);
});

test("a failure publishing any retained file leaves no run record", async t => {
  for (const target of [1, 2, 3]) {
    const { f, model, fs } = await modeled(t);
    let links = 0;
    model.intercept = (op, path) => {
      if (op === "link" && path.includes("/test-runs/") && ++links === target) throw new Error("write failed");
    };
    await invoke(f, { model, fs, code: "evidence_write_failed" });
    assert.equal(links, target);
    assert.equal(model.operations.some(op => op.path === recordPath(f)), false);
  }
});

test("a plugin with two reviewed direct SDK dependencies where only one is resolved is refused with plugin_regression_no_sdk_resolution and no passing record", async t => {
  const f = await fixture(t);
  const [first, second] = sdkLines(f);
  assert.ok(second);
  await invoke(f, { log: line(first), code: unresolved, detail: second.specifier });
});

test("a resolution log that is empty, truncated, not JSON or one byte over 32 MiB ends failed with plugin_regression_resolution_log_invalid and no passing record", async t => {
  for (const [log, detail] of [["", "empty"], ["{", "truncated"], ["bad\n", "not-json"], ["{}\n", "malformed"],
    [Buffer.alloc(RELEASE_COMMAND_OUTPUT_MAX_BYTES + 1), "oversized"]])
    await invoke(await fixture(t), { log, code: logInvalid, detail });
  for (const file of ["log", "report"]) for (const type of ["missing", "directory", "link"]) {
    const f = await fixture(t);
    const { record } = await invoke(f, { code: file === "log" ? logInvalid : incomplete,
      detail: file === "log" ? "empty" : "report-missing", edit(paths) {
        rmSync(paths[file]);
        if (type === "directory") mkdirSync(paths[file]);
        if (type === "link") symlinkSync(entry(f), paths[file]);
      } });
    assert.equal(record.evidence[Number(file === "log")].sha256, emptyHash);
  }
});

test("a report one byte over 32 MiB fails with no passed checks even with a valid log", async t => {
  const f = await fixture(t);
  const { record } = await invoke(f, { report: Buffer.alloc(32 * 1024 * 1024 + 1), code: incomplete, detail: "report-oversized" });
  assert.equal(record.testRun.passedRequired, 0);
  assert.equal(record.testRun.reportSha256, emptyHash);
  assert.equal(record.evidence[1].sha256, hash(sdkLines(f).map(line).join("")));
});

test("a recorder refusal marker ends failed with plugin_regression_resolution_log_invalid even when the regression exits 0 with a complete report and a valid log", async t => {
  for (const type of ["file", "directory", "link", "nonzero"]) {
    const f = await fixture(t);
    await invoke(f, { code: logInvalid, detail: "recorder-refused", result: { exitCode: type === "nonzero" ? 1 : 0 }, edit({ marker }) {
      if (type === "directory") mkdirSync(marker);
      else if (type === "link") symlinkSync(entry(f), marker);
      else writeFileSync(marker, "refused");
    } });
  }
  await invoke(await fixture(t));
});

test("a failed record keeps the real passed count of an incomplete report, and no count call throws", async t => {
  const f = await fixture(t, { checks: true });
  const [one, two, three] = passedLines(f);
  const partial = line(one) + line(two);
  const cases = [
    [{ report: partial }, 2], [{ report: partial, result: { exitCode: 3 }, code: failed, detail: "exit:3" }, 2],
    [{ report: report(f, [one, two, { ...three, outcome: "skipped" }]), detail: "required-not-passed" }, 2],
    [{ report: partial + line(three).slice(0, -2) }, 2], [{ report: partial + line(one) + "bad\n" }, 1],
    [{ report: partial + line({ ...three, extra: true }) }, 2], [{ report: "" }, 0], [{ log: "", code: logInvalid }, 3],
  ];
  for (const [index, [settings, count]] of cases.entries()) {
    f.options["run-id"] = "count-" + index;
    const { record } = await invoke(f, { code: incomplete, ...settings });
    assert.equal(record.testRun.requiredChecks, 3);
    assert.equal(record.testRun.passedRequired, count);
    assert.ok(validateQualificationManifest(await fixtureManifest(f, record)));
  }
  const { countPassedRequired } = await runTools();
  assert.equal(countPassedRequired(f.suite, partial), 0);
});

const cases = ["candidate", "stale", "nested", "deep", "bin", "linked", "self", "unlisted", "bundled", "alias"];
const codeFor = scenario => scenario === "candidate" ? undefined : ["stale", "outside"].includes(scenario) ? outside : mismatch;

async function writtenCases(t) {
  const { assertResolutionsAdmitted } = await runTools();
  for (const name of ["http-mcp", "stdio"]) for (const scenario of [...cases, "outside"]) {
    const f = await fixture(t, { scenario }, name);
    const log = join(f.root, "log.jsonl");
    function admit(rows) {
      writeFileSync(log, rows.map(line).join(""));
      return assertResolutionsAdmitted({ logBytes: readFileSync(log), tree: f.tree, rootManifest: f.manifest,
        rootLock: f.lock, admittedArchives: f.archives, suiteFiles: f.suite.files });
    }
    const sdk = sdkLines(f);
    const target = { parent: entry(f), ...f.target };
    if (scenario !== "candidate") {
      assert.throws(() => admit([...sdk, target]), { code: codeFor(scenario) }, name + " " + scenario);
      if (scenario === "unlisted") {
        const manifest = join(dirname(target.resolved), "package.json");
        write(manifest, { name: "other" });
        assert.deepEqual(admit([...sdk, target]), { sdkResolutions: sdk.length });
        writeFileSync(manifest, JSON.stringify({ name: "other" }).padEnd(256 * 1024 + 1));
        assert.throws(() => admit([...sdk, target]), { code: mismatch });
        rmSync(manifest);
        assert.throws(() => admit([...sdk, target]), { code: mismatch });
      }
      continue;
    }
    const sibling = join(scripts, "qualification-test-run.mjs");
    const ignored = [{ parent: reporter, resolved: sibling }, { parent: sibling, resolved: reporter }, { parent: null, resolved: sibling }]
      .map(row => ({ ...row, specifier: row.resolved }));
    assert.deepEqual(admit([...sdk, ...ignored]), { sdkResolutions: sdk.length });
    for (const parent of [entry(f), f.tree])
      assert.throws(() => admit([...sdk, { parent, specifier: pathToFileURL(recorder).href, resolved: recorder }]), { code: outside });
    for (const specifier of [entry(f), pathToFileURL(entry(f)).href])
      assert.throws(() => admit([...sdk, { parent: null, specifier, resolved: sibling }]), { code: outside });
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const other = f.archives.find(archive => !directNames(f).includes(archive.name)).name;
      f.manifest[section] ??= {};
      f.manifest[section][other] = "*";
      assert.throws(() => admit(sdk), { code: unresolved, detail: other });
      delete f.manifest[section][other];
    }
  }
}

const hasHooks = typeof nodeModule.registerHooks === "function";
let proof;
function replacementProof(t) {
  proof ??= (async () => {
    const [major, minor] = process.versions.node.split(".").map(Number);
    assert.equal(hasHooks, major >= 24 || major === 23 && minor >= 5 || major === 22 && minor >= 15);
    const f = await fixture(t, { scenario: "candidate" });
    await invoke(f, { real: true, code: logInvalid, detail: "recorder-refused", before(paths, child) {
      if (hasHooks) {
        const disable = "import modules from 'node:module'; delete modules.registerHooks";
        child.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(disable) + " " + child.NODE_OPTIONS;
      }
    }, after({ marker, log }) {
      assert.equal(readFileSync(marker, "utf8"), "hooks-unavailable");
      assert.equal(statSync(log).size, 0);
    } });
    await writtenCases(t);
  })();
  return proof;
}

function hookTest(title, body) {
  test(title, async t => {
    if (hasHooks) await body(t);
    else {
      t.diagnostic(process.version + " runs the replacement proof for missing module hooks");
      await replacementProof(t);
    }
  });
}

test("without module hooks the recorder refuses every run and no run is recorded as passed, and each admission case is still judged from a written log", replacementProof);

hookTest("resolution admission passes the candidate copies and refuses a stale checkout module, a nested copy, a bin copy, a linked scope, a self-named tree root, an unlisted copy, a bundled old copy and an alias to a non-admitted copy", async t => {
  for (const scenario of cases) for (const load of ["import", "require"]) {
    const f = await fixture(t, { scenario });
    const { record } = await invoke(f, { real: true, code: codeFor(scenario),
      env: { DACS_FIXTURE_LOAD: load, DACS_FIXTURE_SPECIFIER: f.target.specifier } });
    const rows = logLines(f, record);
    assert.ok(rows.some(row => row.resolved === f.target.resolved && row.parent === entry(f)), scenario + " " + load);
    assert.equal(record.testRun.passedRequired, 1);
    if (scenario === "candidate") assert.deepEqual(new Set(rows.map(row => row.resolved)), new Set(sdkLines(f).map(row => row.resolved)));
  }
});

hookTest("real runner controls: a complete suite records passed, and skipped tests, unregistered checks and a clean exit with no report each record failed with their required counts", async t => {
  for (const [skip, passed] of [["", 3], ["all", 0], ["one", 2], ["unregistered", 0]]) {
    const f = await fixture(t, { scenario: "candidate", checks: true });
    const { record } = await invoke(f, { real: true, code: skip ? incomplete : undefined,
      env: { DACS_FIXTURE_SKIP: skip, DACS_FIXTURE_REGISTER_CHECKS: skip === "unregistered" ? "0" : "1" } });
    assert.equal(record.testRun.passedRequired, passed);
    assert.equal(record.testRun.suiteSha256, hash(readFileSync(join(f.tree, "qualification-suite.json"))));
    assert.equal(record.testRun.reportSha256, hash(retained(f, record.testRun.reportSha256)));
  }
  const stdio = await fixture(t, { tsx: "checked" }, "stdio");
  const { record } = await invoke(stdio, { real: true, code: incomplete, detail: "report-missing" });
  assert.equal(record.testRun.reportSha256, emptyHash);
  assert.equal(record.testRun.passedRequired, 0);
});

hookTest("a resolution made from the reporter or its sibling scripts is not judged and the run still passes", async t => {
  const f = await fixture(t, { scenario: "candidate" });
  const sibling = join(f.checkout, "sibling.mjs"), wrapper = join(f.checkout, "wrapper.mjs");
  writeFileSync(sibling, "export default 1");
  writeFileSync(wrapper, 'import "./sibling.mjs";');
  const { record } = await invoke(f, { real: true, async after(paths, child) {
    const result = await runReleaseCommand(process.execPath, [wrapper], { cwd: f.tree, env: child, seconds: 30 });
    assert.equal(result.exitCode, 0, result.stderr);
  } });
  assert.ok(logLines(f, record).some(row => row.parent === wrapper && row.resolved === sibling));
});

hookTest("a tree file that imports outside the tree is refused with plugin_regression_outside_tree", async t => {
  const f = await fixture(t, { scenario: "outside" });
  const { record } = await invoke(f, { real: true, code: outside, env: { DACS_FIXTURE_SPECIFIER: f.target.specifier } });
  assert.equal(record.testRun.passedRequired, 1);
});

hookTest("a recorder that cannot open or cannot append the resolution log ends failed with plugin_regression_resolution_log_invalid", async t => {
  assert.ok(existsSync("/dev/full"));
  for (const reason of ["open", "append"]) {
    const f = await fixture(t, { scenario: "candidate" });
    await invoke(f, { real: true, code: logInvalid, detail: "recorder-refused", before({ log }) {
      rmSync(log);
      if (reason === "open") mkdirSync(log);
      else symlinkSync("/dev/full", log);
    }, after({ marker }) { assert.equal(readFileSync(marker, "utf8"), reason); } });
  }
});

hookTest("the recorder writes each distinct resolution once, changes nothing about resolution and skips plain tree imports", async t => {
  const f = await fixture(t, { scenario: "outside" });
  const { record } = await invoke(f, { real: true, code: outside, env: { DACS_FIXTURE_SPECIFIER: f.target.specifier } });
  const rows = logLines(f, record);
  assert.equal(new Set(rows.map(line)).size, rows.length);
  const [sdk, client] = sdkLines(f);
  const expected = [{ ...sdk, specifier: "./node_modules/@kynesyslabs/dacs/index.cjs" },
    client, { parent: entry(f), ...f.target }, sdk];
  assert.deepEqual(rows.filter(row => row.parent !== null), expected);
  // Loading CommonJS through import can resolve the same absolute filename again without a parent.
  for (const row of rows.filter(row => row.parent === null)) {
    assert.equal(row.specifier, row.resolved);
    assert.ok(expected.some(item => item.resolved === row.resolved));
  }
  assert.ok(rows.every(row => row.resolved !== reporter && row.resolved !== entry(f) && !row.specifier.startsWith("node:")));
});

test("the plugin fixture regression files are not selected by any test command of the repository", () => {
  const root = resolve(scripts, "..");
  const commands = Object.values(read(join(root, "package.json")).scripts);
  const includes = readFileSync(join(root, "vitest.config.ts"), "utf8").match(/include:\s*\[([^\]]+)\]/)[1];
  const globs = [...commands, includes].flatMap(command => command.match(/[\w.*?/-]*[*?][\w.*?/-]*/g) ?? []);
  assert.ok(globs.includes("test/**/*.test.ts") && globs.includes("test/scripts/release-*.test.mjs"));
  for (const glob of globs) {
    const pattern = new RegExp("^" + glob.replaceAll(".", "\\.").replaceAll("**/", "(?:.*/)?")
      .replace(/(?<!\.)\*/g, "[^/]*") + "$");
    for (const [shape, ext] of [["http-mcp", "mjs"], ["stdio", "ts"]]) {
      const file = "test/scripts/fixtures/plugin-trees/" + shape + "-shape/regression.fixture-regression." + ext;
      assert.equal(pattern.test(file), false, glob);
    }
  }
});
