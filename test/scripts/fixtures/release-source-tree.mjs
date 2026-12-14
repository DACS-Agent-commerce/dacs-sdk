// Test-only release source trees: a checkout of the five packages under a copy of the repository's policy, whose packages
// build and pack offline, and a stand-in for the npm commands strict consume runs in its two consumers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPolicy } from "../../../scripts/release-checks.mjs";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
export const repositoryPolicy = await loadPolicy(repositoryRoot);
const [core] = repositoryPolicy.packages;

/** The native driver version the real seller manifest requires and the real node manifest allows. */
export const NATIVE_DRIVER_VERSION = "12.6.2";
/** The external peer the client asks for when a tree is made with `externalPeer`. */
export const FIXTURE_PEER = { name: "dacs-fixture-peer", version: "1.0.0" };
/** The external dependency the client needs when a tree is made with `externalDependency`. */
export const FIXTURE_DEPENDENCY = { name: "dacs-fixture-dependency", version: "1.0.0" };
const INSTALL_FLAGS = ["--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"];

/** A copy of the repository's policy for fixture roots, which hold no core release documents; `edit` changes the copy. */
export function fixturePolicy(edit = () => {}) {
  const policy = structuredClone(repositoryPolicy);
  delete policy.packages[0].packedContent;
  // Fixture manifests are synthetic, so they carry no pin; the pin check is exercised against a manifest in its own test.
  for (const definition of policy.packages) delete definition.preparationManifestSha256;
  edit(policy);
  return policy;
}

/** Writes `policy` as `<root>/scripts/release-policy.json`. */
export async function writePolicy(root, policy) {
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts/release-policy.json"), JSON.stringify(policy));
}

/** A valid release manifest of `definition` at the fixture source version, with one export target per required export. */
export const manifest = (definition = core) => ({
  name: definition.name, version: "0.1.0-alpha.0", type: "module",
  license: "MIT", repository: { url: "git+https://github.com/DACS-Agent-commerce/dacs-sdk.git" },
  publishConfig: { access: "public", provenance: true }, engines: { node: repositoryPolicy.engines.node },
  exports: Object.fromEntries(definition.requiredExports.map((key, i) =>
    [key, definition.directory.match(/dacs-(client|seller)$/) ? `./src/entry${i}.mjs` :
      { types: `./dist/entry${i}.d.ts`, import: `./dist/entry${i}.js` }])),
});

/**
 * Writes a five-package source tree under `root` at `version`. With `native`, dacs-node allows and the seller requires the
 * native driver at its exact version, as the real manifests do. With `externalPeer`, the client asks for FIXTURE_PEER;
 * with `externalDependency`, it needs FIXTURE_DEPENDENCY.
 */
export async function sourceTree(root, version = "0.1.0-alpha.0", native = false, policy = fixturePolicy(), { externalPeer = false, externalDependency = false } = {}) {
  await writePolicy(root, policy);
  for (const definition of policy.packages) {
    const dir = join(root, definition.directory); const p = { ...manifest(definition), version };
    await mkdir(join(dir, "dist"), { recursive: true });
    p.scripts = { clean: 'node -e "require(\'fs\').rmSync(\'dist\',{recursive:true,force:true})"', build: "node build.mjs" };
    if (definition.name !== core.name) p.peerDependencies = { [core.name]: p.version };
    const count = Object.keys(p.exports).length;
    const direct = definition.directory.match(/dacs-(client|seller)$/);
    const output = direct ? "src" : "dist";
    p.files = [output];
    let build = `import fs from 'node:fs';fs.mkdirSync('${output}',{recursive:true});for(let i=0;i<${count};i++){fs.writeFileSync('${output}/entry'+i+'.${direct ? "mjs" : "js"}','export const ready = true;');${direct ? "" : "fs.writeFileSync('dist/entry'+i+'.d.ts','export declare const ready: boolean;');"}}`;
    if (definition.name === "create-dacs-agent") {
      const generator = `import fs from 'node:fs/promises';
        export const CREATE_DACS_AGENT_VERSION = ${JSON.stringify(version)};
        export async function createDacsAgentProject({targetDirectory, mode}) {
          await fs.mkdir(targetDirectory);
          const native = JSON.parse(await fs.readFile(process.cwd() + '/node_modules/@kynesyslabs/dacs-node/package.json', 'utf8')).optionalDependencies?.['better-sqlite3'];
          await fs.writeFile(targetDirectory + '/package.json', JSON.stringify({
            dependencies: {'@kynesyslabs/dacs': CREATE_DACS_AGENT_VERSION, '@kynesyslabs/dacs-node': CREATE_DACS_AGENT_VERSION,
              ...(mode === 'live-demos' && native ? {'better-sqlite3': native} : {})},
            ...(mode === 'live-demos' ? {dacs: {generatorVersion: CREATE_DACS_AGENT_VERSION}} : {})
          }));
        }`;
      build += `fs.writeFileSync('dist/entry0.js', ${JSON.stringify(generator)});`;
    }
    await writeFile(join(dir, "build.mjs"), build);
    if (definition.name === "@kynesyslabs/dacs-node") {
      if (native) p.optionalDependencies = { "better-sqlite3": NATIVE_DRIVER_VERSION };
      p.exports["./vectors/dacs-http-envelope-v1.json"] = "./vectors/dacs-http-envelope-v1.json";
      p.files.push("vectors");
      await mkdir(join(dir, "vectors"), { recursive: true });
      await writeFile(join(dir, "vectors/dacs-http-envelope-v1.json"), "{}");
    }
    if (definition.name === "@kynesyslabs/dacs-client" && externalPeer) p.peerDependencies[FIXTURE_PEER.name] = FIXTURE_PEER.version;
    if (definition.name === "@kynesyslabs/dacs-client" && externalDependency) p.dependencies = { [FIXTURE_DEPENDENCY.name]: FIXTURE_DEPENDENCY.version };
    if (definition.name === "@kynesyslabs/dacs-seller") {
      Object.assign(p.exports, { "./package.json": "./package.json", "./PROFILE.json": "./PROFILE.json" });
      p.files.push("PROFILE.json");
      if (native) p.dependencies = { "better-sqlite3": NATIVE_DRIVER_VERSION };
      delete p.scripts;
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src/entry0.mjs"), "export const ready = true;");
      await writeFile(join(dir, "PROFILE.json"), "{}");
    }
    await writeFile(join(dir, "package.json"), JSON.stringify(p));
  }
}

const packedManifestOf = tarball => JSON.parse(execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }));

// The locations Node searches for `name` required from the package at `parent`, nearest first.
function resolutionCandidates(parent, name) {
  const candidates = [];
  for (let base = parent; base !== ""; base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")))) {
    candidates.push(`${base}/node_modules/${name}`);
  }
  return [...candidates, `node_modules/${name}`];
}

// Copies the real native driver and every package its install script needs, found as Node finds them in the completed
// install at `root`, into the same locations under `cwd`, after checking each installed version against the lock entry
// of that location (the repository lock, else npm's record of the installed tree); adds their entries to `lock`. A copied
// driver carries no build output, so its rebuild starts from nothing.
function copyInstalledDriver(cwd, root, lock) {
  const locks = ["package-lock.json", "node_modules/.package-lock.json"].map(path => JSON.parse(readFileSync(join(root, path), "utf8")).packages);
  const queue = [["", "better-sqlite3"]], visited = new Set();
  while (queue.length > 0) {
    const [parent, name] = queue.shift();
    const location = resolutionCandidates(parent, name).find(candidate => existsSync(join(root, candidate, "package.json")));
    assert.ok(location, `the completed install holds ${name} for ${parent || "the root"}`);
    if (visited.has(location)) continue;
    visited.add(location);
    const { version, bin, dependencies = {} } = JSON.parse(readFileSync(join(root, location, "package.json"), "utf8"));
    const entry = locks.map(packages => packages[location]).find(found => found !== undefined);
    assert.equal(entry?.version, version, location);
    // A nested package was copied with the package that holds it.
    if (location === `node_modules/${name}`) {
      cpSync(join(root, location), join(cwd, location), { recursive: true, filter: source => source !== join(root, location, "build") });
      // npm links each installed package's commands, which the driver's install script runs.
      for (const [command, target] of Object.entries(typeof bin === "string" ? { [name.split("/").pop()]: bin } : bin ?? {})) {
        mkdirSync(join(cwd, "node_modules/.bin"), { recursive: true });
        symlinkSync(join("..", name, target), join(cwd, "node_modules/.bin", command));
      }
    }
    lock.packages[location] = { version, resolved: entry.resolved, integrity: entry.integrity, dependencies: entry.dependencies };
    queue.push(...Object.keys(dependencies).map(dependency => [location, dependency]));
  }
}

/**
 * Does what npm install of the archives `tarballs` does in `cwd`, offline: extracts each into node_modules, and installs
 * the native driver when an installed package lists it in `dependencies`, which --omit=optional does not omit: a
 * stand-in module, or with `driverFrom` the real driver copied from the completed install at that directory. Writes the
 * consumer's package.json and package-lock.json.
 */
export function materializeInstall(cwd, tarballs, { driverFrom } = {}) {
  const p = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const lock = { lockfileVersion: 3, packages: { "": p } };
  p.dependencies ??= {};
  let driver;
  for (const tarball of tarballs) {
    const packed = packedManifestOf(tarball);
    const dir = join(cwd, "node_modules", packed.name);
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-xzf", tarball, "-C", dir, "--strip-components=1"]);
    p.dependencies[packed.name] = `file:${tarball}`;
    lock.packages[`node_modules/${packed.name}`] = { version: packed.version, resolved: `file:${tarball}` };
    driver ??= packed.dependencies?.["better-sqlite3"];
  }
  if (driver !== undefined && driverFrom !== undefined) copyInstalledDriver(cwd, driverFrom, lock);
  else if (driver !== undefined) {
    const dir = join(cwd, "node_modules/better-sqlite3"); mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "better-sqlite3", version: driver, main: "index.cjs" }));
    writeFileSync(join(dir, "index.cjs"), "module.exports = class { prepare() { return { get: () => ({ready: 1}) }; } close() {} };\n");
    lock.packages["node_modules/better-sqlite3"] = { version: driver,
      resolved: `https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-${driver}.tgz` };
  }
  writeFileSync(join(cwd, "package.json"), JSON.stringify(p));
  writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock));
}

const runLocal = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * A stand-in for consume's `execute`: each npm install is materialized offline after its flags and cache are checked, the
 * driver rebuild only checks its arguments, and every other command runs for real. `calls` records each
 * { command, args, cwd, env }; `onInstall(cwd, tarballs)`, when given, runs after an install is materialized.
 */
export function nativeFixtureExecutor({ onInstall } = {}) {
  const calls = [];
  const execute = (command, args, cwd, env = {}) => {
    calls.push({ command, args, cwd, env });
    if (command !== "npm") return runLocal(command, args, cwd);
    if (args[0] === "rebuild") {
      assert.deepEqual(args, ["rebuild", `better-sqlite3@${NATIVE_DRIVER_VERSION}`, "--ignore-scripts=false", "--foreground-scripts", "--no-audit", "--no-fund"]);
      assert.equal(env.npm_config_jobs, "2");
      assert.equal(env.npm_config_devdir, join(cwd, "../node-gyp"));
      assert.equal(env.npm_config_cache, join(cwd, "../npm-cache-with-native"));
      assert.equal(JSON.parse(readFileSync(join(cwd, "node_modules/better-sqlite3/package.json"))).version, NATIVE_DRIVER_VERSION);
      return "fixture native rebuild";
    }
    assert.equal(args[0], "install");
    assert.deepEqual(args.slice(1, 5), INSTALL_FLAGS);
    assert.equal(args[5], "--cache");
    assert.equal(args[6], join(cwd, `../npm-cache-${cwd.endsWith("consumer-with-native") ? "with" : "without"}-native`));
    const tarballs = args.slice(7).filter(arg => arg.endsWith(".tgz"));
    materializeInstall(cwd, tarballs);
    onInstall?.(cwd, tarballs);
    return "";
  };
  return Object.assign(execute, { calls });
}
