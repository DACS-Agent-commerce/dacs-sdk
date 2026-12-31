// CI runs this file after both builds. Supply a built Base checkout for the two-installation exchange.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installPackedPair, sdkDir } from "../../packages/dacs-client/test/helpers/packed-install.mjs";
import { checkConsumers } from "./consumers/results.mjs";
import { PINNED_CONTRACT_SHA256, readResultFile, resultFilePath } from "./result-rows.mjs";

const BASE = "6240271959b62b475da585bd5e87c02f3acc954a";
const INSTALL_DEADLINE_MS = 60_000;
const BASE_INSTALL_DEADLINE_MS = 60_000;
const CONSUMER_RUN_TIMEOUT_MS = 20_000;
const MIXED_PEER_TIMEOUT_MS = 20_000;
const base = process.argv[2] && resolve(process.argv[2]);
const deadline = Date.now() + (base ? 180_000 : 120_000);
const here = fileURLToPath(new URL(".", import.meta.url));

function budget(limit) {
  const ms = Math.min(limit, deadline - Date.now());
  assert.ok(ms > 0, "consumer run exceeded its deadline");
  return ms;
}

function step(cwd, args, env = {}, command = process.execPath, limit = CONSUMER_RUN_TIMEOUT_MS) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {
    cwd, env: childEnv, encoding: "utf8", timeout: budget(limit), killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function install(t, root, limit) {
  for (const name of ["dist/index.js", "packages/dacs-node/dist/index.js"]) {
    assert.ok(existsSync(join(root, name)), "build core and node before packing");
  }
  const { app, artifacts } = installPackedPair(t, {
    ingressRoot: root, stepTimeoutMs: 25_000, installDeadlineMs: budget(limit),
  });
  const scope = join(realpathSync(app), "node_modules/@kynesyslabs");
  for (const name of Object.keys(artifacts)) {
    const path = join(scope, name.split("/")[1]);
    assert.equal(realpathSync(path), path);
  }
  // The buyer's approval hold reads the two reviewed checks of a peer's answers; no other page source is packed.
  const pages = ["ingress", "portal-intent"].flatMap((name) => {
    const path = join(scope, "dacs-client/src/public", name);
    return existsSync(path) ? readdirSync(path).map((file) => `${name}/${file}`) : [];
  });
  assert.deepEqual(pages.sort(), root === sdkDir ? ["ingress/check.mjs", "ingress/network.mjs"] : []);
  t.diagnostic(JSON.stringify({ root: root === sdkDir ? "current" : "base", artifacts }));
  return { app, scope, artifacts };
}

const consumers = [
  ["sdk-wire", "dacs", "test/ingress/consumers/wire.test.ts"],
  ["sdk-node", "dacs-node", "test/ingress.test.ts"],
  ["sdk-seller", "dacs-seller", "test/ingress.test.mjs"],
  ["sdk-client", "dacs-client", "test/ingress-seller-answers.test.mjs"],
  ["directory-client", "dacs-client", "test/ingress-directory.test.mjs"],
  ["directory-hint", "dacs-seller", "test/ingress-directory-hint.test.mjs"],
];

test("installed peers and Directory readers answer the shared examples", t => {
  step(here, ["--test", "browser-source.test.mjs"]);
  const current = install(t, sdkDir, INSTALL_DEADLINE_MS);
  const { app, scope, artifacts } = current;
  const dir = join(app, "results");
  mkdirSync(dir);
  const files = [];
  for (const [producer, pkg, file] of consumers) {
    const cwd = pkg === "dacs" ? sdkDir : join(sdkDir, "packages", pkg);
    const args = file.endsWith(".ts") ? [join(sdkDir, "node_modules/vitest/vitest.mjs"), "run", file] : ["--test", file];
    step(cwd, args, {
      NODE_OPTIONS: "--import=" + new URL("./consumers/two-sided-package.mjs", import.meta.url).href,
      DACS_INGRESS_RESULTS_DIR: dir,
      DACS_INGRESS_RUN_INFO: JSON.stringify({
        packageRoot: pathToFileURL(join(scope, pkg) + "/").href, contractSha256: PINNED_CONTRACT_SHA256, artifacts,
      }),
    });
    const output = readResultFile(resultFilePath(dir, producer));
    assert.equal(output.producer, producer);
    assert.deepEqual(output.artifacts, artifacts);
    files.push(output);
  }
  checkConsumers(files);
  copyFileSync(join(here, "mixed-peers.test.mjs"), join(app, "mixed-peers.test.mjs"));
  step(app, ["--test", "mixed-peers.test.mjs"], {}, process.execPath, MIXED_PEER_TIMEOUT_MS);
  if (base) {
    assert.equal(step(base, ["rev-parse", "HEAD"], {}, "git"), BASE);
    const previous = install(t, base, BASE_INSTALL_DEADLINE_MS);
    for (const side of [previous, current]) {
      copyFileSync(join(here, "exchange.mjs"), join(side.app, "exchange.mjs"));
      step(side.app, ["exchange.mjs", "make"]);
    }
    for (const [reader, other] of [[previous, current], [current, previous]]) {
      step(reader.app, ["exchange.mjs", reader === previous ? "base" : "current", other.app]);
    }
  }
  budget(1);
});
