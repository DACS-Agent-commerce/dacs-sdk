// A release set as the publish job's `release:set:verify --strict` writes it, with real npm-pack-shaped archives and
// normalized SBOMs rooted at them, and a reviewed
// qualification manifest for it. Every manifest returned has passed the real validator. Digests are computed here, never
// written as literals.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, sha256Hex } from "../../../src/canonical/index.js";
import { packTarball, sri } from "../npm-archive-fixtures.js";

type JsonObject = Record<string, unknown>;
type PolicyPackage = { name: string; requiredExports: string[]; allow: string[] };
type ArchiveTriple = { name: string; version: string; integrity: string };
export type NodeFields = { version: string; buildIdentity: string; chainIdentity: string; recordSha256: string };
export type ReleaseSource = { commit: string; tree: string; lockfileSha256: string };
export type Toolchain = { node: string; npm: string };
type QualificationModule = {
  QUALIFICATION_GRAPH_NAMES: readonly string[];
  REQUIRED_QUALIFICATION_RESULTS: readonly string[];
  validateQualificationManifest(bytes: Uint8Array): JsonObject;
  dependencyGraphIdentity(lock: JsonObject, archives: ArchiveTriple[]): string;
};
type ReleaseChecksModule = { packages: PolicyPackage[]; plannedVersion: string; RELEASE_PACKAGE_LABELS: Record<string, string> };

// Loaded by path: the scripts are plain JavaScript, which the strict TypeScript project does not import statically.
const qualificationPath = "../../../scripts/qualification-manifest.mjs";
const releaseChecksPath = "../../../scripts/release-checks.mjs";
const qualification: QualificationModule = await import(qualificationPath);
const { packages, plannedVersion, RELEASE_PACKAGE_LABELS }: ReleaseChecksModule = await import(releaseChecksPath);

const REPOSITORY_URL = "git+https://github.com/DACS-Agent-commerce/dacs-sdk.git";
const ENGINES = "^20.19.0 || >=22.12.0";
const PLUGINS = ["http-mcp", "stdio"];
const TEST_RUN_KINDS = ["r1", "r2", ...PLUGINS.map((plugin) => `plugin-regression:${plugin}`)];
const CONSUME_PHASES = ["without-native", "with-native"];
const seededHex = (seed: string, length = 64) => sha256Hex(seed).slice(0, length);

/** A packed `package.json`. */
export type PackageManifest = { name: string; version: string; exports: Record<string, string>; [field: string]: unknown };
type SbomComponent = { "bom-ref": string; type: string; name: string; version: string; description?: string; hashes?: { alg: string; content: string }[] };
/** A package's normalized CycloneDX SBOM, rooted at its archive, as far as admission reads it. */
export type Sbom = {
  bomFormat: string; specVersion: string; metadata: { component: SbomComponent }; components: SbomComponent[];
  dependencies: { ref: string; dependsOn: string[] }[];
};
type ProvenancePackage = {
  filename: string; bytes: number; sha256: string; shasum: string; integrity: string; reproduciblePackCount: number; sbom: string; sbomSha256: string;
  sbomSubjectSha512: string; sbomGraph?: string;
};
/** `release-provenance.json` as the strict release set run writes it. */
export type Provenance = {
  schema: string; admission: string; order: string[]; version: string; toolchain: Toolchain; packages: Record<string, ProvenancePackage>;
  source: ReleaseSource & { repository: string; clean: boolean; trackedDiffSha256: string | null; worktreeStatusSha256: string | null };
};
/** One archive of the release set: its file name, bytes and the digests the provenance records. */
export type ReleaseArchive = ArchiveTriple & { filename: string; bytes: Buffer; sha256: string; sbomSha256: string };
/** A written release set: its directory, the five archives in policy order and the provenance as written. */
export type ReleaseSet = { directory: string; archives: ReleaseArchive[]; provenance: Provenance };

/**
 * `editPackage(name, manifest, files)` changes a package before it is packed, `editSbom(name, sbom)` an SBOM before it is
 * written (digests follow both), and `editProvenance(provenance)` the provenance last, so its digests can go stale.
 * `archives` (package name to bytes) replaces the generated archives with real packed ones.
 */
export type ReleaseSetOptions = {
  source: ReleaseSource;
  toolchain: Toolchain;
  archives?: Record<string, Buffer>;
  editPackage?: (name: string, manifest: PackageManifest, files: Record<string, string>) => void;
  editSbom?: (name: string, sbom: Sbom) => void;
  editProvenance?: (provenance: Provenance) => void;
};

// The package's export target for `key`, inside the policy entry's allow list.
function exportTarget(definition: PolicyPackage, key: string) {
  const stem = key === "." ? "index" : key.slice(2);
  return definition.allow.includes("dist/**/*.js") ? `dist/${stem}.js` : `src/${stem}.mjs`;
}

function packageArchive(definition: PolicyPackage, editPackage: ReleaseSetOptions["editPackage"]) {
  const targets = Object.fromEntries(definition.requiredExports.map((key) => [key, `./${exportTarget(definition, key)}`]));
  const manifest: PackageManifest = { name: definition.name, version: plannedVersion, license: "MIT", type: "module",
    repository: { type: "git", url: REPOSITORY_URL }, publishConfig: { access: "public", provenance: true }, engines: { node: ENGINES }, exports: targets };
  if (definition.name === "@kynesyslabs/dacs-node") manifest.peerDependencies = { "@kynesyslabs/dacs": plannedVersion };
  const files = Object.fromEntries(Object.values(targets).map((target) => [target.slice(2), "export {};\n"]));
  editPackage?.(definition.name, manifest, files);
  return packTarball({ "package.json": JSON.stringify(manifest), ...files });
}

const sha512Hex = (bytes: Buffer) => createHash("sha512").update(bytes).digest("hex");

// The SBOM the release set writes for an archive with no dependencies: the archive is the subject.
function sbomOf(name: string, version: string, archive: Buffer): Sbom {
  const ref = `${name}@${version}`;
  return {
    bomFormat: "CycloneDX", specVersion: "1.5",
    metadata: { component: { "bom-ref": ref, type: "library", name, version, hashes: [{ alg: "SHA-512", content: sha512Hex(archive) }] } },
    components: [], dependencies: [{ ref, dependsOn: [] }],
  };
}

/** Writes five archives, five SBOMs and `release-provenance.json` into `directory` (created) and returns what it wrote. */
export function buildReleaseSet(directory: string, options: ReleaseSetOptions): ReleaseSet {
  mkdirSync(directory, { recursive: true });
  const archives = packages.map((definition): ReleaseArchive => {
    if (options.archives !== undefined && options.archives[definition.name] === undefined) throw new Error(`no archive given for ${definition.name}`);
    const bytes = options.archives?.[definition.name] ?? packageArchive(definition, options.editPackage);
    const label = RELEASE_PACKAGE_LABELS[definition.name] ?? "";
    const filename = `${definition.name.replace("@", "").replace("/", "-")}-${plannedVersion}.tgz`;
    const sbom = sbomOf(definition.name, plannedVersion, bytes);
    options.editSbom?.(definition.name, sbom);
    const sbomBytes = Buffer.from(`${canonicalize(sbom)}\n`);
    writeFileSync(join(directory, filename), bytes);
    writeFileSync(join(directory, `${label}.cdx.json`), sbomBytes);
    return { name: definition.name, version: plannedVersion, integrity: sri(bytes), filename, bytes, sha256: sha256Hex(bytes), sbomSha256: sha256Hex(sbomBytes) };
  });
  const provenance: Provenance = {
    schema: "dacs-release-set/v1", admission: "strict-five", order: archives.map(({ name }) => name), version: plannedVersion,
    source: { repository: REPOSITORY_URL, ...options.source, clean: true, trackedDiffSha256: null, worktreeStatusSha256: null },
    toolchain: { ...options.toolchain },
    packages: Object.fromEntries(archives.map((archive) => [archive.name, {
      filename: archive.filename, bytes: archive.bytes.length, sha256: archive.sha256,
      shasum: createHash("sha1").update(archive.bytes).digest("hex"), integrity: archive.integrity, reproduciblePackCount: 2,
      sbom: `${RELEASE_PACKAGE_LABELS[archive.name]}.cdx.json`, sbomSha256: archive.sbomSha256, sbomSubjectSha512: sha512Hex(archive.bytes),
    }])),
  };
  options.editProvenance?.(provenance);
  writeFileSync(join(directory, "release-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  return { directory, archives, provenance };
}

// A strict-consume receipt lock: the five archives installed, and better-sqlite3 too for the native phase.
function receiptLock(archives: ReleaseArchive[], phase: string): JsonObject {
  const installed: JsonObject = { "": { name: "dacs-release-consumer", version: "1.0.0" } };
  for (const { name, version, integrity, filename } of archives) installed[`node_modules/${name}`] = { version, resolved: `file:../${filename}`, integrity };
  if (phase === "with-native") {
    installed["node_modules/better-sqlite3"] = { version: "12.4.1", resolved: "https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-12.4.1.tgz",
      integrity: sri(Buffer.from("TEST better-sqlite3 archive")) };
  }
  return { name: "dacs-release-consumer", version: "1.0.0", lockfileVersion: 3, requires: true, packages: installed };
}

/** One result record of a manifest. */
export type ResultRecord = {
  id: string; kind: string; status: string; authority: string; cause: string | null;
  bindings: { graphs: Record<string, string>; [member: string]: unknown }; [member: string]: unknown;
};
/** A manifest before its results are hashed; `node` is the serving node it names. */
export type ManifestDraft = { node: NodeFields; [member: string]: unknown };

// A passed production result of `kind`, bound to `bindings` and to the graphs its kind uses.
function resultRecord(kind: string, bindings: JsonObject, dependencyGraphs: Record<string, string>): ResultRecord {
  const id = `result-${kind}`, plugin = PLUGINS.find((name) => kind === `plugin-regression:${name}`);
  const graphs = ["consume:with-native", "consume:without-native", ...(plugin === undefined ? [] : [`plugin:${plugin}`])];
  const record: ResultRecord = { id, kind, status: "passed", authority: "production",
    bindings: { ...bindings, graphs: Object.fromEntries(graphs.map((graph) => [graph, dependencyGraphs[graph] ?? ""])) },
    evidence: [{ name: "log", sha256: seededHex(`TEST-log ${id}`) }], cause: null };
  if (TEST_RUN_KINDS.includes(kind)) {
    record.testRun = { suiteSha256: seededHex(`TEST-suite ${id}`), reportSha256: seededHex(`TEST-report ${id}`), requiredChecks: 3, passedRequired: 3 };
  }
  if (kind === "two-process-run") Object.assign(record, { scope: "full", skipped: 0, seller: "TEST-seller", sellerOrigin: "https://seller.test", jobId: "TEST-job", driverSha256: sha256Hex(readFileSync(new URL("../../../scripts/qualification-client-driver.mjs", import.meta.url))) });
  if (kind === "empty-directory-install") record.nodeVersions = ["v22.22.2", "v24.15.0"];
  return record;
}

/**
 * `node` is the serving node the manifest names. `mutate(manifest, records)` edits the manifest and its result records (in
 * place) after the bindings are derived; the result hashes and order follow the edit.
 */
export type ManifestOptions = {
  node: NodeFields; source: ReleaseSource; toolchain: Toolchain; mutate?: (manifest: ManifestDraft, records: ResultRecord[]) => void;
};
/** A validated manifest: its canonical text and SHA-256, and the receipt locks whose graph identities it records. */
export type QualificationManifest = { manifest: JsonObject; text: string; sha256: string; receiptLocks: Record<string, JsonObject> };

/** Builds the canonical manifest that qualifies `releaseSet`; throws the validator's refusal for a manifest it rejects. */
export function buildQualificationManifest(releaseSet: ReleaseSet, options: ManifestOptions): QualificationManifest {
  const archives = releaseSet.archives.map(({ name, version, integrity }) => ({ name, version, integrity }));
  const receiptLocks = Object.fromEntries(CONSUME_PHASES.map((phase) => [phase, receiptLock(releaseSet.archives, phase)]));
  const dependencyGraphs = Object.fromEntries(qualification.QUALIFICATION_GRAPH_NAMES.map((graph) => {
    const phase = CONSUME_PHASES.find((name) => graph === `consume:${name}`);
    const lock = phase === undefined ? undefined : receiptLocks[phase];
    return [graph, lock === undefined ? seededHex(`TEST-graph ${graph}`) : qualification.dependencyGraphIdentity(lock, archives)];
  }));
  const pluginRevisions = Object.fromEntries(PLUGINS.map((plugin) => [plugin, seededHex(`TEST-plugin ${plugin}`, 40)]));
  const manifest: ManifestDraft = {
    schema: "dacs-qualification-manifest/v1",
    source: { repository: REPOSITORY_URL, ...options.source }, toolchain: { ...options.toolchain },
    packages: releaseSet.archives.map(({ name, version, sha256, integrity, sbomSha256 }) => ({ name, version, sha256, integrity, sbomSha256 })),
    dependencyGraphs, pluginRevisions, node: { ...options.node },
  };
  const bindings = { sourceCommit: options.source.commit, archives, pluginRevisions, nodeRecordSha256: options.node.recordSha256 };
  const records = qualification.REQUIRED_QUALIFICATION_RESULTS.map((kind) => resultRecord(kind, structuredClone(bindings), dependencyGraphs));
  options.mutate?.(manifest, records);
  // The validator orders results by code unit, which is what `<` compares.
  records.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  manifest.results = records.map((record) => ({ record, contentSha256: sha256Hex(canonicalize(record)) }));
  const text = canonicalize(manifest), bytes = Buffer.from(text, "utf8");
  return { manifest: qualification.validateQualificationManifest(bytes), text, sha256: sha256Hex(bytes), receiptLocks };
}
