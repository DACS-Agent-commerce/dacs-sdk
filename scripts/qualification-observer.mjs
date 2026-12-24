import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import * as files from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { runBoundedCommand } from "./bounded-command.mjs";
import { nodeEvidenceFs, QualificationEvidenceError, resolveQualificationContext } from "./produce-qualification-manifest.mjs";
import { QUALIFICATION_GRAPH_NAMES } from "./qualification-manifest.mjs";
import { encodeObservedProof, observerKeyId, readReviewedTrustBytes, runnerArgumentTemplate, verifyObservedProof } from "./qualification-observation.mjs";
import { pluginCommand, preflightPlugin } from "./qualification-plugin.mjs";
import { assertResolutionsAdmitted, regressionEnvironment, regressionRunner } from "./qualification-plugin-run.mjs";
import { PLUGIN_FOLDERS } from "./qualification-plugin-tree.mjs";
import { qualificationGraphIdentities, readFrozenIdentities, recordBindings } from "./qualification-producer.mjs";
import { openResolutionSocket, SOCKET_DIRECTORY_PARENT } from "./qualification-resolution-socket.mjs";
import { readNoFollowEvidence } from "./qualification-result-records.mjs";
import { assertCompleteTestRun, parseQualificationSuite, QUALIFICATION_SUITE_MAX_BYTES, QUALIFICATION_TEST_REPORT_MAX_BYTES, TEST_RUN_KINDS } from "./qualification-test-run.mjs";
import { isRecord } from "./release-policy-rules.mjs";

const SDK = dirname(dirname(fileURLToPath(import.meta.url)));
const OBSERVER_KEY_PATH = "/etc/dacs-qualification/observer-key.pk8";
const CHILD_DIRECTORY_ROOT = "/var/lib/dacs-qualification/child";
const CHILD_SHIM_PATH = "/usr/local/libexec/dacs-qualification-child.mjs";
const PRODUCTION_PREFIX = ["/usr/bin/sudo", "-n", "-u", "dacs-test", "--"];
const SUDO_BOOTSTRAP_ENV = { PATH: "/usr/bin:/bin" };
const RUN_SECONDS = 1800, PREPARE_SECONDS = 30, PIPE_CLOSE_GRACE_MS = 5000;
const KEY_MAX_BYTES = 512, PAYLOAD_MAX_BYTES = 8192, OBSERVED_STREAM_MAX_BYTES = QUALIFICATION_TEST_REPORT_MAX_BYTES;
const defaultAccounts = () => ({ observerUid: process.geteuid(), childRoot: CHILD_DIRECTORY_ROOT, socketParent: SOCKET_DIRECTORY_PARENT });
const PLUGIN_DEPS = { preflightPlugin, regressionRunner, regressionEnvironment, assertResolutionsAdmitted };
const closed = (value, names) => isRecord(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
const absolute = path => typeof path === "string" && isAbsolute(path);
function refusal(code, reason, message, { cause, detail } = {}) {
  const error = new QualificationEvidenceError(code, message, { cause });
  error.reason = reason;
  if (detail) error.detail = detail;
  return error;
}
const invalid = field => refusal("observation_input_invalid", field, "Invalid observation input " + field);
const unobserved = (reason, cause) => refusal("test_run_unobserved", reason, "Cannot verify run: " + reason, { cause });
const invocation = cause => unobserved("runner-invocation", cause);

function reviewed(first, titles) {
  const files = [first, "test/scripts/release-five-package.test.mjs"];
  const required = titles.map((test, index) => Object.freeze({ file: files[Math.floor(index / 2)], test }));
  return Object.freeze({ files: Object.freeze(files), required: Object.freeze(required) });
}
/** The reviewed release files in launch order and the full test titles each suite requires. */
export const REVIEWED_R1_R2_MATRIX = Object.freeze({
  r1: reviewed("test/scripts/release-checks.test.mjs", [
    "strict release requires the planned version and admits a coherent complete set",
    "consumer retains locks, resolutions, artifact hashes and toolchain after scratch removal",
    "the strict release set records strict-five admission and the policy order",
    "client and kit SBOM consumers resolve internal packages from the set's own archives",
  ]),
  r2: reviewed("test/scripts/release-workflow.test.mjs", [
    "required build CI runs the workflow contract regression",
    "strict admission is mandatory only during manual rehearsals",
    "the publisher refuses provenance missing one of the five packages before any registry read or publish",
    "the publisher publishes the five in policy order: core, dacs-node, client, seller, generator",
  ]),
});

/** Checks a parsed SDK suite and throws suite-source if its runner, files or required checks differ. */
export function assertReviewedR1R2Suite(kind, suite) {
  const expected = REVIEWED_R1_R2_MATRIX[kind];
  if (!Object.hasOwn(REVIEWED_R1_R2_MATRIX, kind) || !closed(suite, ["kind", "runner", "files", "required"])
    || suite.kind !== kind || suite.runner !== "node-test" || !equal(suite.files, expected.files)
    || !Array.isArray(suite.required) || suite.required.length !== expected.required.length
    || !expected.required.every(pair => suite.required.some(check => equal(pair, check)))) throw unobserved("suite-source");
}

function validate(input, fixture) {
  if (!isRecord(input)) throw invalid("input");
  const fields = ["kind", "runId", "suiteBytes", "suiteSource", "bindings", "plugin", "frozen"];
  if (fixture) fields.push("checkoutRealPath", "runner");
  for (const key of Object.keys(input)) if (!fields.includes(key)) throw invalid(key);
  const { kind, runId, suiteBytes, suiteSource, bindings, frozen, plugin } = input;
  if (!TEST_RUN_KINDS.includes(kind)) throw invalid("kind");
  if (typeof runId !== "string" || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/.test(runId)) throw invalid("runId");
  if (!Buffer.isBuffer(suiteBytes)) throw invalid("suiteBytes");
  if (!closed(suiteSource, ["repository", "revision", "path"]) || !["sdk", "plugin"].includes(suiteSource.repository)
    || typeof suiteSource.revision !== "string" || typeof suiteSource.path !== "string"
    || !/^[0-9a-f]{40}$/.test(suiteSource.revision) || !/^[A-Za-z0-9._@+/-]{1,512}$/.test(suiteSource.path)
    || suiteSource.path.split("/").some(part => ["", ".", ".."].includes(part))) throw invalid("suiteSource");
  if (!closed(bindings, ["sourceCommit", "archives", "graphs", "pluginRevisions", "nodeRecordSha256"])
    || !isRecord(bindings.graphs) || !isRecord(bindings.pluginRevisions) || !Array.isArray(bindings.archives)) throw invalid("bindings");
  const isPlugin = kind.startsWith("plugin-");
  if (fixture || isPlugin) {
    if (Object.hasOwn(input, "frozen")) throw invalid("frozen");
  } else {
    const paths = ["provenancePath", "nodeRecordPath", "receiptsDirectory", "evidenceDirectory"];
    if (!closed(frozen, [...paths, "pluginRevisions"]) || !paths.every(key => absolute(frozen[key]))
      || !closed(frozen.pluginRevisions, Object.keys(PLUGIN_FOLDERS))
      || !Object.values(frozen.pluginRevisions).every(value => typeof value === "string")) throw invalid("frozen");
  }
  if (fixture && !absolute(input.checkoutRealPath)) throw invalid("checkoutRealPath");
  if (isPlugin !== (plugin !== null)) throw unobserved("suite-source");
  if (!isPlugin) return;
  if (fixture) {
    if (!closed(plugin, ["rootManifest", "rootLock", "admittedArchives"]) || !isRecord(plugin.rootManifest)
      || !isRecord(plugin.rootLock) || !Array.isArray(plugin.admittedArchives)) throw invalid("plugin");
    return;
  }
  if (!closed(plugin, ["options"]) || !closed(plugin.options, pluginCommand.options.required)) throw invalid("plugin");
  const options = plugin.options, revisions = options["plugin-revision"];
  if (options.plugin !== kind.split(":")[1] || options["run-id"] !== runId || !Array.isArray(revisions) || revisions.length !== 2
    || ![...revisions, options.tree, options.checkout, options.evidence, options.provenance, options["node-record"]]
      .every(value => typeof value === "string" && value)) throw invalid("plugin");
}

async function admitSdkBindings({ kind, suiteBytes, suiteSource, bindings, frozen }) {
  const path = "scripts/qualification-suites/" + kind + ".json";
  const committed = await readNoFollowEvidence(nodeEvidenceFs, join(SDK, path), QUALIFICATION_SUITE_MAX_BYTES);
  if (!suiteBytes.equals(committed)) throw unobserved("suite-source");
  const identities = await readFrozenIdentities(frozen);
  const graphs = await qualificationGraphIdentities({ ...frozen, provenance: identities.provenance });
  if (canonicalize(bindings) !== canonicalize(recordBindings(identities, graphs))) throw invocation();
  if (!equal(suiteSource, { repository: "sdk", revision: bindings.sourceCommit, path })) throw unobserved("suite-source");
  const executable = await files.realpath(process.execPath);
  return { cwd: SDK, runner: { form: "node-test", executable, pathDirectory: dirname(executable) } };
}

function admitPluginProduction(input, checked, deps) {
  const { plugin, identities, suite, tree, roots, node, graphIdentity } = checked;
  const { bindings, suiteBytes, suiteSource } = input;
  const path = PLUGIN_FOLDERS[plugin] + "/qualification-suite.json";
  if (!suiteBytes.equals(checked.suiteBytes) || plugin !== input.plugin.options.plugin
    || !equal(suiteSource, { repository: "plugin", revision: identities.pluginRevisions[plugin], path })
    || !equal(bindings, recordBindings({ ...identities, node: { recordSha256: node.nodeRecordSha256 } }, bindings.graphs))
    || !closed(bindings.graphs, QUALIFICATION_GRAPH_NAMES) || !Object.values(bindings.graphs).every(hash => /^[a-f0-9]{64}$/.test(hash))
    || bindings.graphs["plugin:" + plugin] !== graphIdentity) throw invocation();
  const runner = deps.regressionRunner({ suite, tree, rootLock: roots.lock, execPath: process.execPath });
  return { cwd: tree, runner, plugin: { rootManifest: roots.manifest, rootLock: roots.lock, admittedArchives: identities.archives } };
}

async function resolveRun(input, fixture, deps) {
  if (fixture) return { cwd: input.checkoutRealPath, runner: input.runner, plugin: input.plugin };
  if (!input.plugin) return admitSdkBindings(input);
  const checked = await deps.preflightPlugin(input.plugin.options, resolveQualificationContext({}));
  return admitPluginProduction(input, checked, deps);
}

function ed25519RawPublicKey(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der.length !== 44 || der.subarray(0, 12).toString("hex") !== "302a300506032b6570032100") throw new Error("Invalid Ed25519 public key");
  return der.subarray(12);
}

function custodySigner(fs, uid, path) {
  async function access(callback) {
    const owned = (stat, mode) => stat.uid === uid && (stat.mode & 0o7777) === mode;
    const directory = await fs.lstat(dirname(path));
    if (!directory.isDirectory() || !owned(directory, 0o700)) throw new Error("Unsafe signing directory");
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !owned(stat, 0o400) || !stat.size || stat.size > KEY_MAX_BYTES) throw new Error("Unsafe signing file");
      if (!callback) return;
      bytes = Buffer.alloc(stat.size);
      if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw new Error("Incomplete signing key");
      const key = createPrivateKey({ key: bytes, type: "pkcs8", format: "der" });
      if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 key");
      const keyId = observerKeyId(ed25519RawPublicKey(createPublicKey(key)));
      return callback({ keyId, sign: message => sign(null, message, key) });
    } finally { bytes?.fill(0); await file.close(); }
  }
  async function use(callback) {
    try { return await access(callback); }
    catch (cause) {
      if (cause instanceof QualificationEvidenceError) throw cause;
      throw refusal("observation_signer_unavailable", "key-unavailable", "Cannot use observation key", { cause });
    }
  }
  return { check: () => use(), use };
}

async function launch({ command, args, env, cwd, seconds }) {
  let child, closed, code, cause = null, signal = null, timedOut = false;
  const stdout = [], stderr = [];
  function kill(pid, name) {
    try { process.kill(-pid, name); } catch (error) { if (error.code !== "ESRCH") cause ??= error; }
  }
  function collect(stream, chunks) {
    let remaining = OBSERVED_STREAM_MAX_BYTES + 1;
    stream.on("error", error => { cause ??= error; });
    stream.on("data", chunk => {
      if (!remaining) return;
      const kept = chunk.subarray(0, remaining);
      chunks.push(kept);
      remaining -= kept.length;
      if (!remaining) { cause ??= "output_oversized"; kill(child.pid, "SIGKILL"); }
    });
  }
  function start(command, args, { detached }) {
    child = spawn(command, args, { detached, env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    closed = new Promise(resolve => child.once("close", resolve));
    child.once("error", error => { cause ??= error; });
    child.once("exit", (status, name) => { code = status; signal = name; });
    collect(child.stdout, stdout);
    collect(child.stderr, stderr);
    return child;
  }
  const diagnostic = message => { if (message.startsWith("ETIMEDOUT")) timedOut = true; };
  const exitCode = await runBoundedCommand(command, args, { seconds, attempts: 1, start, diagnostic, kill });
  const timer = setTimeout(() => {
    cause ??= "pipe_not_closed";
    child.stdout.destroy();
    child.stderr.destroy();
  }, PIPE_CLOSE_GRACE_MS);
  await closed;
  clearTimeout(timer);
  return { exitCode: exitCode || code, signal, timedOut, cause, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

async function hop(host, cwd, mode, args, env, seconds) {
  const prefix = host.launchPrefix ?? [...PRODUCTION_PREFIX, "/usr/bin/node", CHILD_SHIM_PATH];
  if (prefix.length) {
    const payload = Buffer.from(JSON.stringify(env));
    if (payload.length > PAYLOAD_MAX_BYTES) throw invocation();
    args = [...prefix, mode, ...(mode === "run" ? [payload.toString("base64url")] : []), ...args];
    env = SUDO_BOOTSTRAP_ENV;
  } else if (mode === "prepare") args = [mode, ...args];
  const [command, ...tail] = args;
  try { return await (host.launcher ?? launch)({ command, args: tail, env, cwd, seconds }); }
  catch (cause) { throw mode === "prepare" || cause.code === "EPERM" ? invocation(cause) : unobserved("process-exit", cause); }
}

function checkExit({ exitCode, signal, timedOut, cause }, preparing = false) {
  if (exitCode === 0 && signal === null && timedOut === false && cause === null) return;
  const code = timedOut ? "ETIMEDOUT" : cause ?? signal ?? exitCode;
  const error = code instanceof Error ? code : Object.assign(new Error("Child failed: " + code), { code });
  throw preparing || error.code === "EPERM" ? invocation(error) : unobserved("process-exit", error);
}

async function absent(fs, path) {
  try { await fs.lstat(path); }
  catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
  throw new Error("Child entry already exists");
}

async function prepareChildDirectories(host, { cwd, plugin }) {
  const { fs, accounts: { childRoot, observerUid } } = host;
  const prefix = join(childRoot, randomBytes(16).toString("hex"));
  const home = prefix + "-home", tmp = prefix + "-tmp", marker = prefix + "-recorder-failure";
  try {
    const root = await fs.lstat(childRoot);
    if (!root.isDirectory() || root.uid === observerUid || (root.mode & 0o022)) throw new Error("Unsafe child root");
    for (const path of plugin ? [home, tmp, marker] : [home, tmp]) await absent(fs, path);
    if (!host.launcher && host.launchPrefix?.length === 0) {
      for (const path of [home, tmp]) await fs.mkdir(path, { mode: 0o700 });
    } else checkExit(await hop(host, cwd, "prepare", [home, tmp], {}, PREPARE_SECONDS), true);
    for (const path of [home, tmp]) {
      const stat = await fs.lstat(path);
      if (!stat.isDirectory() || stat.uid !== root.uid || (stat.mode & 0o7777) !== 0o700) throw new Error("Unsafe child directory");
    }
    return { home, tmp, marker };
  } catch (cause) { throw cause instanceof QualificationEvidenceError ? cause : invocation(cause); }
}

function environment(host, { cwd, runner }, { home, tmp, marker }, socket) {
  const env = { PATH: runner.pathDirectory + ":/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: tmp };
  for (const name of ["LANG", "LC_ALL", "TZ"]) {
    const value = process.env[name];
    if (value && /^[A-Za-z0-9._@:/+-]{1,64}$/.test(value)) env[name] = value;
  }
  if (!socket) return env;
  const logPath = socket.socketPath, NODE_OPTIONS = "--import=" + new URL("./qualification-resolution-recorder.mjs", import.meta.url).href;
  const actual = host.pluginDeps.regressionEnvironment({ env: { ...env }, tree: cwd, logPath, failurePath: marker, runner });
  if (!equal(actual, { ...env, PATH: runner.pathDirectory + ":" + env.PATH, NODE_OPTIONS, DACS_QUALIFICATION_TREE: cwd,
    DACS_QUALIFICATION_RESOLUTION_LOG: logPath, DACS_QUALIFICATION_RECORDER_FAILURE: marker,
    NO_COLOR: "1", NODE_PATH: "", npm_config_userconfig: "/dev/null" })) throw invocation();
  return { ...env, NODE_OPTIONS: host.socketPreloadPath ? "--import=" + host.socketPreloadPath : actual.NODE_OPTIONS,
    DACS_QUALIFICATION_RESOLUTION_SOCKET: logPath, DACS_QUALIFICATION_RECORDER_FAILURE: actual.DACS_QUALIFICATION_RECORDER_FAILURE };
}

async function admitLog(host, run, marker, logBytes, suiteFiles, preload) {
  try { await absent(host.fs, marker); }
  catch (cause) {
    const reason = "recorder-refused";
    throw refusal("plugin_regression_resolution_log_invalid", reason, "Recorder refused the run", { cause, detail: { reason } });
  }
  const result = host.pluginDeps.assertResolutionsAdmitted({ logBytes, tree: run.cwd, ...run.plugin, suiteFiles, preload });
  if (!Number.isSafeInteger(result?.sdkResolutions) || result.sdkResolutions < 1) throw unobserved("resolution-mismatch");
}

async function observeWith(input, host, fixture) {
  validate(input, fixture);
  const { kind, runId, suiteBytes, suiteSource, bindings } = input;
  const suite = parseQualificationSuite(suiteBytes);
  if (suite.kind !== kind) throw unobserved("suite-source");
  if (!input.plugin) assertReviewedR1R2Suite(kind, suite);
  const run = await resolveRun(input, fixture, host.pluginDeps);
  const { runner, cwd, plugin } = run;
  if (!closed(runner, ["form", "executable", "pathDirectory"]) || !absolute(runner.executable)
    || !absolute(runner.pathDirectory) || runner.form !== suite.runner) throw fixture ? unobserved("suite-source") : invocation();
  const trustBytes = host.trustBytes ?? await readReviewedTrustBytes();
  if (host.accounts.observerUid === 0) throw invocation(new Error("Observer must be unprivileged"));
  await host.signer.check();
  const hash = createHash("sha256");
  try { for await (const chunk of createReadStream(runner.executable)) hash.update(chunk); }
  catch (cause) { throw invocation(cause); }
  const template = runnerArgumentTemplate(suite);
  const argv = template.map(arg => arg.replace(/\{(sdk|cwd)\}/, (_, name) => name === "sdk" ? SDK : cwd));
  const { fs, accounts: { observerUid, socketParent, socketGid, childRoot } } = host;
  let socket;
  try {
    if (plugin) {
      const gid = socketGid ?? (await fs.lstat(childRoot).catch(cause => { throw invocation(cause); })).gid;
      socket = await openResolutionSocket({ parent: socketParent, socketGid: gid, observerUid, fs });
    }
    const dirs = await prepareChildDirectories(host, run);
    const env = environment(host, run, dirs, socket);
    const result = await hop(host, cwd, "run", [runner.executable, ...argv], env, host.runSeconds ?? RUN_SECONDS);
    const resolutionBytes = socket ? await socket.finish() : null;
    checkExit(result);
    const { stdout: reportBytes, stderr: stderrBytes, exitCode, signal, timedOut, cause } = result;
    const { requiredChecks, passedRequired } = assertCompleteTestRun({ suite, reportBytes, exitCode });
    if (plugin) await admitLog(host, run, dirs.marker, resolutionBytes, suite.files, env.NODE_OPTIONS.slice("--import=".length));
    const observation = {
      kind, runId, suiteSource, sourceCommit: bindings.sourceCommit, bindingsSha256: sha256Hex(canonicalize(bindings)),
      suiteSha256: sha256Hex(suiteBytes), reportSha256: sha256Hex(reportBytes), stderrSha256: sha256Hex(stderrBytes),
      resolutionSha256: resolutionBytes ? sha256Hex(resolutionBytes) : null, process: { exitCode, signal, timedOut, cause },
      runner: { name: runner.form, version: process.version, executableSha256: hash.digest("hex"),
        argvSha256: sha256Hex(canonicalize(template)), cwdSha256: sha256Hex(cwd) },
    };
    const proofBytes = await host.signer.use(({ keyId, sign }) => encodeObservedProof({ keyId, observation }, sign));
    verifyObservedProof(proofBytes, trustBytes);
    return { observation, proofBytes, suiteBytes, reportBytes, stderrBytes, resolutionBytes, counts: { requiredChecks, passedRequired } };
  } finally { await socket?.dispose(); }
}

/** Runs a reviewed suite under the test account. Returns verified proof and retained bytes or throws a qualification refusal. */
export async function observeRunner(input) {
  if (arguments.length > 1) throw invalid("host");
  const accounts = defaultAccounts();
  return observeWith(input, { accounts, fs: files, pluginDeps: PLUGIN_DEPS,
    signer: custodySigner(files, accounts.observerUid, OBSERVER_KEY_PATH) }, false);
}

/** Runs a local fixture with test ports. Returns the same observation or refuses an unavailable test signer or invalid run. */
export async function observeRunnerForTest(input, host) {
  if (!host || !Buffer.isBuffer(host.trustBytes) || (host.runSeconds !== undefined
    && (!Number.isInteger(host.runSeconds) || host.runSeconds < 1 || host.runSeconds > RUN_SECONDS))) throw invalid("host");
  const fs = host.fs ?? files;
  const accounts = host.accounts ?? defaultAccounts();
  let signer = host.signer;
  if (!signer) {
    if (!absolute(host.keyPath) || resolve(host.keyPath) === OBSERVER_KEY_PATH
      || await files.realpath(dirname(host.keyPath)).catch(() => null) !== dirname(host.keyPath)
      || (await files.lstat(dirname(host.keyPath))).uid !== process.geteuid()) throw invalid("host");
    signer = custodySigner(fs, accounts.observerUid, host.keyPath);
  }
  const fixture = isRecord(input) && (Object.hasOwn(input, "runner") || Object.hasOwn(input, "checkoutRealPath"));
  return observeWith(input, { ...host, fs, accounts, signer, pluginDeps: { ...PLUGIN_DEPS, ...host.pluginDeps } }, fixture);
}
