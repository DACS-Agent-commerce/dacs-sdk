// The final install recipe shared by the archive and registry installs, and the check of the final registry install's lock.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dependencyGraphIdentity } from "../../scripts/qualification-manifest.mjs";
import { assertFinalInstallLock, finalInstallRecipe } from "../../scripts/release-install-recipe.mjs";
import { CLIENT, CORE, EXTERNAL, FIVE, GENERATOR, HOST, PLANNED, SELLER, registryLock } from "./fixtures/publisher-harness.mjs";

const FLAGS = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"];
const PEERS = ["@x402/core@^2.15.0", "viem@^2.55.19"];
const ARCHIVE_CACHE = "/scratch/npm-cache-with-native";
const REGISTRY_CACHE = "/scratch/final-install/npm-cache-with-native";
const integrityOf = (seed) => `sha512-${createHash("sha512").update(seed).digest("base64")}`;
const ARCHIVES = FIVE.map((name) => ({ name, version: PLANNED, integrity: integrityOf(`TEST-archive ${name}`) }));
const ARCHIVE_PATHS = FIVE.map((name) => `/scratch/packs/${name.replace("/", "-")}-${PLANNED}.tgz`);
const REGISTRY_TARGETS = FIVE.map((name) => `${name}@${PLANNED}`);

// The five packed manifests: core declares two external peers, the seller one of them again with the same range, and the
// other internal entries name the planned version exactly.
function packedManifests() {
  return [
    { name: CORE, version: PLANNED, peerDependencies: { "@x402/core": "^2.15.0", viem: "^2.55.19" } },
    { name: HOST, version: PLANNED, peerDependencies: { [CORE]: PLANNED } },
    { name: CLIENT, version: PLANNED, dependencies: { [HOST]: PLANNED }, peerDependencies: { [CORE]: PLANNED } },
    { name: SELLER, version: PLANNED, dependencies: { [CLIENT]: PLANNED, [HOST]: PLANNED }, peerDependencies: { [CORE]: PLANNED, viem: "^2.55.19" } },
    { name: GENERATOR, version: PLANNED },
  ];
}

function assertReleaseRefusal(action, code, label) {
  assert.throws(action, (error) => {
    assert.equal(error.code, code, `${label}: ${error.message}`);
    return true;
  }, label);
}

const registryRecipe = () => finalInstallRecipe(packedManifests(), REGISTRY_TARGETS, { cache: REGISTRY_CACHE, source: "registry" });
const receiptsOf = (archives) => Object.fromEntries(archives.map(({ name, integrity }) => [name, { integrity }]));

test("the archive and registry final install recipes have identical peer and omission policy with separate cache paths", () => {
  const archive = finalInstallRecipe(packedManifests(), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE });
  const registry = registryRecipe();
  assert.deepEqual(archive, { args: [...FLAGS, "--cache", ARCHIVE_CACHE, ...ARCHIVE_PATHS, ...PEERS], omitOptional: true });
  assert.deepEqual(registry, { args: [...FLAGS, "--cache", REGISTRY_CACHE, ...REGISTRY_TARGETS, ...PEERS], omitOptional: true });
  assert.ok(!registry.args.some((arg) => FIVE.some((name) => arg.startsWith(`${name}@`) && arg !== `${name}@${PLANNED}`)), "no internal peer is added");

  const manifestsWith = (index, change) => packedManifests().map((manifest, at) => (at === index ? change(manifest) : manifest));
  const refusals = {
    "four manifests": () => finalInstallRecipe(packedManifests().slice(1), REGISTRY_TARGETS, { cache: REGISTRY_CACHE, source: "registry" }),
    "a duplicate manifest": () => finalInstallRecipe(manifestsWith(1, () => packedManifests()[0]), REGISTRY_TARGETS, { cache: REGISTRY_CACHE, source: "registry" }),
    "manifests out of order": () => finalInstallRecipe([...packedManifests()].reverse(), REGISTRY_TARGETS, { cache: REGISTRY_CACHE, source: "registry" }),
    "another version": () => finalInstallRecipe(manifestsWith(4, (manifest) => ({ ...manifest, version: "0.1.0-alpha.2" })), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE }),
    "a ranged internal peer": () => finalInstallRecipe(manifestsWith(1, (manifest) => ({ ...manifest, peerDependencies: { [CORE]: `^${PLANNED}` } })), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE }),
    "conflicting peer ranges": () => finalInstallRecipe(manifestsWith(3, (manifest) => ({ ...manifest, peerDependencies: { viem: "^2.0.0" } })), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE }),
    "a malformed edge map": () => finalInstallRecipe(manifestsWith(4, (manifest) => ({ ...manifest, dependencies: ["TEST-dependency"] })), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE }),
    "a missing target": () => finalInstallRecipe(packedManifests(), ARCHIVE_PATHS.slice(1), { cache: ARCHIVE_CACHE }),
    "one archive path repeated five times": () => finalInstallRecipe(packedManifests(), Array(5).fill(ARCHIVE_PATHS[0]), { cache: ARCHIVE_CACHE }),
    "two repeated archive paths": () => finalInstallRecipe(packedManifests(), [...ARCHIVE_PATHS.slice(0, 4), ARCHIVE_PATHS[0]], { cache: ARCHIVE_CACHE }),
    "a relative archive path": () => finalInstallRecipe(packedManifests(), ["packs/core.tgz", ...ARCHIVE_PATHS.slice(1)], { cache: ARCHIVE_CACHE }),
    "an archive path as a registry target": () => finalInstallRecipe(packedManifests(), ARCHIVE_PATHS, { cache: REGISTRY_CACHE, source: "registry" }),
    "a ranged registry target": () => finalInstallRecipe(packedManifests(), [`${CORE}@^${PLANNED}`, ...REGISTRY_TARGETS.slice(1)], { cache: REGISTRY_CACHE, source: "registry" }),
    "no cache": () => finalInstallRecipe(packedManifests(), ARCHIVE_PATHS, {}),
    "another source": () => finalInstallRecipe(packedManifests(), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE, source: "git" }),
  };
  for (const [label, action] of Object.entries(refusals)) assertReleaseRefusal(action, "final_install_recipe_invalid", label);
});

test("final install lock admission requires all five exact registry entries and a complete lock", () => {
  const lock = registryLock(receiptsOf(ARCHIVES));
  const admit = (lockBytes, { recipe = registryRecipe(), archives = ARCHIVES } = {}) => assertFinalInstallLock({ lockBytes, recipe, archives });
  const bytesOf = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  assert.equal(admit(bytesOf(lock)), dependencyGraphIdentity(lock, ARCHIVES));

  const edited = (edit) => { const copy = structuredClone(lock); edit(copy.packages); return bytesOf(copy); };
  const refusals = {
    "absent bytes": () => admit(undefined),
    "empty bytes": () => admit(Buffer.alloc(0)),
    "a root-only lock": () => admit(bytesOf({ packages: { "": lock.packages[""] } })),
    "malformed JSON": () => admit(bytesOf("TEST-not-json")),
    "a duplicate member": () => admit(bytesOf(`{"packages":{},${JSON.stringify(lock).slice(1)}`)),
    "a missing SDK entry": () => admit(edited((packages) => { delete packages[`node_modules/${CLIENT}`]; })),
    "a second SDK entry": () => admit(edited((packages) => { packages[`${EXTERNAL}/node_modules/${CORE}`] = { ...packages[`node_modules/${CORE}`] }; })),
    "another SDK version": () => admit(edited((packages) => { packages[`node_modules/${SELLER}`].version = "0.1.0-alpha.2"; })),
    "another SDK integrity": () => admit(edited((packages) => { packages[`node_modules/${SELLER}`].integrity = integrityOf("TEST-other archive"); })),
    "a file resolution": () => admit(edited((packages) => { packages[`node_modules/${HOST}`].resolved = "file:../dacs-node.tgz"; })),
    "a linked entry": () => admit(edited((packages) => { packages["node_modules/test-linked"] = { link: true, resolved: "../test-linked" }; })),
    "a git resolution": () => admit(edited((packages) => { packages[EXTERNAL].resolved = "git+ssh://git@example.test/test-external.git#0123456"; })),
    "another registry origin": () => admit(edited((packages) => { packages[EXTERNAL].resolved = "https://registry.example.test/test-external/-/test-external-1.0.0.tgz"; })),
    "a bundled external entry without a resolution": () => admit(edited((packages) => { packages["node_modules/test-bundled"] = { version: "1.0.0", inBundle: true }; })),
    "a bundled external entry with a file resolution": () => admit(edited((packages) => { packages["node_modules/test-bundled"] = { version: "1.0.0", inBundle: true, resolved: "file:../test-bundled" }; })),
    "no archives": () => admit(bytesOf(lock), { archives: null }),
    "an archive-form recipe": () => admit(bytesOf(lock), { recipe: finalInstallRecipe(packedManifests(), ARCHIVE_PATHS, { cache: ARCHIVE_CACHE }) }),
    "no recipe": () => admit(bytesOf(lock), { recipe: null }),
  };
  for (const [label, action] of Object.entries(refusals)) assertReleaseRefusal(action, "final_install_lock_invalid", label);
  const parseError = (() => { try { admit(bytesOf("TEST-not-json")); } catch (error) { return error; } })();
  assert.ok(parseError.cause instanceof Error, "the parse error is kept as the cause");
});

test("final install lock admission skips the registry check only for an optional entry of an install that omits optional dependencies", () => {
  // npm records an optional dependency it does not install under --omit=optional, with its own resolution.
  const optionalGit = { version: "1.0.0", resolved: "git+ssh://git@example.test/test-optional-git.git#0123456", optional: true };
  const lockWith = (entry) => {
    const lock = registryLock(receiptsOf(ARCHIVES));
    lock.packages["node_modules/test-optional-git"] = entry;
    return lock;
  };
  const admit = (lock, recipe = registryRecipe()) => assertFinalInstallLock({ lockBytes: Buffer.from(JSON.stringify(lock)), recipe, archives: ARCHIVES });

  const admitted = lockWith(optionalGit);
  assert.equal(admit(admitted), dependencyGraphIdentity(admitted, ARCHIVES));

  const required = { ...optionalGit };
  delete required.optional;
  const refusals = {
    "the same entry without optional": () => admit(lockWith(required)),
    "optional as a string": () => admit(lockWith({ ...optionalGit, optional: "true" })),
    "an optional link": () => admit(lockWith({ ...optionalGit, link: true })),
    "a recipe that keeps optional dependencies": () => admit(lockWith(optionalGit), { ...registryRecipe(), omitOptional: false }),
  };
  for (const [label, action] of Object.entries(refusals)) assertReleaseRefusal(action, "final_install_lock_invalid", label);
});
