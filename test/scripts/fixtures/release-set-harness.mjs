// Test-only release-set checkouts: five fixture packages under a copy of the real release scripts, run through
// scripts/verify-release-set.mjs as a child process. The release-set script loads the canonical JSON module and the
// qualification-manifest module after its build, so every fixture also holds the real built files those modules import.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packages, plannedVersion } from "../../../scripts/release-checks.mjs";

// The names come from the release policy, which loads no built files, so a checkout with no dist/ can still reach the build.
export const PLANNED = plannedVersion;
export const FIVE = packages.map((entry) => entry.name);
export const [CORE, HOST, CLIENT, SELLER, GENERATOR] = FIVE;

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The child limit of one release-set run, in milliseconds: two SBOM generations per package fit inside it. */
export const RELEASE_SET_CHILD_TIMEOUT_MS = 300_000;
/** The outer limit of a test that runs the release set once or twice. */
export const RELEASE_SET_TEST_TIMEOUT_MS = 360_000;

const COMPILED = [CORE, HOST, GENERATOR];
/** Each policy package's directory under a fixture root, keyed by its package name. */
export const DIRECTORIES = {
  [CORE]: ".", [HOST]: "packages/dacs-node", [CLIENT]: "packages/dacs-client",
  [SELLER]: "packages/dacs-seller", [GENERATOR]: "packages/create-dacs-agent",
};
const DIST_FILES = ["index.js", "index.d.ts", "sqlite.js", "demosLoader.js", "demosLoaderHook.js", "bin.js"];
const REPOSITORY_URL = "git+https://github.com/DACS-Agent-commerce/dacs-sdk.git";
const ENGINES = "^20.19.0 || >=22.12.0";
const RELEASE_SCRIPTS = ["verify-release-set.mjs", "release-checks.mjs", "release-identity.mjs", "release-policy-rules.mjs", "publish-exact-local-registry.mjs",
  "release-command.mjs", "release-consumer-commands.mjs", "bounded-command.mjs", "bounded-npm-http.cjs", "bounded-undici-fetch.cjs"];
// The module the release-set script loads after its build, and the core entries that module and its imports reach.
const QUALIFICATION_MODULE = "scripts/qualification-manifest.mjs";
const CORE_EXPORTS = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).exports;
const STATIC_IMPORT = /^\s*(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gmu;
const BUILD_TIMEOUT_MS = 300_000;

const scratch = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

/** A new temporary directory, removed when the test file ends. */
export function tempDirectory(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
}

let built = false;
// Builds the checkout once per test process, so a run after `npm ci` with no dist/ stages real built files.
function buildRepository() {
  if (built) return;
  const result = spawnSync("npm", ["run", "build"], { cwd: repoRoot, encoding: "utf8", timeout: BUILD_TIMEOUT_MS });
  if (result.status !== 0) throw new Error(`npm run build failed (${result.status ?? result.signal})\n${result.stdout}${result.stderr}`);
  built = true;
}

// The core subpath `specifier` names, as the checkout's package.json exports it.
function coreExportTarget(specifier) {
  const key = specifier === CORE ? "." : `.${specifier.slice(CORE.length)}`;
  const target = CORE_EXPORTS[key];
  if (target === undefined) throw new Error(`the core package does not export ${key}`);
  return resolve(repoRoot, typeof target === "string" ? target : target.import);
}

/**
 * The checkout files the qualification-manifest module statically imports, itself included, as paths relative to the
 * checkout: relative imports and core subpath imports are followed; other packages resolve through node_modules.
 */
export function qualificationModuleClosure() {
  const seen = new Set(), pending = [join(repoRoot, QUALIFICATION_MODULE)];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    if (!existsSync(file)) throw new Error(`the qualification module imports a missing file: ${relative(repoRoot, file)}`);
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      const specifier = match[1] ?? match[2];
      if (specifier.startsWith(".")) pending.push(resolve(dirname(file), specifier));
      else if (specifier === CORE || specifier.startsWith(`${CORE}/`)) pending.push(coreExportTarget(specifier));
    }
  }
  return [...seen].map((file) => relative(repoRoot, file)).sort();
}

/**
 * Imports the fixture's staged qualification-manifest module in a fresh Node process and checks the exports the release
 * set and admission use. Throws with Node's error, which names the missing specifier, when the closure is incomplete.
 */
export function assertStagedQualificationModuleLoads(root) {
  const url = pathToFileURL(join(root, QUALIFICATION_MODULE)).href;
  const probe = `const module = await import(${JSON.stringify(url)});
for (const name of ["dependencyGraphIdentity", "CONSUME_RECEIPT_LOCK_MAX_BYTES", "readQualificationLock", "admitQualifiedRelease"]) {
  if (!(name in module)) throw new Error("the staged qualification module does not export " + name);
}`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`the staged qualification module does not load:\n${result.stderr}`);
}

/** A valid fixture release manifest of `name` at `version`; core also exports the subpaths the staged modules import. */
export function fixtureManifest(name, version) {
  const compiled = COMPILED.includes(name);
  const subpaths = name === CORE
    ? Object.fromEntries(["./canonical", "./identity", "./wire"].map((key) => [key, { import: CORE_EXPORTS[key].import }])) : {};
  return {
    name, version, license: "MIT", repository: { type: "git", url: REPOSITORY_URL },
    publishConfig: { access: "public", provenance: true }, engines: { node: ENGINES },
    files: [compiled ? "dist" : "src"],
    exports: { ".": compiled ? { types: "./dist/index.d.ts", import: "./dist/index.js" } : "./src/index.mjs", ...subpaths },
    ...(name === CORE ? { type: "module" } : {}),
    ...(compiled ? { dacs: { releaseMetadataVersion: 1 } } : {}),
    ...(name === CORE ? { scripts: { build: "node -e 0", "host:build": "node -e 0", "generator:build": "node -e 0" } } : {}),
    ...([HOST, CLIENT, SELLER].includes(name) ? { peerDependencies: { [CORE]: version } } : {}),
  };
}

/**
 * A committed fixture checkout. `changes` maps a package name to manifest fields to override, or to null for a package
 * whose directory has no manifest. `packed` maps a package name to `{ policy, files }`: fields merged into its policy
 * entry, and files (path to text) written in its directory, whose top directories its manifest packs. Builds the real
 * checkout first, stages the qualification module's closure and checks that it loads.
 */
export function releaseFixture({ version = PLANNED, changes = {}, packed = {} } = {}) {
  buildRepository();
  const root = tempDirectory("dacs-release-set-");
  mkdirSync(join(root, "scripts"));
  for (const script of RELEASE_SCRIPTS) cpSync(join(repoRoot, "scripts", script), join(root, "scripts", script));
  for (const path of qualificationModuleClosure()) cpSync(join(repoRoot, path), join(root, path), { recursive: true });
  writeFileSync(join(root, "scripts/release-policy.json"), JSON.stringify({
    plannedVersion: PLANNED,
    engines: { node: ENGINES },
    packages: FIVE.map((name) => ({
      name, directory: DIRECTORIES[name], requiredExports: ["."],
      allow: ["package.json", "README.md", "LICENSE", "dist/**/*.js", "dist/**/*.d.ts", "src/**/*.mjs", "docs/*.md"],
      ...packed[name]?.policy,
    })),
  }));
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "package-lock.json"), "{}");
  writeFileSync(join(root, ".gitignore"), "node_modules\npackage-artifacts\n");
  mkdirSync(join(root, "package-artifacts"));
  for (const name of FIVE) {
    if (changes[name] === null) continue;
    const directory = join(root, DIRECTORIES[name]);
    const output = join(directory, COMPILED.includes(name) ? "dist" : "src");
    mkdirSync(output, { recursive: true });
    for (const file of COMPILED.includes(name) ? DIST_FILES : ["index.mjs"]) writeFileSync(join(output, file), "export {};\n");
    writeFileSync(join(directory, "LICENSE"), "MIT\n");
    const manifest = fixtureManifest(name, version);
    for (const [path, text] of Object.entries(packed[name]?.files ?? {})) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), text);
      const top = path.split("/")[0];
      if (!manifest.files.includes(top)) manifest.files.push(top);
    }
    writeFileSync(join(directory, "package.json"), JSON.stringify({ ...manifest, ...changes[name] }));
  }
  assertStagedQualificationModuleLoads(root);
  const git = (...args) => spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  return root;
}

function releaseSetArguments(root, output, strict) {
  return [join(root, "scripts/verify-release-set.mjs"), "--output-dir", output, ...(strict ? ["--strict"] : [])];
}

function releaseSetResult(output, status, text) {
  const provenancePath = join(output, "release-provenance.json");
  return {
    status,
    output: text,
    outputDirectory: output,
    provenance: existsSync(provenancePath) ? JSON.parse(readFileSync(provenancePath, "utf8")) : undefined,
  };
}

/**
 * Runs the release set offline, so an internal package that resolved from the registry instead of the set's own archive
 * would fail the run. `pathPrefix` goes first on the child's PATH; `env` adds variables. Returns
 * `{ status, output, outputDirectory, provenance }`, the provenance undefined when none was written.
 */
export function releaseSet(root, { strict, pathPrefix, env = {} }) {
  const output = join(root, "package-artifacts/release-set");
  const PATH = pathPrefix === undefined ? process.env.PATH : `${pathPrefix}:${process.env.PATH}`;
  const result = spawnSync(process.execPath, releaseSetArguments(root, output, strict), {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH, npm_config_offline: "true", ...env },
    timeout: RELEASE_SET_CHILD_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
  });
  return releaseSetResult(output, result.status, result.stdout + result.stderr);
}

/**
 * Runs the strict release set against a registry the test serves itself, which the blocking `releaseSet` cannot do while
 * the server shares its process. The child is killed at the same limit as `releaseSet`.
 */
export async function releaseSetAgainstRegistry(root, registryUrl) {
  const output = join(root, "package-artifacts/release-set");
  const child = spawn(process.execPath, releaseSetArguments(root, output, true), {
    cwd: root, env: { ...process.env, npm_config_offline: "false", npm_config_registry: registryUrl },
    timeout: RELEASE_SET_CHILD_TIMEOUT_MS,
  });
  let text = "";
  child.stdout.on("data", (chunk) => { text += chunk; });
  child.stderr.on("data", (chunk) => { text += chunk; });
  const [status] = await once(child, "close");
  return releaseSetResult(output, status, text);
}
