// Provenance rules for the container audit baseline. No package imports: the
// acceptance checkout copies this file next to the baseline and must still
// reject an unsourced waiver.
import { createHash } from "node:crypto";

export const ACCEPTANCE_NODE = "20.19.1";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const text = (value) => typeof value === "string" && value.trim() !== "";

export const ORIGINAL_ENGINE_KEYS = [
  "@npmcli/agent@5.0.2 at node_modules/@npmcli/agent",
  "@npmcli/fs@6.0.0 at node_modules/@npmcli/fs",
  "@npmcli/redact@5.0.0 at node_modules/@npmcli/redact",
  "@sigstore/bundle@5.0.0 at node_modules/@sigstore/bundle",
  "@sigstore/core@4.0.1 at node_modules/@sigstore/core",
  "@sigstore/sign@5.0.0 at node_modules/@sigstore/sign",
  "@sigstore/tuf@5.0.0 at node_modules/@sigstore/tuf",
  "@sigstore/verify@4.1.2 at node_modules/@sigstore/verify",
  "@tufjs/models@5.0.0 at node_modules/@tufjs/models",
  "cacache@21.0.1 at node_modules/cacache",
  "make-fetch-happen@16.0.1 at node_modules/make-fetch-happen",
  "minipass-fetch@6.0.0 at node_modules/minipass-fetch",
  "proc-log@7.0.0 at node_modules/proc-log",
  "sigstore@5.0.0 at node_modules/sigstore",
  "ssri@14.0.0 at node_modules/ssri",
  "tuf-js@6.0.0 at node_modules/tuf-js",
];
export const ORIGINAL_GIT_KEYS = [
  [
    "node_modules/@bundlr-network/client/node_modules/arbundles",
    "dependencies.avsc",
    "https://github.com/Irys-xyz/avsc#csp-fixes",
    "0.6.23",
    "sha512-+gr93F3fivN+6dhiImT6BQNaXz4oECPn2GYjCZjS2yEoq7hM78FRvVp6kQyjEdhnuBFQr/q4oS/nkjnQlHdj9Q==",
  ].join("\0"),
];
export const ORIGINAL_LOCK_SBOM = [
  "missing: avsc@https://github.com/Irys-xyz/avsc#csp-fixes, required by arbundles@0.6.23",
  "invalid: @ton/core@0.59.1, >=0.62.0 <1.0.0 required by @ton/ton@15.4.0",
  "invalid: @solana/web3.js@1.89.1, ^1.95.5 required by @solana/spl-token@0.4.15",
];
export const ORIGINAL_PHYSICAL_SBOM = [
  "invalid: node-fetch@2.7.0, 2.6.7 required by @near-js/providers@0.2.3",
];
export const ORIGINAL_IMAGE = "typescript@5.9.2 at node_modules/typescript";
export const INITIAL_ADVISORY_SHA256 = "b8a21e9c00671d757516904ad8e2189d10be701109de05d697f4b7b35300f470";
export const ORIGINAL_ENGINE_SHA256 = sha256(ORIGINAL_ENGINE_KEYS.join("\n"));

export const engineKey = (item) => `${item?.package} at ${item?.location}`;
export const imageKey = (item) => `${item?.name}@${item?.version} at ${item?.location}`;
export const gitKey = (item) => [item?.location, item?.field, item?.value, item?.version, item?.integrity].join("\0");

function sourceProblems(source, label) {
  const problems = [];
  if (source === null || typeof source !== "object") return [`${label}: missing source`];
  if (typeof source.commit !== "string" || !/^[a-f0-9]{40}$/.test(source.commit)) {
    problems.push(`${label}: source commit is not a 40-digit hex sha`);
  }
  if (!text(source.job)) problems.push(`${label}: source job is blank`);
  if (!text(source.evidence)) problems.push(`${label}: source evidence is blank`);
  if (source.url !== undefined && (typeof source.url !== "string" ||
      !source.url.startsWith("https://github.com/DACS-Agent-commerce/dacs-sdk/"))) {
    problems.push(`${label}: source url is not a dacs-sdk GitHub url`);
  }
  return problems;
}

function attribute(label, baselineKeys, originalKeys, dispositionKeys, problems) {
  const original = new Set(originalKeys);
  const dispositions = new Map();
  for (const key of dispositionKeys) dispositions.set(key, (dispositions.get(key) ?? 0) + 1);
  for (const [key, count] of dispositions) {
    if (count !== 1) problems.push(`${label}: ${key} is attributed ${count} times`);
    if (!baselineKeys.includes(key)) problems.push(`${label}: stale disposition ${key}`);
  }
  for (const key of baselineKeys) {
    const inOriginal = original.has(key);
    const inDisposition = dispositions.has(key);
    if (inOriginal && inDisposition) problems.push(`${label}: ${key} is both original evidence and a later disposition`);
    if (!inOriginal && !inDisposition) problems.push(`${label}: ${key} has no source`);
  }
}

/** Problems that make a baseline waiver fail closed. `consumerNode` is the
 * acceptance job's Node; a waiver whose range it satisfies is stale. */
export function auditBaselineWaiverProblems(baseline, consumerNode, satisfies) {
  const problems = [];
  const initial = baseline?.source?.initialAdvisoryIds;
  if (!Array.isArray(initial) || sha256(initial.join("\n")) !== INITIAL_ADVISORY_SHA256) {
    problems.push("initial advisory IDs do not match the reviewed 88-ID artifact set");
  }
  problems.push(...sourceProblems(baseline?.policyFindings?.source, "policyFindings.source"));
  if (!text(baseline?.policyFindings?.source?.run)) problems.push("policyFindings.source: source run is blank");
  const dispositions = [];
  for (const [index, source] of (baseline?.policyFindings?.additionalSources ?? []).entries()) {
    const label = `additionalSources[${index}]`;
    problems.push(...sourceProblems(source, label));
    if (!Array.isArray(source?.dispositions) || source.dispositions.length === 0) {
      problems.push(`${label}: no dispositions`);
      continue;
    }
    for (const item of source.dispositions) {
      if (!text(item?.check) || !text(item?.finding) || !text(item?.disposition) || !text(item?.reason)) {
        problems.push(`${label}: a disposition is missing check, finding, disposition or reason`);
        continue;
      }
      dispositions.push(item);
    }
  }
  const findingsFor = (check) => dispositions.filter((item) => item.check === check).map((item) => item.finding);
  const knownChecks = new Set(["audit", "engineStrict", "productionImage", "physicalSbom", "lockSbom", "registryDependency"]);
  for (const item of dispositions) {
    if (!knownChecks.has(item.check)) problems.push(`unknown baseline disposition check ${item.finding}`);
  }
  const engines = baseline?.policyFindings?.engineViolations ?? [];
  attribute("engine", engines.map(engineKey), ORIGINAL_ENGINE_KEYS, findingsFor("engineStrict"), problems);
  attribute("git", (baseline?.policyFindings?.gitDependencies ?? []).map(gitKey), ORIGINAL_GIT_KEYS,
    findingsFor("registryDependency"), problems);
  attribute("lock SBOM", baseline?.policyFindings?.lockSbomProblems ?? [], ORIGINAL_LOCK_SBOM, findingsFor("lockSbom"), problems);
  attribute("physical SBOM", baseline?.policyFindings?.physicalSbomProblems ?? [], ORIGINAL_PHYSICAL_SBOM,
    findingsFor("physicalSbom"), problems);
  attribute("image", (baseline?.policyFindings?.productionImageDependencies ?? []).map(imageKey),
    [ORIGINAL_IMAGE], findingsFor("productionImage"), problems);
  attribute("advisory", Array.isArray(baseline?.advisoryIds) ? baseline.advisoryIds : [],
    Array.isArray(initial) ? initial : [], findingsFor("audit"), problems);
  if (typeof satisfies === "function" && text(consumerNode)) {
    for (const violation of engines) {
      const key = engineKey(violation);
      const range = violation?.required?.node;
      if (!text(range)) {
        problems.push(`${key}: missing engines.node`);
        continue;
      }
      try {
        if (satisfies(consumerNode, range)) problems.push(`${key}: stale engine waiver, Node ${consumerNode} satisfies ${range}`);
      } catch (error) {
        problems.push(`${key}: ${error.message}`);
      }
      if (typeof violation?.integrity !== "string" || !violation.integrity.startsWith("sha512-")) {
        problems.push(`${key}: missing sha512 integrity`);
      }
    }
  }
  return problems;
}
