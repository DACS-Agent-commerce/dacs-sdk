import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { validateManifest } from "./release-checks.mjs";

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"];
const SHA_PIN = /^[^@\s]+@[0-9a-f]{40}$/;
const LIVE_TEST = /test:live|test:postgres/;
const PUBLISH_WORKFLOW = ".github/workflows/publish-prerelease-gated.yml";
const RELEASE_WORKFLOW = ".github/workflows/package-artifact.yml";

export function workspacePackages(root) {
  const rootManifest = readJson(join(root, "package.json"));
  const found = [{ directory: ".", manifest: rootManifest }];
  for (const pattern of rootManifest.workspaces ?? []) {
    if (!pattern.endsWith("/*")) throw new Error(`unsupported workspace pattern: ${pattern}`);
    const parent = pattern.slice(0, -2);
    for (const name of readdirSync(join(root, parent))) {
      const directory = join(parent, name);
      const manifestPath = join(root, directory, "package.json");
      if (!isFile(manifestPath)) continue;
      found.push({ directory, manifest: readJson(manifestPath) });
    }
  }
  return found;
}

export function isPublishable(manifest) {
  return manifest.private !== true;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function exportKeys(exports) {
  if (exports == null) return [];
  if (typeof exports === "string" || Array.isArray(exports)) return ["."];
  const keys = Object.keys(exports);
  if (keys.length > 0 && keys.every((key) => !key.startsWith("."))) return ["."];
  return keys;
}

function needsBuild(manifest) {
  const targets = [];
  const walk = (value) => {
    if (typeof value === "string") targets.push(value);
    else if (Array.isArray(value) || (value !== null && typeof value === "object")) {
      for (const child of Object.values(value)) walk(child);
    }
  };
  walk(manifest.exports);
  return targets.some((target) => target.includes("/dist/"));
}

function withoutDependencies(manifest) {
  const copy = { ...manifest };
  for (const section of DEPENDENCY_SECTIONS) delete copy[section];
  return copy;
}

// Problems in release-policy.json relative to the workspace manifests.
// Publishable packages must list every public export. Private packages stay
// in the policy with the known preparation blocker so a dry-run does not
// treat "private" as a new failure, and does not treat them as releasable.
export function releasePolicyProblems({ policy, workspaces }) {
  const problems = [];
  if (typeof policy?.plannedVersion !== "string" || !Array.isArray(policy.packages)) {
    return ["release-policy.json must name a plannedVersion and a packages array"];
  }
  const byName = new Map();
  for (const entry of policy.packages) {
    if (typeof entry?.name !== "string" || typeof entry.directory !== "string" ||
        !Array.isArray(entry.requiredExports) || !Array.isArray(entry.allow)) {
      problems.push("a release-policy package is missing name, directory, requiredExports, or allow");
      continue;
    }
    if (byName.has(entry.name)) problems.push(`${entry.name}: duplicate release-policy entry`);
    byName.set(entry.name, entry);
  }
  const workspaceNames = new Set();
  for (const { directory, manifest } of workspaces) {
    if (typeof manifest.name !== "string") {
      problems.push(`${directory}: workspace package.json has no name`);
      continue;
    }
    workspaceNames.add(manifest.name);
    const entry = byName.get(manifest.name);
    if (entry === undefined) {
      problems.push(`${manifest.name}: workspace package is missing from release-policy.json`);
      continue;
    }
    if (entry.directory !== directory) {
      problems.push(`${manifest.name}: policy directory ${entry.directory} does not match ${directory}`);
    }
    if (!isPublishable(manifest)) {
      if (!(entry.preparationBlockers ?? []).includes("private package is not releasable")) {
        problems.push(`${manifest.name}: private package is missing the preparation blocker "private package is not releasable"`);
      }
      continue;
    }
    if (manifest.publishConfig?.access !== "public" || manifest.publishConfig?.provenance !== true) {
      problems.push(`${manifest.name}: publishable package must set publishConfig.access to public and provenance to true`);
    }
    if (typeof manifest.scripts?.typecheck !== "string") problems.push(`${manifest.name}: publishable package has no typecheck script`);
    if (typeof manifest.scripts?.test !== "string") problems.push(`${manifest.name}: publishable package has no test script`);
    if (needsBuild(manifest) && typeof manifest.scripts?.build !== "string") {
      problems.push(`${manifest.name}: publishable package ships dist exports and has no build script`);
    }
    if (LIVE_TEST.test(manifest.scripts?.test ?? "")) {
      problems.push(`${manifest.name}: test script is not an offline suite`);
    }
    const keys = exportKeys(manifest.exports);
    for (const key of keys) {
      if (!entry.requiredExports.includes(key)) {
        problems.push(`${manifest.name}: public export ${key} is not in requiredExports`);
      }
    }
    for (const key of entry.requiredExports) {
      if (!keys.includes(key)) problems.push(`${manifest.name}: required export ${key} is not in the package exports`);
    }
    try { validateManifest(withoutDependencies(manifest), entry); }
    catch (error) { problems.push(`${manifest.name}: ${error.message}`); }
  }
  for (const name of byName.keys()) {
    if (!workspaceNames.has(name)) problems.push(`${name}: release-policy package is not a workspace package`);
  }
  return problems;
}

function commandLines(job) {
  return (job?.steps ?? []).flatMap((step) => (step.run ?? "").split("\n")
    .map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")));
}

function coverageCommand(rootScripts, commands, packageName, scriptName, rootName) {
  const direct = packageName === rootName
    ? [`npm run ${scriptName}`, ...(scriptName === "test" ? ["npm test"] : [])]
    : [`npm run ${scriptName} --workspace ${packageName}`, ...(scriptName === "test" ? [`npm test --workspace ${packageName}`] : [])];
  const aliases = Object.entries(rootScripts)
    .filter(([, body]) => direct.includes(body))
    .map(([alias]) => `npm run ${alias}`);
  return [...direct, ...aliases].find((candidate) => commands.includes(candidate));
}

function pinProblems(workflowText, label) {
  let workflow;
  try { workflow = parse(workflowText); }
  catch (error) { return [`${label}: workflow YAML did not parse (${error.message})`]; }
  const problems = [];
  const check = (uses, where) => {
    if (typeof uses !== "string" || uses.startsWith("./")) return;
    if (!SHA_PIN.test(uses)) problems.push(`${where}: unpinned action ${uses}`);
  };
  for (const [id, job] of Object.entries(workflow?.jobs ?? {})) {
    check(job?.uses, `${label}:${id}`);
    for (const [index, step] of (job?.steps ?? []).entries()) check(step?.uses, `${label}:${id}#${index}`);
  }
  return problems;
}

function localWorkflows(workflowText) {
  let workflow;
  try { workflow = parse(workflowText); }
  catch { return []; }
  const paths = [];
  for (const job of Object.values(workflow?.jobs ?? {})) {
    if (typeof job?.uses === "string" && job.uses.startsWith("./")) paths.push(job.uses.slice(2));
  }
  return paths;
}

// Problems that would let a broken or untested publishable package reach npm.
export function publishGateProblems({
  publishWorkflow,
  workflows,
  rootManifest,
  workspaces,
  publishScript,
  releaseSetSource,
  smokeSource,
}) {
  const problems = [];
  let publish;
  try { publish = parse(publishWorkflow); }
  catch (error) { return [`publish workflow YAML did not parse (${error.message})`]; }
  const verifyCommands = commandLines(publish.jobs?.verify);
  const rootName = rootManifest.name;
  const rootScripts = rootManifest.scripts ?? {};
  const publishable = workspaces.filter(({ manifest }) => isPublishable(manifest));
  if (publishable.length === 0) problems.push("no publishable workspace package");
  const buildCommands = [];
  for (const { manifest } of publishable) {
    const scripts = [
      ["typecheck", true],
      ["test", true],
      ["build", typeof manifest.scripts?.build === "string"],
    ];
    for (const [scriptName, required] of scripts) {
      if (!required) continue;
      const command = coverageCommand(rootScripts, verifyCommands, manifest.name, scriptName, rootName);
      if (command === undefined) {
        problems.push(`${manifest.name}: publish verify job does not run ${scriptName}`);
        continue;
      }
      if (scriptName === "build") buildCommands.push(command);
      if (scriptName === "test" && LIVE_TEST.test(command)) {
        problems.push(`${manifest.name}: publish verify job runs a live test command (${command})`);
      }
    }
  }
  if (!verifyCommands.includes("npm run release:policy")) {
    problems.push("publish verify job does not run npm run release:policy");
  }
  const smokeAt = verifyCommands.indexOf("npm run release:smoke");
  if (smokeAt < 0) problems.push("publish verify job does not run npm run release:smoke");
  else if (buildCommands.some((command) => { const at = verifyCommands.indexOf(command); return at < 0 || at > smokeAt; })) {
    problems.push("packed export smoke must run after every publishable package build");
  }
  const publishInstall = commandLines(publish.jobs?.publish).filter((line) => /^npm ci\b/.test(line));
  if (publishInstall.length !== 1 || !publishInstall[0].includes("--ignore-scripts")) {
    problems.push("publish job must install with npm ci --ignore-scripts");
  }
  if (!/"publish",\s*plan\.artifactPath,\s*"--ignore-scripts"/.test(publishScript)) {
    problems.push("npm publish must pass --ignore-scripts on the packed tarball");
  }
  if (!releaseSetSource.includes('validateFiles(')) {
    problems.push("release set verifier does not check packed files against the policy");
  }
  if (releaseSetSource.includes("requiredFiles === undefined")) {
    problems.push("release set verifier skips allow-list and export checks for compiled packages");
  }
  if (!smokeSource.includes('"pack", "--ignore-scripts"')) {
    problems.push("packed export smoke must pass --ignore-scripts to npm pack");
  }
  for (const match of smokeSource.matchAll(/"(?:install|ci)",([^;\n]*)/g)) {
    if (!match[1].includes('"--ignore-scripts"')) {
      problems.push("packed export smoke must pass --ignore-scripts to npm install");
    }
  }
  for (const [label, text] of workflows) {
    problems.push(...pinProblems(text, label));
    if (label === RELEASE_WORKFLOW) {
      for (const line of commandLinesFromText(text)) {
        if (/^npm ci\b/.test(line) && !line.includes("--ignore-scripts")) {
          problems.push(`${label}: npm ci must pass --ignore-scripts (${line})`);
        }
      }
    }
  }
  if (publish.jobs?.publish?.needs?.includes("verify") !== true) {
    problems.push("publish job must need the verify job");
  }
  return problems;
}

function commandLinesFromText(workflowText) {
  const workflow = parse(workflowText);
  return Object.values(workflow.jobs ?? {}).flatMap((job) => commandLines(job));
}

export function loadReleasePolicy(root) {
  return JSON.parse(readFileSync(join(root, "scripts/release-policy.json"), "utf8"));
}

export function gateWorkflowTexts(root) {
  const texts = new Map();
  const queue = [PUBLISH_WORKFLOW, RELEASE_WORKFLOW];
  const seen = new Set();
  while (queue.length > 0) {
    const label = queue.pop();
    if (seen.has(label)) continue;
    seen.add(label);
    const text = readFileSync(join(root, label), "utf8");
    texts.set(label, text);
    if (label === PUBLISH_WORKFLOW) {
      for (const local of localWorkflows(text)) queue.push(local);
    }
  }
  return texts;
}

export function repoGateProblems(root) {
  const workspaces = workspacePackages(root);
  const policy = loadReleasePolicy(root);
  const workflows = gateWorkflowTexts(root);
  return [
    ...releasePolicyProblems({ policy, workspaces }),
    ...publishGateProblems({
      publishWorkflow: workflows.get(PUBLISH_WORKFLOW),
      workflows,
      rootManifest: workspaces.find((item) => item.directory === ".").manifest,
      workspaces,
      publishScript: readFileSync(join(root, "scripts/publish-release-set.mjs"), "utf8"),
      releaseSetSource: readFileSync(join(root, "scripts/verify-release-set.mjs"), "utf8"),
      smokeSource: readFileSync(join(root, "scripts/smoke-packed-exports.mjs"), "utf8"),
    }),
  ];
}
