// A frozen qualification set: strict release provenance, the two consume receipt locks, the two plugin candidate-install
// receipts, a live node record the node record reader admits, and one passed production result per required kind, each
// claiming all nine graph identities as the producer computes them. It is written into the evidence file-system model or a
// real directory. The suite and report builders make the bytes of a one-file test run for the retained test-run files.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalize } from "@kynesyslabs/dacs/canonical";
import { QUALIFIED_NODE_BUILDS } from "../../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs";
import { DEPLOYMENT_OBSERVED_AT } from "../../../packages/dacs-seller/test/helpers/recorded-testnet-node.mjs";
import { encodeNodeQualificationRecord } from "../../../scripts/node-qualification-record.mjs";
import { nodeEvidenceFs, PLUGIN_NAMES, resultFileName } from "../../../scripts/produce-qualification-manifest.mjs";
import { REQUIRED_QUALIFICATION_RESULTS } from "../../../scripts/qualification-manifest.mjs";
import { qualificationGraphIdentities, readFrozenIdentities, recordBindings } from "../../../scripts/qualification-producer.mjs";
import { QUALIFICATION_TEST_REPORT_SCHEMA } from "../../../scripts/qualification-test-run.mjs";
import { packages } from "../../../scripts/release-checks.mjs";

const digest = (algorithm, text) => createHash(algorithm).update(text).digest("hex");
const integrityOf = (text) => `sha512-${createHash("sha512").update(text).digest("base64")}`;
const VERSION = "1.0.0";
const TEST_RUN_KINDS = new Set(["r1", "r2", ...PLUGIN_NAMES.map((plugin) => `plugin-regression:${plugin}`)]);

/** A strict, clean `release-provenance.json` object for the five policy packages, with the SBOM digest and graph of each. */
export function strictProvenance() {
  return {
    schema: "dacs-release-set/v1", admission: "strict-five", order: packages.map(({ name }) => name), version: VERSION, compatibility: { protocol: "1" },
    source: { repository: "git+https://example.invalid/dacs-sdk.git", commit: digest("sha1", "commit"), tree: digest("sha1", "tree"), clean: true,
      trackedDiffSha256: null, worktreeStatusSha256: null, lockfileSha256: digest("sha256", "lockfile") },
    toolchain: { node: "v22.12.0", npm: "10.9.0" },
    packages: Object.fromEntries(packages.map(({ name }) => [name, { filename: `${name.replace("@", "").replace("/", "-")}-${VERSION}.tgz`, bytes: 1024,
      sha256: digest("sha256", `archive ${name}`), shasum: digest("sha1", `archive ${name}`), integrity: integrityOf(`archive ${name}`), reproduciblePackCount: 2,
      sbom: `${name}.cdx.json`, sbomSha256: digest("sha256", `sbom ${name}`), sbomSubjectSha512: integrityOf(`archive ${name}`), sbomGraph: digest("sha256", `sbom graph ${name}`) }])),
  };
}

const dependency = (name) => [`node_modules/${name}`, { version: "1.2.3", resolved: `https://registry.npmjs.org/${name}/-/${name}-1.2.3.tgz`, integrity: integrityOf(name) }];

/** An npm lock holding the five archives and the ordinary dependencies `extra`. */
export function lockWith(extra) {
  const archives = packages.map(({ name }) => [`node_modules/${name}`, { version: VERSION, resolved: `file:${name}.tgz`, integrity: integrityOf(`archive ${name}`) }]);
  return { name: "consumer", lockfileVersion: 3, packages: { "": { name: "consumer" }, ...Object.fromEntries([...archives, ...extra.map(dependency)]) } };
}

// A passed production record of `kind` with `bindings`, holding the members the shared validator requires for its kind.
function resultRecord(kind, bindings) {
  const record = { id: `${kind}:run-1`, kind, status: "passed", authority: "production", bindings, evidence: [], cause: null };
  if (TEST_RUN_KINDS.has(kind)) record.testRun = { suiteSha256: digest("sha256", `suite ${kind}`), reportSha256: digest("sha256", `report ${kind}`), requiredChecks: 3, passedRequired: 3 };
  if (kind === "two-process-run") {
    Object.assign(record, { scope: "full", skipped: 0, seller: "seller-id", sellerOrigin: "https://seller.test", jobId: "job-1", driverSha256: digest("sha256", "driver") });
    record.evidence = ["agreement-create", "payment"].map(name => ({ name: `paid-write-${name}`, sha256: digest("sha256", name) }));
  }
  if (kind === "empty-directory-install") record.nodeVersions = ["v20.19.0", "v22.12.0"];
  return record;
}

const canonicalBytes = (value) => Buffer.from(canonicalize(value), "utf8");

/**
 * Writes a complete frozen set under `root`, into `model` when given, otherwise into the real directory. Resolves the
 * producer's inputs with `fs`, `graphs` (the nine identities), `bindings`, `records` (by kind) and `writeResult(record)`,
 * which replaces the staged result file of `record.kind` with the canonical bytes of `record`.
 */
export async function frozenSet({ model, root = "/work" } = {}) {
  const fs = model?.fs ?? nodeEvidenceFs;
  const writeFile = model === undefined
    ? (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); }
    : (path, bytes) => { model.seedDirectory(dirname(path)); model.seedFile(path, bytes); };
  const evidenceDirectory = join(root, "evidence"), receiptsDirectory = join(root, "receipts");
  const inputs = { evidenceDirectory, receiptsDirectory, provenancePath: join(root, "release-provenance.json"), nodeRecordPath: join(evidenceDirectory, "node-record.json"),
    pluginRevisions: Object.fromEntries(PLUGIN_NAMES.map((plugin) => [plugin, digest("sha1", `revision ${plugin}`)])) };
  writeFile(inputs.provenancePath, Buffer.from(JSON.stringify(strictProvenance(), null, 2)));
  writeFile(join(receiptsDirectory, "without-native", "package-lock.json"), canonicalBytes(lockWith([])));
  writeFile(join(receiptsDirectory, "with-native", "package-lock.json"), canonicalBytes(lockWith(["better-sqlite3"])));
  for (const plugin of PLUGIN_NAMES) {
    writeFile(join(evidenceDirectory, "graphs", `plugin-${plugin}`, "package.json"), canonicalBytes({ name: `plugin-${plugin}`, dependencies: {
      [`${plugin}-transport`]: "1.2.3", "@kynesyslabs/dacs": VERSION,
      ...(plugin === "http-mcp" ? { "@kynesyslabs/dacs-client": VERSION } : {}),
    } }));
    writeFile(join(evidenceDirectory, "graphs", `plugin-${plugin}`, "package-lock.json"), canonicalBytes(lockWith([`${plugin}-transport`])));
  }
  const [build] = QUALIFIED_NODE_BUILDS;
  const operations = REQUIRED_QUALIFICATION_RESULTS.filter((kind) => kind.startsWith("node-operation:")).map((kind) => kind.slice("node-operation:".length));
  writeFile(inputs.nodeRecordPath, encodeNodeQualificationRecord({ schema: "dacs-node-qualification-record/v1", version: build.reportedVersion,
    reviewedRebuildSha256: build.artifactSha256, chainIdentity: build.chainIdentity, liveProof: { kind: "live-node-qualification-observation/v1", authorityClass: "live",
      commit: build.commit, qualifiedOperations: operations, evidenceDigest: digest("sha256", "live evidence"), evidenceObservedAt: DEPLOYMENT_OBSERVED_AT, observedAt: DEPLOYMENT_OBSERVED_AT + 60_000 } }));
  const identities = await readFrozenIdentities(inputs, fs);
  const graphs = await qualificationGraphIdentities({ provenance: identities.provenance, receiptsDirectory, evidenceDirectory }, fs);
  const bindings = recordBindings(identities, graphs);
  const writeResult = (record) => writeFile(join(evidenceDirectory, "results", resultFileName(record.kind)), canonicalBytes(record));
  const records = Object.fromEntries(REQUIRED_QUALIFICATION_RESULTS.map((kind) => [kind, resultRecord(kind, structuredClone(bindings))]));
  Object.values(records).forEach(writeResult);
  function stagePurchase(commit, runId, driver, seller, sellerOrigin, jobId) {
    const policy = JSON.parse(readFileSync(new URL("../../../scripts/release-policy.json", import.meta.url)));
    const files = { "scripts/qualification-client-driver.mjs": driver, "scripts/release-policy.json": canonicalBytes({ ...policy, seller, sellerOrigin }) };
    model.fs.readBlob = (revision, path) => {
      if (revision !== commit || !Object.hasOwn(files, path)) throw new Error("unknown checkout file");
      return files[path];
    };
    function accept(seq, kind, request) {
      writeFile(join(evidenceDirectory, "approvals", runId, `decision-${seq}.json`), canonicalBytes({ seq, at: 1, mode: "policy", decision: "accept",
        reason: null, kind, requestSha256: digest("sha256", canonicalBytes(request)), request }));
    }
    accept(1, "agreement-create", { method: "sendTransaction", address: "buyer", purpose: "agreement", content: {
      action: "immutable DACS storage anchor CREATE", artifactKind: "Agreement", jobId, feeCeilingOs: "1",
    } });
    accept(2, "payment", { method: "sendTransaction", address: "buyer", purpose: "purchase", content: { action: "native DEM transfer", feeCeilingOs: "1" } });
  }
  if (model) stagePurchase(bindings.sourceCommit, "run-1", Buffer.from("driver"), "seller-id", "https://seller.test", "job-1");
  return { ...inputs, archives: identities.archives, fs, graphs, bindings, records, writeResult, writeFile, stagePurchase };
}

/** The one required check of the suites `testRunSuite` describes. */
export const REQUIRED_TEST_RUN_CHECK = Object.freeze({ file: "test/check.test.mjs", test: "group > required check" });

/** The definition bytes of a one-file suite of result `kind` whose one required check is `REQUIRED_TEST_RUN_CHECK`. */
export const testRunSuite = (kind) =>
  Buffer.from(JSON.stringify({ kind, runner: "node-test", files: [REQUIRED_TEST_RUN_CHECK.file], required: [REQUIRED_TEST_RUN_CHECK] }), "utf8");

/** The report bytes of a run of `testRunSuite` with the test lines `tests` (by default the required check passed), a clean
 * exit of its one file and the summary that counts them. */
export function testRunReport(tests = [{ ...REQUIRED_TEST_RUN_CHECK, outcome: "passed" }]) {
  const count = (outcome) => tests.filter((line) => line.outcome === outcome).length;
  const summary = { files: 1, tests: tests.length, passed: count("passed"), failed: count("failed"), skipped: count("skipped"), todo: count("todo"), cancelled: count("cancelled") };
  const lines = [...tests, { file: REQUIRED_TEST_RUN_CHECK.file, exitCode: 0, signal: null }, { schema: QUALIFICATION_TEST_REPORT_SCHEMA, summary }];
  return Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}
