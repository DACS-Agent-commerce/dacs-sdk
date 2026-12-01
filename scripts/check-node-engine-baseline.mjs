#!/usr/bin/env node
// Fails closed unless every CI Node spec satisfies the manifest range that job
// runs, and every container-audit waiver is either in the original b7b180f
// evidence or named by an additional source with a commit, job and evidence.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  ACCEPTANCE_NODE, ORIGINAL_ENGINE_KEYS, ORIGINAL_ENGINE_SHA256, ORIGINAL_GIT_KEYS,
  ORIGINAL_LOCK_SBOM, ORIGINAL_PHYSICAL_SBOM, auditBaselineWaiverProblems, engineKey, gitKey,
} from "./audit-baseline-waivers.mjs";
import { extractPolicyFindings, satisfiesEngineRange } from "./registry-container-disposition.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = "test/scripts/fixtures/registry-container-b7b180f";
const CONCRETE_NODE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const text = (value) => typeof value === "string" && value.trim() !== "";

function majorFloor(range, major) {
  for (let minor = 0; minor <= 40; minor += 1) {
    for (let patch = 0; patch <= 40; patch += 1) {
      const version = `${major}.${minor}.${patch}`;
      try {
        if (satisfiesEngineRange(version, range)) return version;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function fixtureReader(root) {
  return (name) => {
    const file = name === "engine-strict.log" ? "engine-strict.log.txt" : name;
    const path = join(root, FIXTURE, file);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
}

function originalEvidence(root) {
  const findings = extractPolicyFindings(fixtureReader(root));
  const engines = (findings.engine?.violations ?? []).map(engineKey).sort();
  return {
    engines,
    git: findings.gitDependencies ?? [],
    lockSbom: findings.lockSbom?.problems ?? [],
    physicalSbom: findings.physicalSbom?.problems ?? [],
  };
}

function manifests(root) {
  const files = ["package.json"];
  for (const name of readdirSync(join(root, "packages"))) {
    const file = join("packages", name, "package.json");
    if (existsSync(join(root, file))) files.push(file);
  }
  files.push("tools/lint/package.json");
  return files.map((file) => {
    const json = readJson(join(root, file));
    return { file, name: json.name, range: json.engines?.node };
  });
}

function templateRanges(root) {
  return ["packages/create-dacs-agent/src/templates.ts", "packages/create-dacs-agent/src/liveTemplates.ts"]
    .map((file) => ({
      file,
      ranges: [...readFileSync(join(root, file), "utf8").matchAll(/engines:\s*\{\s*node:\s*"([^"]+)"\s*\}/g)]
        .map((match) => match[1]),
    }));
}

function workflowModel(root) {
  return readdirSync(join(root, ".github/workflows")).filter((name) => name.endsWith(".yml")).sort()
    .map((name) => {
      const file = join(".github/workflows", name);
      const parsed = parse(readFileSync(join(root, file), "utf8"));
      const jobs = [];
      for (const [id, job] of Object.entries(parsed?.jobs ?? {})) {
        const matrix = job?.strategy?.matrix?.["node-version"];
        const matrixVersions = Array.isArray(matrix) ? matrix.map(String) : [];
        const versions = [];
        const steps = Array.isArray(job?.steps) ? job.steps : [];
        for (const step of steps) {
          if (!String(step?.uses ?? "").startsWith("actions/setup-node")) continue;
          const spec = step.with?.["node-version"];
          if (spec === "${{ matrix.node-version }}") {
            if (matrixVersions.length === 0) versions.push({ error: `${file} ${id}: setup-node reads an empty node matrix` });
            for (const version of matrixVersions) versions.push({ version });
          } else if (typeof spec === "string") versions.push({ version: spec });
          else versions.push({ error: `${file} ${id}: setup-node has no node-version` });
        }
        jobs.push({
          id,
          versions,
          steps,
          runs: steps.map((step) => step?.run ?? "").join("\n"),
        });
      }
      return { file, jobs };
    });
}

function guardFlags(root) {
  const client = readFileSync(join(root, "packages/dacs-client/scripts/test.mjs"), "utf8");
  const lint = readJson(join(root, "tools/lint/package.json")).scripts?.lint ?? "";
  return {
    clientGuard: client.includes("check-node-engine-baseline.mjs") && client.includes("--current") && client.includes("--manifest"),
    lintGuard: lint.includes("check-node-engine-baseline.mjs") && lint.includes("--current") && lint.includes("--manifest"),
  };
}

export function loadEngineBaseline(root = repoRoot, currentNode = process.versions.node) {
  return {
    currentNode,
    manifests: manifests(root),
    templateRanges: templateRanges(root),
    workflows: workflowModel(root),
    baseline: readJson(join(root, "scripts/registry-container-audit-baseline.json")),
    originals: originalEvidence(root),
    ...guardFlags(root),
  };
}

function selectedVersions(versions, step) {
  const condition = typeof step?.if === "string" ? step.if : "";
  const pinned = /matrix\.node-version\s*==\s*'([^']+)'/.exec(condition);
  if (pinned) return { versions: versions.filter((version) => version === pinned[1]) };
  if (condition.includes("matrix.node-version")) return { unresolved: condition };
  return { versions };
}

function stepText(step) {
  return `${step?.name ?? ""}\n${step?.run ?? ""}`;
}

function versionSatisfies(version, range, label, problems) {
  if (version === "22") {
    try {
      if (!satisfiesEngineRange("22.99.0", range)) problems.push(`${label}: floating Node 22 is outside ${range}`);
    } catch (error) {
      problems.push(`${label}: ${error.message}`);
    }
    return;
  }
  if (!CONCRETE_NODE.test(version)) {
    problems.push(`${label}: unsupported Node spec ${JSON.stringify(version)}`);
    return;
  }
  try {
    if (!satisfiesEngineRange(version, range)) problems.push(`${label}: Node ${version} does not satisfy ${range}`);
  } catch (error) {
    problems.push(`${label}: ${error.message}`);
  }
}

function pinFloor(concrete, range, major, label, problems) {
  const floor = majorFloor(range, major);
  if (floor && !concrete.includes(floor)) problems.push(`${label}: CI does not pin Node floor ${floor}`);
}

export function engineBaselineProblems(model) {
  const problems = [];
  const manifests = model.manifests ?? [];
  const root = manifests.find((item) => item.file === "package.json");
  const client = manifests.find((item) => item.name === "@kynesyslabs/dacs-client");
  const lint = manifests.find((item) => item.file === "tools/lint/package.json");
  if (!text(root?.range) || !text(client?.range) || !text(lint?.range)) {
    problems.push("root, @kynesyslabs/dacs-client and tools/lint require engines.node strings");
  }
  for (const item of manifests) {
    if (!text(item.range)) problems.push(`${item.file}: missing engines.node`);
    else if (item !== client && item !== lint && item.range !== root?.range) {
      problems.push(`${item.file}: engines.node ${item.range} differs from the root range ${root?.range}`);
    }
  }
  for (const template of model.templateRanges ?? []) {
    if (template.ranges.length === 0 || template.ranges.some((range) => range !== root?.range)) {
      problems.push(`${template.file}: generated engines.node must equal the root range ${root?.range}`);
    }
  }
  if (text(root?.range)) {
    try {
      if (!satisfiesEngineRange(model.currentNode, root.range)) {
        problems.push(`running Node ${model.currentNode} does not satisfy root engines ${root.range}`);
      }
    } catch (error) {
      problems.push(`running Node ${model.currentNode}: ${error.message}`);
    }
  }

  const concrete = [];
  let consumerNode = null;
  for (const workflow of model.workflows ?? []) {
    for (const job of workflow.jobs ?? []) {
      const versions = [];
      for (const entry of job.versions ?? []) {
        if (entry.error) problems.push(entry.error);
        else versions.push(entry.version);
      }
      for (const version of versions) {
        if (CONCRETE_NODE.test(version)) concrete.push(version);
        if (text(root?.range)) versionSatisfies(version, root.range, `${workflow.file} ${job.id}`, problems);
      }
      if (versions.includes("22")) {
        const direct = job.runs.includes("scripts/check-node-engine-baseline.mjs");
        const linted = job.runs.includes("npm run lint --prefix tools/lint") && model.lintGuard === true;
        if (!direct && !linted) {
          problems.push(`${workflow.file} ${job.id}: floating Node 22 has no runtime engine guard`);
        }
      }
      if (workflow.file === ".github/workflows/lint.yml" && text(lint?.range)) {
        for (const version of versions) versionSatisfies(version, lint.range, `${workflow.file} ${job.id}`, problems);
        if (versions.includes("22") && model.lintGuard !== true) {
          problems.push("tools/lint lint script does not reject the running Node before eslint");
        }
      }
      for (const step of job.steps ?? []) {
        const body = stepText(step);
        const selected = selectedVersions(versions, step);
        if (selected.unresolved) {
          problems.push(`${workflow.file} ${job.id}: cannot reduce Node condition ${selected.unresolved}`);
          continue;
        }
        const clientTests = /npm test --workspace @kynesyslabs\/dacs-client|packages\/dacs-client\/test/.test(body);
        const constructs = /createProtocolPurchases\(/.test(body) && !/runtime_unsupported/.test(body);
        const refusal = /runtime_unsupported/.test(body);
        if ((clientTests || constructs) && text(client?.range)) {
          if (selected.versions.includes("22") && model.clientGuard !== true) {
            problems.push("client tests on floating Node 22 do not reject an unsupported runtime first");
          }
          for (const version of selected.versions) {
            versionSatisfies(version, client.range, `${workflow.file} ${job.id} client`, problems);
          }
        }
        if (refusal && text(client?.range)) {
          for (const version of selected.versions) {
            if (version === "22" || (CONCRETE_NODE.test(version) && satisfiesEngineRange(version, client.range))) {
              problems.push(`${workflow.file} ${job.id}: Node ${version} is inside client engines and cannot prove the refusal`);
            }
          }
        }
      }
      if (workflow.file === ".github/workflows/registry-container-acceptance.yml" && job.id === "registry-container-consumer") {
        const concreteVersions = versions.filter((version) => CONCRETE_NODE.test(version));
        consumerNode = concreteVersions.length === 1 ? concreteVersions[0] : null;
        if (consumerNode === null) problems.push("registry container acceptance must pin one concrete Node version");
      }
    }
  }
  if (text(root?.range)) pinFloor(concrete, root.range, 20, "root", problems);
  if (text(client?.range)) {
    pinFloor(concrete, client.range, 22, "@kynesyslabs/dacs-client", problems);
    pinFloor(concrete, client.range, 23, "@kynesyslabs/dacs-client", problems);
  }

  const baseline = model.baseline ?? {};
  const originals = model.originals ?? { engines: [], git: [], lockSbom: [], physicalSbom: [] };
  if (sha256(originals.engines.join("\n")) !== ORIGINAL_ENGINE_SHA256 ||
      originals.engines.join("\n") !== ORIGINAL_ENGINE_KEYS.join("\n")) {
    problems.push("original b7b180f engine evidence changed without a reviewed pin update");
  }
  if (originals.git.map(gitKey).join("\n") !== ORIGINAL_GIT_KEYS.join("\n")) {
    problems.push("original b7b180f git evidence changed without a reviewed pin update");
  }
  if (JSON.stringify(originals.lockSbom) !== JSON.stringify(ORIGINAL_LOCK_SBOM)) {
    problems.push("original b7b180f lock SBOM evidence changed without a reviewed pin update");
  }
  if (JSON.stringify(originals.physicalSbom) !== JSON.stringify(ORIGINAL_PHYSICAL_SBOM)) {
    problems.push("original b7b180f physical SBOM evidence changed without a reviewed pin update");
  }
  if (consumerNode !== null && consumerNode !== ACCEPTANCE_NODE) {
    problems.push(`registry container acceptance Node ${consumerNode} is not the reviewed consumer Node ${ACCEPTANCE_NODE}`);
  }
  if (consumerNode !== null && text(root?.range)) {
    versionSatisfies(consumerNode, root.range, "registry container acceptance", problems);
  }
  problems.push(...auditBaselineWaiverProblems(baseline, ACCEPTANCE_NODE, satisfiesEngineRange));
  return problems;
}

function currentManifestProblems(manifestPath) {
  const manifest = readJson(manifestPath);
  const range = manifest.engines?.node;
  const label = manifest.name ?? manifestPath;
  if (!text(range)) return [`${label}: missing engines.node`];
  try {
    return satisfiesEngineRange(process.versions.node, range) ? []
      : [`unsupported Node ${process.versions.node} for ${label} engines ${range}`];
  } catch (error) {
    return [`${label}: ${error.message}`];
  }
}

function report(problems) {
  if (problems.length === 0) return;
  console.error(problems.join("\n"));
  process.exit(1);
}

const entryPath = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entryPath !== null && entryPath === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === "--current") {
    const manifestIndex = process.argv.indexOf("--manifest");
    const manifestPath = process.argv[manifestIndex + 1];
    if (!manifestPath) {
      console.error("usage: check-node-engine-baseline.mjs --current --manifest <package.json>");
      process.exit(1);
    }
    report(currentManifestProblems(manifestPath));
  } else if (process.argv.length > 2) {
    console.error("usage: check-node-engine-baseline.mjs [--current --manifest <package.json>]");
    process.exit(1);
  } else {
    report(engineBaselineProblems(loadEngineBaseline()));
  }
}
