// Test-only world for the real-consume integration tests. It copies the repository's tracked files into a new git
// checkout, prepares the five packages there with the pinned release npm, and serves an npm registry on loopback from a
// worker thread: the five archives, the public registry packages the repository lock pins, the running Node's headers and,
// once a test has built one, the native driver as a prebuild. npm reaches that registry through a wrapper on PATH that logs
// each call and loads registry-origin-redirect.cjs, so npm asks for and records canonical registry URLs while every byte
// comes from loopback. The world reads no service outside this machine: the pinned packages and the pinned npm come from
// npm's cache, checked against their pins, and the lock's git dependency from a local repository. Setup failures throw
// `release consume integration setup: <step>: ...`; nothing is skipped.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { NPM_BOOTSTRAP_ARTIFACT, bootstrapNpm } from "../../../scripts/acceptance-bootstrap.mjs";
import { cachedArchive } from "../../../scripts/installation-closure.mjs";
import { PINNED_ACCEPTANCE_NPM_VERSION } from "../../../scripts/publish-exact-local-registry.mjs";
import { QUALIFICATION_MANIFEST_MAX_BYTES, dependencyGraphIdentity, readQualificationLock } from "../../../scripts/qualification-manifest.mjs";
import { consume, prepare } from "../../../scripts/release-checks.mjs";
import { git, localGitDependency } from "./local-git.mjs";
import { registryClosureOf, startLoopbackNpmRegistry } from "./loopback-npm-registry.mjs";

const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
const REDIRECT_PRELOAD = fileURLToPath(new URL("./registry-origin-redirect.cjs", import.meta.url));
const WORKER_ROLE = "release-consume-integration-registry";
const CANONICAL_ORIGIN = "https://registry.npmjs.org/";
const CANONICAL_HEADER = "x-dacs-test-canonical";
const INNER_READ_MAX_BYTES = 64 * 1024 * 1024;
const INNER_READ_DEADLINE_MS = 60_000;
const CONSUME_LOG_TAIL_LINES = 200;
const DRIVER = "better-sqlite3";
const PHASES = ["without-native", "with-native"];
const HEADER_FILES = ["node.h", "node_version.h", "common.gypi", "config.gypi"];
// Linux refuses one environment string over 131,072 bytes (its NUL included); the total stays at an eighth of ARG_MAX.
const ENVIRONMENT_STRING_MAX_BYTES = 131_071;
const ENVIRONMENT_TOTAL_MAX_BYTES = 262_144;
// Each emptied, so neither npm nor its children send a request to a proxy instead of the loopback registry.
const NO_PROXY_VARIABLES = Object.fromEntries(["npm_config_proxy", "npm_config_https_proxy", "NPM_CONFIG_PROXY", "NPM_CONFIG_HTTPS_PROXY",
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map((name) => [name, ""]));

const setupError = (step, problem, cause) => new Error(`release consume integration setup: ${step}: ${problem}`, { cause });
const sha512Integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const lockEntryName = (path) => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);

// A path written into a shell script between single quotes, which a path holding one cannot be.
function shellWord(path) {
  if (path.includes("'")) throw setupError("npm", `the path ${path} holds a single quote`);
  return `'${path}'`;
}

function probeTools() {
  for (const tool of ["python3", "make", "c++"]) {
    try { execFileSync(tool, ["--version"], { stdio: "ignore" }); } catch (cause) { throw setupError("tools", `${tool} --version failed`, cause); }
  }
  const headers = join(dirname(dirname(process.execPath)), "include", "node");
  const missing = HEADER_FILES.filter((file) => !existsSync(join(headers, file)));
  if (missing.length > 0) throw setupError("headers", `${headers} lacks ${missing.join(", ")}`);
  return headers;
}

// Every tracked file of the repository as a regular file under `root`, committed once and read back.
function copyCheckout(root) {
  const files = execFileSync("git", ["-C", REPOSITORY, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  for (const file of files) {
    if (lstatSync(join(REPOSITORY, file)).isSymbolicLink()) throw setupError("checkout", `${file} is a tracked symbolic link`);
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(REPOSITORY, file), join(root, file));
  }
  const policyPath = join(root, "scripts/release-policy.json");
  writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(readFileSync(policyPath, "utf8")), seller: "TEST-seller", sellerOrigin: "https://seller.test" }));
  git(root, "init", "--quiet");
  git(root, "add", "--all");
  git(root, "commit", "--quiet", "--message", "release consume integration checkout");
  const commit = git(root, "rev-parse", "HEAD");
  const lockfileSha256 = createHash("sha256").update(readFileSync(join(root, "package-lock.json"))).digest("hex");
  return { commit, tree: git(root, "rev-parse", "HEAD^{tree}"), lockfileSha256 };
}

// `to` is a new directory of links: each workspace package to its copy under `root`, every other entry to the repository's.
function linkEntries(from, to, keyPrefix, workspaceLinks) {
  mkdirSync(to);
  for (const name of readdirSync(from)) {
    const key = `${keyPrefix}${name}`;
    if (name.startsWith("@") && lstatSync(join(from, name)).isDirectory()) {
      linkEntries(join(from, name), join(to, name), `${key}/`, workspaceLinks);
      continue;
    }
    const target = workspaceLinks.get(key) ?? join(from, name);
    if (!existsSync(target)) throw setupError("dependencies", `${key} links to ${target}, which does not exist`);
    symlinkSync(target, join(to, name));
  }
}

function linkDependencies(root) {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const workspaceLinks = new Map(Object.entries(lock.packages).filter(([, entry]) => entry.link === true)
    .map(([key, entry]) => [key, join(root, entry.resolved)]));
  const prefixes = ["", ...readdirSync(join(REPOSITORY, "packages")).map((name) => `packages/${name}/`)];
  for (const prefix of prefixes.filter((candidate) => existsSync(join(REPOSITORY, candidate, "node_modules")))) {
    linkEntries(join(REPOSITORY, prefix, "node_modules"), join(root, prefix, "node_modules"), `${prefix}node_modules/`, workspaceLinks);
  }
}

const npmCliVersion = (cli) => execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();

// The cache directory `npm ci` filled, as the npm on PATH names it.
const npmCacheDirectory = () => execFileSync("npm", ["config", "get", "cache"], { cwd: REPOSITORY, encoding: "utf8" }).trim();

// The pinned npm's npm-cli.js: the first npm on PATH when it is that version, else a reviewed bootstrap into `directory`
// from the archive in `npmCache`.
async function pinnedNpmCli(directory, npmCache) {
  const first = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((entry) => join(entry, "npm")).find((path) => existsSync(path));
  const cli = first === undefined ? undefined : realpathSync(first);
  if (cli?.endsWith("/npm/bin/npm-cli.js") && npmCliVersion(cli) === PINNED_ACCEPTANCE_NPM_VERSION) return cli;
  const { version, sha512 } = NPM_BOOTSTRAP_ARTIFACT;
  let bytes;
  try { bytes = cachedArchive(npmCache, `sha512-${sha512}`); } catch (cause) {
    throw setupError("npm", `npm ${version} is neither first on PATH nor in npm's cache; run: npm cache add npm@${version}`, cause);
  }
  const registry = await startLoopbackNpmRegistry({ archives: [{ manifest: { name: "npm", version }, bytes }] });
  try {
    const prefix = await bootstrapNpm({ descriptor: { ...NPM_BOOTSTRAP_ARTIFACT, url: `${registry.url}npm/-/${version}.tgz` }, directory, githubPath: join(directory, "npm-path") });
    return join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
  } catch (cause) { throw setupError("npm", cause.message, cause); } finally { await registry.close(); }
}

// Replaces the npm wrapper whole: it logs `<pid>\t<$0>\t<argv...>` and runs `body`.
function writeWrapper(npmBin, log, body) {
  const next = join(npmBin, "npm.next");
  writeFileSync(next, `#!/bin/sh\n{ printf '%s\\t%s' "$$" "$0"; for argument in "$@"; do printf '\\t%s' "$argument"; done; printf '\\n'; } >> ${shellWord(log)}\n${body}\n`);
  chmodSync(next, 0o700);
  renameSync(next, join(npmBin, "npm"));
}

function measureToolchain(npmWrapper, npmCli) {
  const npm = execFileSync(npmWrapper, ["--version"], { encoding: "utf8" }).trim();
  const packaged = JSON.parse(readFileSync(join(dirname(dirname(npmCli)), "package.json"), "utf8")).version;
  if (npm !== PINNED_ACCEPTANCE_NPM_VERSION || packaged !== PINNED_ACCEPTANCE_NPM_VERSION) {
    throw setupError("toolchain", `npm is ${npm} (package ${packaged}), not ${PINNED_ACCEPTANCE_NPM_VERSION}`);
  }
  return { node: process.version, npm };
}

// Runs `use` with `variables` set on process.env, restoring every one of them afterwards.
async function withVariables(variables, use) {
  const saved = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  Object.assign(process.env, variables);
  try {
    return await use();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function prepareRelease(root, directory, npmBin) {
  const tail = [];
  const { artifacts, errors, notReady, policy } = await withVariables({ PATH: `${npmBin}${delimiter}${process.env.PATH ?? ""}` },
    () => prepare(root, join(directory, "prepare"), (line) => tail.push(String(line))));
  if (artifacts.length !== policy.packages.length || artifacts.some(({ releasable }) => !releasable) || errors.length > 0 || notReady.length > 0) {
    throw setupError("prepare", `${artifacts.length} artifacts; errors ${JSON.stringify(errors)}; not ready ${JSON.stringify(notReady)}\n${tail.slice(-20).join("\n")}`);
  }
  const ordered = policy.packages.map(({ name }) => artifacts.find(({ manifest }) => manifest.name === name));
  const archives = ordered.map(({ manifest, tarball }) => {
    const bytes = readFileSync(tarball);
    return { name: manifest.name, version: manifest.version, tarball, bytes, integrity: sha512Integrity(bytes) };
  });
  return { artifacts: ordered, policy, archives, manifests: ordered.map(({ manifest }) => manifest) };
}

function readCalls(log) {
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => {
    const [pid, npm, ...args] = line.split("\t");
    return { pid: Number(pid), npm, args };
  });
}

// The probed headers as node-gyp downloads them, `node-<version>/include/node/...` in a gzip tar, and its SHASUMS256.txt.
function nodeHeadersHost(directory, headers) {
  const base = `node-${process.version}`, staging = join(directory, "node-headers"), archive = join(directory, `${base}-headers.tar.gz`);
  mkdirSync(join(staging, base, "include"), { recursive: true });
  symlinkSync(headers, join(staging, base, "include", "node"));
  execFileSync("tar", ["-czhf", archive, "-C", staging, base]);
  const bytes = readFileSync(archive);
  return { archive, shasums: `${createHash("sha256").update(bytes).digest("hex")}  ${base}-headers.tar.gz\n` };
}

// Starts the registry worker; resolves to its URL and a `call(type, extra)` round trip.
async function startRegistryWorker(data) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { [WORKER_ROLE]: data } });
  const pending = new Map();
  let next = 0, url, failed;
  const ready = new Promise((resolve, reject) => {
    const fail = (error) => {
      failed = error;
      reject(error);
      for (const { reject: rejectCall } of pending.values()) rejectCall(error);
      pending.clear();
    };
    worker.on("message", (message) => {
      if (message.type === "ready") { url = message.url; resolve(); return; }
      pending.get(message.id)?.resolve(message.value);
      pending.delete(message.id);
    });
    worker.once("error", fail);
    worker.once("exit", (code) => fail(new Error(`the registry worker exited with ${code}`)));
  });
  const call = (type, extra = {}) => {
    if (failed !== undefined) return Promise.reject(failed);
    const id = next++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, ...extra });
    });
  };
  try { await ready; } catch (cause) {
    await worker.terminate();
    throw setupError("registry", cause.message, cause);
  }
  // Closes the registry and its connections, then ends the worker even when the close message fails.
  const close = async () => {
    try { await call("close"); } finally { await worker.terminate(); }
  };
  return { url, call, close };
}

/**
 * Builds the world both integration tests use in `directory` (which the caller removes): a committed copy of the tracked
 * tree at `root`, its five prepared archives, the pinned npm and its logging wrapper (`npmBin`), and the loopback registry.
 * Resolves to the world's members; throws `release consume integration setup: <step>: ...` when any step fails.
 */
export async function createConsumeIntegrationWorld(directory) {
  const headers = probeTools();
  const root = join(directory, "checkout");
  const source = copyCheckout(root);
  linkDependencies(root);
  const lockPath = join(REPOSITORY, "package-lock.json"), npmCache = npmCacheDirectory();
  const gitDependency = localGitDependency(join(directory, "git-host"), JSON.parse(readFileSync(lockPath, "utf8")));
  const npmCli = await pinnedNpmCli(directory, npmCache);
  const npmBin = join(directory, "npm-bin"), npmWrapper = join(npmBin, "npm"), callLog = join(directory, "npm-calls.log");
  mkdirSync(npmBin);
  writeFileSync(callLog, "");
  writeWrapper(npmBin, callLog, `export npm_config_offline=true npm_config_update_notifier=false\nexec ${shellWord(process.execPath)} ${shellWord(npmCli)} "$@"`);
  const toolchain = measureToolchain(npmWrapper, npmCli);
  const { artifacts, policy, archives, manifests } = await prepareRelease(root, directory, npmBin);
  const preparationNpmCalls = readCalls(callLog).map(({ npm, args }) => ({ npm, args }));
  writeFileSync(callLog, "");
  const admitted = archives.map(({ name, version, integrity }) => ({ name, version, integrity }));
  const driverVersion = manifests.find(({ name }) => name === "@kynesyslabs/dacs-seller")?.dependencies?.[DRIVER];
  const registry = await startRegistryWorker({
    archives: archives.map(({ bytes }, index) => ({ manifest: manifests[index], bytes })), lockPath, npmCache,
    native: { ...nodeHeadersHost(directory, headers), version: process.version, driverVersion },
  });
  try {
    writeWrapper(npmBin, callLog, `export DACS_TEST_REGISTRY_ORIGIN_REDIRECT=${shellWord(registry.url)}\n` +
      `exec ${shellWord(process.execPath)} --require ${shellWord(REDIRECT_PRELOAD)} ${shellWord(npmCli)} "$@"`);
    const host = registry.url.replace(/\/$/, "");
    const environment = { HOME: join(directory, "home"), npm_config_registry: CANONICAL_ORIGIN, npm_config_update_notifier: "false",
      npm_config_better_sqlite3_binary_host: host, npm_config_dist_url: host, npm_config_disturl: host, ...NO_PROXY_VARIABLES,
      ...gitDependency.environment };
    mkdirSync(environment.HOME);
    return worldMembers({ root, source, artifacts, policy, archives, admitted, manifests, toolchain, environment, npmWrapper, npmBin, npmCli,
      preparationNpmCalls, callLog, registry, gitResolution: gitDependency.resolution });
  } catch (error) {
    await registry.close();
    throw error;
  }
}

function worldMembers(world) {
  const { root, artifacts, policy, admitted, environment, npmBin, callLog, registry } = world;
  const seenGroups = new Set();
  const withEnvironment = (use) => withVariables({ ...environment, PATH: `${npmBin}${delimiter}${process.env.PATH ?? ""}` }, use);
  return {
    root, head: world.source.commit, source: world.source, artifacts, policy, archives: world.archives, admitted, manifests: world.manifests,
    toolchain: world.toolchain, environment, npmWrapper: world.npmWrapper, npmBin, npmCli: world.npmCli, preparationNpmCalls: world.preparationNpmCalls,
    gitResolution: world.gitResolution, withEnvironment,
    async consume(scratch, outputDirectory) {
      await mkdir(scratch, { recursive: true });
      const tail = [];
      const log = (text) => { tail.push(...String(text).split("\n")); tail.splice(0, Math.max(0, tail.length - CONSUME_LOG_TAIL_LINES)); };
      try {
        await withEnvironment(() => consume(artifacts, scratch, log, { sourceRoot: root, policy, outputDirectory }));
      } catch (error) { throw new Error(`${error.message}\n--- consume log tail ---\n${tail.join("\n")}`, { cause: error }); }
    },
    async receiptGraphs(outputDirectory) {
      const graphs = {}, lockBytes = {};
      for (const phase of PHASES) {
        const bytes = await readQualificationLock(join(outputDirectory, phase, "package-lock.json"));
        let lock;
        try { lock = JSON.parse(bytes.toString("utf8")); } catch (cause) { throw setupError("receipt lock", `${phase}: ${cause.message}`, cause); }
        graphs[`consume:${phase}`] = dependencyGraphIdentity(lock, admitted);
        lockBytes[`consume:${phase}`] = bytes;
      }
      return { graphs, lockBytes };
    },
    async serveBuiltDriver(consumer) {
      const driver = join(consumer, "node_modules", DRIVER);
      if (!existsSync(join(driver, "build/Release/better_sqlite3.node"))) throw setupError("prebuild", `${driver} holds no built binding`);
      const archive = join(dirname(consumer), "better-sqlite3-prebuild.tar.gz");
      execFileSync("tar", ["-czf", archive, "-C", driver, "build/Release/better_sqlite3.node"]);
      await registry.call("prebuild", { bytes: readFileSync(archive) });
    },
    takeNpmCalls() {
      const calls = readCalls(callLog);
      for (const { pid } of calls) seenGroups.add(pid);
      writeFileSync(callLog, "");
      return calls.map(({ args }) => args);
    },
    npmGroups: () => [...new Set([...seenGroups, ...readCalls(callLog).map(({ pid }) => pid)])],
    takeRequests: () => registry.call("requests"),
    failures: () => registry.call("failures"),
    close: registry.close,
  };
}

/**
 * The `lock.packages` entries npm installs and fetches: every entry except the root, the `admitted` packages, optional
 * entries (each install here omits them; npm records them without fetching) and bundled entries without a resolution.
 */
export function installedEntries(lock, admitted) {
  const names = new Set(admitted.map(({ name }) => name));
  return Object.entries(lock.packages).filter(([path, entry]) => path !== "" && !names.has(lockEntryName(path)) && entry.optional !== true &&
    !(entry.inBundle === true && typeof entry.resolved !== "string"));
}

/**
 * Throws `release consume integration setup: environment: <name> is <n> bytes, over <limit>` when `variables` holds a
 * DACS_QUALIFICATION_MANIFEST over the admission's own cap, one `<name>=<value>` string over the Linux per-string limit, or
 * more than ENVIRONMENT_TOTAL_MAX_BYTES together, NULs included.
 */
export function assertEnvironmentFits(variables) {
  const manifest = variables.DACS_QUALIFICATION_MANIFEST;
  if (manifest !== undefined && Buffer.byteLength(manifest) > QUALIFICATION_MANIFEST_MAX_BYTES) {
    throw setupError("environment", `DACS_QUALIFICATION_MANIFEST is ${Buffer.byteLength(manifest)} bytes, over ${QUALIFICATION_MANIFEST_MAX_BYTES}`);
  }
  let total = 0;
  for (const [name, value] of Object.entries(variables)) {
    const bytes = Buffer.byteLength(`${name}=${value}`);
    if (bytes > ENVIRONMENT_STRING_MAX_BYTES) throw setupError("environment", `${name} is ${bytes} bytes, over ${ENVIRONMENT_STRING_MAX_BYTES}`);
    total += bytes + 1;
  }
  if (total > ENVIRONMENT_TOTAL_MAX_BYTES) throw setupError("environment", `the environment is ${total} bytes, over ${ENVIRONMENT_TOTAL_MAX_BYTES}`);
}

/**
 * Imports a copy of the repository's `scripts/<file>` in which `needle`, which must occur exactly once, is replaced by
 * `replacement`. The copy lives under `<directory>/mutated`, beside links to the repository's node_modules and packages.
 */
export async function mutatedScriptModule(directory, file, needle, replacement) {
  const copy = join(directory, "mutated");
  cpSync(join(REPOSITORY, "scripts"), join(copy, "scripts"), { recursive: true });
  for (const link of ["node_modules", "packages"]) symlinkSync(join(REPOSITORY, link), join(copy, link));
  const path = join(copy, "scripts", file), text = readFileSync(path, "utf8");
  if (text.split(needle).length !== 2) throw setupError("mutation", `${file} does not hold ${JSON.stringify(needle)} exactly once`);
  writeFileSync(path, text.replace(needle, replacement));
  return import(pathToFileURL(path).href);
}

// ---- The registry worker ----

async function readAtMost(body, maxBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of body ?? []) {
    length += chunk.length;
    if (length > maxBytes) throw new Error(`the answer is over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

// The fixture's own path for a canonical packument or tarball request path, or undefined for any other path.
function canonicalRequest(path) {
  const decode = (text) => { try { return decodeURIComponent(text); } catch { return undefined; } };
  const tarball = /^\/(.+)\/-\/(.+)\.tgz$/.exec(path);
  if (tarball !== null) {
    const name = decode(tarball[1]), unscoped = name?.split("/").pop();
    if (name === undefined || !tarball[2].startsWith(`${unscoped}-`)) return undefined;
    return { inner: `/${encodeURIComponent(name)}/-/${tarball[2].slice(unscoped.length + 1)}.tgz` };
  }
  const name = decode(path.slice(1));
  return name === undefined || name === "" ? undefined : { inner: path, packument: name };
}

// Every version's tarball at its public registry URL; the rest of the document, integrity included, is unchanged.
function canonicalPackument(document, name) {
  for (const [version, manifest] of Object.entries(document.versions ?? {})) {
    manifest.dist.tarball = `${CANONICAL_ORIGIN}${name}/-/${name.split("/").pop()}-${version}.tgz`;
  }
  return Buffer.from(JSON.stringify(document));
}

async function serveRegistry({ archives, lockPath, npmCache, native }) {
  const failures = [];
  const headersArchive = readFileSync(native.archive);
  let prebuild, origin;

  const nativeAnswer = (path) => {
    if (path === `/${native.version}/node-${native.version}-headers.tar.gz`) return [200, headersArchive];
    if (path === `/${native.version}/SHASUMS256.txt`) return [200, Buffer.from(native.shasums)];
    if (path.includes(`${DRIVER}-v${native.driverVersion}-node-v`) && path.endsWith(".tar.gz")) return prebuild === undefined ? [404, Buffer.alloc(0)] : [200, prebuild];
    return undefined;
  };

  // Answers one canonical request from the registry's own answer; it never rejects.
  async function answerCanonical(response, { inner, packument }) {
    try {
      const answer = await fetch(`${origin.replace(/\/$/, "")}${inner}`, { headers: { [CANONICAL_HEADER]: "inner" }, redirect: "error",
        signal: AbortSignal.timeout(INNER_READ_DEADLINE_MS) });
      const bytes = await readAtMost(answer.body, INNER_READ_MAX_BYTES);
      const body = packument !== undefined && answer.status === 200 ? canonicalPackument(JSON.parse(bytes.toString("utf8")), packument) : bytes;
      response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/octet-stream" });
      response.end(body);
    } catch (error) {
      failures.push(`${inner}: ${error.message}`);
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
    }
  }

  // Synchronous, as the registry requires: true once this function has taken the request, false to leave it to the registry.
  const responseFor = (request, response) => {
    if (request.method !== "GET" || request.headers[CANONICAL_HEADER] !== undefined) return false;
    const path = new URL(request.url, origin).pathname;
    const local = nativeAnswer(path);
    if (local !== undefined) {
      response.writeHead(local[0], { "content-type": "application/octet-stream" }).end(local[1]);
      return true;
    }
    const canonical = canonicalRequest(path);
    if (canonical === undefined) return false;
    void answerCanonical(response, canonical);
    return true;
  };

  const registry = await startLoopbackNpmRegistry({ archives: archives.map(({ manifest, bytes }) => ({ manifest, bytes: Buffer.from(bytes) })),
    upstream: registryClosureOf(JSON.parse(readFileSync(lockPath, "utf8"))), npmCache, responseFor });
  origin = registry.url;
  parentPort.on("message", async ({ id, type, bytes }) => {
    let value = true;
    if (type === "requests") {
      value = registry.requests.splice(0).filter(({ headers }) => headers[CANONICAL_HEADER] === undefined).map(({ method, path }) => ({ method, path }));
    } else if (type === "failures") value = [...registry.failures, ...failures];
    else if (type === "prebuild") prebuild = Buffer.from(bytes);
    else if (type === "close") await registry.close();
    parentPort.postMessage({ id, value });
  });
  parentPort.postMessage({ type: "ready", url: registry.url });
}

if (workerData?.[WORKER_ROLE] !== undefined) await serveRegistry(workerData[WORKER_ROLE]);
