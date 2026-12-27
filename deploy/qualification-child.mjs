import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, lstatSync, mkdirSync, openSync, readSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = "/var/lib/dacs-qualification/child";
const ACCOUNT_DATABASE_MAX_BYTES = 1024 * 1024;
const MAX_UID = 4294967294;
const PAYLOAD_MAX_BYTES = 8192;
const LOCALES = ["LANG", "LC_ALL", "TZ"];
const SWITCH = ["SUDO_COMMAND", "SUDO_USER", "SUDO_UID", "SUDO_GID"];
const SOCKET = "DACS_QUALIFICATION_RESOLUTION_SOCKET", MARKER = "DACS_QUALIFICATION_RECORDER_FAILURE";
const PRELOAD = "/scripts/qualification-resolution-recorder.mjs";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function refuse(reason, cause) {
  throw Object.assign(new Error("child_refused " + reason, { cause }), { code: "child_refused", reason });
}

/** Returns the one local non-root UID for name or throws account-unresolved. */
export function accountUidFromPasswd(bytes, name) {
  if (bytes.length > ACCOUNT_DATABASE_MAX_BYTES) refuse("account-unresolved");
  let text;
  try { text = decoder.decode(bytes); } catch (cause) { refuse("account-unresolved", cause); }
  const matches = text.split("\n").filter(line => line.split(":", 1)[0] === name);
  if (matches.length !== 1) refuse("account-unresolved");
  const fields = matches[0].split(":"), uid = fields[2];
  if (fields.length !== 7 || !/^[1-9][0-9]{0,9}$/.test(uid) || Number(uid) > MAX_UID) refuse("account-unresolved");
  return Number(uid);
}

function resolveAccountUid(name) {
  const bytes = Buffer.alloc(ACCOUNT_DATABASE_MAX_BYTES + 1);
  const fd = openSync("/etc/passwd", "r");
  try {
    let count = 0, read;
    while (count < bytes.length && (read = readSync(fd, bytes, count, bytes.length - count, null))) count += read;
    return accountUidFromPasswd(bytes.subarray(0, count), name);
  } finally { closeSync(fd); }
}

const absolute = path => typeof path === "string" && isAbsolute(path) && !/[\s\0]/.test(path) && resolve(path) === path;
function directoryPair(home, temp) {
  const prefix = home?.slice(0, -5);
  return typeof home === "string" && home === prefix + "-home" && temp === prefix + "-tmp"
    && prefix.startsWith(ROOT + "/") && /^[0-9a-f]{32}$/.test(prefix.slice(ROOT.length + 1));
}

function switchNames(env) {
  if (!SWITCH.every(name => typeof env[name] === "string" && env[name])) refuse("sudo-environment");
  return Object.fromEntries(SWITCH.map(name => [name, env[name]]));
}

function selectedNames(payload) {
  if (payload.length > Math.ceil(PAYLOAD_MAX_BYTES * 4 / 3)) refuse("payload-invalid");
  const bytes = Buffer.from(payload, "base64url");
  if (bytes.length > PAYLOAD_MAX_BYTES || bytes.toString("base64url") !== payload) refuse("payload-invalid");
  const json = decoder.decode(bytes), env = JSON.parse(json);
  const suffix = ":/usr/local/bin:/usr/bin:/bin";
  if (JSON.stringify(env) !== json || !directoryPair(env?.HOME, env?.TMPDIR) || typeof env.PATH !== "string"
    || !env.PATH.endsWith(suffix) || env.PATH.split(":").length !== 4 || !absolute(env.PATH.slice(0, -suffix.length))) refuse("payload-invalid");
  const allowed = ["PATH", "HOME", "TMPDIR", ...LOCALES];
  for (const name of LOCALES) {
    if (name in env && (typeof env[name] !== "string" || !/^[A-Za-z0-9._@:/+-]{1,64}$/.test(env[name]))) refuse("payload-invalid");
  }
  if ("NODE_OPTIONS" in env) {
    const path = fileURLToPath(env.NODE_OPTIONS.slice("--import=".length));
    if (!absolute(path) || !path.endsWith(PRELOAD) || env.NODE_OPTIONS !== "--import=" + pathToFileURL(path).href
      || typeof env[SOCKET] !== "string" || !/^\/var\/lib\/dacs-qualification\/socket\/q-[0-9a-f]{32}\/r\.sock$/.test(env[SOCKET])
      || env[MARKER] !== env.HOME.slice(0, -5) + "-recorder-failure") refuse("payload-invalid");
    allowed.push("NODE_OPTIONS", SOCKET, MARKER);
  }
  if (Object.keys(env).some(name => !allowed.includes(name))) refuse("payload-invalid");
  return env;
}

/** Returns only the decoded selection and four switch names. Throws on an invalid payload or missing switch name. */
export function childEnvironment(payload, sudoEnv) {
  let selected;
  try { selected = selectedNames(payload); } catch (cause) { refuse("payload-invalid", cause); }
  return { ...selected, ...switchNames(sudoEnv) };
}

function prepare(paths, uid, { lstat, mkdirSync, rmdirSync }) {
  if (paths.length !== 2 || !directoryPair(...paths)) refuse("usage");
  let root;
  try { root = lstat(ROOT); } catch (cause) { refuse("child-root-unsafe", cause); }
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== uid || (root.mode & 0o022)) refuse("child-root-unsafe");
  for (const path of paths) {
    try { lstat(path); }
    catch (cause) {
      if (cause.code === "ENOENT") continue;
      refuse("child-root-unsafe", cause);
    }
    refuse("child-path-exists");
  }
  try {
    mkdirSync(paths[0], { mode: 0o700 });
    try { mkdirSync(paths[1], { mode: 0o700 }); }
    catch (cause) { rmdirSync(paths[0]); throw cause; }
  } catch (cause) { refuse("create-failed", cause); }
  return 0;
}

async function run([payload, executable, ...args], start) {
  const reporter = args[2]?.slice("--test-reporter=".length);
  if (!absolute(executable) || args[0] !== "--test" || args[1] !== "--test-concurrency=1"
    || !args[2]?.startsWith("--test-reporter=") || !absolute(reporter) || !reporter.endsWith("/scripts/qualification-test-reporter.mjs")
    || args[3] !== "--test-reporter-destination=stdout" || args.length < 5 || !args.slice(4).every(absolute)) refuse("usage");
  const env = childEnvironment(payload, process.env);
  if (env.NODE_OPTIONS && env.NODE_OPTIONS !== "--import=" + pathToFileURL(dirname(dirname(reporter)) + PRELOAD).href) refuse("payload-invalid");
  if (!env.NODE_OPTIONS && env.PATH.split(":")[0] !== dirname(executable)) refuse("payload-invalid");
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  let child;
  try { child = start(executable, args, { env, stdio: "inherit" }); } catch { return 1; }
  const listeners = signals.map(signal => () => child.kill(signal));
  signals.forEach((signal, i) => process.on(signal, listeners[i]));
  try {
    const [code, signal] = await once(child, "exit");
    return signal ?? code;
  } catch {
    return 1;
  } finally { signals.forEach((signal, i) => process.off(signal, listeners[i])); }
}

async function dispatch([mode, ...args], ports) {
  let uid;
  try { uid = ports.resolveAccountUid("dacs-test"); } catch (cause) { refuse("account-unresolved", cause); }
  if (!Number.isInteger(uid) || uid <= 0 || uid > MAX_UID) refuse("account-unresolved");
  if (ports.geteuid() !== uid) refuse("wrong-account");
  if (mode === "run") return run(args, ports.spawn);
  if (mode !== "prepare") refuse("usage");
  switchNames(process.env);
  return prepare(args, uid, ports);
}

/** Dispatches with test system calls. Returns the exit code or signal, or rejects with child_refused. */
export const childMainForTests = (argv, ports) => dispatch(argv, ports);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await dispatch(process.argv.slice(2), { geteuid: process.geteuid, resolveAccountUid, lstat: lstatSync, mkdirSync, rmdirSync, spawn });
    if (typeof result === "string") process.kill(process.pid, result);
    else process.exitCode = result;
  } catch (error) {
    process.stderr.write("child_refused " + error.reason + "\n");
    process.exitCode = 1;
  }
}
