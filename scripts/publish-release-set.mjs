import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readPackedManifest } from "./publish-exact-local-registry.mjs";
import {
  assertFinalInstallGraph, assertNodeCurrentForPublication, createReleaseNodeReader, readAdmittedManifestFromEnvironment, readQualificationLock,
} from "./qualification-manifest.mjs";
import { ReleaseError, readRegistryDistTags, readRegistryRelease, REGISTRY_ORIGIN, sleep } from "./registry-release-reader.mjs";
import { packages as policyPackages } from "./release-checks.mjs";
import { credentialFreeNpmEnvironment, publishNpmEnvironment, runReleaseCommand } from "./release-command.mjs";
import { assertFinalInstallLock, finalInstallRecipe } from "./release-install-recipe.mjs";

const PUBLISH_DEADLINE_MS = 40 * 60 * 1000;
// Must equal `timeout-minutes` of the workflow's publish job.
const PUBLISH_JOB_TIMEOUT_MS = 45 * 60 * 1000;
const PUBLISH_JOB_RESERVE_MS = 2 * 60 * 1000;
const PUBLISH_COMMAND_TIMEOUT_SECONDS = 300;
const FINAL_INSTALL_TIMEOUT_SECONDS = 300;
const REGISTRY_PROPAGATION_WINDOW_MS = 60_000;
const REGISTRY_POLL_INTERVAL_MS = 2000;
const NPM_ERROR_EXCERPT_CHARS = 2000;

const args = process.argv.slice(2);
if (args.length !== 6 || args[0] !== "--artifact-dir" || !args[1] ||
    args[2] !== "--tag" || !args[3] || args[4] !== "--job-started-at" || !args[5]) {
  throw new Error("usage: publish-release-set --artifact-dir <dir> --tag <tag> --job-started-at <epoch milliseconds>");
}
if (process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("release publication is restricted to the reviewed GitHub workflow");
}
const artifactDirectory = resolve(args[1]);
const tag = args[3];
if (!/^[a-z][a-z0-9-]{0,31}$/u.test(tag)) throw new Error("release tag is invalid");
const jobStartedAt = Number(args[5]);
if (!/^[1-9]\d{0,15}$/u.test(args[5]) || jobStartedAt > Date.now()) {
  throw new Error("--job-started-at must be the job start in epoch milliseconds, not in the future");
}
const deadline = performance.now() + Math.min(PUBLISH_DEADLINE_MS, jobStartedAt + PUBLISH_JOB_TIMEOUT_MS - PUBLISH_JOB_RESERVE_MS - Date.now());
const timeLeft = () => deadline - performance.now();

const provenance = JSON.parse(
  await readFile(resolve(artifactDirectory, "release-provenance.json"), "utf8"),
);
if (provenance?.schema !== "dacs-release-set/v1" ||
    typeof provenance.version !== "string" ||
    !provenance.version.includes("-") || provenance.source?.clean !== true ||
    typeof provenance.packages !== "object" || provenance.packages === null) {
  throw new Error("release provenance is absent, dirty or not a prerelease");
}
const packages = policyPackages.map(({ name }) => name);
assertStrictFivePackageProvenance(provenance);
if (process.env.DACS_NPM_PUBLISH_CONFIRM !==
    `publish:${provenance.version}:${tag}`) {
  throw new Error("exact release publication confirmation is absent");
}

// The publisher accepts only a set that strict admission produced: exactly the
// policy's packages, in policy order. It runs before any registry read.
function assertStrictFivePackageProvenance({ admission, packages: recorded }) {
  if (admission !== "strict-five") {
    throw new Error("release provenance was not produced by strict five-package admission");
  }
  const names = Object.keys(recorded);
  const missing = packages.filter((name) => !names.includes(name));
  const unknown = names.filter((name) => !packages.includes(name));
  if (missing.length > 0) throw new Error(`release provenance is missing ${missing.join(", ")}`);
  if (unknown.length > 0) throw new Error(`release provenance names unknown ${unknown.join(", ")}`);
  if (names.some((name, index) => name !== packages[index])) {
    throw new Error(`release provenance packages are not in policy order: ${names.join(", ")}`);
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha512Integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

// How a finished npm command failed, or undefined when it succeeded.
function commandFailure({ exitCode, signal, timedOut, cause }) {
  if (timedOut) return "timed out";
  if (cause !== undefined) return "could not finish";
  if (signal) return `was ended by ${signal}`;
  return exitCode === 0 ? undefined : `exited with ${exitCode}`;
}

// Reads the registry's release: undefined when absent; another integrity is refused with `conflictCode`.
async function readExactRelease({ name, receipt }, conflictCode) {
  const release = await readRegistryRelease(name, provenance.version, { deadline: Date.now() + timeLeft(), monotonicDeadline: deadline });
  if (release !== undefined && release.integrity !== receipt.integrity) {
    throw new ReleaseError(conflictCode, name, "the registry's integrity differs from the admitted archive");
  }
  return release;
}

// Calls `probe` until it settles (not undefined) or the propagation window ends; the run's deadline ending it stops the run.
async function pollWithinWindow(probe, name) {
  const windowEnd = Math.min(performance.now() + REGISTRY_PROPAGATION_WINDOW_MS, deadline);
  while (performance.now() < deadline) {
    const settled = await probe();
    if (settled !== undefined) return settled;
    if (performance.now() >= windowEnd && windowEnd < deadline) return undefined;
    await sleep(Math.max(0, Math.min(REGISTRY_POLL_INTERVAL_MS, windowEnd - performance.now())));
  }
  throw new ReleaseError("publish_budget_exhausted", name, "the run's deadline passed while waiting for the registry");
}

// `next` is only read, never moved: it must resolve to this version within the propagation window.
async function requireNextTag(name) {
  let observed;
  const settled = await pollWithinWindow(async () => {
    observed = (await readRegistryDistTags(name, { deadline: Date.now() + timeLeft(), monotonicDeadline: deadline }))?.next;
    return observed === provenance.version ? true : undefined;
  }, name);
  if (settled === undefined) {
    throw new ReleaseError("dist_tag_conflict", name, `next is ${observed ?? "absent"}, not ${provenance.version}`);
  }
}

// Publishes once, never retrying; readback of the registry decides, not the exit code. Returns true when npm failed but the release is there.
async function publishAndReconcile(plan) {
  if (timeLeft() < PUBLISH_COMMAND_TIMEOUT_SECONDS * 1000 + REGISTRY_PROPAGATION_WINDOW_MS) {
    throw new ReleaseError("publish_budget_exhausted", plan.name, "too little time is left for one publish and its readback");
  }
  const result = await runReleaseCommand("npm", [
    "publish", plan.artifactPath, "--tag", tag, "--access", "public", "--provenance", "--registry", REGISTRY_ORIGIN,
  ], {
    cwd: process.cwd(), env: publishNpmEnvironment(process.env),
    seconds: Math.min(PUBLISH_COMMAND_TIMEOUT_SECONDS, Math.floor(timeLeft() / 1000)),
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  const how = commandFailure(result), failed = how !== undefined;
  const failure = failed ? new Error(`npm publish ${how}: ${result.stderr.trim().slice(-NPM_ERROR_EXCERPT_CHARS)}`, { cause: result.cause }) : undefined;
  const release = await pollWithinWindow(() => readExactRelease(plan, "published_integrity_conflict"), plan.name).catch((error) => {
    if (failed && error.code?.startsWith("registry_")) throw new ReleaseError("publish_outcome_unknown", plan.name, "npm publish failed and the readback failed", error);
    throw error;
  });
  if (release === undefined) throw new ReleaseError("publish_outcome_unknown", plan.name, "the release is not visible after the propagation window", failure);
  return failed;
}

const plans = [];
for (const name of packages) {
  const receipt = provenance.packages[name];
  if (!receipt || typeof receipt.filename !== "string" ||
      typeof receipt.sha256 !== "string" || typeof receipt.integrity !== "string") {
    throw new Error(`release receipt is invalid for ${name}`);
  }
  const artifactPath = resolve(artifactDirectory, receipt.filename);
  if (!artifactPath.startsWith(`${artifactDirectory}/`)) {
    throw new Error(`release artifact path escapes its directory for ${name}`);
  }
  const observed = await lstat(artifactPath);
  if (!observed.isFile() || observed.isSymbolicLink()) {
    throw new Error(`release artifact is not a regular file for ${name}`);
  }
  const bytes = await readFile(artifactPath);
  if (sha256(bytes) !== receipt.sha256) {
    throw new Error(`release artifact checksum differs for ${name}`);
  }
  if (sha512Integrity(bytes) !== receipt.integrity) {
    throw new Error(`release artifact integrity differs for ${name}`);
  }
  const packed = readPackedManifest(bytes);
  if (packed.name !== name || packed.version !== provenance.version) {
    throw new Error(`release artifact for ${name} packs ${packed.name}@${packed.version}`);
  }
  const plan = { name, receipt, artifactPath, packed };
  const existing = await readExactRelease(plan, "existing_release_conflict");
  if (existing !== undefined) await requireNextTag(name);
  plans.push(Object.freeze({ ...plan, status: existing === undefined ? "publish" : "existing" }));
}

// The reviewed manifest, read from the same step inputs admission read, on every run. Its node is checked just before the
// first publish, so a node that changed since admission refuses with nothing published; nothing outside is read between
// that answer and the publish. Once publication starts the set completes, and a rerun checks again before its own first one.
const { manifest } = await readAdmittedManifestFromEnvironment(process.env);
if (plans.some(({ status }) => status === "publish")) {
  await assertNodeCurrentForPublication({ manifest, readNodeBuild: createReleaseNodeReader().readNodeBuild, deadlineMs: Math.max(0, Math.floor(timeLeft())) });
}

for (const plan of plans) {
  if (plan.status === "existing") {
    process.stdout.write(`${plan.name}@${provenance.version} already matches\n`);
    continue;
  }
  const reconciled = await publishAndReconcile(plan);
  await requireNextTag(plan.name);
  process.stdout.write(`${plan.name}@${provenance.version} published and verified${
    reconciled ? " after npm publish failed (reconciled by readback)" : ""}\n`);
}

// A saved result is not trusted: read all five again, resumed ones included, before reporting success.
for (const plan of plans) {
  if (await readExactRelease(plan, "published_integrity_conflict") === undefined) {
    throw new ReleaseError("publish_outcome_unknown", plan.name, "the release is not visible at the final check");
  }
  await requireNextTag(plan.name);
}

// One fresh install of the five published releases, without credentials, whose whole lock must be the graph of strict
// consume's install without the native dependency, the same composition. The versions are already published and cannot be replaced, so a refusal here moves no tag: the run is
// incomplete until the affected qualification is repeated.
async function checkFinalRegistryInstall(directory) {
  const consumer = join(directory, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "dacs-final-install", version: "1.0.0", private: true }));
  const recipe = finalInstallRecipe(plans.map(({ packed }) => packed), plans.map(({ name }) => `${name}@${provenance.version}`),
    { cache: join(directory, "npm-cache"), source: "registry" });
  const seconds = Math.min(FINAL_INSTALL_TIMEOUT_SECONDS, Math.floor(timeLeft() / 1000));
  if (seconds <= 0) throw new ReleaseError("final_install_failed", "the final install", "no time is left for it");
  const result = await runReleaseCommand("npm", recipe.args, { cwd: consumer, env: credentialFreeNpmEnvironment(process.env), seconds });
  const how = commandFailure(result);
  if (how !== undefined) {
    throw new ReleaseError("final_install_failed", "the final install", `npm install ${how}: ${result.stderr.trim().slice(-NPM_ERROR_EXCERPT_CHARS)}`, result.cause);
  }
  const lockBytes = await readQualificationLock(join(consumer, "package-lock.json"));
  assertFinalInstallGraph({ manifest, lockBytes });
  assertFinalInstallLock({ lockBytes, recipe, archives: plans.map(({ name, receipt }) => ({ name, version: provenance.version, integrity: receipt.integrity })) });
}

const finalInstallDirectory = await mkdtemp(join(tmpdir(), "dacs-final-install-"));
try {
  await checkFinalRegistryInstall(finalInstallDirectory);
} finally { await rm(finalInstallDirectory, { recursive: true, force: true }); }
process.stdout.write(`all five packages are at ${provenance.version} with next\n`);
