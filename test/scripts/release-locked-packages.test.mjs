// The parts of the consume integration world that stand in for the public registry and for a git host: the loopback
// registry's answers from npm's cache, and the local repository of the lock's git dependency.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { localGitDependency } from "./fixtures/local-git.mjs";
import { registryClosureOf, startLoopbackNpmRegistry } from "./fixtures/loopback-npm-registry.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

const directories = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "dacs-locked-packages-"));
  directories.push(directory);
  return directory;
}

const integrityOf = (bytes, algorithm = "sha512") => `${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;
const archiveOf = (name) => Buffer.from(`TEST archive of ${name}`);
const tarballOf = (name, version) => `${PUBLIC_REGISTRY}${name}/-/${name.split("/").pop()}-${version}.tgz`;
const lockEntry = (name, version, fields = {}) => ({ version, resolved: tarballOf(name, version), integrity: integrityOf(archiveOf(`${name}@${version}`)), ...fields });

// Stores `bytes` where npm keeps an archive with the sha512 `integrity`.
function cacheArchive(cache, integrity, bytes) {
  const hex = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  const path = join(cache, "_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

// Runs `use` with the registry's URL and every URL outside it that anything in this process asked for meanwhile.
async function withRegistry(options, use) {
  const realFetch = globalThis.fetch, outsideReads = [];
  const registry = await startLoopbackNpmRegistry(options);
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(registry.url)) return realFetch(url, init);
    outsideReads.push(String(url));
    return new Response("{}", { status: 403 });
  };
  try { return await use({ url: registry.url, failures: registry.failures, outsideReads }); } finally {
    globalThis.fetch = realFetch;
    await registry.close();
  }
}

test("a registry given npm's cache answers each pinned package from the lock's metadata and the cached archive, and reads nothing else", async () => {
  const cache = temporaryDirectory();
  const edges = { dependencies: { "example-leaf": "^1.0.0" }, optionalDependencies: { "example-native": "2.0.0" },
    peerDependencies: { "example-host": ">=3" }, peerDependenciesMeta: { "example-host": { optional: true } } };
  const packages = {
    "": { name: "consumer", version: "1.0.0" },
    "node_modules/@example/tool": lockEntry("@example/tool", "1.2.0", { ...edges, engines: { node: ">=20" }, hasInstallScript: true, dev: true, peer: true }),
    "node_modules/example-leaf": lockEntry("example-leaf", "1.10.0", { optional: true, os: ["linux"], cpu: ["x64"] }),
    "node_modules/@example/tool/node_modules/example-leaf": lockEntry("example-leaf", "1.9.0", { hasShrinkwrap: true }),
    "node_modules/example-alias": lockEntry("example-real", "4.0.0", { name: "example-real" }),
    "node_modules/workspace": { resolved: "packages/workspace", link: true },
  };
  for (const id of ["@example/tool@1.2.0", "example-leaf@1.10.0", "example-leaf@1.9.0", "example-real@4.0.0"]) cacheArchive(cache, integrityOf(archiveOf(id)), archiveOf(id));

  await withRegistry({ upstream: registryClosureOf({ packages }), npmCache: cache }, async ({ url, failures, outsideReads }) => {
    const packument = async (name) => {
      const answer = await fetch(`${url}${encodeURIComponent(name)}`);
      assert.equal(answer.status, 200, name);
      return answer.json();
    };
    const dist = (name, version) => ({ integrity: integrityOf(archiveOf(`${name}@${version}`)), tarball: `${url}${encodeURIComponent(name)}/-/${version}.tgz` });
    assert.deepEqual(await packument("@example/tool"), { name: "@example/tool", "dist-tags": { latest: "1.2.0" }, versions: {
      "1.2.0": { name: "@example/tool", version: "1.2.0", ...edges, engines: { node: ">=20" }, hasInstallScript: true, dist: dist("@example/tool", "1.2.0") } } });
    assert.deepEqual(await packument("example-leaf"), { name: "example-leaf", "dist-tags": { latest: "1.10.0" }, versions: {
      "1.10.0": { name: "example-leaf", version: "1.10.0", os: ["linux"], cpu: ["x64"], dist: dist("example-leaf", "1.10.0") },
      "1.9.0": { name: "example-leaf", version: "1.9.0", _hasShrinkwrap: true, dist: dist("example-leaf", "1.9.0") } } });
    assert.deepEqual(Object.keys((await packument("example-real")).versions), ["4.0.0"]);
    for (const [name, version] of [["@example/tool", "1.2.0"], ["example-leaf", "1.9.0"], ["example-real", "4.0.0"]]) {
      const answer = await fetch(dist(name, version).tarball);
      assert.deepEqual([answer.status, Buffer.from(await answer.arrayBuffer())], [200, archiveOf(`${name}@${version}`)], name);
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(outsideReads, []);
  });
});

test("a registry given npm's cache refuses a tarball that is missing or differs from any pin of its name and version, and records which", async () => {
  const cache = temporaryDirectory();
  const bytes = archiveOf("example-dual@1.0.0"), sha512 = integrityOf(bytes), otherSha1 = integrityOf(archiveOf("another"), "sha1");
  const pins = (name, ...integrities) => integrities.map((integrity) => ({ name, version: "1.0.0", resolved: tarballOf(name, "1.0.0"), integrity, manifest: { name, version: "1.0.0" } }));
  const altered = integrityOf(archiveOf("example-altered@1.0.0"));
  cacheArchive(cache, sha512, bytes);
  cacheArchive(cache, altered, Buffer.concat([archiveOf("example-altered@1.0.0"), Buffer.from("x")]));
  const missing = integrityOf(archiveOf("example-missing@1.0.0"));
  const upstream = [...pins("example-both", sha512, integrityOf(bytes, "sha1")), ...pins("example-dual", sha512, otherSha1),
    ...pins("example-altered", altered), ...pins("example-missing", missing), ...pins("example-sha1", integrityOf(bytes, "sha1"))];

  await withRegistry({ upstream, npmCache: cache }, async ({ url, failures, outsideReads }) => {
    const statusOf = async (name) => (await fetch(`${url}${name}/-/1.0.0.tgz`)).status;
    assert.equal(await statusOf("example-both"), 200);
    assert.deepEqual(failures, []);
    for (const name of ["example-dual", "example-altered", "example-missing", "example-sha1"]) assert.equal(await statusOf(name), 502, name);
    assert.deepEqual(failures, [
      "example-dual@1.0.0: tarball integrity differs from the lock",
      `example-altered@1.0.0: cannot read npm's cached archive for ${altered} (archive does not match its integrity)`,
      `example-missing@1.0.0: cannot read npm's cached archive for ${missing} (ENOENT)`,
      "example-sha1@1.0.0: integrity has no single sha512 digest: undefined",
    ]);
    assert.deepEqual(outsideReads, []);
  });
});

test("a registry given npm's cache answers 404 for a package or version the lock does not pin", async () => {
  const packages = { "node_modules/example-leaf": lockEntry("example-leaf", "1.0.0") };
  await withRegistry({ upstream: registryClosureOf({ packages }), npmCache: temporaryDirectory() }, async ({ url, outsideReads }) => {
    for (const path of ["example-unpinned", "example-unpinned/-/1.0.0.tgz", "example-leaf/-/1.0.1.tgz"]) assert.equal((await fetch(`${url}${path}`)).status, 404, path);
    assert.deepEqual(outsideReads, []);
  });
});

test("git reads the lock's git dependency from a local repository, on the branch its dependents name", () => {
  const directory = temporaryDirectory();
  const lock = JSON.parse(readFileSync(join(REPOSITORY, "package-lock.json"), "utf8"));
  const gitEntries = Object.entries(lock.packages).filter(([, { resolved }]) => resolved?.startsWith("git"));
  assert.deepEqual(gitEntries.map(([location]) => location), ["node_modules/avsc"], "the local repository stands in for the lock's only git dependency");
  const [[, { resolved, version }]] = gitEntries;
  const [specification] = new Set(Object.values(lock.packages).map(({ dependencies }) => dependencies?.avsc).filter(Boolean));
  const [page, branch] = specification.split("#");

  const { environment, resolution } = localGitDependency(join(directory, "git-host"), lock);
  const [address, commit] = resolution.split("#");
  assert.equal(address, resolved.split("#")[0]);
  assert.equal(environment.GIT_ALLOW_PROTOCOL, "file", "git may use no network transport");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: directory, ...environment } });
  assert.deepEqual(git("ls-remote", `${page}.git`).trim().split("\n"), [`${commit}\tHEAD`, `${commit}\trefs/heads/${branch}`]);
  const clone = join(directory, "clone");
  git("clone", "--quiet", "--depth", "1", "--recurse-submodules", "--branch", branch, `${page}.git`, clone);
  assert.deepEqual(JSON.parse(readFileSync(join(clone, "package.json"), "utf8")), { version, license: "MIT", engines: { node: ">=0.11" }, name: "avsc" });
});
