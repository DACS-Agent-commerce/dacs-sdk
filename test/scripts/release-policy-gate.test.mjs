import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isPublishable, loadReleasePolicy, publishGateProblems, releasePolicyProblems, repoGateProblems, workspacePackages,
} from "../../scripts/release-policy.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workspaces = workspacePackages(root);
const policy = loadReleasePolicy(root);
const publishable = workspaces.filter(({ manifest }) => isPublishable(manifest));

test("dry-run policy validation accepts the repository and names every publishable package", () => {
  assert.deepEqual(releasePolicyProblems({ policy, workspaces }), []);
  assert.deepEqual(publishable.map(({ manifest }) => manifest.name).sort(), [
    "@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "create-dacs-agent",
  ]);
  const result = spawnSync(process.execPath, ["scripts/validate-release-policy.mjs"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const { manifest } of publishable) assert.match(result.stdout, new RegExp(manifest.name.replaceAll("/", "\\/")));
});

test("a publishable export missing from release-policy.json fails the dry-run", () => {
  const damaged = structuredClone(policy);
  const core = damaged.packages.find((entry) => entry.name === "@kynesyslabs/dacs");
  core.requiredExports = core.requiredExports.filter((key) => key !== "./wire");
  const problems = releasePolicyProblems({ policy: damaged, workspaces });
  assert.ok(problems.some((problem) => problem.includes("@kynesyslabs/dacs: public export ./wire is not in requiredExports")));
});

test("a publishable package missing its offline test script fails the dry-run", () => {
  const damaged = workspaces.map((item) => item.manifest.name === "create-dacs-agent"
    ? { ...item, manifest: { ...item.manifest, scripts: { ...item.manifest.scripts, test: "npm run test:live" } } }
    : item);
  const problems = releasePolicyProblems({ policy, workspaces: damaged });
  assert.ok(problems.some((problem) => problem.includes("create-dacs-agent: test script is not an offline suite")));
});

test("the publish gate requires build, typecheck, offline tests, packed export smoke, pinned actions and --ignore-scripts", () => {
  assert.deepEqual(repoGateProblems(root), []);
});

test("the publish gate refuses an unpinned action, a skipped export smoke, and a compiled tarball that skips the allow-list", () => {
  const workflows = new Map([
    [".github/workflows/publish-prerelease-gated.yml", readFileSync(join(root, ".github/workflows/publish-prerelease-gated.yml"), "utf8")],
    [".github/workflows/package-artifact.yml", "jobs:\n  release:\n    steps:\n      - run: npm ci\n"],
    [".github/workflows/registry-container-acceptance.yml", "jobs:\n  called:\n    steps:\n      - uses: actions/checkout@v4\n"],
  ]);
  const publishWorkflow = workflows.get(".github/workflows/publish-prerelease-gated.yml").replace("npm run release:smoke", "npm run release:smoke:skip");
  workflows.set(".github/workflows/publish-prerelease-gated.yml", publishWorkflow);
  const problems = publishGateProblems({
    publishWorkflow,
    workflows,
    rootManifest: workspaces.find((item) => item.directory === ".").manifest,
    workspaces,
    publishScript: 'runReleaseCommand("npm", [\n    "publish", plan.artifactPath, "--tag", tag,\n  ]',
    releaseSetSource: "if (definition.requiredFiles === undefined) {\n  validateFiles(definition.policy, manifest, files);\n}\n",
    smokeSource: "npm pack\nnpm install\n",
  });
  for (const expected of [
    "publish verify job does not run npm run release:smoke",
    "npm publish must pass --ignore-scripts",
    "release set verifier skips allow-list and export checks for compiled packages",
    "packed export smoke must pass --ignore-scripts",
    "unpinned action actions/checkout@v4",
    "package-artifact.yml: npm ci must pass --ignore-scripts",
  ]) assert.ok(problems.some((problem) => problem.includes(expected)), `${expected}\n${problems.join("\n")}`);
});
