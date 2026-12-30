// One coherent set of release admission inputs: five opaque archive byte strings with their packed names, five normalized
// SBOMs rooted at their archive with its SHA-512, the strict release provenance, a canonical qualification
// manifest with one passed production result per required kind, the checkout source, the measured toolchain and the
// environment that carries the manifest. The archives are not tarballs; readPackedArchive cannot read them.
import { createHash } from "node:crypto";
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { PINNED_ACCEPTANCE_NPM_VERSION } from "../../../scripts/publish-exact-local-registry.mjs";
import {
  QUALIFICATION_GRAPH_NAMES, REQUIRED_QUALIFICATION_RESULTS, admittedArchivesOf, validateQualificationManifest,
} from "../../../scripts/qualification-manifest.mjs";
import { RELEASE_PACKAGE_LABELS, packages, plannedVersion } from "../../../scripts/release-checks.mjs";

const NAMES = packages.map(({ name }) => name);
const PLUGINS = ["http-mcp", "stdio"];
const TEST_RUN_KINDS = ["r1", "r2", ...PLUGINS.map((plugin) => `plugin-regression:${plugin}`)];
const hex = (seed, length = 64) => createHash("sha256").update(seed).digest("hex").slice(0, length);
const sha512 = (bytes, encoding) => createHash("sha512").update(bytes).digest(encoding);
const byRecordId = (left, right) => (left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0);

// The SBOM the release set writes for `name`: its archive is the subject, with one dependency.
function sbomOf(name, archiveBytes) {
  const subject = `${name}@${plannedVersion}`, dependency = "TEST-dependency@1.0.0";
  return {
    bomFormat: "CycloneDX", specVersion: "1.5",
    metadata: { component: { "bom-ref": subject, type: "library", name, version: plannedVersion, hashes: [{ alg: "SHA-512", content: sha512(archiveBytes, "hex") }] } },
    components: [
      { "bom-ref": dependency, type: "library", name: "TEST-dependency", version: "1.0.0", hashes: [{ alg: "SHA-512", content: sha512(`TEST-dependency of ${name}`, "hex") }] },
    ],
    dependencies: [{ ref: subject, dependsOn: [dependency] }],
  };
}

// A result record without its derived bindings; `graphs` lists the graph names it binds, filled in from the manifest.
function resultRecord(kind) {
  const id = `result-${kind}`, plugin = PLUGINS.find((name) => kind === `plugin-regression:${name}`);
  const graphs = ["consume:with-native", "consume:without-native", ...(plugin ? [`plugin:${plugin}`] : [])];
  const record = { id, kind, status: "passed", authority: "production", bindings: { graphs: Object.fromEntries(graphs.map((name) => [name, null])) },
    evidence: [{ name: "log", sha256: hex(`TEST-log ${id}`) }], cause: null };
  if (TEST_RUN_KINDS.includes(kind)) record.testRun = { suiteSha256: hex(`TEST-suite ${id}`), reportSha256: hex(`TEST-report ${id}`), requiredChecks: 3, passedRequired: 3 };
  if (kind === "two-process-run") Object.assign(record, { scope: "full", skipped: 0, seller: "TEST-seller", sellerOrigin: "https://seller.test", jobId: "TEST-job", driverSha256: hex("TEST-driver") });
  if (kind === "empty-directory-install") record.nodeVersions = ["v22.22.2", "v24.15.0"];
  return record;
}

function basePieces() {
  const commit = hex("TEST-commit", 40), tree = hex("TEST-tree", 40), lockfileSha256 = hex("TEST-lockfile");
  const toolchain = { node: "v22.22.2", npm: PINNED_ACCEPTANCE_NPM_VERSION };
  const archives = Object.fromEntries(NAMES.map((name) => [name, { bytes: Buffer.from(`TEST-archive ${name}`), packedManifest: { name, version: plannedVersion } }]));
  return {
    source: { commit, tree, lockfileSha256, workflowCommit: commit, seller: "TEST-seller", sellerOrigin: "https://seller.test", driverSha256: hex("TEST-driver") },
    toolchain,
    archives,
    sboms: Object.fromEntries(NAMES.map((name) => [name, sbomOf(name, archives[name].bytes)])),
    provenance: {
      schema: "dacs-release-set/v1", admission: "strict-five", order: [...NAMES], version: plannedVersion,
      source: { repository: "TEST-owner/dacs-sdk", commit, tree, clean: true, trackedDiffSha256: null, worktreeStatusSha256: null, lockfileSha256 },
      toolchain: { ...toolchain },
    },
    manifest: {
      schema: "dacs-qualification-manifest/v1",
      source: { repository: "TEST-owner/dacs-sdk", commit, tree, lockfileSha256 },
      toolchain: { ...toolchain },
      dependencyGraphs: Object.fromEntries(QUALIFICATION_GRAPH_NAMES.map((name) => [name, hex(`TEST-graph ${name}`)])),
      pluginRevisions: Object.fromEntries(PLUGINS.map((plugin) => [plugin, hex(`TEST-plugin ${plugin}`, 40)])),
      node: { recordSha256: hex("TEST-verified payload"), version: "TEST-node-version", buildIdentity: hex("TEST-node build"), chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity },
    },
    records: REQUIRED_QUALIFICATION_RESULTS.map(resultRecord),
  };
}

// The inputs `pieces` describe, with every digest, SBOM file, result binding and hash and the canonical manifest derived.
function assemble(pieces) {
  const sbomFiles = Object.fromEntries(Object.entries(pieces.sboms).map(([name, sbom]) => [name, Buffer.from(`${canonicalize(sbom)}\n`)]));
  const recorded = NAMES.map((name) => {
    const { bytes } = pieces.archives[name];
    return { name, sha256: sha256Hex(bytes), integrity: `sha512-${sha512(bytes, "base64")}`, sbomSha256: sha256Hex(sbomFiles[name]), bytes };
  });
  const provenance = { ...pieces.provenance, packages: Object.fromEntries(recorded.map(({ name, sha256, integrity, sbomSha256, bytes }) => [name, {
    filename: `${name.replace("@", "").replace("/", "-")}-${plannedVersion}.tgz`, bytes: bytes.length, sha256,
    shasum: createHash("sha1").update(bytes).digest("hex"), integrity, reproduciblePackCount: 2, sbom: `${RELEASE_PACKAGE_LABELS[name]}.cdx.json`, sbomSha256,
    sbomSubjectSha512: sha512(bytes, "hex"),
  }])) };
  const manifest = { ...pieces.manifest, packages: recorded.map(({ name, sha256, integrity, sbomSha256 }) => ({ name, version: plannedVersion, sha256, integrity, sbomSha256 })) };
  manifest.results = pieces.records.map((base) => {
    const graphs = Object.fromEntries(Object.keys(base.bindings.graphs).map((name) => [name, manifest.dependencyGraphs[name]]));
    const record = { ...base, bindings: { sourceCommit: manifest.source.commit, archives: admittedArchivesOf(manifest), graphs,
      pluginRevisions: { ...manifest.pluginRevisions }, nodeRecordSha256: manifest.node.recordSha256 } };
    return { record, contentSha256: sha256Hex(canonicalize(record)) };
  }).sort(byRecordId);
  const manifestBytes = Buffer.from(canonicalize(manifest), "utf8"), manifestSha256 = sha256Hex(manifestBytes);
  return {
    manifest: validateQualificationManifest(manifestBytes), manifestBytes, manifestSha256,
    environment: { DACS_QUALIFICATION_MANIFEST: manifestBytes.toString("utf8"), DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: manifestSha256,
      DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: manifestSha256 },
    provenance, archives: pieces.archives, sbomFiles, source: pieces.source, toolchain: pieces.toolchain,
  };
}

/**
 * Returns `{manifest, manifestBytes, manifestSha256, environment, provenance, archives, sbomFiles, source, toolchain}`.
 * `edit(pieces)` changes the pieces first (`source`, `toolchain`, `archives`, `sboms`, `provenance` without its packages,
 * `manifest` without its packages and results, and `records`); the digests, SBOM files, bindings, result hashes and the
 * canonical manifest are then derived, and the manifest passes the real validator. `tamper(inputs)` then changes the result.
 */
export function admissionFixture({ edit = () => {}, tamper = () => {} } = {}) {
  const pieces = basePieces();
  edit(pieces);
  const inputs = assemble(pieces);
  tamper(inputs);
  return inputs;
}
