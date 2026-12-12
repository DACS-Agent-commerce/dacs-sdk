// The publisher's final registry install: the five packages and their external peers with optional dependencies omitted,
// the composition of strict consume's with-native install (in archive form, from the five archives). The seller's
// mandatory native driver is installed by both without a root dependency.
// Also the check that the final install's lock holds exactly the five published registry releases. Nothing here runs npm
// or reads a file.
import { admitRawJson } from "@kynesyslabs/dacs/canonical";
import { CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, lockEntryName } from "./qualification-manifest.mjs";
import { REGISTRY_ORIGIN, ReleaseError } from "./registry-release-reader.mjs";
import { packages, plannedVersion } from "./release-checks.mjs";

const POLICY_NAMES = packages.map(({ name }) => name);
const INSTALL_FLAGS = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"];
const EDGE_MAPS = ["dependencies", "optionalDependencies", "peerDependencies"];
const SOURCES = ["archive", "registry"];

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const registryTarball = (name, version) => `${REGISTRY_ORIGIN}/${name}/-/${name.split("/").pop()}-${version}.tgz`;

function recipeRefusal(problem) {
  return new ReleaseError("final_install_recipe_invalid", "the final install recipe", problem);
}

// The external peers of the five manifests as one name-to-range map; an internal entry must name the qualified version.
function externalPeersOf(manifests) {
  const peers = new Map();
  for (const manifest of manifests) {
    for (const edges of EDGE_MAPS) {
      for (const [name, range] of Object.entries(manifest[edges] ?? {})) {
        if (POLICY_NAMES.includes(name)) {
          if (range !== plannedVersion) throw recipeRefusal(`${manifest.name} names ${name}@${range}, not ${plannedVersion}`);
        } else if (edges === "peerDependencies") {
          if (peers.has(name) && peers.get(name) !== range) throw recipeRefusal(`the peer ${name} has the ranges ${peers.get(name)} and ${range}`);
          peers.set(name, range);
        }
      }
    }
  }
  return [...peers].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([name, range]) => `${name}@${range}`);
}

function checkTargets(manifests, targets, source) {
  if (!Array.isArray(targets) || targets.length !== POLICY_NAMES.length) throw recipeRefusal(`it needs ${POLICY_NAMES.length} targets`);
  if (new Set(targets).size !== targets.length) throw recipeRefusal("two targets are the same");
  manifests.forEach(({ name, version }, index) => {
    const target = targets[index];
    const fits = source === "registry" ? target === `${name}@${version}` : typeof target === "string" && target.startsWith("/") && target.endsWith(".tgz");
    if (!fits) throw recipeRefusal(`target ${index} is not the ${source} form of ${name}@${version}`);
  });
}

/**
 * The npm arguments of one install of the five packed `manifests` (policy order, the planned version) from `targets`: five
 * absolute archive paths for `source` "archive" (the default), or five `name@version` specs for "registry". Both forms use
 * the same flags, `--omit=optional`, their own `cache` directory and every external peer the manifests declare (one range
 * per peer). Returns `{args, omitOptional: true}`. Throws ReleaseError `final_install_recipe_invalid` naming the problem.
 */
export function finalInstallRecipe(manifests, targets, { cache, source = "archive" } = {}) {
  if (!SOURCES.includes(source)) throw recipeRefusal(`source ${source} is neither archive nor registry`);
  if (typeof cache !== "string" || !cache.startsWith("/")) throw recipeRefusal("it needs an absolute cache directory");
  if (!Array.isArray(manifests) || manifests.length !== POLICY_NAMES.length) throw recipeRefusal(`it needs ${POLICY_NAMES.length} manifests`);
  manifests.forEach((manifest, index) => {
    if (!isPlainObject(manifest) || manifest.name !== POLICY_NAMES[index] || manifest.version !== plannedVersion) {
      throw recipeRefusal(`manifest ${index} is not ${POLICY_NAMES[index]}@${plannedVersion}`);
    }
    for (const edges of EDGE_MAPS) {
      if (manifest[edges] !== undefined && !(isPlainObject(manifest[edges]) && Object.values(manifest[edges]).every((range) => typeof range === "string"))) {
        throw recipeRefusal(`${manifest.name} has a malformed ${edges}`);
      }
    }
  });
  checkTargets(manifests, targets, source);
  return { args: [...INSTALL_FLAGS, "--cache", cache, ...targets, ...externalPeersOf(manifests)], omitOptional: true };
}

function lockRefusal(problem, cause) {
  return new ReleaseError("final_install_lock_invalid", "the final install lock", problem, cause);
}

// Each non-root entry is a registry release: no link, and a canonical registry resolution, except an optional entry of an
// install that omits optional dependencies, which npm records without installing.
function checkResolutions(entries, omitOptional) {
  for (const [location, entry] of entries) {
    if (entry.link !== undefined && entry.link !== false) throw lockRefusal(`${location} is a link`);
    if (omitOptional && entry.optional === true) continue;
    if (typeof entry.resolved !== "string" || !entry.resolved.startsWith(`${REGISTRY_ORIGIN}/`)) {
      throw lockRefusal(`${location} resolves to ${entry.resolved ?? "nothing"}, not the registry`);
    }
  }
}

function checkSdkEntries(entries, archives) {
  for (const { name, version, integrity } of archives) {
    const found = entries.filter(([location, entry]) => lockEntryName(location, entry) === name);
    if (found.length !== 1 || found[0][0] !== `node_modules/${name}`) throw lockRefusal(`it holds ${found.length} entries of ${name}, not one at node_modules/${name}`);
    const [[location, entry]] = found;
    if (entry.version !== version || entry.integrity !== integrity || entry.resolved !== registryTarball(name, version)) {
      throw lockRefusal(`${location} is not the published ${name}@${version}`);
    }
  }
}

/**
 * Checks the raw lock `lockBytes` of the final registry install that `recipe` (a registry-form finalInstallRecipe answer)
 * ran: each of the five `archives` ({name, version, integrity}, policy order) installed once at `node_modules/<name>` with
 * its version, integrity and canonical registry tarball, and every other entry resolved from the registry, apart from the
 * optional entries of a recipe that omits them. Returns the lock's dependencyGraphIdentity. Throws ReleaseError
 * `final_install_lock_invalid`, with the parse or validation cause kept.
 */
export function assertFinalInstallLock({ lockBytes, recipe, archives }) {
  if (!(lockBytes instanceof Uint8Array)) throw lockRefusal("the lock bytes are missing");
  if (!Array.isArray(archives) || archives.length !== POLICY_NAMES.length || archives.some((archive, index) => archive?.name !== POLICY_NAMES[index])) {
    throw lockRefusal(`it needs the ${POLICY_NAMES.length} archives in policy order`);
  }
  if (!Array.isArray(recipe?.args) || archives.some(({ name, version }) => !recipe.args.includes(`${name}@${version}`))) {
    throw lockRefusal("the recipe is not the registry install of the five archives");
  }
  let lock, identity;
  try {
    lock = admitRawJson(lockBytes, { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES });
    identity = dependencyGraphIdentity(lock, archives);
  } catch (cause) { throw lockRefusal(`it cannot be read as a complete lock: ${cause.message}`, cause); }
  const entries = Object.entries(lock.packages).filter(([location]) => location !== "");
  checkResolutions(entries, recipe.omitOptional === true);
  checkSdkEntries(entries, archives);
  return identity;
}
