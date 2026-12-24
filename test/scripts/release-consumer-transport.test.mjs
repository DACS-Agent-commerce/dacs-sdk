// Strict consume's registry commands through the bounded npm transport, with real npm against a loopback registry.
// Every loopback server runs in a worker thread, so a leg that runs npm synchronously still gets its answers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { dryRun, plannedVersion, prepare, release } from "../../scripts/release-checks.mjs";
import { runConsumerCommand } from "../../scripts/release-consumer-commands.mjs";
import { fixturePolicy, sourceTree } from "./fixtures/release-source-tree.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const { NPM_HTTP_TIMEOUT_MS, NPM_METADATA_MAX_BYTES, NPM_TARBALL_MAX_UNPACKED_BYTES } = createRequire(import.meta.url)("../../scripts/bounded-npm-http.cjs");
const { boundFetch } = createRequire(import.meta.url)("../../scripts/bounded-undici-fetch.cjs");
const registryFixture = pathToFileURL(join(repositoryRoot, "test/scripts/fixtures/loopback-npm-registry.mjs")).href;
const materializeScript = join(repositoryRoot, "test/scripts/fixtures/materialize-install.mjs");
const STALL_TEST_TIMEOUT_MS = 290_000;
// The rebuild control's own deadline, below the test's: a fallback that leaves the loopback hosts fails here instead of
// blocking the runner, which cannot interrupt a synchronous child.
const REBUILD_CONTROL_TIMEOUT_MS = 120_000;
// npm asks for a failed packument from more than one place, each with its own retries. The install cases make each fetch
// once, so a stalled answer costs one transport deadline per fetch and all three legs fit in the test's timeout. The
// unbounded copy runs through the local runner, which sets its own retries.
const ONE_FETCH_ATTEMPT = { npm_config_fetch_retries: "0" };

// Answers every request with a declared length one byte over the transport's response limit and no body. The connection
// closes with the answer, so a reader without the transport ends at the truncated body instead of waiting for more.
function oversizedAnswer(request, response) {
  response.writeHead(200, { "content-type": "application/json", "content-length": String(64 * 1024 * 1024 + 1), connection: "close" });
  response.end();
  return true;
}

// Answers every request with its headers, then nothing. npm alone never ends such a body, so the connection is dropped
// after 25 s: past the transport's 15 s deadline, which therefore always ends it first when the transport is loaded.
function stalledAfterHeaders(request, response) {
  response.writeHead(200, { "content-type": "application/json" });
  response.flushHeaders();
  setTimeout(() => response.destroy(), 25_000).unref();
  return true;
}

// The prebuild host answers the driver's prebuilt archive with `payload`, a gzip that expands past the transport's
// limit; every other request, node-gyp's header download included, is not found.
function expandingPrebuild(request, response, payload) {
  if (!request.url.includes("better-sqlite3")) return false;
  response.writeHead(200, { "content-type": "application/gzip", "content-length": String(payload.length) });
  response.end(Buffer.from(payload));
  return true;
}

// The prebuild host stalls on the driver's prebuilt archive; every other request is not found.
function stalledPrebuild(request, response) {
  if (!request.url.includes("better-sqlite3")) return false;
  response.writeHead(200, { "content-type": "application/gzip" });
  response.flushHeaders();
  return true;
}

// The prebuild host has no prebuilt archive, so node-gyp builds; its header download is over the response limit and the
// connection closes with the answer, so a reader without the transport ends at the truncated body.
function oversizedHeaders(request, response) {
  if (!request.url.includes("-headers.tar.gz")) return false;
  response.writeHead(200, { "content-type": "application/gzip", "content-length": String(64 * 1024 * 1024 + 1), connection: "close" });
  response.end();
  return true;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const { startLoopbackNpmRegistry } = await import(workerData.fixture);
  const answer = new Function("return " + workerData.handler)();
  const registry = await startLoopbackNpmRegistry({ responseFor: (request, response) => answer(request, response, workerData.payload) });
  parentPort.on("message", async (message) => {
    if (message === "requests") parentPort.postMessage({ requests: registry.requests.map(({ method, path, headers }) => ({ method, path, headers })) });
    if (message === "close") { await registry.close(); parentPort.postMessage({ closed: true }); }
  });
  parentPort.postMessage({ url: registry.url });
})();`;

const openRegistries = new Set();

// Starts a loopback registry answering with `handler` in a worker; resolves to { url, requests(), close() }.
async function startRegistryWorker(handler, payload) {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { fixture: registryFixture, handler: handler.toString(), payload } });
  const next = () => new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
  const { url } = await next();
  const registry = {
    url,
    requests: async () => { worker.postMessage("requests"); return (await next()).requests; },
    close: async () => { worker.postMessage("close"); await next(); await worker.terminate(); },
  };
  openRegistries.add(registry);
  return registry;
}

// Runs `use(registry)` with a registry answering with `handler`, and closes it whatever `use` does.
async function withRegistry(handler, use, payload) {
  const registry = await startRegistryWorker(handler, payload);
  try { return await use(registry); } finally {
    await registry.close();
    openRegistries.delete(registry);
  }
}

// Sets environment variables for the duration of `use`.
async function withEnvironment(values, use) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { return await use(); } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

async function withDirectory(use) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dacs-consumer-transport-")));
  try { return await use(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

const realNpm = () => process.env.PATH.split(delimiter).map((directory) => join(directory, "npm")).find((path) => existsSync(path));

// Puts an `npm` shim first on PATH: the three-package install, and with `driverFrom` also the five-package install, is
// materialized offline; every other npm command runs the real npm with the environment it received.
async function shimPath(directory, { driverFrom } = {}) {
  const bin = join(directory, "shim-bin");
  await mkdir(bin);
  const node = JSON.stringify(process.execPath), script = JSON.stringify(materializeScript);
  const native = driverFrom === undefined ? "" : `  *" install "*npm-cache-with-native*) exec ${node} ${script} --driver-from ${JSON.stringify(driverFrom)} "$@" ;;\n`;
  await writeFile(join(bin, "npm"), `#!/usr/bin/env bash\ncase " $* " in\n  *" install "*npm-cache-without-native*) exec ${node} ${script} "$@" ;;\n${native}esac\nexec ${JSON.stringify(realNpm())} "$@"\n`);
  await chmod(join(bin, "npm"), 0o755);
  return `${bin}${delimiter}${process.env.PATH}`;
}

// A five-package tree whose client needs an external dependency, so each install asks the registry for it first,
// prepared with no blocker. npm reports a failed fetch of a peer as an unresolved peer, without its cause.
async function preparedRelease(directory) {
  const tree = join(directory, "tree");
  await sourceTree(tree, plannedVersion, true, fixturePolicy(), { externalDependency: true });
  const result = await prepare(tree, join(directory, "prepare"), () => {});
  assert.deepEqual([...result.errors, ...result.notReady], []);
  return { ...result, tree };
}

// A copy of scripts/ beside the repository's node_modules in which exactly one occurrence of `needle` is `replacement`;
// resolves the copied release checks module.
async function mutatedReleaseChecks(directory, needle, replacement) {
  const copy = join(directory, "mutated");
  await cp(join(repositoryRoot, "scripts"), join(copy, "scripts"), { recursive: true });
  for (const linked of ["node_modules", "packages"]) await symlink(join(repositoryRoot, linked), join(copy, linked));
  const path = join(copy, "scripts/release-checks.mjs"), source = await readFile(path, "utf8");
  assert.equal(source.split(needle).length - 1, 1, `the needle occurs once: ${needle}`);
  await writeFile(path, source.replace(needle, replacement));
  return import(pathToFileURL(path).href);
}

// The needles that route one registry command of consume through the local runner instead of the bounded command.
const PLAIN_INSTALL = ["...peers], network, policy)", "...peers], run, policy)"];
const NATIVE_INSTALL = ["recipe.args, network, policy)", "recipe.args, run, policy)"];
const REBUILD = ['await network("npm", ["rebuild"', 'await run("npm", ["rebuild"'];

const TRANSPORT_CAUSES = { limit: /^ELIMIT npm HTTP response /, deadline: /^ETIMEDOUT npm HTTP deadline$/ };

// The rejection of a failed registry command whose cause is the transport's refusal, not a whole-command timeout.
function assertTransportCause(error, kind, command = "npm install") {
  assert.ok(error instanceof Error, `${error}`);
  assert.match(error.message, new RegExp(`^consumer command failed: ${command} exit \\d+`), error.message.slice(0, 400));
  assert.match(error.cause?.message ?? "", TRANSPORT_CAUSES[kind], error.message.slice(-1000));
}

const consumeRejection = (consume, result, scratch, outputDirectory) =>
  consume(result.artifacts, scratch, () => {}, { sourceRoot: result.tree, policy: result.policy, outputDirectory }).then(
    () => assert.fail("consume passed"), (error) => error);

// The one run directory release('check') made in `outputRoot`, holding a blocked result naming `command`.
async function blockedRun(outputRoot, command) {
  const [run, ...others] = await readdir(outputRoot);
  assert.equal(others.length, 0);
  const result = JSON.parse(await readFile(join(outputRoot, run, "result.json"), "utf8"));
  assert.equal(result.status, "blocked");
  assert.ok(result.errors.some((error) => error.includes(`consumer command failed: ${command}`)), result.errors.join("\n"));
  return join(outputRoot, run);
}

// Both legs of a plain-install case: the direct consume cause and its one-call mutation, then release('check').
async function plainInstallCase(handler, kind) {
  await withDirectory(async (directory) => {
    const result = await preparedRelease(directory);
    await withRegistry(handler, async (registry) => withEnvironment({ ...ONE_FETCH_ATTEMPT, npm_config_registry: registry.url }, async () => {
      const { consume } = await import("../../scripts/release-checks.mjs");
      const direct = await consumeRejection(consume, result, await mkdtemp(join(directory, "direct-")), join(directory, "direct-output"));
      assertTransportCause(direct, kind);
      assert.equal(existsSync(join(directory, "direct-output/without-native")), false);
      assert.ok((await registry.requests()).some(({ path }) => path.includes("dacs-fixture-dependency")), "the plain install reached the registry");
      const mutated = await mutatedReleaseChecks(directory, ...PLAIN_INSTALL);
      const before = (await registry.requests()).length;
      const unbounded = await consumeRejection(mutated.consume, result, await mkdtemp(join(directory, "mutated-")), join(directory, "mutated-output"));
      assert.ok((await registry.requests()).length > before, `the mutated install reached the registry: ${unbounded.message.slice(-600)}`);
      assert.throws(() => assertTransportCause(unbounded, kind));
      const releaseOutput = join(directory, "release-output");
      await assert.rejects(release("check", { root: result.tree, outputDirectory: releaseOutput, log: () => {} }), /Release checks blocked/);
      const run = await blockedRun(releaseOutput, "npm install");
      assert.equal(existsSync(join(run, "without-native")), false);
    }));
  });
}

// Both legs of a five-package-install case, reached after the shim passed the plain install; a stale with-native receipt
// in the direct output is removed before the failing install.
async function nativeInstallCase(handler, kind) {
  await withDirectory(async (directory) => {
    const result = await preparedRelease(directory);
    const directOutput = join(directory, "direct-output");
    await mkdir(join(directOutput, "with-native"), { recursive: true });
    await writeFile(join(directOutput, "with-native/receipt.json"), JSON.stringify({ stale: true }));
    await withRegistry(handler, async (registry) => withEnvironment({ ...ONE_FETCH_ATTEMPT, npm_config_registry: registry.url, PATH: await shimPath(directory) }, async () => {
      const { consume } = await import("../../scripts/release-checks.mjs");
      const direct = await consumeRejection(consume, result, await mkdtemp(join(directory, "direct-")), directOutput);
      assertTransportCause(direct, kind);
      assert.equal(existsSync(join(directOutput, "without-native/receipt.json")), true);
      assert.equal(existsSync(join(directOutput, "with-native")), false, "no with-native receipt, stale or new");
      assert.ok((await registry.requests()).length > 0, "the five-package install reached the registry");
      const mutated = await mutatedReleaseChecks(directory, ...NATIVE_INSTALL);
      const before = (await registry.requests()).length;
      const unbounded = await consumeRejection(mutated.consume, result, await mkdtemp(join(directory, "mutated-")), join(directory, "mutated-output"));
      assert.ok((await registry.requests()).length > before, `the mutated install reached the registry: ${unbounded.message.slice(-600)}`);
      assert.throws(() => assertTransportCause(unbounded, kind));
      const releaseOutput = join(directory, "release-output");
      await assert.rejects(release("check", { root: result.tree, outputDirectory: releaseOutput, log: () => {} }), /Release checks blocked/);
      const run = await blockedRun(releaseOutput, "npm install");
      assert.equal(existsSync(join(run, "without-native/receipt.json")), true);
      assert.equal(existsSync(join(run, "with-native")), false);
    }));
  });
}

test("a plain consumer install whose registry answer declares more than the transport's size limit stops with the transport's limit error as its cause and leaves no passing receipt or result; with only that install run unbounded, the same answer does not end with that cause", { timeout: STALL_TEST_TIMEOUT_MS }, () =>
  plainInstallCase(oversizedAnswer, "limit"));

test("a plain consumer install whose registry answer stalls after its headers stops at the transport's per-request deadline with the transport's timeout as its cause and leaves no passing receipt or result; with only that install run unbounded, the stall does not end with that cause", { timeout: STALL_TEST_TIMEOUT_MS }, () =>
  plainInstallCase(stalledAfterHeaders, "deadline"));

test("the five-package consumer install, reached after the plain install passed, stops at an oversized registry answer with the transport's limit error as its cause, leaves no with-native receipt or result and no stale one from an earlier run; with only that install run unbounded, the answer does not end with that cause", { timeout: STALL_TEST_TIMEOUT_MS }, () =>
  nativeInstallCase(oversizedAnswer, "limit"));

test("the five-package consumer install, reached after the plain install passed, stops at a stalled registry answer with the transport's timeout as its cause and leaves no with-native receipt or result; with only that install run unbounded, the stall does not end with that cause", { timeout: STALL_TEST_TIMEOUT_MS }, () =>
  nativeInstallCase(stalledAfterHeaders, "deadline"));

// Runs consume with both installs materialized by the shim and the real driver, so only its rebuild reaches the hosts.
async function rebuildCase(directory, result, registry, consume) {
  const hosts = { npm_config_better_sqlite3_binary_host: registry.url.replace(/\/$/, ""), npm_config_dist_url: registry.url.replace(/\/$/, ""),
    npm_config_disturl: registry.url.replace(/\/$/, "") };
  const path = await shimPath(await mkdtemp(join(directory, "shim-")), { driverFrom: repositoryRoot });
  const scratch = await mkdtemp(join(directory, "consume-")), output = await mkdtemp(join(directory, "output-"));
  return withEnvironment({ ...hosts, PATH: path }, () => consumeRejection(consume, result, scratch, output));
}

const expandingGzip = () => gzipSync(Buffer.alloc(NPM_TARBALL_MAX_UNPACKED_BYTES + 1));

test("the admitted driver's rebuild, with the real better-sqlite3 12.6.2 and its lock-pinned prebuild-install, downloads its prebuild from the loopback binary host under the bounded transport. A gzip archive above the expansion limit, or a stalled one, is refused before extraction with the transport's cause. With the bounded variables removed (control), the same oversized archive reaches extraction", { timeout: STALL_TEST_TIMEOUT_MS }, () => withDirectory(async (directory) => {
  const result = await preparedRelease(directory);
  const payload = expandingGzip();
  const { consume } = await import("../../scripts/release-checks.mjs");
  await withRegistry(expandingPrebuild, async (registry) => {
    const refused = await rebuildCase(directory, result, registry, consume);
    assertTransportCause(refused, "limit", "npm rebuild");
    assert.match(refused.cause.message, /gzip expansion/);
    assert.ok((await registry.requests()).some(({ path }) => path.includes("better-sqlite3")), "the prebuild was requested");
    const consumer = readdirSync(directory).filter((name) => name.startsWith("consume-")).map((name) => join(directory, name, "consumer-with-native"))[0];
    assert.equal(existsSync(join(consumer, "node_modules/better-sqlite3/build/Release/better_sqlite3.node")), false, "nothing was extracted");
    const mutated = await mutatedReleaseChecks(directory, ...REBUILD);
    const unbounded = await rebuildCase(directory, result, registry, mutated.consume);
    assert.throws(() => assertTransportCause(unbounded, "limit", "npm rebuild"));
    // The same rebuild without the transport variables passes admission and fails only at extraction.
    const control = await cp(consumer, join(directory, "control"), { recursive: true }).then(() => join(directory, "control"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/token|auth|password|^NODE_OPTIONS$|^DACS_BOUNDED_NPM_HTTP$/i.test(name)));
    const controlRun = (() => {
      try {
        return { output: execFileSync(realNpm(), ["rebuild", "better-sqlite3@12.6.2", "--ignore-scripts=false", "--foreground-scripts"], { cwd: control, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
          timeout: REBUILD_CONTROL_TIMEOUT_MS, killSignal: "SIGKILL",
          env: { ...env, npm_config_better_sqlite3_binary_host: registry.url.replace(/\/$/, ""), npm_config_dist_url: registry.url.replace(/\/$/, ""),
            npm_config_disturl: registry.url.replace(/\/$/, ""), npm_config_cache: join(directory, "control-cache"), npm_config_devdir: join(directory, "control-gyp") } }), timedOut: false };
      } catch (error) { return { output: `${error.stdout ?? ""}${error.stderr ?? ""}${error.message}`, timedOut: error.code === "ETIMEDOUT" }; }
    })();
    assert.equal(controlRun.timedOut, false, "the control rebuild ends within its own deadline");
    assert.doesNotMatch(controlRun.output, /ELIMIT npm HTTP response/);
    assert.match(controlRun.output, /prebuild-install warn install (?!ELIMIT)/, controlRun.output.slice(-2000));
  }, payload);
  await withRegistry(stalledPrebuild, async (registry) => {
    const refused = await rebuildCase(directory, result, registry, consume);
    assertTransportCause(refused, "deadline", "npm rebuild");
  });
}));

test("when the prebuild host answers 404, node-gyp's fallback header download from the loopback header host is bounded the same way: an oversized header archive stops the rebuild with the transport's cause, the consumer refuses with it kept, and no passing result is written", { timeout: STALL_TEST_TIMEOUT_MS }, () => withDirectory(async (directory) => {
  const result = await preparedRelease(directory);
  const { consume } = await import("../../scripts/release-checks.mjs");
  await withRegistry(oversizedHeaders, async (registry) => {
    const refused = await rebuildCase(directory, result, registry, consume);
    assertTransportCause(refused, "limit", "npm rebuild");
    assert.ok((await registry.requests()).some(({ path }) => path.includes("-headers.tar.gz")), "node-gyp asked for the headers");
    const outputs = readdirSync(directory).filter((name) => name.startsWith("output-"));
    for (const output of outputs) assert.equal(existsSync(join(directory, output, "with-native")), false);
    const mutated = await mutatedReleaseChecks(directory, ...REBUILD);
    const unbounded = await rebuildCase(directory, result, registry, mutated.consume);
    assert.throws(() => assertTransportCause(unbounded, "limit", "npm rebuild"));
  });
}));

test("a fetch through the undici preload refuses an answer over the response limit, a gzip answer that expands past the limit and a stalled answer with the transport's errors, and returns an answer within the limits whole", { timeout: 60_000 }, async () => {
  const fits = Buffer.from("within the limits");
  const server = createServer((request, response) => {
    if (request.url === "/declared") response.writeHead(200, { "content-length": String(NPM_METADATA_MAX_BYTES + 1) }).end();
    else if (request.url === "/expanding") response.writeHead(200, { "content-type": "application/gzip" }).end(expandingGzip());
    else if (request.url === "/stalled") { response.writeHead(200, { "content-type": "text/plain" }); response.flushHeaders(); }
    else response.writeHead(200, { "content-type": "text/plain" }).end(fits);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = (path) => `http://127.0.0.1:${server.address().port}${path}`;
  const bounded = boundFetch(fetch);
  try {
    const answer = await bounded(url("/fits"));
    assert.equal(answer.status, 200);
    assert.equal(answer.url, url("/fits"));
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), fits);
    await assert.rejects(bounded(url("/declared")), { code: "ELIMIT", message: /^ELIMIT npm HTTP response / });
    await assert.rejects(bounded(url("/expanding")), { code: "ELIMIT", message: /gzip expansion/ });
    await assert.rejects(bounded(url("/stalled")), { code: "ETIMEDOUT", message: "ETIMEDOUT npm HTTP deadline" });
    // The plain fetch returns at the headers of the same stalled answer; only the bounded one reads its body.
    const plain = await fetch(url("/stalled"));
    assert.equal(plain.status, 200);
    await plain.body.cancel();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the default npm dry-run runs under the bounded transport: the registry request npm makes in an offline dry run asks for an identity encoding", { timeout: 120_000 }, () => withDirectory(async (directory) => {
  const result = await preparedRelease(directory);
  const answerEmpty = (request, response) => { response.writeHead(200, { "content-type": "application/json" }).end("{}"); return true; };
  await withRegistry(answerEmpty, async (registry) => {
    // CI=false and a fresh cache let npm's update check run, as it does on a developer machine.
    await withEnvironment({ CI: "false", npm_config_registry: registry.url, npm_config_cache: join(directory, "dry-run-cache"), npm_config_update_notifier: "true" },
      () => dryRun(result.artifacts.slice(0, 1), () => {}));
    const encodings = (await registry.requests()).map(({ headers }) => headers["accept-encoding"]);
    assert.ok(encodings.length > 0, "npm reached the registry in its dry run");
    assert.deepEqual([...new Set(encodings)], ["identity"]);
  });
}));

test("every loopback server the transport tests open is closed after its case, including a case that failed", { timeout: 30_000 }, async () => {
  const closed = [];
  const holdOpen = (registry) => new Promise((resolve) => {
    const pending = httpRequest(registry.url, (response) => {
      closed.push(new Promise((ended) => response.socket.once("close", ended)));
      resolve();
    });
    pending.on("error", () => {});
    pending.end();
  });
  await withRegistry(stalledAfterHeaders, holdOpen);
  await assert.rejects(withRegistry(stalledAfterHeaders, async (registry) => {
    await holdOpen(registry);
    throw new Error("the case failed");
  }), /the case failed/);
  assert.equal(openRegistries.size, 0);
  assert.equal(closed.length, 2);
  // Each stalled connection ends only because its server closed it; otherwise this waits until the test times out.
  await Promise.all(closed);
});

test("the consumer command environment keeps npm's fetch timeout longer than the transport's per-request deadline, and a caller's extra environment cannot lower it", async () => {
  const printTimeout = [process.execPath, ["-e", "process.stdout.write(String(process.env.npm_config_fetch_timeout))"]];
  for (const extraEnv of [{}, { npm_config_fetch_timeout: "1000" }]) {
    const printed = await runConsumerCommand(...printTimeout, repositoryRoot, extraEnv);
    assert.equal(printed, "20000");
    assert.ok(Number(printed) > NPM_HTTP_TIMEOUT_MS, `${printed} > ${NPM_HTTP_TIMEOUT_MS}`);
  }
  assert.ok(NPM_METADATA_MAX_BYTES < 64 * 1024 * 1024 + 1, "the oversized answer is over the response limit");
});
