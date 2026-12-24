import assert from "node:assert/strict";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { runnerArgumentTemplate, verifyObservedProof } from "../../scripts/qualification-observation.mjs";
import { regressionEnvironment } from "../../scripts/qualification-plugin-run.mjs";
import { qualificationGraphIdentities, readFrozenIdentities, recordBindings } from "../../scripts/qualification-producer.mjs";
import { parseQualificationSuite, QUALIFICATION_TEST_REPORT_MAX_BYTES } from "../../scripts/qualification-test-run.mjs";
import { passingReport, runnerFixture } from "./fixtures/observed-runner.fixture.mjs";

const observer = () => import("../../scripts/qualification-observer.mjs");
const pluginKind = "plugin-regression:stdio";
const fixturePath = name => fileURLToPath(new URL("./fixtures/" + name, import.meta.url));
const preload = fixturePath("socket-resolution-preload.mjs");
const shim = fixturePath("child-shim-stand-in.mjs");
const unobserved = reason => ({ code: "test_run_unobserved", reason });
const invocation = unobserved("runner-invocation");
const causedBy = (expected, code) => error => {
  assert.equal(error.code, expected.code);
  assert.equal(error.reason, expected.reason);
  assert.equal(error.cause.code, code);
  return true;
};
const invalid = reason => ({ code: "observation_input_invalid", reason });
const exit = (exitCode = 0, stdout = Buffer.alloc(0)) => ({
  exitCode, stdout, stderr: Buffer.alloc(0), signal: null, timedOut: false, cause: null,
});
const changeDigit = value => (value[0] === "0" ? "1" : "0") + value.slice(1);
const decode = payload => JSON.parse(Buffer.from(payload, "base64url"));
const encode = value => Buffer.from(JSON.stringify(value));
const readJson = async path => JSON.parse(await fs.readFile(path));

function setEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const saved = process.env[name];
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
    process.env[name] = value;
  }
}

function double(suite, { prepare, run } = {}) {
  const starts = [], prepares = [];
  async function launcher(spec) {
    const args = [spec.command, ...spec.args];
    if (args.includes("prepare")) {
      prepares.push(spec);
      const dirs = args.slice(-2);
      if (prepare) return prepare(...dirs);
      for (const path of dirs) await fs.mkdir(path, { mode: 0o700 });
      return exit();
    }
    starts.push(spec);
    return run ? run(spec) : exit(0, passingReport(suite));
  }
  return { launcher, starts, prepares };
}

test("editing a reviewed suite list refuses before the runner starts", async t => {
  const { assertReviewedR1R2Suite, observeRunnerForTest, REVIEWED_R1_R2_MATRIX } = await observer();
  assert.ok(Object.isFrozen(REVIEWED_R1_R2_MATRIX));
  for (const kind of ["r1", "r2"]) {
    const { input, host, suite } = await runnerFixture(t, kind);
    const { launcher, starts, prepares } = double(suite);
    assertReviewedR1R2Suite(kind, suite);
    assertReviewedR1R2Suite(kind, { ...suite, required: [...suite.required].reverse() });
    for (const edit of [
      draft => { draft.files.shift(); draft.required = draft.required.filter(check => draft.files.includes(check.file)); },
      draft => draft.required.pop(),
      draft => draft.files.push("test/extra.test.mjs"),
      draft => draft.files.reverse(),
      draft => Object.assign(draft, { build: "build", buildOutput: ["dist"] }),
    ]) {
      const draft = structuredClone(suite);
      edit(draft);
      const suiteBytes = encode(draft);
      parseQualificationSuite(suiteBytes);
      await assert.rejects(observeRunnerForTest({ ...input, suiteBytes }, { ...host, launcher }), unobserved("suite-source"));
    }
    assert.equal(prepares.length, 0);
    assert.equal(host.signer.check.mock.callCount(), 0);
    await observeRunnerForTest(input, { ...host, launcher });
    assert.equal(starts.length, 1);
  }
});

test("an edited exit code or killed runner cannot yield a passing observation", async t => {
  const { observeRunnerForTest } = await observer();
  const { root, input, host, suite } = await runnerFixture(t);
  const target = join(input.checkoutRealPath, suite.files[0]);
  const observe = overrides => observeRunnerForTest({ ...input, ...overrides }, host);
  async function fails(code, overrides) {
    await assert.rejects(observe(overrides), error => {
      assert.equal(error.code, "test_run_unobserved");
      assert.equal(error.reason, "process-exit");
      assert.equal(error.cause.code, code);
      return true;
    });
  }
  await fs.writeFile(target, "process.exit(1);");
  await fails(1);
  await fails("ENOENT", { checkoutRealPath: join(root, "absent") });
  await fs.writeFile(target, 'import test from "node:test"; test("other", () => {});');
  await assert.rejects(observe(), { code: "test_run_incomplete", reason: "required-missing" });
  await fs.writeFile(target, 'process.stdin.resume(); setInterval(() => {}, 60000);');
  await assert.rejects(observeRunnerForTest(input, { ...host, runSeconds: 1 }), causedBy(unobserved("process-exit"), "ETIMEDOUT"));
  // Node's test workers have their own pipes. These local programs act on the runner's pipes and pid.
  const executable = join(root, "runner.mjs");
  const runner = { ...input.runner, executable };
  const program = source => fs.writeFile(executable, "#!" + process.execPath + "\n" + source, { mode: 0o700 });
  await program('process.kill(process.pid, "SIGTERM");');
  await fails("SIGTERM", { runner });
  for (const pipe of ["stdout", "stderr"]) {
    await program("process." + pipe + ".write(Buffer.alloc(" + (QUALIFICATION_TEST_REPORT_MAX_BYTES + 1) + "));");
    await fails("output_oversized", { runner });
  }
  await program(`import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", "process.stdout.on('error', () => process.exit()); setInterval(() => process.stdout.write('x'), 50)"],
      { stdio: ["ignore", "inherit", "ignore"], detached: true });
    child.unref();`);
  await fails("pipe_not_closed", { runner });
  assert.equal(host.signer.use.mock.callCount(), 0);
});

test("a real child with no required checks cannot gain production authority", async t => {
  const { observeRunnerForTest } = await observer();
  const { input, host, suite } = await runnerFixture(t);
  setEnvironment(t, { NODE_TEST_CONTEXT: "observer" });
  const path = join(input.checkoutRealPath, suite.files[0]);
  const original = await fs.readFile(path, "utf8");
  for (const [source, reason] of [[original.replace("test(", "test.skip("), "required-not-passed"],
    [original.replace(suite.required[0].test, "different"), "required-missing"]]) {
    await fs.writeFile(path, source + '\nif (process.env.NODE_TEST_CONTEXT === "observer") throw Error("inherited context");');
    await assert.rejects(observeRunnerForTest(input, host), { code: "test_run_incomplete", reason });
  }
  assert.equal(host.signer.use.mock.callCount(), 0);
});

test("the child home and temp directories are created by the test account and checked before and after", async t => {
  const { observeRunnerForTest } = await observer();
  const { input, host, suite } = await runnerFixture(t);
  const { accounts } = host;
  const attempts = [];
  const observe = overrides => observeRunnerForTest(input, { ...host, ...overrides });
  for (const prepare of [
    async () => exit(1),
    async () => exit(),
    async (home, tmp) => { await fs.symlink(accounts.childRoot, home); await fs.mkdir(tmp, { mode: 0o700 }); return exit(); },
    async (home, tmp) => {
      for (const dir of [home, tmp]) await fs.mkdir(dir, { mode: 0o700 });
      await fs.chmod(tmp, 0o755);
      return exit();
    },
  ]) {
    const { launcher, starts } = double(suite, { prepare });
    await assert.rejects(observe({ launcher }), invocation);
    assert.equal(starts.length, 0);
  }
  const { launcher, starts, prepares } = double(suite);
  const occupied = { ...fs, lstat: path => fs.lstat(path.endsWith("-tmp") ? accounts.childRoot : path) };
  await assert.rejects(observe({ launcher, fs: occupied }), invocation);
  await assert.rejects(observe({ launcher, accounts: { ...accounts, observerUid: process.geteuid() } }), invocation);
  assert.equal(prepares.length, 0);
  await assert.rejects(observe({ launcher, fs: { ...fs, async lstat(path) {
    const stat = await fs.lstat(path);
    if (path.endsWith("-home")) stat.uid = accounts.observerUid;
    return stat;
  } } }), invocation);
  assert.equal(starts.length, 0);
  const interrupted = double(suite, { run() { throw new Error("stopped"); } });
  await assert.rejects(observe({ launcher: interrupted.launcher }), { ...unobserved("process-exit"), cause: new Error("stopped") });
  await observe({ launcher });
  const { HOME, TMPDIR } = starts[0].env;
  assert.notEqual(HOME, interrupted.starts[0].env.HOME);
  assert.deepEqual(prepares.at(-1).args.slice(-2), [HOME, TMPDIR]);
  assert.match(HOME.slice(accounts.childRoot.length), /^\/[0-9a-f]{32}-home$/);
  assert.equal(TMPDIR, HOME.replace(/-home$/, "-tmp"));
  const mkdir = async (...args) => { attempts.push(args); return fs.mkdir(...args); };
  await assert.rejects(observe({ fs: { ...occupied, mkdir } }), invocation);
  assert.deepEqual(attempts, []);
  const result = await observe({ fs: { ...fs, mkdir } });
  assert.equal(result.resolutionBytes, null);
  assert.equal(attempts.length, 2);
  for (const [path, options] of attempts) {
    assert.deepEqual(options, { mode: 0o700 });
    assert.equal((await fs.lstat(path)).mode & 0o7777, 0o700);
  }
});

test("an unsafe key file or an unavailable test account refuses before any proof is signed", async t => {
  const { observeRunner, observeRunnerForTest } = await observer();
  const { root, input, production, host, suite, id, privateKey } = await runnerFixture(t);
  await assert.rejects(observeRunner(production), unobserved("key-unavailable"));
  for (const field of ["runner", "checkoutRealPath", "launcher", "fs", "signer", "trustBytes", "exitCode", "reportBytes"]) {
    await assert.rejects(observeRunner({ ...production, [field]: input[field] ?? {} }), invalid(field));
  }
  await assert.rejects(observeRunner(production, host), invalid("host"));
  for (const [field, value] of [["runId", ".."], ["kind", "other"], ["suiteBytes", "not bytes"],
    ["bindings", {}], ["suiteSource", { ...production.suiteSource, path: 1 }]]) {
    await assert.rejects(observeRunner({ ...production, [field]: value }), invalid(field));
  }
  const suiteBytes = Buffer.concat([production.suiteBytes, Buffer.from(" ")]);
  assert.deepEqual(parseQualificationSuite(suiteBytes), suite);
  await assert.rejects(observeRunner({ ...production, suiteBytes }), unobserved("suite-source"));
  const plugin = await runnerFixture(t, pluginKind);
  for (const field of ["checked", "roots"]) {
    await assert.rejects(observeRunner({ ...plugin.production, plugin: { [field]: {} } }), invalid("plugin"));
  }
  const { launcher, starts, prepares } = double(suite);
  const observe = overrides => observeRunnerForTest(input, { ...host, launcher, ...overrides });
  const open = t.mock.fn(fs.open);
  await assert.rejects(observe({ fs: undefined, signer: undefined }), invalid("host"));
  await assert.rejects(observe({ fs: { ...fs, open }, signer: undefined }), invalid("host"));
  await assert.rejects(observe({ fs: { ...fs, open }, signer: undefined,
    keyPath: "/etc/dacs-qualification/observer-key.pk8" }), invalid("host"));
  for (const runSeconds of [0, 0.5, 1801]) await assert.rejects(observe({ runSeconds }), invalid("host"));
  await assert.rejects(observe({ accounts: { ...host.accounts, observerUid: 0 } }), invocation);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(prepares.length, 0);
  await observe({ fs: undefined });
  assert.equal(starts.length, 1);
  const denied = Object.assign(new Error("denied"), { code: "EPERM" });
  for (const failure of [exit(1), { ...exit(), cause: denied }]) {
    const refused = double(suite, { prepare: async () => failure });
    await assert.rejects(observe({ launcher: refused.launcher }), causedBy(invocation, failure.cause?.code ?? 1));
    assert.equal(refused.starts.length, 0);
  }
  await assert.rejects(observe({ accounts: { ...host.accounts, observerUid: process.geteuid() } }), invocation);

  const directory = join(root, "custody"), keyPath = join(directory, "local.pk8");
  await fs.mkdir(directory, { mode: 0o700 });
  const keyBytes = privateKey.export({ format: "der", type: "pkcs8" });
  await fs.writeFile(keyPath, keyBytes, { mode: 0o400 });
  const buffers = [], closed = [];
  let wrongOwner, unreadable = false;
  function asOwner(stat, path) {
    stat.uid = path === wrongOwner ? process.geteuid() : host.accounts.observerUid;
    return stat;
  }
  const files = { ...fs,
    async lstat(path) {
      const stat = await fs.lstat(path);
      return path === directory ? asOwner(stat, path) : stat;
    },
    async open(path, flags) {
      if (path !== keyPath && path !== keyPath + ".link") return fs.open(path, flags);
      if (unreadable) throw denied;
      const file = await fs.open(path, flags);
      return {
        stat: async () => asOwner(await file.stat(), path),
        async read(buffer, ...args) {
          buffers.push(buffer);
          return file.read(buffer, ...args);
        },
        async close() { await file.close(); closed.push(path); },
      };
    },
  };
  const custody = overrides => observe({ signer: undefined, fs: files, keyPath, ...overrides });
  const unavailable = { code: "observation_signer_unavailable", reason: "key-unavailable" };
  await fs.symlink(keyPath, keyPath + ".link");
  await assert.rejects(custody({ keyPath: keyPath + ".link" }), unavailable);
  for (const [path, mode, safe] of [[directory, 0o755, 0o700], [keyPath, 0o440, 0o400]]) {
    await fs.chmod(path, mode);
    await assert.rejects(custody(), unavailable);
    await fs.chmod(path, safe);
    wrongOwner = path;
    await assert.rejects(custody(), unavailable);
    wrongOwner = undefined;
  }
  unreadable = true;
  await assert.rejects(custody(), causedBy(unavailable, "EPERM"));
  unreadable = false;
  assert.equal(prepares.length, 1);
  const changed = double(suite, { run() { wrongOwner = keyPath; return exit(0, passingReport(suite)); } });
  await assert.rejects(custody({ launcher: changed.launcher }), unavailable);
  wrongOwner = undefined;
  assert.deepEqual(buffers, []);
  const proof = await custody();
  assert.equal(verifyObservedProof(proof.proofBytes, host.trustBytes).keyId, id);
  const count = closed.length;
  buffers.length = 0;
  const throwing = t.mock.method(crypto, "sign", () => { throw denied; });
  syncBuiltinESMExports();
  try { await assert.rejects(custody(), unavailable); }
  finally { throwing.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(closed.length, count + 2);
  assert.ok(buffers.length > 0);
  for (const buffer of buffers) assert.ok(buffer.every(byte => byte === 0));
  await assert.rejects(custody({ trustBytes: encode({}) }), unobserved("key-unavailable"));
});

test("plugin observation passes the filed interfaces exactly and returns the required counts", async t => {
  const { observeRunnerForTest } = await observer();
  const { input, host, suite } = await runnerFixture(t, pluginKind);
  const admit = t.mock.fn(() => ({ sdkResolutions: 1 }));
  const environment = t.mock.fn(regressionEnvironment);
  const observe = (pluginDeps, overrides) => observeRunnerForTest(input, { ...host, socketPreloadPath: preload, pluginDeps, ...overrides });
  const result = await observe({ regressionEnvironment: environment, assertResolutionsAdmitted: admit });
  const { resolutionBytes, counts, observation, proofBytes, reportBytes, stderrBytes } = result;
  assert.deepEqual(counts, { requiredChecks: suite.required.length, passedRequired: suite.required.length });
  assert.deepEqual(verifyObservedProof(proofBytes, host.trustBytes).observation, observation);
  assert.deepEqual(observation.process, { exitCode: 0, signal: null, timedOut: false, cause: null });
  assert.deepEqual(observation.runner, { name: suite.runner, version: process.version,
    executableSha256: sha256Hex(await fs.readFile(input.runner.executable)), cwdSha256: sha256Hex(input.checkoutRealPath),
    argvSha256: sha256Hex(canonicalize(runnerArgumentTemplate(suite))) });
  assert.deepEqual(result.suiteBytes, input.suiteBytes);
  assert.equal(observation.bindingsSha256, sha256Hex(canonicalize(input.bindings)));
  assert.equal(observation.reportSha256, sha256Hex(reportBytes));
  assert.equal(observation.stderrSha256, sha256Hex(stderrBytes));
  assert.equal(observation.suiteSha256, sha256Hex(input.suiteBytes));
  assert.equal(observation.resolutionSha256, sha256Hex(resolutionBytes));
  assert.equal(resolutionBytes.toString(), '{"specifier":"local","parent":"test/local.test.mjs","resolved":"local.mjs"}\n');
  assert.equal(admit.mock.callCount(), 1);
  assert.deepEqual(admit.mock.calls[0].arguments, [{ logBytes: resolutionBytes, tree: input.checkoutRealPath, ...input.plugin, suiteFiles: suite.files, preload }]);
  assert.equal(environment.mock.callCount(), 1);
  const { arguments: [args], result: env } = environment.mock.calls[0];
  assert.ok(args.failurePath.endsWith("-recorder-failure"));
  assert.deepEqual([env.NO_COLOR, env.NODE_PATH, env.npm_config_userconfig], ["1", "", "/dev/null"]);
  const launched = await readJson(join(env.HOME, "runner.json"));
  assert.deepEqual(launched, { ...args.env, NODE_OPTIONS: "--import=" + preload, DACS_QUALIFICATION_RESOLUTION_SOCKET: args.logPath,
    DACS_QUALIFICATION_RECORDER_FAILURE: args.failurePath });
  for (const code of ["plugin_regression_resolution_log_invalid", "plugin_regression_outside_tree",
    "plugin_regression_sdk_mismatch", "plugin_regression_no_sdk_resolution"]) {
    const refused = Object.assign(new Error("not admitted"), { code });
    await assert.rejects(observe({ assertResolutionsAdmitted() { throw refused; } }), error => error === refused);
  }
  await assert.rejects(observe({ assertResolutionsAdmitted: () => ({ sdkResolutions: 0 }) }), unobserved("resolution-mismatch"));
  const { launcher, starts } = double(suite);
  for (const edit of [env => delete env.NO_COLOR, env => { env.extra = "x"; }, env => { env.NODE_OPTIONS = ""; }]) {
    await assert.rejects(observe({ regressionEnvironment(options) {
      const env = regressionEnvironment(options);
      edit(env);
      return env;
    } }, { launcher }), invocation);
  }
  assert.equal(starts.length, 0);
  assert.equal(host.signer.use.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(host.accounts.socketParent), []);
});

test("a recorder failure marker or a damaged resolution log refuses before signing", async t => {
  const { observeRunnerForTest } = await observer();
  const { input, host } = await runnerFixture(t, pluginKind);
  const { socketParent } = host.accounts;
  const admit = t.mock.fn(() => ({ sdkResolutions: 1 }));
  const observe = overrides => observeRunnerForTest(input, { ...host, socketPreloadPath: preload,
    pluginDeps: { assertResolutionsAdmitted: admit }, ...overrides });
  const leftover = "q-" + "0".repeat(32);
  await fs.mkdir(join(socketParent, leftover));
  for (const [flag, expected] of [["refuse", { code: "plugin_regression_resolution_log_invalid",
    reason: "recorder-refused", detail: { reason: "recorder-refused" } }], ["partial", unobserved("resolution-mismatch")]]) {
    const path = join(input.checkoutRealPath, flag);
    await fs.writeFile(path, "");
    await assert.rejects(observe(), expected);
    await fs.unlink(path);
    assert.deepEqual(await fs.readdir(socketParent), [leftover]);
  }
  const launcher = t.mock.fn();
  await assert.rejects(observe({ fs, launcher }), invocation);
  await fs.chmod(socketParent, 0o755);
  await assert.rejects(observe({ launcher }), invocation);
  assert.equal(launcher.mock.callCount(), 0);
  assert.equal(admit.mock.callCount(), 0);
  assert.equal(host.signer.use.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(socketParent), [leftover]);
});

test("the runner child gets only the allowed environment names", async t => {
  const { observeRunnerForTest } = await observer();
  setEnvironment(t, { LANG: "invalid language", LC_ALL: "C", TZ: "UTC", NODE_TEST_CONTEXT: "observer",
    NODE_TEST_WORKER_ID: "observer", NODE_OPTIONS: "--trace-warnings", NPM_TOKEN: "absent", SUDO_USER: "observer" });
  const sudo = { SUDO_COMMAND: "run", SUDO_USER: "local", SUDO_UID: "1", SUDO_GID: "2" };
  const bootstrap = { PATH: "/usr/bin:/bin" };
  for (const kind of ["r1", "r2", pluginKind]) {
    const { input, host, suite } = await runnerFixture(t, kind);
    const { launcher, starts, prepares } = double(suite, { run: () => exit(1) });
    const observe = overrides => observeRunnerForTest(input, { ...host, ...overrides });
    const expected = (HOME, TMPDIR) => ({ PATH: input.runner.pathDirectory + ":/usr/local/bin:/usr/bin:/bin", HOME, TMPDIR, LC_ALL: "C", TZ: "UTC" });
    await assert.rejects(observe({ launcher }), unobserved("process-exit"));
    const [HOME, TMPDIR] = prepares[0].args.slice(-2);
    const selected = expected(HOME, TMPDIR);
    if (input.plugin) {
      const socket = starts[0].env.DACS_QUALIFICATION_RESOLUTION_SOCKET;
      assert.equal(dirname(dirname(socket)), host.accounts.socketParent);
      Object.assign(selected, { NODE_OPTIONS: "--import=" + new URL("../../scripts/qualification-resolution-recorder.mjs", import.meta.url).href,
        DACS_QUALIFICATION_RESOLUTION_SOCKET: socket, DACS_QUALIFICATION_RECORDER_FAILURE: HOME.replace(/-home$/, "-recorder-failure") });
      for (const name of ["PATH", "NODE_PATH", "npm_config_userconfig", "HOME", "DACS_QUALIFICATION_TREE",
        "DACS_QUALIFICATION_RESOLUTION_LOG", "DACS_QUALIFICATION_RECORDER_FAILURE", "NODE_OPTIONS", "extra"]) {
        await assert.rejects(observe({ launcher, pluginDeps: { regressionEnvironment(options) {
          const env = regressionEnvironment(options);
          if (name === "HOME") delete env.HOME;
          else env[name] = "changed";
          return env;
        } } }), invocation);
      }
      assert.equal(starts.length, 1);
    }
    assert.deepEqual(starts[0].env, selected);
    await assert.rejects(observe({ launchPrefix: undefined, launcher }), unobserved("process-exit"));
    for (const [spec, mode, seconds] of [[prepares.at(-1), "prepare", 30], [starts.at(-1), "run", 1800]]) {
      assert.equal(spec.command, "/usr/bin/sudo");
      assert.deepEqual(spec.args.slice(0, 7), ["-n", "-u", "dacs-test", "--", "/usr/bin/node",
        "/usr/local/libexec/dacs-qualification-child.mjs", mode]);
      assert.ok(!spec.args.includes("-E") && !spec.args.includes("-S"));
      assert.deepEqual(spec.env, bootstrap);
      assert.equal(spec.seconds, seconds);
    }
    if (kind === "r2") continue;
    process.env.LANG = "C";
    if (!input.plugin) {
      await fs.appendFile(join(input.checkoutRealPath, suite.files[0]), `
        import { writeFileSync } from "node:fs";
        const { NODE_TEST_CONTEXT, NODE_TEST_WORKER_ID, ...env } = process.env;
        if (NODE_TEST_WORKER_ID !== undefined && NODE_TEST_WORKER_ID !== "1") throw Error("Unexpected test worker");
        writeFileSync(env.HOME + "/runner.json", JSON.stringify(env));`);
    }
    await observe({ launchPrefix: [process.execPath, shim], socketPreloadPath: preload,
      pluginDeps: { assertResolutionsAdmitted: () => ({ sdkResolutions: 1 }) } });
    process.env.LANG = "invalid language";
    const dirs = await fs.readdir(host.accounts.childRoot);
    const homes = dirs.filter(name => name.endsWith("-home")).map(name => join(host.accounts.childRoot, name));
    const [home] = (await Promise.all(homes.map(async path => (await fs.readdir(path)).includes("run.json") ? path : null))).filter(Boolean);
    const temp = home.replace(/-home$/, "-tmp");
    const prepare = await readJson(join(home, "prepare.json")), run = await readJson(join(home, "run.json"));
    for (const spec of [prepare, run]) {
      assert.deepEqual(spec.env, bootstrap);
      assert.deepEqual(spec.execArgv, []);
    }
    assert.deepEqual(prepare.argv, ["prepare", home, temp]);
    assert.equal(run.argv[0], "run");
    assert.equal(run.argv[2], input.runner.executable);
    const sdk = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);
    assert.deepEqual(run.argv.slice(3), runnerArgumentTemplate(suite).map(arg => arg.replace("{sdk}", sdk).replace("{cwd}", input.checkoutRealPath)));
    assert.deepEqual(decode(run.argv[1]), run.payload);
    const payload = { ...expected(home, temp), LANG: "C" };
    if (input.plugin) Object.assign(payload, { NODE_OPTIONS: "--import=" + preload,
      DACS_QUALIFICATION_RESOLUTION_SOCKET: run.payload.DACS_QUALIFICATION_RESOLUTION_SOCKET,
      DACS_QUALIFICATION_RECORDER_FAILURE: home.replace(/-home$/, "-recorder-failure") });
    assert.deepEqual(run.payload, payload);
    assert.deepEqual(await readJson(join(home, "runner.json")), { ...payload, ...sudo });
  }
});

test("a plugin run whose suite source or bindings differ from the fresh preflight refuses before launch", async t => {
  const { observeRunnerForTest } = await observer();
  const { production, checked, input, host, suite } = await runnerFixture(t, pluginKind);
  const { launcher, starts, prepares } = double(suite, { run: () => exit(1) });
  const preflightPlugin = t.mock.fn(async () => checked);
  const regressionRunner = t.mock.fn(() => input.runner);
  const mkdir = t.mock.fn(host.fs.mkdir);
  const observe = (request, derive = regressionRunner) => observeRunnerForTest(request, { ...host, launcher,
    launchPrefix: undefined, fs: { ...host.fs, mkdir }, pluginDeps: { preflightPlugin, regressionRunner: derive } });
  await assert.rejects(observe({ ...input, plugin: { ...input.plugin, extra: true } }), invalid("plugin"));
  for (const change of [{ extra: true }, { plugin: "http-mcp" }, { "run-id": "other" }, { "plugin-revision": [null, null] }]) {
    const options = { ...production.plugin.options, ...change };
    await assert.rejects(observe({ ...production, plugin: { options } }), invalid("plugin"));
  }
  assert.equal(preflightPlugin.mock.callCount(), 0);
  for (const edit of [
    draft => { draft.suiteBytes = Buffer.concat([draft.suiteBytes, Buffer.from(" ")]); },
    draft => { draft.suiteSource.revision = changeDigit(draft.suiteSource.revision); },
    draft => { draft.suiteSource.path = "http-mcp/qualification-suite.json"; },
    draft => { draft.suiteSource.repository = "sdk"; },
    draft => { draft.bindings.sourceCommit = changeDigit(draft.bindings.sourceCommit); },
    draft => { draft.bindings.archives[0].integrity = draft.bindings.archives[1].integrity; },
    draft => { draft.bindings.pluginRevisions["http-mcp"] = changeDigit(draft.bindings.pluginRevisions["http-mcp"]); },
    draft => { draft.bindings.nodeRecordSha256 = changeDigit(draft.bindings.nodeRecordSha256); },
    draft => { draft.bindings.graphs["plugin:stdio"] = changeDigit(checked.graphIdentity); },
  ]) {
    const draft = { ...structuredClone(production), suiteBytes: production.suiteBytes };
    edit(draft);
    await assert.rejects(observe(draft), invocation);
  }
  assert.equal(regressionRunner.mock.callCount(), 0);
  for (const change of [{ form: "tsx-test" }, { extra: true }]) {
    await assert.rejects(observe(production, () => ({ ...input.runner, ...change })), invocation);
  }
  assert.equal(prepares.length, 0);
  assert.equal(host.signer.check.mock.callCount(), 0);
  assert.equal(mkdir.mock.callCount(), 0);
  preflightPlugin.mock.resetCalls();
  await assert.rejects(observe(production), unobserved("process-exit"));
  assert.equal(preflightPlugin.mock.callCount(), 1);
  assert.deepEqual(preflightPlugin.mock.calls[0].arguments[0], production.plugin.options);
  assert.deepEqual(Object.keys(preflightPlugin.mock.calls[0].arguments[1]).sort(), ["env", "fs", "now", "stderr", "stdout"]);
  assert.equal(regressionRunner.mock.callCount(), 1);
  assert.deepEqual(regressionRunner.mock.calls[0].arguments, [{ suite, tree: checked.tree, rootLock: checked.roots.lock, execPath: process.execPath }]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].cwd, checked.tree);
  assert.equal(starts[0].args[8], input.runner.executable);
  assert.equal(host.signer.use.mock.callCount(), 0);
});

test("a production observation refuses sdk bindings that differ from the frozen evidence before any key read", async t => {
  const { observeRunner } = await observer();
  const { production, root } = await runnerFixture(t);
  const { frozen } = production;
  const identities = await readFrozenIdentities(frozen);
  const graphs = await qualificationGraphIdentities({ ...frozen, provenance: identities.provenance });
  const expected = recordBindings(identities, graphs);
  await assert.rejects(observeRunner({ ...production, bindings: expected }), unobserved("key-unavailable"));
  for (const edit of [
    value => { value.sourceCommit = changeDigit(value.sourceCommit); },
    value => { value.archives[0].integrity = value.archives[1].integrity; },
    value => { value.graphs["consume:with-native"] = changeDigit(value.graphs["consume:with-native"]); },
    value => { value.graphs["plugin:stdio"] = changeDigit(value.graphs["plugin:stdio"]); },
    value => { value.graphs.extra = value.graphs["plugin:stdio"]; },
    value => { value.nodeRecordSha256 = changeDigit(value.nodeRecordSha256); },
    value => { value.pluginRevisions.stdio = changeDigit(value.pluginRevisions.stdio); },
  ]) {
    const bindings = structuredClone(expected);
    edit(bindings);
    await assert.rejects(observeRunner({ ...production, bindings }), invocation);
  }
  for (const change of [{ repository: "plugin" }, { revision: changeDigit(expected.sourceCommit) },
    { path: "scripts/qualification-suites/r2.json" }]) {
    await assert.rejects(observeRunner({ ...production, suiteSource: { ...production.suiteSource, ...change } }), unobserved("suite-source"));
  }
  const { frozen: omitted, ...withoutFrozen } = production;
  await assert.rejects(observeRunner(withoutFrozen), invalid("frozen"));
  for (const change of [{ extra: true }, { evidenceDirectory: "relative" }, { pluginRevisions: { stdio: "missing" } }]) {
    await assert.rejects(observeRunner({ ...production, frozen: { ...omitted, ...change } }), invalid("frozen"));
  }
  const plugin = await runnerFixture(t, pluginKind);
  await assert.rejects(observeRunner({ ...plugin.production, frozen }), invalid("frozen"));
  await assert.rejects(observeRunner({ ...production, frozen: { ...frozen, provenancePath: join(root, "absent") } }), { code: "evidence_unreadable" });
});
