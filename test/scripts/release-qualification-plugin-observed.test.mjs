import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import files from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { QualificationEvidenceError } from "../../scripts/produce-qualification-manifest.mjs";
import { QualificationRunError } from "../../scripts/qualification-mode-guard.mjs";
import { observeRunnerForTest } from "../../scripts/qualification-observer.mjs";
import * as plugin from "../../scripts/qualification-plugin.mjs";
import { regressionRunner } from "../../scripts/qualification-plugin-run.mjs";
import { assertCompleteTestRun } from "../../scripts/qualification-test-run.mjs";
import { parseQualificationOptions, QUALIFICATION_COMMANDS } from "../../scripts/run-qualification.mjs";
import { hasHooks, hooksRefusal, pluginWorld, writes } from "./fixtures/observed-command.fixture.mjs";
import { createScratchSdkRoot } from "./fixtures/scratch-sdk-root.fixture.mjs";

const empty = sha256Hex(Buffer.alloc(0));
const links = world => writes(world.model).filter(op => op.operation === "link").map(op => op.path);
function failed(world, cause) {
  const record = world.record();
  assert.equal(record.status, "failed");
  assert.equal(record.authority, "fixture");
  assert.equal(record.cause, cause);
  assert.equal(record.testRun.passedRequired, 0);
  assert.deepEqual(record.evidence.map(e => e.name), ["report", "resolution-log", "suite"]);
  assert.deepEqual(record.evidence.map(e => e.sha256), [empty, empty, record.testRun.suiteSha256]);
  assert.deepEqual(record.bindings.graphs, world.graphs);
  assert.equal(links(world).length, 4);
  assert.equal(links(world).at(-1), world.path);
}

function published(world, result, context) {
  const record = world.record(), digest = sha256Hex(world.model.read(world.path));
  assert.deepEqual(result, { recordPath: world.path, recordSha256: digest });
  assert.equal(context.stdout.text, digest + "  " + world.path + "\n");
  assert.equal(record.status, "passed");
  assert.equal(record.authority, "production");
  assert.equal(record.kind, "plugin-regression:http-mcp");
  assert.deepEqual(record.bindings, world.set.bindings);
  assert.deepEqual(record.evidence.map(e => e.name), ["observed-run", "resolution-log", "runner-stderr"]);
  const [proof, log, stderr] = record.evidence;
  const expected = [record.testRun.suiteSha256 + ".json", record.testRun.reportSha256 + ".jsonl",
    stderr.sha256 + ".log", log.sha256 + ".jsonl", proof.sha256 + ".json"];
  const paths = expected.map(file => join(world.options.evidence, "test-runs", file));
  assert.deepEqual(links(world), [...paths, world.path]);
  assert.ok(world.model.read(paths[3]).length);
  assert.equal(JSON.parse(world.model.read(paths[4])).observation.bindingsSha256, sha256Hex(canonicalize(record.bindings)));
}

test("a frozen receipt whose SDK integrity was changed is refused before a plugin run", async t => {
  const world = await pluginWorld(t), { model, options } = world;
  const path = join(options.evidence, "graphs/plugin-http-mcp/package-lock.json");
  const lock = JSON.parse(model.read(path)), entry = lock.packages["node_modules/@kynesyslabs/dacs"];
  entry.integrity = entry.integrity.replace(/-(.)/, (_, first) => first === "a" ? "-b" : "-a");
  for (const target of [path, join(options.tree, "package-lock.json")]) model.seedFile(target, Buffer.from(JSON.stringify(lock)));
  await files.writeFile(join(options.tree, "package-lock.json"), model.read(path));
  await assert.rejects(world.attempt().preflight(), { code: "plugin_tree_source_mismatch" });
  assert.deepEqual(writes(model), []);
});

test("the plugin command publishes a production record only from an observed regression", async t => {
  if (!await hasHooks(t)) return;
  const world = await pluginWorld(t), { observe, checked } = await world.adapter();
  let observed;
  const attempt = world.attempt();
  const result = await attempt.run(async input => observed = await observe(input));
  attempt.check();
  published(world, result, attempt.context);
  const { requiredChecks, passedRequired } = assertCompleteTestRun({ suite: checked.suite, reportBytes: observed.reportBytes, exitCode: 0 });
  assert.deepEqual(observed.counts, { requiredChecks, passedRequired });
  assert.deepEqual(world.record().testRun, { requiredChecks, passedRequired, suiteSha256: sha256Hex(checked.suiteBytes),
    reportSha256: sha256Hex(observed.reportBytes) });
});

test("plugin observation keeps source graph node and resolution refusals", async t => {
  for (const [code, reads] of [["plugin_revision_mismatch", 1], ["plugin_tree_not_isolated", 0], ["node_observation_mismatch", 3],
    ["plugin_tree_source_mismatch", 4], ["plugin_graph_mismatch", 5]]) {
    const world = await pluginWorld(t), { model, options, git } = world;
    if (reads === 0) options.checkout = options.tree;
    if (reads === 1) git.preflight[0].stdout = "a".repeat(40) + "\n";
    const attempt = world.attempt(reads === 3 ? { readQualificationObservation: async () => ({ commit: "a".repeat(40) }) } : {});
    const checked = reads > 3 ? await attempt.preflight() : undefined;
    if (checked) {
      const path = join(options.tree, reads === 4 ? checked.suite.files[0] : "package-lock.json");
      const lock = structuredClone(checked.roots.lock);
      lock.packages["node_modules/extra-dep"] = { version: "1.0.0", integrity: "sha512-" + createHash("sha512").update("extra").digest("base64") };
      model.seedFile(path, Buffer.from(reads === 4 ? "changed" : JSON.stringify(lock)));
      await files.writeFile(path, model.read(path));
    }
    const spy = t.mock.fn();
    await assert.rejects(attempt.run(spy, checked), { code });
    attempt.check(reads);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(writes(model), []);
  }
  const stdio = await pluginWorld(t, { runner: "tsx-test", kind: "stdio" });
  const control = stdio.attempt(), checked = await control.preflight();
  const adapter = await stdio.adapter();
  checked.roots = { manifest: {}, lock: {} };
  await assert.rejects(control.run(adapter.observe, checked));
  control.check();
  assert.deepEqual(adapter.calls, [{ ...adapter.input, plugin: { options: stdio.preflightOptions } }]);
  assert.deepEqual(stdio.record().bindings, adapter.input.bindings);
  assert.equal(stdio.record().status, "failed");
  if (!await hasHooks(t)) return;
  for (const suffix of ["resolution_log_invalid", "outside_tree", "sdk_mismatch", "no_sdk_resolution"]) {
    const world = await pluginWorld(t), code = "plugin_regression_" + suffix;
    const { host, observe } = await world.adapter({ pluginDeps: { assertResolutionsAdmitted({ logBytes }) {
      assert.ok(logBytes.length);
      throw new QualificationRunError(code, suffix);
    } } });
    const attempt = world.attempt();
    await assert.rejects(attempt.run(observe), { code });
    attempt.check();
    failed(world, code);
    assert.equal(host.signer.use.mock.callCount(), 0);
  }
  const world = await pluginWorld(t), attempt = world.attempt(), { observe } = await world.adapter();
  Object.assign(attempt.context.env, { GIT_DIR: "/other", GIT_WORK_TREE: "/other", GIT_INDEX_FILE: "/other/index" });
  published(world, await attempt.run(observe), attempt.context);
  attempt.check();
  for (const { options: { env } } of attempt.calls.slice(5))
    assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("GIT_"))),
      { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" });
});

test("the plugin command refuses a changed SDK head, a dirty checkout or changes to any of seven SDK files before observation", async t => {
  const problems = [[0, { stdout: "a".repeat(40) + "\n" }], [1, { stdout: " M package.json\n" }], [1, { exitCode: 1 }],
    [1, { timedOut: true }], [1, { signal: "SIGTERM" }], [1, { cause: new Error("spawn") }], [2, { stdout: "bad\n" }],
    ...Array.from({ length: 7 }, (_, k) => [2 + k]), [9, { stdout: "H a\nS b\n" }], [9, { stdout: "h a\n" }], [9, { stdout: "" }]];
  for (const [i, change] of problems) {
    const world = await pluginWorld(t), { model, source } = world;
    if (change) Object.assign(source.results[i], change);
    else {
      const path = source.paths[i - 2], bytes = model.read(path);
      bytes[0] ^= 1;
      model.seedFile(path, bytes);
    }
    const attempt = world.attempt(), spy = t.mock.fn();
    await assert.rejects(attempt.run(spy), error => error instanceof QualificationEvidenceError &&
      error.code === "test_run_unobserved" && error.reason === "suite-source" && Boolean(error.cause) &&
      (!change?.cause || error.cause === change.cause));
    attempt.check(5 + i + 1);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(writes(model), []);
  }
  for (const unreadable of [true, false]) {
    const world = await pluginWorld(t), file = world.source.paths[0], attempt = world.attempt(), spy = t.mock.fn();
    if (unreadable) world.model.intercept = (op, path) => {
      if (op === "readFile" && path === file) throw new Error("read refused");
    };
    else world.model.seedFile(file, Buffer.alloc(16 * 1024 * 1024 + 1));
    await assert.rejects(attempt.run(spy), { code: "test_run_unobserved", reason: "suite-source" });
    attempt.check(7);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(writes(world.model), []);
  }
  const world = await pluginWorld(t), attempt = world.attempt();
  const reached = new QualificationRunError("test_run_unobserved", "reached");
  await assert.rejects(attempt.run(() => { throw reached; }), error => error === reached);
  attempt.check();
});

test("the plugin command refuses a suite that declares a build before any child starts", async t => {
  for (const variant of ["build", "empty", "missing", "control"]) {
    const world = await pluginWorld(t, { build: variant !== "control" });
    const { options, model } = world, attempt = world.attempt();
    if (variant === "empty") model.seedDirectory(options.receipts = "/empty");
    if (variant === "missing") delete options.receipts;
    const observe = t.mock.fn(() => { throw new QualificationRunError("test_run_unobserved", "reached"); });
    const code = { empty: "evidence_unreadable", missing: "qualification_usage", control: "test_run_unobserved", build: "plugin_build_refused" }[variant];
    await assert.rejects(attempt.run(observe), { code });
    attempt.check(variant === "control" ? undefined : 3);
    assert.equal(observe.mock.callCount(), Number(variant === "control"));
    assert.equal(attempt.context.stdout.text, "");
    if (variant === "build") {
      failed(world, code);
      const record = world.record(), bytes = model.read(join(options.tree, "qualification-suite.json"));
      assert.deepEqual(record.bindings, world.set.bindings);
      assert.equal(record.testRun.suiteSha256, sha256Hex(bytes));
      assert.equal(record.testRun.requiredChecks, JSON.parse(bytes).required.length);
      assert.deepEqual(links(world), [sha256Hex(bytes) + ".json", empty + ".jsonl", empty + ".jsonl"]
        .map(file => join(options.evidence, "test-runs", file)).concat(world.path));
    } else if (variant !== "control") assert.deepEqual(writes(model), []);
  }
});

test("a plugin run started with every registered option is really recorded and signed", async t => {
  assert.equal(QUALIFICATION_COMMANDS.plugin, plugin.observedPluginCommand);
  for (const entry of Object.values(QUALIFICATION_COMMANDS)) assert.notEqual(entry.run, plugin.pluginCommandForTests);
  for (const changed of [true, false]) {
    if (!changed && !await hasHooks(t)) return;
    const world = await pluginWorld(t), attempt = world.attempt(), checked = await attempt.preflight();
    const options = parseQualificationOptions(QUALIFICATION_COMMANDS.plugin, world.argv);
    const suiteBytes = Buffer.from(checked.suiteBytes);
    if (changed) suiteBytes[0] ^= 1;
    const preflightPlugin = t.mock.fn(() => ({ ...checked, suiteBytes })), runner = t.mock.fn(regressionRunner);
    const { host, input } = await world.adapter({ pluginDeps: { preflightPlugin, regressionRunner: runner } });
    const observe = t.mock.fn(value => observeRunnerForTest(value, host));
    const result = plugin.pluginCommandForTests(options, attempt.context, { checked, fs: world.model.fs, observe });
    if (changed) {
      await assert.rejects(result, { code: "test_run_unobserved", reason: "runner-invocation" });
      assert.equal(runner.mock.callCount(), 0);
      assert.equal(host.signer.use.mock.callCount(), 0);
      for (const dir of [host.accounts.childRoot, host.accounts.socketParent]) assert.deepEqual(await files.readdir(dir), []);
      failed(world, "test_run_unobserved (runner-invocation)");
      assert.equal(attempt.context.stdout.text, "");
    } else {
      published(world, await result, attempt.context);
      assert.deepEqual(runner.mock.calls[0].arguments, [{ suite: checked.suite, tree: checked.tree, rootLock: checked.roots.lock, execPath: process.execPath }]);
      const entry = "scripts/qualification-observation.mjs";
      const scratch = createScratchSdkRoot({ entries: [entry], trustKeys: JSON.parse(host.trustBytes).keys });
      t.after(scratch.remove);
      const { recheckObservedTestRun } = await scratch.importModule(entry);
      await recheckObservedTestRun(input.kind, world.record(), options.evidence, world.model.fs);
    }
    attempt.check();
    assert.deepEqual(observe.mock.calls[0].arguments, [{ ...input, plugin: { options: world.preflightOptions } }]);
    assert.deepEqual(preflightPlugin.mock.calls[0].arguments[0], world.preflightOptions);
  }
});

test("a complete plugin run with an exclusive failure marker refuses before signing and a recorder connection refusal creates its marker", async t => {
  const world = await pluginWorld(t, { variant: "marker" });
  const { host, observe } = await world.adapter();
  const dir = host.accounts.childRoot, marker = join(dir, "failure");
  const preload = new URL("../../scripts/qualification-resolution-recorder.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--import", preload.href, "-e", "console.log('started')"], {
    env: { DACS_QUALIFICATION_RECORDER_FAILURE: marker, DACS_QUALIFICATION_RESOLUTION_SOCKET: join(dir, "absent") }, timeout: 10000 });
  assert.equal(child.status, 1);
  assert.equal(child.stdout.length, 0);
  assert.ok((await files.readFile(marker)).length);
  if (!await hasHooks(t)) return;
  const attempt = world.attempt(), code = "plugin_regression_resolution_log_invalid";
  await assert.rejects(attempt.run(observe), { code, detail: { reason: "recorder-refused" } });
  attempt.check();
  failed(world, code + " (recorder-refused)");
  assert.equal(host.signer.use.mock.callCount(), 0);
  const name = (await files.readdir(dir)).find(file => file.endsWith("-recorder-failure"));
  assert.equal(await files.readFile(join(dir, name), "utf8"), "test-marker");
});

test("a runtime without synchronous resolution hooks refuses the run before signing", hooksRefusal);
