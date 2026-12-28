import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import files from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { nodeEvidenceFs } from "../../scripts/produce-qualification-manifest.mjs";
import { QualificationRunError } from "../../scripts/qualification-mode-guard.mjs";
import * as plugin from "../../scripts/qualification-plugin.mjs";
import { assertResolutionsAdmitted, countPassedRequired, regressionEnvironment, regressionRunner } from "../../scripts/qualification-plugin-run.mjs";
import { QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_SUITE_MAX_ENTRIES } from "../../scripts/qualification-test-run.mjs";
import { RELEASE_COMMAND_OUTPUT_MAX_BYTES } from "../../scripts/release-command.mjs";
import { hasHooks, pluginWorld, shippedPlugin } from "./fixtures/observed-command.fixture.mjs";
import { passingReport } from "./fixtures/observed-runner.fixture.mjs";
import { createRunCommandRecorder } from "./fixtures/qualification-run-doubles.mjs";
import { pluginFixture } from "./fixtures/plugin-trees/fixture-tree.mjs";

const scripts = resolve(import.meta.dirname, "../../scripts");
const reporter = join(scripts, "qualification-test-reporter.mjs");
const recorder = join(scripts, "qualification-resolution-recorder.mjs");
const logInvalid = "plugin_regression_resolution_log_invalid";
const mismatch = "plugin_regression_sdk_mismatch";
const outside = "plugin_regression_outside_tree";
const unresolved = "plugin_regression_no_sdk_resolution";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const line = value => JSON.stringify(value) + "\n";
const read = path => JSON.parse(readFileSync(path));

async function fixture(t, settings = {}, name = "http-mcp") {
  const root = mkdtempSync(join(tmpdir(), "plugin-check-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const value = await pluginFixture(root, name, settings);
  value.options.receipts = join(root, "receipts");
  return value;
}

test("the plugin command module statically imports only Node builtins and the two light scripts, so the dispatcher loads without built output", () => {
  const source = readFileSync(join(scripts, "qualification-plugin.mjs"), "utf8");
  const imports = [...source.matchAll(/^import\s+(?:[^;]+?\s+from\s+)?["']([^"']+)["']/gm)].map(match => match[1]);
  assert.ok(imports.length > 0);
  for (const name of imports) assert.ok(name.startsWith("node:") || ["./release-command.mjs", "./qualification-mode-guard.mjs"].includes(name), name);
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

test("the plugin command observes a checked tree once and prints the signed production record receipt", async t => {
  await shippedPlugin(t);
  if (!await hasHooks(t)) return;
  const world = await pluginWorld(t), { observe, calls } = await world.adapter();
  const attempt = world.attempt(), checked = await attempt.preflight();
  const result = await attempt.run(observe, checked);
  attempt.check();
  assert.equal(calls.length, 1);
  assert.equal(world.record().authority, "production");
  assert.deepEqual(world.record().bindings, world.set.bindings);
  assert.deepEqual(result, { recordPath: world.path, recordSha256: hash(world.model.read(world.path)) });
  assert.equal(attempt.context.stdout.text, result.recordSha256 + "  " + world.path + "\n");
});

test("a failed start or process exit records the observer refusal and no passing result", async t => {
  for (const reason of ["process-exit", "runner-invocation"]) {
    const world = await pluginWorld(t), attempt = world.attempt();
    const error = Object.assign(new QualificationRunError("test_run_unobserved", reason), { reason });
    await assert.rejects(attempt.run(() => { throw error; }), cause => cause === error);
    attempt.check();
    assert.equal(world.record().cause, "test_run_unobserved (" + reason + ")");
    assert.equal(world.record().status, "failed");
    assert.equal(world.record().authority, "fixture");
    assert.equal(world.record().testRun.passedRequired, 0);
    assert.equal(attempt.context.stdout.text, "");
  }
});

test("a failed record publication preserves the original refusal", async t => {
  const world = await pluginWorld(t), error = new QualificationRunError("test_run_unobserved", "refused");
  const attempt = world.attempt();
  world.model.intercept = (op, path) => { if (op === "link" && path === world.path) throw new Error("link"); };
  await assert.rejects(attempt.run(() => { throw error; }), cause => cause.code === "evidence_write_failed" && cause.cause === error);
  attempt.check();
  assert.throws(world.record);
  world.model.intercept = undefined;
  const repeat = world.attempt();
  await assert.rejects(repeat.run(() => { throw error; }), cause => cause === error);
  repeat.check();
  assert.equal(world.record().status, "failed");
});

// The observer sends its prepare step through the same launcher. This makes the child folders and passes on only the run call.
const runLauncher = onRun => async spec => {
  if (spec.command === "prepare") for (const path of spec.args) await files.mkdir(path, { mode: 0o700 });
  else return onRun(spec);
  return { exitCode: 0, signal: null, timedOut: false, cause: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
};

test("the regression command comes from the suite with the qualification reporter and no name, skip or only pattern", async t => {
  const world = await pluginWorld(t), { host, input, observe, checked } = await world.adapter();
  const calls = [];
  host.launcher = runLauncher(spec => {
    calls.push(spec);
    return { exitCode: 0, signal: null, timedOut: false, cause: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  });
  await assert.rejects(observe(input), { code: "test_run_incomplete" });
  assert.equal(calls.length, 1);
  const [{ command, args, cwd, seconds }] = calls;
  assert.equal(cwd, checked.tree);
  assert.equal(command, process.execPath);
  assert.equal(seconds, 1800);
  assert.deepEqual(args, ["--test", "--test-concurrency=1", "--test-reporter=" + reporter,
    "--test-reporter-destination=stdout", ...checked.suite.files.map(file => join(cwd, file))]);
});

test("the regression environment drops the test context and loads only the recorder", async t => {
  const world = await pluginWorld(t), helper = t.mock.fn(regressionEnvironment);
  const { host, input, observe } = await world.adapter({ pluginDeps: { regressionEnvironment: helper } });
  let child;
  host.launcher = runLauncher(({ env }) => { child = env; return { exitCode: 1 }; });
  await assert.rejects(observe(input), { reason: "process-exit" });
  const { result, arguments: [args] } = helper.mock.calls[0];
  assert.deepEqual(result, { ...args.env, PATH: args.runner.pathDirectory + ":" + args.env.PATH,
    DACS_QUALIFICATION_TREE: args.tree, DACS_QUALIFICATION_RESOLUTION_LOG: args.logPath,
    DACS_QUALIFICATION_RECORDER_FAILURE: args.failurePath, NODE_OPTIONS: "--import=" + pathToFileURL(recorder).href,
    NO_COLOR: "1", NODE_PATH: "", npm_config_userconfig: "/dev/null" });
  assert.deepEqual(child, { ...args.env, NODE_OPTIONS: result.NODE_OPTIONS, DACS_QUALIFICATION_RESOLUTION_SOCKET: args.logPath,
    DACS_QUALIFICATION_RECORDER_FAILURE: args.failurePath });
  assert.equal(child.NODE_TEST_CONTEXT, undefined);
});

async function beforeObservation(f, code, reason) {
  const { calls, runCommand } = createRunCommandRecorder([...f.results, ...f.results.slice(1)]);
  const context = { fs: nodeEvidenceFs, now: f.now, nodePorts: f.portsFor().ports, runCommand, execArgv: [],
    env: { DACS_RELEASE_NODE_RPC_URL: "http://node.example/", DACS_RELEASE_SELLER_CLAIM: "sample" } };
  await assert.rejects(plugin.pluginCommand.run(f.options, context), reason ? { code, reason } : { code });
  assert.ok(calls.every(call => call.command === "git"));
}

test("tsx-test selects the tree's own checked tsx and otherwise refuses plugin_runner_unavailable", async t => {
  const f = await fixture(t, { tsx: "checked" }, "stdio");
  const select = () => regressionRunner({ suite: f.suite, tree: f.tree, rootLock: f.lock, execPath: process.execPath });
  assert.equal(select().executable, join(f.tree, "node_modules/tsx/cli.mjs"));
  for (const tsx of ["outside", "missing", "other"])
    await beforeObservation(await fixture(t, { tsx }, "stdio"), "plugin_runner_unavailable");
  f.lock.packages["node_modules/tsx"].name = "";
  assert.throws(select, error => error.code === "plugin_runner_unavailable" && error.cause?.code === "graph_entry_name_unknown");
});

test("a suite with unknown keys, an unknown runner, an unlisted required file or too many entries is refused before any command starts", async t => {
  const f = await fixture(t);
  for (const [reason, change] of [["unknown-key", { only: true }], ["runner-unknown", { runner: "other" }],
    ["required-file-unlisted", { files: ["elsewhere.mjs"] }],
    ["too-many-entries", { files: Array(QUALIFICATION_SUITE_MAX_ENTRIES).fill(f.file) }], ["oversized", {}]]) {
    const bytes = JSON.stringify({ ...f.suite, ...change }).padEnd(reason === "oversized" ? QUALIFICATION_SUITE_MAX_BYTES + 1 : 0);
    writeFileSync(join(f.tree, "qualification-suite.json"), bytes);
    await beforeObservation(f, "suite_invalid", reason);
  }
});

test("the source recheck repeats the preflight Git calls and preserves a failed Git read", async t => {
  for (const failing of [false, true]) {
    const world = await pluginWorld(t);
    if (failing) world.git.recheck[0] = { exitCode: 1 };
    const attempt = world.attempt(), checked = await attempt.preflight(), spy = t.mock.fn(() => { throw new QualificationRunError("test_run_unobserved", "stop"); });
    await assert.rejects(attempt.run(spy, checked), { code: failing ? "plugin_git_failed" : "test_run_unobserved" });
    attempt.check(failing ? 4 : undefined);
    assert.equal(spy.mock.callCount(), Number(!failing));
    assert.deepEqual(attempt.calls.slice(3, 5).map(c => c.args), world.git.preflightArgs.slice(1, failing ? 2 : 3));
    assert.ok(attempt.context.events.length);
  }
});

test("a failed record keeps the real passed count of an incomplete report, and no count call throws", async t => {
  for (const reason of ["required-not-passed", "counts-mismatch", "resolution-mismatch", "report-oversized"]) {
    const world = await pluginWorld(t), attempt = world.attempt(), checked = await attempt.preflight();
    const { suite } = checked;
    const complete = passingReport(suite).toString();
    const partial = complete.replace('"passed"', '"skipped"').replace('"passed":2', '"passed":1').replace('"skipped":0', '"skipped":1');
    const reportBytes = reason === "report-oversized" ? Buffer.alloc(RELEASE_COMMAND_OUTPUT_MAX_BYTES + 1) :
      Buffer.from(reason === "required-not-passed" ? partial : complete);
    const observe = () => {
      if (reason === "resolution-mismatch") throw Object.assign(new QualificationRunError("test_run_unobserved", reason), { reason });
      return { reportBytes, resolutionBytes: Buffer.from("log"), counts: { requiredChecks: 2, passedRequired: 1 } };
    };
    await assert.rejects(attempt.run(observe, checked), { reason });
    attempt.check();
    const record = world.record();
    assert.equal(record.status, "failed");
    assert.equal(record.authority, "fixture");
    const count = reason === "resolution-mismatch" ? 0 : countPassedRequired(suite, reportBytes);
    assert.equal(count, { "required-not-passed": 1, "counts-mismatch": 2, "resolution-mismatch": 0, "report-oversized": 0 }[reason]);
    assert.deepEqual(record.testRun, { requiredChecks: 2, passedRequired: count, suiteSha256: hash(checked.suiteBytes),
      reportSha256: hash(reason === "resolution-mismatch" ? "" : reportBytes) });
    assert.equal(countPassedRequired(suite, Buffer.from("invalid")), 0);
  }
});

test("empty, truncated, non-JSON and oversized resolution logs are refused", () => {
  for (const logBytes of [Buffer.alloc(0), Buffer.from("{}"), Buffer.from("bad\n"), Buffer.alloc(RELEASE_COMMAND_OUTPUT_MAX_BYTES + 1)])
    assert.throws(() => assertResolutionsAdmitted({ logBytes, rootManifest: {}, admittedArchives: [] }), { code: logInvalid });
});

test("real runner controls record only a complete suite as passed", async t => {
  if (!await hasHooks(t)) return;
  for (const variant of [undefined, "skip-one", "unregistered", "no-report"]) {
    const world = await pluginWorld(t, { variant }), { observe } = await world.adapter(), attempt = world.attempt();
    if (variant) await assert.rejects(attempt.run(observe), { code: "test_run_incomplete" });
    else await attempt.run(observe);
    attempt.check();
    const { testRun, status, authority } = world.record();
    assert.equal(status, variant ? "failed" : "passed");
    assert.equal(authority, variant ? "fixture" : "production");
    assert.equal(testRun.passedRequired, variant ? 0 : 2);
    assert.equal(testRun.requiredChecks, 2);
  }
});

async function observedPublication(t) {
  const world = await pluginWorld(t), { observe } = await world.adapter();
  let observed;
  async function publish(replay = observed) {
    const attempt = world.attempt();
    try { return await attempt.run(async input => replay ?? (observed = await observe(input))); }
    finally { attempt.check(); }
  }
  // The five retained files in the order they are published.
  const retained = () => Object.entries({ suite: ".json", report: ".jsonl", stderr: ".log", resolution: ".jsonl", proof: ".json" })
    .map(([name, extension]) => hash(observed[name + "Bytes"]) + extension);
  return { ...world, publish, retained };
}

test("a repeated run id with a different outcome is refused and the first record stays", async t => {
  if (!await hasHooks(t)) return;
  const world = await observedPublication(t), { model, path, publish } = world;
  let linked = false;
  model.intercept = (op, target) => {
    if (linked && op === "fsync") throw new Error("sync");
    if (op === "link" && target === path) linked = true;
  };
  await assert.rejects(publish(), { code: "evidence_sync_failed" });
  model.intercept = undefined;
  const first = model.read(path);
  const result = await publish();
  assert.equal(result.recordSha256, hash(first));
  await assert.rejects(world.attempt().run(() => { throw new QualificationRunError("test_run_unobserved", "stop"); }), { code: "run_record_conflict" });
  assert.deepEqual(model.read(path), first);
});

test("a crash before the run record leaves retained files and no record, and a rerun with the same run id publishes it", async t => {
  if (!await hasHooks(t)) return;
  const { model, path, publish, record, retained, options } = await observedPublication(t);
  model.intercept = (op, target) => { if (op === "link" && target === path) throw model.kill(); };
  await assert.rejects(publish());
  model.intercept = undefined;
  model.powerLoss();
  assert.throws(record);
  const directory = join(options.evidence, "test-runs"), names = model.listDurable(directory);
  assert.equal(names.length, 6);
  // The proof is published last, so no later directory sync made the removal of its staging name durable.
  const [staging, ...others] = names.filter(name => name.startsWith(".staging-"));
  assert.deepEqual(others, []);
  assert.deepEqual(names.filter(name => name !== staging), retained().sort());
  assert.equal(hash(model.read(join(directory, staging))) + ".json", retained().at(-1));
  await publish();
  assert.equal(record().status, "passed");
});

test("a failure publishing any retained file leaves no run record", async t => {
  if (!await hasHooks(t)) return;
  const { model, path, publish, record, retained, options } = await observedPublication(t);
  // Five cuts stop at a retained file. The sixth stops at the run record's own link.
  for (let cut = 1; cut <= 6; cut++) {
    let count = 0, stopped;
    model.intercept = (op, target) => { if (op === "link" && ++count === cut) { stopped = target; throw new Error("link"); } };
    await assert.rejects(publish(), { code: "evidence_write_failed" });
    assert.equal(stopped, [...retained().map(name => join(options.evidence, "test-runs", name)), path][cut - 1]);
    assert.throws(record);
  }
  model.intercept = undefined;
  await publish();
  assert.equal(record().status, "passed");
});

test("resolution admission passes the candidate copies and refuses stale, nested, linked, unlisted, bundled and aliased copies", async t => {
  if (!await hasHooks(t)) return;
  for (const variant of ["good", "checkout", "nested", "bin", "scope", "self", "unlisted", "bundled", "alias"]) {
    const world = await pluginWorld(t), { checked, observe, input, host } = await world.adapter();
    const { tree, checkout, roots: { manifest, lock } } = checked;
    const name = "@kynesyslabs/dacs", location = "node_modules/" + name;
    const dir = join(tree, location), scope = dirname(dir);
    const copy = async target => {
      await files.mkdir(target, { recursive: true });
      for (const file of ["package.json", "index.js"]) await files.copyFile(join(dir, file), join(target, file));
    };
    const targets = { checkout: join(checkout, "http-mcp", location), bin: join(tree, "node_modules/.bin/sdk-copy"),
      self: join(tree, "sdk-self"), unlisted: join(tree, "node_modules/sdk-unlisted"), alias: join(tree, "node_modules/sdk-alias") };
    if (targets[variant]) {
      await copy(targets[variant]);
      await files.rm(dir, { recursive: true });
      await files.symlink(targets[variant], dir);
    }
    if (variant === "nested") {
      await copy(join(dir, location));
      const path = join(dir, "package.json");
      writeFileSync(path, JSON.stringify({ ...read(path), main: location + "/index.js" }));
    }
    if (variant === "scope") {
      const target = join(tree, "linked/node_modules/@kynesyslabs");
      await files.mkdir(dirname(target), { recursive: true });
      await files.rename(scope, target);
      await files.symlink(target, scope);
    }
    if (variant === "self") manifest.name = name;
    if (variant === "bundled") Object.assign(lock.packages[location], { inBundle: true, version: "0.0.0-old" });
    if (variant === "alias") lock.packages["node_modules/sdk-alias"] = { name, version: "0.0.0-old",
      integrity: "sha512-" + createHash("sha512").update("old").digest("base64") };
    if (variant === "good") {
      const result = await observe(input);
      assert.ok(result.resolutionBytes.toString().trim().split("\n").map(row => JSON.parse(row))
        .some(row => row.specifier === name && row.resolved === join(dir, "index.js")));
    } else {
      await assert.rejects(observe(input), { code: variant === "checkout" ? outside : mismatch }, variant);
      assert.equal(host.signer.use.mock.callCount(), 0);
    }
  }
});

test("a resolution made from the reporter or its sibling scripts is not judged and the run still passes", async t => {
  const parent = join(scripts, "sibling.mjs");
  const rows = [reporter, parent].map(file => ({ parent: file, resolved: "/external", specifier: "sibling" }));
  rows.push({ parent: "/tree/local", resolved: "/tree/node_modules/sdk/index.js", specifier: "sdk" });
  assert.deepEqual(assertResolutionsAdmitted({ tree: "/tree", suiteFiles: [], logBytes: Buffer.from(rows.map(line).join("")),
    rootManifest: { dependencies: { sdk: "1" } }, rootLock: { packages: { "node_modules/sdk": { version: "1" } } },
    admittedArchives: [{ name: "sdk", version: "1" }] }), { sdkResolutions: 1 });
  if (!await hasHooks(t)) return;
  const { observe, input } = await (await pluginWorld(t)).adapter();
  assert.ok((await observe(input)).resolutionBytes.length);
});

test("a tree file that imports outside the tree is refused with plugin_regression_outside_tree", async t => {
  if (!await hasHooks(t)) return;
  const { observe, input, checked } = await (await pluginWorld(t)).adapter();
  await files.writeFile(join(checked.checkout, "external.mjs"), "export default 1;");
  await files.writeFile(join(checked.tree, "local.mjs"), 'import "../checkout/external.mjs";');
  await files.appendFile(join(checked.tree, checked.suite.files[0]), '\nimport "./local.mjs";');
  await assert.rejects(observe(input), { code: outside });
});

test("only the recorder that the observer started may load a second time, and only as the preload", async t => {
  const preload = pathToFileURL(recorder).href, name = basename(recorder);
  const sdk = { parent: "/tree/local.mjs", resolved: "/tree/node_modules/sdk/index.js", specifier: "sdk" };
  const admit = (row, started = preload) => assertResolutionsAdmitted({ tree: "/tree", suiteFiles: [], preload: started,
    logBytes: Buffer.from(line(row) + line(sdk)), rootManifest: { dependencies: { sdk: "1" } },
    rootLock: { packages: { "node_modules/sdk": { version: "1" } } }, admittedArchives: [{ name: "sdk", version: "1" }] });
  const loaded = path => ({ specifier: pathToFileURL(path).href, parent: "/tree", resolved: path });
  // The line that Node 24 adds for each test process.
  assert.deepEqual(admit(loaded(recorder)), { sdkResolutions: 1 });
  for (const row of [loaded("/other/external.mjs"), loaded("/other/scripts/" + name), loaded(reporter), loaded(join(scripts, "copy", name)),
    { ...loaded(recorder), resolved: "/other/scripts/" + name }, { ...loaded("/other/scripts/" + name), resolved: recorder },
    { ...loaded(recorder), specifier: recorder }, { ...loaded(recorder), parent: "/tree/local.mjs" }, { ...loaded(recorder), parent: "/tree/scripts" }])
    assert.throws(() => admit(row), { code: outside }, JSON.stringify(row));
  assert.throws(() => admit(loaded(recorder), pathToFileURL("/other/scripts/" + name).href), { code: outside });
  if (!await hasHooks(t)) return;
  for (const copied of [false, true]) {
    const { observe, input, checked, host } = await (await pluginWorld(t)).adapter();
    const target = copied ? join(checked.checkout, name) : recorder;
    if (copied) await files.copyFile(recorder, target);
    await files.appendFile(join(checked.tree, checked.suite.files[0]), "\nimport " + JSON.stringify(pathToFileURL(target).href) + ";");
    await assert.rejects(observe(input), { code: outside, detail: target });
    assert.equal(host.signer.use.mock.callCount(), 0);
  }
});

test("a plugin resolving only one of two reviewed direct SDK dependencies is refused", async t => {
  if (!await hasHooks(t)) return;
  for (const load of [["@kynesyslabs/dacs"], []]) {
    const { observe, input, host } = await (await pluginWorld(t, { load })).adapter();
    await assert.rejects(observe(input), { code: unresolved });
    assert.equal(host.signer.use.mock.callCount(), 0);
  }
});
