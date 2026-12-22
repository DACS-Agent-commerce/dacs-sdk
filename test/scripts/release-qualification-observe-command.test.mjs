import { spawn } from "node:child_process";
import { once } from "node:events";
import files from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as plugin from "../../scripts/qualification-plugin.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { sha256Hex } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs } from "../../scripts/produce-qualification-manifest.mjs";
import { verifyObservedProof } from "../../scripts/qualification-observation.mjs";
import { observeRunner, observeRunnerForTest } from "../../scripts/qualification-observer.mjs";
import { gitBlobId } from "../../scripts/qualification-plugin-tree.mjs";
import { qualificationGraphIdentities } from "../../scripts/qualification-producer.mjs";
import { parseResultRecord } from "../../scripts/qualification-result-records.mjs";
import { assertCompleteTestRun } from "../../scripts/qualification-test-run.mjs";
import { runReleaseCommand } from "../../scripts/release-command.mjs";
import { main, QUALIFICATION_COMMANDS } from "../../scripts/run-qualification.mjs";
import { hasHooks, observedCommand, pluginWorld, shippedPlugin, signedObserver, writes } from "./fixtures/observed-command.fixture.mjs";
import { passingReport, runnerFixture } from "./fixtures/observed-runner.fixture.mjs";
import { createRunCommandRecorder } from "./fixtures/qualification-run-doubles.mjs";
import { createScratchSdkRoot } from "./fixtures/scratch-sdk-root.fixture.mjs";

const sdk = resolve(import.meta.dirname, "../.."), name = "observe-test-run";
const entry = "scripts/qualification-observe-command.mjs";
const commandModule = () => import("../../scripts/qualification-observe-command.mjs");
const sourceError = { code: "test_run_unobserved", reason: "suite-source" };
const inputOf = ({ options, suiteBytes, set, frozen, path }) => ({
  kind: options.kind, runId: options["run-id"], suiteBytes, plugin: null, frozen, bindings: set.bindings,
  suiteSource: { repository: "sdk", revision: set.bindings.sourceCommit, path },
});
const recordPath = ({ frozen, options }) => join(frozen.evidenceDirectory, "runs", options["run-id"], options.kind + ".json");
const links = model => model.operations.filter(op => op.operation === "link").map(op => op.path);
function noOutput({ model, context }) {
  assert.deepEqual(writes(model), []);
  assert.equal(context.stdout.text, "");
}
async function run(world, observe) {
  const { observeTestRunCommandForTests } = await commandModule();
  return observeTestRunCommandForTests(world.options, world.context, { fs: world.model.fs, observe });
}

test("an observed run is published as a signed production record after its retained files", async t => {
  const { observe, trustBytes } = await signedObserver(t, "r1");
  for (const large of [false, true]) {
    const world = await observedCommand();
    const { model, set, options, context, suite, frozen } = world;
    if (large) {
      options["run-id"] = "x".repeat(64);
      const version = "1.0.0-" + "x".repeat(250);
      const provenance = JSON.parse(model.read(set.provenancePath));
      provenance.version = version;
      model.seedFile(set.provenancePath, Buffer.from(JSON.stringify(provenance)));
      for (const folder of ["receipts/with-native", "receipts/without-native", "evidence/graphs/plugin-http-mcp", "evidence/graphs/plugin-stdio"]) {
        const path = "/work/" + folder + "/package-lock.json";
        const lock = JSON.parse(model.read(path));
        for (const archive of set.archives) lock.packages["node_modules/" + archive.name].version = version;
        model.seedFile(path, Buffer.from(JSON.stringify(lock)));
      }
      for (const archive of set.bindings.archives) archive.version = version;
      set.bindings.graphs = await qualificationGraphIdentities({ ...frozen, provenance }, model.fs);
    }
    let signed;
    assert.equal(await run(world, async input => {
      assert.deepEqual(input, inputOf(world));
      signed = await observe(input);
      return signed;
    }), 0);
    const { observation, proofBytes, reportBytes, stderrBytes, suiteBytes } = signed;
    assert.deepEqual(verifyObservedProof(proofBytes, trustBytes).observation, observation);
    const { requiredChecks, passedRequired } = assertCompleteTestRun({ suite, reportBytes, exitCode: 0 });
    assert.deepEqual(signed.counts, { requiredChecks, passedRequired });
    const retained = [suiteBytes, reportBytes, stderrBytes, proofBytes];
    const paths = retained.map((bytes, i) => join(set.evidenceDirectory, "test-runs", sha256Hex(bytes) + [".json", ".jsonl", ".log", ".json"][i]));
    const path = recordPath(world);
    assert.deepEqual(links(model), [...paths, path]);
    assert.deepEqual(paths.map(file => model.readDurable(file)), retained);
    const { record, bytes, contentSha256 } = parseResultRecord(model.readDurable(path));
    assert.ok(bytes.length <= 3793);
    assert.deepEqual(record, { kind: "r1", id: "r1:" + options["run-id"], authority: "production", status: "passed", cause: null,
      bindings: set.bindings, evidence: [{ name: "observed-run", sha256: sha256Hex(proofBytes) }, { name: "runner-stderr", sha256: sha256Hex(stderrBytes) }],
      testRun: { suiteSha256: sha256Hex(suiteBytes), reportSha256: sha256Hex(reportBytes), requiredChecks, passedRequired } });
    assert.equal(context.stdout.text, contentSha256 + "  " + path + "\n");
  }
});

test("the source check admits the exact output from a clean Git checkout", async t => {
  const { files } = await observedCommand();
  const scratch = createScratchSdkRoot({ entries: [entry] });
  t.after(scratch.remove);
  for (const file of files) {
    mkdirSync(dirname(join(scratch.root, file)), { recursive: true });
    copyFileSync(join(sdk, file), join(scratch.root, file));
  }
  const { observeTestRunCommandForTests, sourceGitEnvironment } = await scratch.importModule(entry);
  const env = sourceGitEnvironment(process.env);
  const git = (...args) => execFileSync("git", args, { cwd: scratch.root, env, encoding: "utf8", stdio: "pipe" });
  git("init", "--object-format=sha1", "-q");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Reviewed suites");
  const { set, options, context, model } = await observedCommand("r1", scratch.root);
  const provenance = JSON.parse(model.read(set.provenancePath));
  provenance.source.commit = git("rev-parse", "HEAD").slice(0, -1);
  model.seedFile(set.provenancePath, Buffer.from(JSON.stringify(provenance)));
  const stop = new Error("source checked");
  await assert.rejects(observeTestRunCommandForTests(options, { ...context, env, runCommand: runReleaseCommand },
    { fs: { ...model.fs, readFile: nodeEvidenceFs.readFile }, observe() { throw stop; } }), error => error === stop);
  noOutput({ model, context });
});

test("the source check ignores inherited Git selectors and refuses changed checkout bytes before any runner start", async () => {
  const control = await observedCommand();
  control.context.env = { GIT_DIR: "elsewhere", GIT_WORK_TREE: "other", GIT_INDEX_FILE: "index", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: "/other", AUTH: "ignore" };
  const stop = new Error("done");
  await assert.rejects(run(control, () => { throw stop; }), error => error === stop);
  const { files, set, git } = control;
  assert.deepEqual(git.calls.map(call => call.args), [["rev-parse", "HEAD"], ["status", "--porcelain", "--untracked-files=all"],
    ...files.map(file => ["rev-parse", set.bindings.sourceCommit + ":" + file])]);
  for (const { command, options: { cwd, env, seconds, maxOutputBytes } } of git.calls) {
    assert.deepEqual([command, cwd, seconds, maxOutputBytes], ["git", sdk, 30, 65536]);
    assert.equal(env.AUTH, undefined);
    assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("GIT_"))),
      { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  }
  async function refused(change, cause) {
    const world = await observedCommand();
    change(world);
    await assert.rejects(run(world, () => assert.fail("runner started")), { ...sourceError, ...(cause && { cause }) });
    noOutput(world);
  }
  await refused(({ results }) => { results[1].stdout = "?? new\n"; });
  for (const index of [0, 2]) {
    for (const ending of ["", "\r\n", "\n\n", " \n"]) await refused(({ results }) => { results[index].stdout = results[index].stdout.slice(0, -1) + ending; });
    await refused(({ results }) => { results[index].stdout = " " + results[index].stdout; });
    await refused(({ results }) => { results[index].stdout = "0".repeat(40) + "\n"; });
  }
  for (const file of files.slice(1)) await refused(({ model }) => {
    const path = join(sdk, file), bytes = model.read(path);
    bytes[0] ^= 1;
    model.seedFile(path, bytes);
  });
  const cause = new Error("cannot start Git");
  for (const failure of [{ exitCode: 1 }, { signal: "SIGTERM" }, { timedOut: true }, { cause }, { cause: "overflow" }])
    await refused(({ results }) => Object.assign(results[0], failure), failure.cause);
  await refused(({ model, path, results }) => {
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
    model.seedFile(join(sdk, path), bytes);
    results[2].stdout = gitBlobId(bytes) + "\n";
  });
});

test("the command refuses an edited suite list before any runner start", async () => {
  for (const omitFile of [true, false]) {
    const world = await observedCommand();
    const { suite, model, path, results } = world;
    if (omitFile) {
      const file = suite.files.pop();
      suite.required = suite.required.filter(check => check.file !== file);
    } else suite.required.pop();
    const bytes = Buffer.from(JSON.stringify(suite));
    model.seedFile(join(sdk, path), bytes);
    results[2].stdout = gitBlobId(bytes) + "\n";
    await assert.rejects(run(world, () => assert.fail("runner started")), sourceError);
    assert.equal(world.git.calls.length, 3);
    noOutput(world);
  }
});

test("a refused observation publishes nothing and its refusal reaches the caller unchanged", async t => {
  for (const reason of ["runner-invocation", "process-exit", "key-unavailable", "observation_signer_unavailable"]) {
    const world = await observedCommand();
    const error = Object.assign(new Error(reason), { code: reason.startsWith("observation_") ? reason : "test_run_unobserved", reason });
    await assert.rejects(run(world, () => { throw error; }), actual => actual === error);
    noOutput(world);
  }
  const world = await observedCommand(), { observe } = await signedObserver(t, "r1");
  const signed = await observe(inputOf(world));
  const lines = signed.reportBytes.toString().trimEnd().split("\n").map(line => JSON.parse(line));
  lines[0].outcome = "failed";
  lines.at(-1).summary.failed++;
  lines.at(-1).summary.passed--;
  const reportBytes = Buffer.from(lines.map(line => JSON.stringify(line) + "\n").join(""));
  await assert.rejects(run(world, () => ({ ...signed, reportBytes })), { code: "test_run_incomplete", reason: "test-failed" });
  noOutput(world);
  for (const field of ["suiteSha256", "reportSha256", "stderrSha256"]) {
    const changed = { ...signed, observation: { ...signed.observation, [field]: "0".repeat(64) } };
    const next = await observedCommand();
    await assert.rejects(run(next, () => changed), { code: "test_run_unobserved", reason: "report-swap" });
    assert.ok(!links(next.model).includes(recordPath(next)));
    assert.equal(next.context.stdout.text, "");
  }
  const missing = await observedCommand();
  missing.options.receipts = "missing";
  await assert.rejects(run(missing, () => assert.fail("runner started")), { code: "evidence_unreadable" });
  assert.equal(missing.git.calls.length, 0);
  noOutput(missing);
});

test("publication crash cuts leave no passing record before every retained file is durable", async t => {
  const { publishObservedRun } = await commandModule();
  const { observe } = await signedObserver(t, "r1");
  const signed = await observe(inputOf(await observedCommand()));
  const resolutionBytes = Buffer.from("resolution\n");
  const plugin = { ...signed, resolutionBytes, observation: { ...signed.observation, resolutionSha256: sha256Hex(resolutionBytes) } };
  for (const observed of [signed, plugin]) {
    const publish = async world => {
      if (observed === signed) return run(world, () => signed);
      const { fs, bindings, evidenceDirectory } = world.set;
      return publishObservedRun({ fs, bindings, evidenceDirectory, observed, kind: "plugin-regression:stdio",
        runId: world.options["run-id"], counts: observed.counts });
    };
    const control = await observedCommand();
    await publish(control);
    const paths = links(control.model), record = paths.pop();
    assert.equal(paths.length, observed === signed ? 4 : 5);
    const operations = control.model.operations;
    const link = operations.findIndex(op => op.operation === "link" && op.path === record);
    for (const [index, { operation }] of operations.entries()) {
      if (!["write", "link", "fsync"].includes(operation)) continue;
      const world = await observedCommand(), { model, context } = world;
      model.intercept = () => { if (model.operations.length === index + 1) model.kill(); };
      await assert.rejects(publish(world), { code: operation === "fsync" ? "evidence_sync_failed" : "evidence_write_failed" });
      assert.equal(context.stdout.text, "");
      if (index <= link) assert.throws(() => model.read(record), { code: "ENOENT" });
      else assert.deepEqual(model.read(record), control.model.read(record));
      if (index >= link) for (const path of paths) assert.deepEqual(model.readDurable(path), control.model.read(path));
      model.restart();
      model.intercept = undefined;
      context.runCommand = createRunCommandRecorder(world.results).runCommand;
      await publish(world);
      assert.deepEqual(model.readDurable(record), control.model.read(record));
      assert.equal(context.stdout.text, control.context.stdout.text);
    }
  }
});

test("a changed result under an existing run id conflicts and an identical retry completes", async t => {
  const world = await observedCommand(), { context, model, suite } = world;
  const first = await signedObserver(t, "r1");
  const report = Buffer.from(passingReport(suite).toString().replace('"test":', '"test": '));
  const second = await signedObserver(t, "r1", report);
  const retry = observe => run({ ...world, context: { ...context, runCommand: createRunCommandRecorder(world.results).runCommand } }, observe);
  model.intercept = operation => {
    if (operation === "fsync" && links(model).includes(recordPath(world))) throw new Error("sync failed");
  };
  await assert.rejects(retry(first.observe), { code: "evidence_sync_failed" });
  assert.equal(context.stdout.text, "");
  const bytes = model.read(recordPath(world));
  model.intercept = undefined;
  assert.equal(await retry(first.observe), 0);
  await assert.rejects(retry(second.observe), { code: "run_record_conflict" });
  assert.deepEqual(model.readDurable(recordPath(world)), bytes);
  assert.equal(context.stdout.text, sha256Hex(bytes) + "  " + recordPath(world) + "\n");
  world.options["run-id"] = "race";
  const results = await Promise.allSettled([retry(first.observe), retry(second.observe)]);
  assert.equal(results.filter(result => result.value === 0).length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "run_record_conflict");
});

const argumentsFor = options => Object.entries(options).flatMap(([key, value]) => [value].flat().map(item => ["--" + key, item]));
async function usage(world, pairs) {
  const { model, context, git } = world;
  context.stderr.text = "";
  assert.equal(await main([name, ...pairs.flat()], context), 2);
  assert.ok(context.stderr.text.endsWith("usage: " + QUALIFICATION_COMMANDS[name].usage + "\n"));
  assert.equal(context.stdout.text, "");
  assert.deepEqual(model.operations, []);
  assert.deepEqual(git.calls, []);
}

test("the observe command refuses suite, report, exit, authority, runner and key options and inherited hooks", async () => {
  const world = await observedCommand(), pairs = argumentsFor(world.options);
  for (const key of ["suite", "report", "exit-code", "authority", "runner", "output", "signing-key", "command", "test-filter"])
    await usage(world, [...pairs, ["--" + key, "other"]]);
  world.context.env.NODE_OPTIONS = "--inspect";
  world.context.stderr.text = "";
  assert.equal(await main([name, ...pairs.flat()], world.context), 1);
  assert.equal(JSON.parse(world.context.stderr.text).code, "production_mode_node_options");
  assert.deepEqual(world.model.operations, []);
  assert.deepEqual(world.git.calls, []);
});

test("the observe command refuses missing, repeated and malformed required options before reading anything", async () => {
  const world = await observedCommand(), { options, context, model } = world;
  const pairs = argumentsFor(options);
  for (const key of Object.keys(options)) {
    await usage(world, pairs.filter(([flag]) => flag !== "--" + key));
    if (key !== "plugin-revision") await usage(world, [...pairs, ["--" + key, options[key]]]);
  }
  const [http, stdio] = options["plugin-revision"];
  for (const revision of ["http-mcp", "other=" + "a".repeat(40), http.slice(0, -1), "http-mcp=" + "A".repeat(40), stdio])
    await usage(world, argumentsFor({ ...options, "plugin-revision": [revision, stdio] }));
  await usage(world, [...pairs, ["--plugin-revision", http]]);
  await usage(world, argumentsFor({ ...options, "plugin-revision": [http] }));
  for (const id of ["x".repeat(65), ".", "..", "a/b"]) await usage(world, argumentsFor({ ...options, "run-id": id }));
  for (const change of [{ kind: "r3" }, { evidence: "" }, { provenance: "--bad" }])
    await usage(world, argumentsFor({ ...options, ...change }));
  model.intercept = () => { throw new Error("first read"); };
  assert.equal(await main([name, ...pairs.flat()], context), 1);
  assert.equal(model.operations[0].path, world.set.provenancePath);
});

test("the command list and main cannot reach either test entry", async t => {
  await shippedPlugin(t);
  const { observeTestRunCommandForTests } = await commandModule();
  const world = await observedCommand(), { context, options } = world;
  for (const [key, command] of Object.entries(QUALIFICATION_COMMANDS)) {
    assert.ok(!key.includes("for-tests"));
    assert.notEqual(command.run, observeTestRunCommandForTests);
  }
  for (const route of ["observe-test-run-for-tests", "plugin-for-tests"]) assert.equal(await main([route], context), 2);
  let called = false;
  context.observe = () => { called = true; };
  context.stderr.text = "";
  const error = await observeRunner(inputOf(world)).then(() => assert.fail("unexpected observation"), refusal => refusal);
  assert.equal(await main([name, ...argumentsFor(options).flat()], context), 1);
  assert.equal(context.stderr.text, JSON.stringify({ code: error.code, message: error.message }) + "\n");
  assert.equal(called, false);
  assert.equal(world.git.calls.length, world.results.length);
  noOutput(world);
});

test("a test entry refuses a missing observer or the real evidence filesystem", async t => {
  const world = await pluginWorld(t), attempt = world.attempt();
  const call = ports => plugin.pluginCommandForTests(world.options, attempt.context, ports);
  await assert.rejects(call({ fs: world.model.fs }), { code: "test_entry_requires_observer" });
  for (const fs of [undefined, nodeEvidenceFs])
    await assert.rejects(call({ observe: assert.fail, fs }), { code: "test_entry_requires_injected_fs" });
  attempt.check(0);
  assert.deepEqual(world.model.operations, []);
  const { observeTestRunCommandForTests } = await commandModule();
  const { options, context, model } = await observedCommand();
  context.observe = () => assert.fail("unexpected observer");
  const invoke = ports => observeTestRunCommandForTests(options, context, ports);
  await assert.rejects(invoke({ fs: model.fs }), { code: "test_entry_requires_observer" });
  for (const fs of [undefined, nodeEvidenceFs])
    await assert.rejects(invoke({ observe: context.observe, fs }), { code: "test_entry_requires_injected_fs" });
  assert.deepEqual(model.operations, []);
});

test("the runner child gets exactly the allowed names and the plugin preload names", async t => {
  const locales = ["LANG", "LC_ALL", "TZ"];
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, { NODE_PATH: "excluded", DACS_RELEASE_NODE_RPC_URL: "excluded", DACS_RELEASE_SELLER_CLAIM: "excluded" });
  for (const kind of ["r1", "r2", "plugin"]) {
    if (kind === "plugin" && !await hasHooks(t)) continue;
    const run = await runnerFixture(t, kind === "plugin" ? "r1" : kind);
    const adapter = kind === "plugin" && await (await pluginWorld(t)).adapter();
    const tree = adapter ? adapter.checked.tree : run.input.checkoutRealPath;
    const file = (adapter ? adapter.checked.suite : run.suite).files[0];
    // Node adds NODE_TEST_CONTEXT in its worker and the report stream discards worker stderr.
    await files.appendFile(join(tree, file), `
import { writeFileSync as saveNames } from "node:fs";
const names = JSON.stringify(Object.keys(process.env).filter(key => key !== "NODE_TEST_CONTEXT").sort());
console.error(names);
saveNames("names.json", names);
`);
    for (const omit of [null, ...locales]) {
      Object.assign(process.env, { LANG: "C", LC_ALL: "C", TZ: "UTC" });
      if (omit) delete process.env[omit];
      if (adapter) await adapter.observe(adapter.input);
      else await observeRunnerForTest(run.input, run.host);
      const names = ["PATH", "HOME", "TMPDIR", ...locales.filter(key => key !== omit)];
      if (adapter) names.push("NODE_OPTIONS", "DACS_QUALIFICATION_RESOLUTION_SOCKET", "DACS_QUALIFICATION_RECORDER_FAILURE");
      assert.deepEqual(JSON.parse(await files.readFile(join(tree, "names.json"))), names.sort());
    }
  }
});

test("the sudoers rule permits only the two child shim forms", async () => {
  const rules = (await files.readFile(join(sdk, "deploy/qualification-observer.sudoers"), "utf8"))
    .split("\n").filter(line => line && !line.startsWith("#"));
  const defaults = "Defaults:dacs-qualification ";
  assert.deepEqual(rules.slice(0, 3), ["env_reset", "!secure_path",
    'env_keep += "PATH HOME TMPDIR LANG LC_ALL TZ NODE_OPTIONS DACS_QUALIFICATION_RESOLUTION_SOCKET DACS_QUALIFICATION_RECORDER_FAILURE"'
  ].map(value => defaults + value));
  assert.equal(rules.length, 6);
  assert.equal(rules[5], "dacs-qualification ALL=(dacs-test) NOPASSWD: DACS_QUAL_PREPARE, DACS_QUAL_RUN");
  const [prepare, run] = ["PREPARE", "RUN"].map((name, i) => {
    const prefix = "Cmnd_Alias DACS_QUAL_" + name + " = /usr/bin/node ";
    assert.ok(rules[i + 3].startsWith(prefix));
    const expression = rules[i + 3].slice(prefix.length);
    assert.match(expression, /^\^(?:[\w/ =()-]|\[(?:[.]|0-9a-f|A-Za-z0-9_-|\^ )\]|\{32\}|\+)+\$$/);
    return new RegExp(expression);
  });
  const shim = "/usr/local/libexec/dacs-qualification-child.mjs";
  const path = "/var/lib/dacs-qualification/child/" + "a".repeat(32);
  const setup = shim + " prepare " + path + "-home " + path + "-tmp";
  const args = shim + " run a_- /usr/bin/node --test --test-concurrency=1 --test-reporter=/reporter --test-reporter-destination=stdout";
  const good = args + " /suite";
  assert.match(setup, prepare);
  assert.match(good, run);
  for (const bad of ["/usr/bin/node /runner", "/bin/tsx", "/usr/bin/env node", good.replace(shim, "/other"),
    setup.replaceAll(path, "/other"), good.replace("--test ", "--test --only "), good.replace("--test --test-concurrency=1",
      "--test-concurrency=1 --test"), args]) assert.ok(!prepare.test(bad) && !run.test(bad));
});

async function recorderChild(t, { source, listen = true, env = {}, lost = false, testFile = false, pause = false } = {}) {
  const root = await files.mkdtemp(join(tmpdir(), "rec-"));
  t.after(() => files.rm(root, { force: true, recursive: true }));
  const socket = join(root, "s"), marker = join(root, "failure"), log = join(root, "old");
  const file = join(root, "entry.mjs"), local = join(root, "local.mjs");
  if (!listen) {
    await files.writeFile(log, "");
    Object.assign(env, { DACS_QUALIFICATION_TREE: root, DACS_QUALIFICATION_RESOLUTION_LOG: log });
  }
  await files.writeFile(local, "export default 42;");
  await files.writeFile(file, source ?? `import test from "node:test";
    import value from "./local.mjs";
    import assert from "node:assert/strict";
    test("local", async () => { assert.equal(value, 42); await import("./local.mjs"); });`);
  let child;
  const chunks = [], connections = [];
  if (listen) {
    const server = createServer(connection => {
      if (lost) {
        connection.once("close", () => child.stdin.end("continue"));
        return connection.destroy();
      }
      if (pause) {
        connection.pause();
        child.once("exit", () => connection.resume());
      }
      connections.push(once(connection, "end"));
      connection.on("data", chunk => chunks.push(chunk));
    });
    server.listen(socket);
    await once(server, "listening");
    t.after(() => server.close());
  }
  const preload = new URL("../../scripts/qualification-resolution-recorder.mjs", import.meta.url);
  child = spawn(process.execPath, testFile ? ["--test", file] : [file], { cwd: root, timeout: 10000,
    env: { NODE_OPTIONS: "--import=" + preload.href, DACS_QUALIFICATION_RESOLUTION_SOCKET: socket,
      DACS_QUALIFICATION_RECORDER_FAILURE: marker, ...env } });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, stderr);
  await Promise.all(connections);
  const bytes = Buffer.concat(chunks).toString();
  const failure = await files.readFile(marker, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
  return { code, failure, bytes, stdout, stderr, local, connections };
}

test("the recorder sends every resolution that is not a built-in to the parent socket", async t => {
  if (!await hasHooks(t)) return;
  const { bytes, code, stderr, local } = await recorderChild(t, { testFile: true });
  assert.equal(code, 0, stderr);
  const lines = bytes.trimEnd().split("\n");
  assert.equal(new Set(lines).size, lines.length);
  const rows = lines.map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.specifier === "./local.mjs" && row.resolved === local));
  assert.ok(rows.every(row => !row.resolved.startsWith("node:") && !row.resolved.endsWith("qualification-test-reporter.mjs")));
});

test("the recorder refuses to load without a connectable absolute socket path", async t => {
  for (const env of [{ DACS_QUALIFICATION_RESOLUTION_SOCKET: undefined }, { DACS_QUALIFICATION_RESOLUTION_SOCKET: "relative" }, {}]) {
    const result = await recorderChild(t, { listen: false, env, source: 'console.log("started");' });
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, "");
    assert.ok(result.failure);
  }
});

test("the recorder ignores the old log and tree variables", async t => {
  for (const name of ["DACS_QUALIFICATION_RECORDER_FAILURE", "DACS_QUALIFICATION_RESOLUTION_SOCKET"]) {
    const result = await recorderChild(t, { listen: false, env: { [name]: undefined } });
    assert.notEqual(result.code, 0);
    assert.equal(Boolean(result.failure), name.endsWith("SOCKET"));
  }
  if (!await hasHooks(t)) return;
  const run = await recorderChild(t, { env: { DACS_QUALIFICATION_TREE: "ignored", DACS_QUALIFICATION_RESOLUTION_LOG: "ignored" } });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.failure, undefined);
});

test("a child that ends right after a resolution still delivers its lines", async t => {
  if (!await hasHooks(t)) return;
  const result = await recorderChild(t, { source: 'await import("./local.mjs");' });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.bytes.includes(result.local));
  const pending = await recorderChild(t, { pause: true, source: `
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    for (let i = 0; i < 2000; i++) require("./" + "./".repeat(i) + "local.mjs");
    process.exit(0);` });
  assert.notEqual(pending.code, 0);
});

test("a child whose socket was lost exits with a failure", async t => {
  if (!await hasHooks(t)) return;
  const result = await recorderChild(t, { lost: true, source: 'for await (const chunk of process.stdin) await import("./local.mjs");' });
  assert.notEqual(result.code, 0);
  assert.ok(result.failure);
});

test("the recorder sends only resolution lines and closes its socket without control frames", async t => {
  if (!await hasHooks(t)) return;
  const { code, failure, bytes, connections } = await recorderChild(t);
  assert.equal(code, 0);
  assert.ok(connections.length);
  assert.equal(failure, undefined);
  assert.ok(bytes.endsWith("\n"));
  for (const line of bytes.trimEnd().split("\n")) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["parent", "resolved", "specifier"]);
});
