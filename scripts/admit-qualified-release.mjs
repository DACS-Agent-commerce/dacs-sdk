#!/usr/bin/env node
// Admits the dispatched release in the gated publish workflow, before anything is uploaded or published: the reviewed
// qualification manifest from the environment, the release set that `release:set:verify --strict` wrote, the measured checkout
// and toolchain, and one fresh node read; then strict consume of exactly those archives and their consumed dependency graphs.
// Usage: admit-qualified-release.mjs --artifact-dir <release set directory>
// Prints `qualification admitted: manifest <sha256>`, or one `qualification refused: <code>` line per refusal and exits 1.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@kynesyslabs/dacs/canonical";
import { nodeEvidenceFs } from "./produce-qualification-manifest.mjs";
import { readPackedArchive } from "./publish-exact-local-registry.mjs";
import {
  admitConsumedGraphs, admitQualifiedRelease, createReleaseNodeReader, QualificationManifestError, readAdmittedManifestFromEnvironment,
} from "./qualification-manifest.mjs";
import { consume, loadPolicy, packages, RELEASE_PACKAGE_LABELS, validateArtifactSet, validateFiles, validateManifest } from "./release-checks.mjs";
import { validatePolicy } from "./release-policy-rules.mjs";

// The publisher's budget (scripts/publish-release-set.mjs): at most 40 minutes, ending 2 minutes before the job's 45-minute limit.
const BUDGET_MAX_MS = 40 * 60_000;
const JOB_TIMEOUT_MS = 45 * 60_000;
const JOB_RESERVE_MS = 2 * 60_000;
const NODE_READ_MAX_MS = 10_000;
const EVIDENCE_MAX_BYTES = 8 * 1024 * 1024;
// readPackedArchive refuses a larger archive; reading one byte more shows that a file is larger.
const ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;
const MEASURE_TIMEOUT_MS = 30_000;
const MEASURE_OUTPUT_MAX_BYTES = 1024;
const STARTED_AT = /^[1-9][0-9]{0,15}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const INPUT_INVALID = "qualification_input_invalid";
const EVIDENCE_UNREADABLE = "qualification_evidence_unreadable";
const CONSUME_FAILED = "qualification_consume_failed";
const NODE_TIMEOUT = "qualification_node_timeout";
const ADMISSION_FAILED = "qualification_admission_failed";

const refusal = (code, cause) => ({ ok: false, codes: [code], causes: cause === undefined ? {} : { [code]: cause } });
// A QualificationManifestError as its refusal; any other error is not a refusal and is thrown on.
const refusalOf = (error) => { if (error instanceof QualificationManifestError) return refusal(error.code, error); throw error; };
const isBareName = (name) => typeof name === "string" && name !== "" && !name.startsWith(".") && !/[\\/]/.test(name);

// The milliseconds the job budget leaves; 0 when DACS_PUBLISH_JOB_STARTED_AT is missing, malformed or in the future.
function remainingMs(env) {
  const text = env.DACS_PUBLISH_JOB_STARTED_AT, now = Date.now();
  if (typeof text !== "string" || !STARTED_AT.test(text) || Number(text) > now) return 0;
  return Math.min(BUDGET_MAX_MS, Number(text) + JOB_TIMEOUT_MS - JOB_RESERVE_MS - now);
}

// The bytes of the regular file at `path`, refused when it is a link, not a regular file or over `maxBytes`.
async function readBounded(path, maxBytes) {
  if (!(await lstat(path)).isFile()) throw new Error(`${path} is not a regular file`);
  const bytes = await nodeEvidenceFs.readFile(path, maxBytes + 1);
  if (bytes.length > maxBytes) throw new Error(`${path} is over ${maxBytes} bytes`);
  return bytes;
}

// The provenance, the five archives (bytes, packed manifest, member paths without `package/`, path) and the five SBOM files.
async function readReleaseSet(artifactDir) {
  const provenance = JSON.parse(Buffer.from(await readBounded(join(artifactDir, "release-provenance.json"), EVIDENCE_MAX_BYTES)).toString("utf8"));
  const archives = {}, sbomFiles = {};
  for (const { name } of packages) {
    const filename = provenance?.packages?.[name]?.filename;
    if (!isBareName(filename)) throw new Error(`the provenance names no plain archive file for ${name}`);
    const tarball = resolve(artifactDir, filename), bytes = await readBounded(tarball, ARCHIVE_MAX_BYTES);
    const { manifest, files } = readPackedArchive(bytes);
    archives[name] = { bytes, packedManifest: manifest, files: [...files.keys()].map((path) => path.slice("package/".length)), tarball };
    sbomFiles[name] = await readBounded(join(artifactDir, `${RELEASE_PACKAGE_LABELS[name]}.cdx.json`), EVIDENCE_MAX_BYTES);
  }
  return { provenance, archives, sbomFiles };
}

// The release checks' strict validators, under the admitted checkout's policy, over the admitted archives, which are not
// packed again.
function validateAdmittedArchives(artifacts, policy) {
  for (const { definition, manifest, files } of artifacts) {
    validateManifest(manifest, definition, policy);
    validateFiles(definition, manifest, files);
  }
  validateArtifactSet(artifacts, true, policy);
}

/**
 * Admits the release set in `artifactDir` against the reviewed manifest in `env`, then runs strict consume and consumed-graph
 * admission on exactly those archives. `source` ({commit, tree, lockfileSha256, workflowCommit, seller, sellerOrigin,
 * driverSha256}) and `toolchain` ({node, npm})
 * are the caller's measurements; `readNodeBuild`, `consume` and `admitGraphs` are the node read, strict consume and graph
 * admission; `scratch` is consume's working directory and `log` its output. Each step runs only after the one before it
 * passed. Resolves `{ok: true, manifestSha256, graphs}` or `{ok: false, codes, causes}`; an error that is not a refusal rejects.
 */
export async function admitDispatchedRelease({ env, artifactDir, source, toolchain, readNodeBuild, consume, admitGraphs, scratch, log }) {
  if (remainingMs(env) <= 0) return refusal(NODE_TIMEOUT);
  let admitted, evidence;
  try { admitted = await readAdmittedManifestFromEnvironment(env); } catch (error) { return refusalOf(error); }
  try { evidence = await readReleaseSet(artifactDir); } catch (cause) { return refusal(EVIDENCE_UNREADABLE, cause); }
  const { manifest, manifestSha256 } = admitted;
  const deadlineMs = Math.min(NODE_READ_MAX_MS, remainingMs(env));
  if (deadlineMs <= 0) return refusal(NODE_TIMEOUT);
  const admission = await admitQualifiedRelease({ manifest, ...evidence, source, toolchain, readNodeBuild, deadlineMs });
  if (!admission.ok) return admission;
  const artifacts = packages.map((definition) => {
    const { packedManifest, tarball, files } = evidence.archives[definition.name];
    return { definition, manifest: packedManifest, tarball, files, releasable: true };
  });
  // Validate the working checkout's package policy again for strict consume.
  let sourceRoot, policy;
  try {
    sourceRoot = await realpath(process.cwd());
    policy = await loadPolicy(sourceRoot);
    validateAdmittedArchives(artifacts, policy);
  } catch (cause) { return refusal(CONSUME_FAILED, cause); }
  // A receipts directory from an earlier attempt must never be read as this run's receipt.
  const receiptsDirectory = join(artifactDir, "consumer-receipts");
  try { await mkdir(receiptsDirectory); } catch (cause) { return refusal(INPUT_INVALID, cause); }
  try { await consume(artifacts, scratch, log, { policy, sourceRoot, outputDirectory: receiptsDirectory }); }
  catch (cause) { return refusal(CONSUME_FAILED, cause); }
  let graphs;
  try { graphs = await admitGraphs({ manifest, receiptsDirectory }); } catch (error) { return refusalOf(error); }
  return { ok: true, manifestSha256, graphs };
}

const measured = (command, args) => execFileSync(command, args,
  { encoding: "utf8", timeout: MEASURE_TIMEOUT_MS, maxBuffer: MEASURE_OUTPUT_MAX_BYTES, stdio: ["ignore", "pipe", "ignore"] }).trim();

// The checkout this process runs in, as `release:set:verify` measured it, and the runner's own workflow commit.
async function measureCheckout(env) {
  const lock = await readBounded(join(process.cwd(), "package-lock.json"), EVIDENCE_MAX_BYTES);
  const commit = measured("git", ["rev-parse", "HEAD"]);
  const blob = name => execFileSync("git", ["--no-replace-objects", "cat-file", "blob", `${commit}:scripts/${name}`],
    { timeout: MEASURE_TIMEOUT_MS, maxBuffer: EVIDENCE_MAX_BYTES, stdio: ["ignore", "pipe", "ignore"] });
  const policy = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob("release-policy.json")));
  try { validatePolicy(policy); }
  catch (cause) {
    if (!cause.field) throw cause;
    throw new QualificationManifestError(INPUT_INVALID, `scripts/release-policy.json has an invalid ${cause.field}`,
      { detail: { path: cause.field }, cause });
  }
  let driverSha256;
  try { driverSha256 = sha256Hex(blob("qualification-client-driver.mjs")); }
  catch (cause) {
    throw new QualificationManifestError("qualification_driver_sha256_missing", "cannot measure driverSha256 at the frozen commit",
      { detail: { path: "driverSha256" }, cause });
  }
  return {
    source: { commit, tree: measured("git", ["rev-parse", "HEAD^{tree}"]), lockfileSha256: sha256Hex(lock), workflowCommit: env.GITHUB_SHA,
      seller: policy.seller, sellerOrigin: policy.sellerOrigin, driverSha256 },
    toolchain: { node: process.version, npm: measured("npm", ["--version"]) },
  };
}

async function main(args, env) {
  if (args.length !== 2 || args[0] !== "--artifact-dir" || args[1] === "" || typeof env.RUNNER_TEMP !== "string" || !isAbsolute(env.RUNNER_TEMP)) {
    return refusal(INPUT_INVALID);
  }
  // A spent budget refuses before the checkout is read or any scratch directory is made.
  if (remainingMs(env) <= 0) return refusal(NODE_TIMEOUT);
  let checkout;
  try { checkout = await measureCheckout(env); }
  catch (cause) { return cause instanceof QualificationManifestError ? refusalOf(cause) : refusal(INPUT_INVALID, cause); }
  const scratch = await mkdtemp(join(env.RUNNER_TEMP, "dacs-admission-"));
  try {
    // Consume's output goes to stderr, so stdout holds only the admitted line.
    return await admitDispatchedRelease({ env, artifactDir: resolve(args[1]), ...checkout, readNodeBuild: createReleaseNodeReader().readNodeBuild,
      consume, admitGraphs: admitConsumedGraphs, scratch, log: console.error });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

// Only a class name is printed for a cause: messages can quote environment values or evidence.
const causeClass = (cause) => (CLASS_NAME.test(String(cause?.constructor?.name)) ? cause.constructor.name : "Error");

function report(result) {
  if (result.ok === true) {
    process.stdout.write(`qualification admitted: manifest ${result.manifestSha256}\n`);
    return 0;
  }
  for (const code of result.codes) {
    const cause = result.causes[code];
    const printed = typeof code === "string" && CODE.test(code) ? code : ADMISSION_FAILED;
    const path = cause instanceof QualificationManifestError ? cause.detail?.path : undefined;
    const field = /^(?:results\[\d+\]\.record\.)?(seller|sellerOrigin|jobId|driverSha256)$/.exec(path)?.[1];
    const policy = path === "seller" || path === "sellerOrigin" ? " file=scripts/release-policy.json" : "";
    const detail = field ? ` field=${field}${policy}` : "";
    process.stderr.write(`qualification refused: ${printed}${detail}${cause === undefined ? "" : ` cause=${causeClass(cause)}`}\n`);
  }
  return 1;
}

// Node runs a module by its real path, so resolve a linked entry point before deciding to run: otherwise a linked
// invocation would skip admission and exit 0.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = report(await main(process.argv.slice(2), process.env));
  } catch (error) {
    process.stderr.write(`qualification refused: ${ADMISSION_FAILED} cause=${causeClass(error)}\n`);
    process.exitCode = 1;
  }
}
