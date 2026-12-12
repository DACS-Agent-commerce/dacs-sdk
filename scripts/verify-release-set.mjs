import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_PACKAGE_LABELS, SBOM_OMITS_OPTIONAL, createBoundedSourceReader, loadPolicy, readBoundedFile, validateArtifactSet, validateFiles,
} from "./release-checks.mjs";
import { externalPeers, runConsumerCommand } from "./release-consumer-commands.mjs";
import { validateReleaseIdentity } from "./release-identity.mjs";
import { validatePackedContent } from "./release-policy-rules.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// One validated policy, read from this checkout, serves the whole run.
const policy = await loadPolicy(repoRoot);
// Compiled-package file checks per policy package. Client and kit have
// no compiled output; their packed files are checked against the policy's allow-list.
const packageDetails = Object.freeze({
  "@kynesyslabs/dacs": { requiredFiles: ["dist/index.js", "dist/index.d.ts", "LICENSE"] },
  "@kynesyslabs/dacs-node": {
    requiredFiles: [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/sqlite.js",
      "dist/demosLoader.js",
      "dist/demosLoaderHook.js",
      "LICENSE",
    ],
  },
  "create-dacs-agent": {
    requiredFiles: ["dist/index.js", "dist/index.d.ts", "dist/bin.js", "LICENSE"],
  },
});
const packageDefinitions = Object.freeze(policy.packages.map((definition) => Object.freeze({
  ...packageDetails[definition.name], label: RELEASE_PACKAGE_LABELS[definition.name], name: definition.name, policy: definition,
  directory: resolve(repoRoot, definition.directory),
})));
const INTERNAL_DEPENDENCY_SECTIONS = ["dependencies", "peerDependencies", "optionalDependencies"];
// The SBOM consumers that name the external peers of the release packages they include. The client and seller archives
// reach the SDK's optional peer graph through the demos stack, whose tree can satisfy a peer range with an incompatible
// version; naming the peers pins the versions their manifests declare.
const SBOM_NAMES_EXTERNAL_PEERS = new Set(["client", "seller"]);
// The largest `npm sbom` answer decoded, in bytes (core's raw JSON admission ceiling).
const SBOM_RAW_MAX_BYTES = 10_000_000;
// The largest SBOM written, in bytes: release admission reads each SBOM whole up to this size.
const SBOM_MAX_WRITTEN_BYTES = 8 * 1024 * 1024;
// The CycloneDX version the pinned npm client writes.
const SBOM_SPEC_VERSIONS = new Set(["1.5"]);
// npm's install-location property, which differs between repeats of one package.
const SBOM_LOCATION_PROPERTY = "cdx:npm:package:path";
// A file URL or an absolute POSIX, Windows or UNC path.
const LOCAL_LOCATION = /file:|^\/|^[A-Za-z]:[\\/]|^\\\\/iu;
const SHA512_INTEGRITY = /^sha512-([A-Za-z0-9+/]{86}==)$/u;
const HEX = /^[0-9a-f]+$/u;
const HEX_SHA512 = /^[0-9a-f]{128}$/u;

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const [outputFlag, outputPath, ...extraArgs] = args.filter((arg) => arg !== "--strict");
if (outputFlag !== "--output-dir" || !outputPath || extraArgs.length > 0) {
  throw new Error("usage: node scripts/verify-release-set.mjs --output-dir <new-directory> [--strict]");
}
const outputDirectory = resolve(repoRoot, outputPath);

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, NO_COLOR: "1", ...options.env },
    maxBuffer: 32 * 1024 * 1024,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${commandArgs.join(" ")} failed (${String(result.status)})\n` +
        result.stdout + result.stderr,
    );
  }
  return result.stdout.trim();
}

function runBytes(command, commandArgs) {
  const result = spawnSync(command, commandArgs, {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed`);
  }
  return result.stdout;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// An Error whose message opens with the refusal `code`, which it also carries.
function refusal(code, message, cause) {
  return Object.assign(new Error(`${code}: ${message}`, cause === undefined ? undefined : { cause }), { code });
}

// `error` and each cause beneath it on one line, a cause's code first when its message does not already open with it.
function describeFailure(error) {
  const parts = [];
  for (let at = error; at instanceof Error; at = at.cause) {
    const code = typeof at.code === "string" && !at.message.startsWith(`${at.code}:`) ? `${at.code}: ` : "";
    parts.push(`${code}${at.message}`.replace(/\s*\n\s*/gu, " ").trim());
  }
  return parts.join("; caused by ");
}

// The SHA-512 of `bytes` in hex, after checking that npm pack's integrity for them is exactly that one sha512 digest.
function archiveSha512(definition, integrity, bytes) {
  const match = SHA512_INTEGRITY.exec(typeof integrity === "string" ? integrity : "");
  if (match === null) throw refusal("archive_integrity_malformed", `${definition.label} npm pack integrity is not one sha512 digest`);
  const digest = createHash("sha512").update(bytes).digest();
  if (!Buffer.from(match[1], "base64").equals(digest)) {
    throw refusal("archive_integrity_mismatch", `${definition.label} npm pack integrity is not the SHA-512 of the archive bytes`);
  }
  return digest.toString("hex");
}

async function assertNewOutputDirectory() {
  try {
    await stat(outputDirectory);
    throw new Error(`output directory already exists: ${outputDirectory}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const parent = await stat(dirname(outputDirectory));
  if (!parent.isDirectory()) throw new Error("release-set output parent is not a directory");
}

async function packOnce(definition, destination) {
  const raw = run("npm", [
    "pack", "--ignore-scripts", "--silent", "--json", "--pack-destination", destination,
  ], { cwd: definition.directory });
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length !== 1 ||
      typeof parsed[0]?.filename !== "string" || !Array.isArray(parsed[0]?.files)) {
    throw new Error(`${definition.label} npm pack metadata is invalid`);
  }
  const path = join(destination, parsed[0].filename);
  const bytes = await readFile(path);
  const sha512 = archiveSha512(definition, parsed[0].integrity, bytes);
  return Object.freeze({ metadata: parsed[0], path, bytes, sha256: sha256(bytes), sha512 });
}

async function inspectPackedManifest(definition, artifact, scratch) {
  const extracted = join(scratch, `extract-${definition.label}`);
  await mkdir(extracted);
  run("tar", ["-xzf", artifact.path, "-C", extracted]);
  const packageRoot = join(extracted, "package");
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  validateReleaseIdentity(manifest, definition.name);
  validateFiles(definition.policy, manifest, artifact.metadata.files.map((file) => file.path));
  for (const file of definition.requiredFiles ?? []) {
    try {
      const observed = await stat(join(packageRoot, file));
      if (!observed.isFile()) throw new Error("not a file");
    } catch {
      throw new Error(`${definition.label} packed artifact is missing ${file}`);
    }
  }
  if (strict) {
    const files = artifact.metadata.files.map((file) => file.path);
    try {
      await validatePackedContent(definition.policy, files, (path) => readBoundedFile(packageRoot, path),
        createBoundedSourceReader(repoRoot, definition.policy));
    } catch (error) {
      throw new Error(`${definition.label} packed content refused: ${error.message}`, { cause: error });
    }
  }
  return Object.freeze({ manifest, packageRoot });
}

// Why a package cannot be released yet, or undefined when it can be packed.
async function notReadyReason(definition) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(definition.directory, "package.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return "missing package manifest";
    throw error;
  }
  return manifest.private !== undefined && manifest.private !== false
    ? "private package is not releasable" : undefined;
}

function assertInternalDependenciesPrecede(artifacts) {
  const order = packageDefinitions.map((definition) => definition.name);
  for (const { manifest } of Object.values(artifacts)) {
    for (const section of INTERNAL_DEPENDENCY_SECTIONS) {
      for (const dependency of Object.keys(manifest[section] ?? {})) {
        if (order.indexOf(dependency) > order.indexOf(manifest.name)) {
          throw new Error(`${manifest.name} depends on ${dependency}, which comes later in policy order`);
        }
      }
    }
  }
}

// The bytes of the SBOM consumer's package.json: the package's own archive and the internal archives it declares, and
// for the host its native driver pin. Throws when a declared internal package is not in the release set.
function sbomConsumerManifest(definition, artifacts) {
  const own = artifacts[definition.label];
  const declared = new Set(INTERNAL_DEPENDENCY_SECTIONS.flatMap((section) =>
    Object.keys(own.manifest[section] ?? {})));
  const internal = packageDefinitions
    .filter((item) => item.name !== definition.name && declared.has(item.name))
    .map((item) => {
      if (artifacts[item.label] === undefined) {
        throw new Error(`${definition.name} declares ${item.name}, which is not in the release set`);
      }
      return artifacts[item.label];
    });
  const dependencies = Object.fromEntries([...internal, own].map((item) => [
    item.manifest.name,
    `file:${item.artifact.path}`,
  ]));
  if (SBOM_NAMES_EXTERNAL_PEERS.has(definition.label)) {
    for (const peer of externalPeers(internal, policy.packages.map((item) => item.name))) {
      const at = peer.lastIndexOf("@");
      dependencies[peer.slice(0, at)] = peer.slice(at + 1);
    }
  }
  const nativeVersion = definition.label === "host"
    ? own.manifest.optionalDependencies?.["better-sqlite3"] : undefined;
  if (nativeVersion !== undefined) dependencies["better-sqlite3"] = nativeVersion;
  return Buffer.from(`${JSON.stringify({
    name: `dacs-${definition.label}-sbom-root`,
    version: artifacts.core.manifest.version,
    private: true,
    dependencies,
  }, null, 2)}\n`);
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.length > 0;
const optionalList = (value, check) => value === undefined || (Array.isArray(value) && value.every(check));
const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const validHash = (hash) => isObject(hash) && isText(hash.alg) && typeof hash.content === "string" &&
  (hash.alg === "SHA-512" ? HEX_SHA512 : HEX).test(hash.content);
const validComponent = (component) => isObject(component) && [component["bom-ref"], component.name, component.version].every(isText) &&
  (component.purl === undefined || typeof component.purl === "string") && optionalList(component.hashes, validHash) &&
  optionalList(component.externalReferences, (reference) => isObject(reference) && typeof reference.url === "string") &&
  optionalList(component.properties, (property) => isObject(property) && typeof property.name === "string" && typeof property.value === "string");
const validRow = (row) => isObject(row) && isText(row.ref) && optionalList(row.dependsOn, isText);
const sha512Hashes = (component) => (component.hashes ?? []).filter(({ alg }) => alg === "SHA-512");

// Canonical JSON of `value`; a value with no canonical form refuses sbom_malformed with the canonical error as cause.
function canonicalSbomJson(label, value) {
  try { return canonicalize(value); } catch (cause) { throw refusal("sbom_malformed", `${label} SBOM has no canonical form`, cause); }
}

// The `npm sbom` answer as a CycloneDX document of the supported version with well-formed components and rows.
function admitSbom(label, raw) {
  let sbom;
  try { sbom = admitRawJson(Buffer.from(raw, "utf8"), { maxBytes: SBOM_RAW_MAX_BYTES }); } catch (cause) {
    throw refusal("sbom_malformed", `${label} npm sbom answer is not admissible JSON`, cause);
  }
  const problem = !isObject(sbom) || sbom.bomFormat !== "CycloneDX" ? "is not CycloneDX"
    : !SBOM_SPEC_VERSIONS.has(sbom.specVersion) ? "has an unsupported specVersion"
    : !isObject(sbom.metadata) || !isObject(sbom.metadata.component) || !isText(sbom.metadata.component["bom-ref"]) ? "has no root component"
    : !Array.isArray(sbom.components) || !sbom.components.every(validComponent) ? "has a malformed component"
    : !Array.isArray(sbom.dependencies) || !sbom.dependencies.every(validRow) ? "has a malformed dependency row" : undefined;
  if (problem !== undefined) throw refusal("sbom_malformed", `${label} SBOM ${problem}`);
  return sbom;
}

// Components and dependency rows by bom-ref. Repeats of one component (one package installed at several locations)
// are kept once, without their install location, when their name, version, purl, hashes and licenses agree; only
// those components' repeated rows unite their dependsOn lists. A row repeated for any other component refuses.
function mergeRepeats(label, sbom) {
  const identity = (component) => canonicalSbomJson(label,
    [component.name, component.version, component.purl ?? null, component.hashes ?? null, component.licenses ?? null]);
  const components = new Map(), repeated = new Set();
  for (const component of sbom.components) {
    const ref = component["bom-ref"], kept = components.get(ref);
    if (kept === undefined) { components.set(ref, component); continue; }
    if (identity(kept) !== identity(component)) throw refusal("sbom_malformed", `${label} SBOM repeats ${ref} with different content`);
    repeated.add(ref);
    components.set(ref, { ...kept, properties: (kept.properties ?? []).filter(({ name }) => name !== SBOM_LOCATION_PROPERTY) });
  }
  const rows = new Map();
  for (const { ref, dependsOn = [] } of sbom.dependencies) {
    if (rows.has(ref) && !repeated.has(ref)) {
      throw refusal("sbom_malformed", `${label} SBOM repeats the dependency row ${ref} for a component it lists once`);
    }
    rows.set(ref, new Set([...(rows.get(ref) ?? []), ...dependsOn]));
  }
  return { components, rows };
}

// The one component with the archive's name, version and SHA-512.
function findSubject(label, components, archive) {
  const candidates = [...components.values()].filter(({ name, version }) => name === archive.name && version === archive.version);
  if (candidates.some((candidate) => sha512Hashes(candidate).length === 0)) {
    throw refusal("sbom_malformed", `${label} SBOM lists ${archive.name}@${archive.version} without a SHA-512`);
  }
  const matching = candidates.filter((candidate) => sha512Hashes(candidate).some(({ content }) => content === archive.sha512));
  if (matching.length === 0) throw refusal("sbom_subject_missing", `${label} SBOM lists no component with the archive's name, version and SHA-512`);
  if (matching.length > 1) throw refusal("sbom_subject_ambiguous", `${label} SBOM lists ${matching.length} components with the archive's SHA-512`);
  return matching[0];
}

// The SBOM rooted at `subject`: npm's consumer root is removed, and only the components and rows the subject reaches
// through dependsOn are kept. A reached reference to an unlisted component refuses.
function reroot(label, sbom, { components, rows }, subject) {
  const consumerRoot = sbom.metadata.component["bom-ref"], start = subject["bom-ref"];
  const reached = new Set([start]), pending = [start];
  while (pending.length > 0) {
    for (const target of rows.get(pending.pop()) ?? []) {
      if (target === consumerRoot || reached.has(target)) continue;
      if (!components.has(target)) throw refusal("sbom_malformed", `${label} SBOM depends on ${target}, which it does not list`);
      reached.add(target);
      pending.push(target);
    }
  }
  return {
    ...sbom, metadata: { ...sbom.metadata, component: subject },
    components: [...reached].filter((ref) => ref !== start).map((ref) => components.get(ref)),
    dependencies: [...reached].filter((ref) => rows.has(ref))
      .map((ref) => ({ ref, dependsOn: [...rows.get(ref)].filter((target) => target !== consumerRoot) })),
  };
}

// `component` with each release-set archive's file URL in a distribution reference replaced by the archive's file name;
// any other file URL or absolute path in its bom-ref, purl, external references or properties refuses.
function withoutLocalLocations(label, component, archiveFiles) {
  const externalReferences = component.externalReferences?.map((reference) => ({
    ...reference,
    url: reference.type === "distribution" ? (archiveFiles.get(reference.url) ?? reference.url) : reference.url,
  }));
  const locations = [component["bom-ref"], component.purl, ...(externalReferences ?? []).map(({ url }) => url),
    ...(component.properties ?? []).map(({ value }) => value)];
  if (locations.some((location) => location !== undefined && LOCAL_LOCATION.test(location))) {
    throw refusal("sbom_malformed", `${label} SBOM names a local location for ${component["bom-ref"]}`);
  }
  return externalReferences === undefined ? component : { ...component, externalReferences };
}

/**
 * The written bytes of `definition`'s SBOM from npm's answer `raw`: rooted at and bound to the package's archive, with
 * npm's serial number, timestamp and local archive paths removed, components and rows sorted by bom-ref, as canonical
 * JSON and a newline. Throws sbom_malformed, sbom_subject_missing, sbom_subject_ambiguous or sbom_oversized.
 */
function normalizedSbom(definition, artifacts, raw) {
  const { label } = definition, own = artifacts[label];
  const archive = { name: own.manifest.name, version: own.manifest.version, sha512: own.artifact.sha512 };
  const admitted = admitSbom(label, raw);
  const merged = mergeRepeats(label, admitted);
  const rooted = reroot(label, admitted, merged, findSubject(label, merged.components, archive));
  const archiveFiles = new Map(Object.values(artifacts).map(({ artifact }) => [`file:${artifact.path}`, basename(artifact.path)]));
  const subject = withoutLocalLocations(label, rooted.metadata.component, archiveFiles);
  const [subjectHash, ...otherHashes] = sha512Hashes(subject);
  if (subject.name !== archive.name || subject.version !== archive.version || otherHashes.length > 0 || subjectHash?.content !== archive.sha512) {
    throw refusal("sbom_malformed", `${label} SBOM subject does not carry exactly the archive's SHA-512`);
  }
  const document = {
    ...rooted, metadata: { ...rooted.metadata, component: subject },
    components: rooted.components.map((component) => withoutLocalLocations(label, component, archiveFiles))
      .sort((left, right) => byCodeUnit(left["bom-ref"], right["bom-ref"])),
    dependencies: rooted.dependencies.map(({ ref, dependsOn }) => ({ ref, dependsOn: dependsOn.sort(byCodeUnit) }))
      .sort((left, right) => byCodeUnit(left.ref, right.ref)),
  };
  delete document.serialNumber;
  delete document.metadata.timestamp;
  const bytes = Buffer.from(`${canonicalSbomJson(label, document)}\n`, "utf8");
  if (bytes.length > SBOM_MAX_WRITTEN_BYTES) {
    throw refusal("sbom_oversized", `${label} normalized SBOM is ${bytes.length} bytes, over ${SBOM_MAX_WRITTEN_BYTES}`);
  }
  return bytes;
}

// One generation of `definition`'s SBOM in a new consumer under `parent`, through the bounded consumer commands:
// `{ bytes, graph, manifestBytes, lockBytes }`, `graph` being the consumer lock's graph identity over the set's archives.
async function generateSbom(definition, artifacts, manifestBytes, parent) {
  const consumer = join(parent, `sbom-${definition.label}`);
  await mkdir(consumer, { recursive: true });
  await writeFile(join(consumer, "package.json"), manifestBytes);
  const omitOptional = SBOM_OMITS_OPTIONAL.has(definition.label) ? ["--omit=optional"] : [];
  await runConsumerCommand("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", ...omitOptional], consumer);
  const raw = await runConsumerCommand("npm", ["sbom", "--package-lock-only", "--sbom-format", "cyclonedx", "--omit=dev", ...omitOptional], consumer);
  const bytes = normalizedSbom(definition, artifacts, raw);
  const lockBytes = await readQualificationLock(join(consumer, "package-lock.json"));
  let lock;
  try { lock = admitRawJson(lockBytes, { maxBytes: CONSUME_RECEIPT_LOCK_MAX_BYTES }); } catch (cause) {
    throw refusal("graph_lock_malformed", `${definition.label} SBOM consumer lock is not admissible JSON`, cause);
  }
  const archives = Object.values(artifacts).map(({ manifest, artifact }) => ({ name: manifest.name, version: manifest.version, integrity: artifact.metadata.integrity }));
  return { bytes, graph: dependencyGraphIdentity(lock, archives), manifestBytes, lockBytes };
}

// `definition`'s SBOM generated twice in independent consumers; both generations must give the same bytes and graph.
async function createSbom(definition, artifacts, manifestBytes, scratch) {
  const first = await generateSbom(definition, artifacts, manifestBytes, join(scratch, "generation-1"));
  const second = await generateSbom(definition, artifacts, manifestBytes, join(scratch, "generation-2"));
  if (!first.bytes.equals(second.bytes) || first.graph !== second.graph) {
    throw refusal("sbom_not_reproducible", `${definition.label} SBOM or consumer graph differs between two generations`);
  }
  return first;
}

await assertNewOutputDirectory();
run("npm", ["run", "build"]);
run("npm", ["run", "host:build"]);
run("npm", ["run", "generator:build"]);
// Both load the built core package, so they are imported only after the build.
const { admitRawJson, canonicalize } = await import("@kynesyslabs/dacs/canonical");
const { CONSUME_RECEIPT_LOCK_MAX_BYTES, dependencyGraphIdentity, readQualificationLock } = await import("./qualification-manifest.mjs");

const notReady = [];
const releasable = [];
for (const definition of packageDefinitions) {
  const reason = await notReadyReason(definition);
  if (reason === undefined) releasable.push(definition);
  else notReady.push(`${definition.name}: ${reason}`);
}
if (strict && notReady.length > 0) {
  throw new Error(`strict release requires every package to be releasable: ${notReady.join("; ")}`);
}
for (const reason of notReady) process.stderr.write(`not ready: ${reason}\n`);

const scratch = await mkdtemp(join(tmpdir(), "dacs-release-set-"));
try {
  const firstDirectory = join(scratch, "pack-1");
  const secondDirectory = join(scratch, "pack-2");
  await mkdir(firstDirectory);
  await mkdir(secondDirectory);
  const artifacts = {};
  for (const definition of releasable) {
    const first = await packOnce(definition, firstDirectory);
    const second = await packOnce(definition, secondDirectory);
    if (first.sha256 !== second.sha256 || !first.bytes.equals(second.bytes)) {
      throw new Error(`${definition.label} package is not reproducible`);
    }
    const inspected = await inspectPackedManifest(definition, first, scratch);
    artifacts[definition.label] = Object.freeze({
      definition,
      artifact: first,
      manifest: inspected.manifest,
    });
  }
  if (artifacts.core === undefined) throw new Error("the release set requires the core package");
  const versions = new Set(Object.values(artifacts).map((item) => item.manifest.version));
  const metadata = new Set(Object.values(artifacts)
    .filter((item) => item.manifest.dacs !== undefined)
    .map((item) => JSON.stringify(item.manifest.dacs)));
  const hostPeerDiverges = artifacts.host !== undefined &&
    artifacts.host.manifest.peerDependencies?.["@kynesyslabs/dacs"] !== artifacts.core.manifest.version;
  if (versions.size !== 1 || metadata.size !== 1 || hostPeerDiverges) {
    throw new Error("release package versions, compatibility metadata or host peer diverge");
  }
  if (strict) {
    validateArtifactSet(Object.values(artifacts).map(({ manifest }) => ({ manifest, releasable: true })), true, policy);
    assertInternalDependenciesPrecede(artifacts);
  }
  // A strict set refuses at the first package without a bound SBOM; preparation warns and leaves that package's out.
  const sboms = {};
  for (const definition of releasable) {
    const manifestBytes = sbomConsumerManifest(definition, artifacts);
    try {
      sboms[definition.label] = await createSbom(definition, artifacts, manifestBytes, scratch);
    } catch (error) {
      if (strict) throw new Error(`${definition.name} SBOM refused: ${describeFailure(error)}`, { cause: error });
      process.stderr.write(`warning: ${definition.name}: ${describeFailure(error)}\n`);
    }
  }

  await mkdir(outputDirectory);
  for (const definition of releasable) {
    const item = artifacts[definition.label], sbom = sboms[definition.label];
    await cp(item.artifact.path, join(outputDirectory, basename(item.artifact.path)));
    if (sbom === undefined) continue;
    await writeFile(join(outputDirectory, `${definition.label}.cdx.json`), sbom.bytes);
    // The consumer's manifest and lock are evidence of the graph the SBOM records; no package lists them.
    const consumer = join(outputDirectory, "sbom-consumers", definition.label);
    await mkdir(consumer, { recursive: true });
    await writeFile(join(consumer, "package.json"), sbom.manifestBytes);
    await writeFile(join(consumer, "package-lock.json"), sbom.lockBytes);
  }
  const sourceCommit = run("git", ["rev-parse", "HEAD"]);
  const sourceTree = run("git", ["rev-parse", "HEAD^{tree}"]);
  const trackedDiff = runBytes("git", ["diff", "--binary", "HEAD", "--"]);
  const sourceStatus = runBytes(
    "git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
  );
  const lockfileBytes = await readFile(join(repoRoot, "package-lock.json"));
  const provenance = Object.freeze({
    schema: "dacs-release-set/v1",
    admission: strict ? "strict-five" : "preparation",
    order: releasable.map((definition) => definition.name),
    version: artifacts.core.manifest.version,
    compatibility: artifacts.core.manifest.dacs,
    source: Object.freeze({
      repository: artifacts.core.manifest.repository.url,
      commit: sourceCommit,
      tree: sourceTree,
      clean: trackedDiff.length === 0 && sourceStatus.length === 0,
      trackedDiffSha256: trackedDiff.length === 0 ? null : sha256(trackedDiff),
      worktreeStatusSha256: sourceStatus.length === 0 ? null : sha256(sourceStatus),
      lockfileSha256: sha256(lockfileBytes),
    }),
    toolchain: Object.freeze({ node: process.version, npm: run("npm", ["--version"]) }),
    packages: Object.freeze(Object.fromEntries(releasable.map((definition) => {
      const item = artifacts[definition.label], sbom = sboms[definition.label];
      return [definition.name, Object.freeze({
        filename: basename(item.artifact.path),
        bytes: item.artifact.bytes.length,
        sha256: item.artifact.sha256,
        shasum: item.artifact.metadata.shasum,
        integrity: item.artifact.metadata.integrity,
        reproduciblePackCount: 2,
        ...(sbom === undefined ? {} : {
          sbom: `${definition.label}.cdx.json`,
          sbomSha256: sha256(sbom.bytes),
          sbomSubjectSha512: item.artifact.sha512,
          sbomGraph: sbom.graph,
        }),
      })];
    }))),
  });
  await writeFile(join(outputDirectory, "release-provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`);
  await writeFile(join(outputDirectory, "SHA256SUMS"),
    releasable.map((definition) => {
      const item = artifacts[definition.label];
      return `${item.artifact.sha256}  ${basename(item.artifact.path)}`;
    }).sort().join("\n") + "\n");
  process.stdout.write(`${JSON.stringify(provenance, null, 2)}\n`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
