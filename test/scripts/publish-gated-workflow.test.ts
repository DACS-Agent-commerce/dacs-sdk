import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalize, sha256Hex } from "../../src/canonical/index.js";
import {
  buildQualificationManifest, buildReleaseSet, type ManifestOptions, type NodeFields, type PackageManifest, type Provenance,
  type QualificationManifest, type ReleaseSetOptions, type ReleaseSource, type ResultRecord, type Sbom,
} from "./helpers/release-admission-fixture.js";
import { endProcessGroups, runBash, runBashBounded, shellQuote, stubBin, workflowStepScript } from "./helpers/workflow.js";
import { tarArchive } from "./npm-archive-fixtures.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const workflowsDirectory = join(repoRoot, ".github/workflows");
const gatedPath = join(workflowsDirectory, "publish-prerelease-gated.yml");
const POLICY_PACKAGES = (JSON.parse(readFileSync(join(repoRoot, "scripts/release-policy.json"), "utf8")) as
  { packages: { name: string; directory: string }[] }).packages;
const VERSION = "0.1.0-alpha.4.1";

type Step = {
  name?: string; run?: string; if?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>;
  "continue-on-error"?: unknown;
};
type Job = {
  steps?: Step[]; uses?: string; needs?: string[]; environment?: string; permissions?: Record<string, string>;
  "timeout-minutes"?: number; strategy?: { matrix?: { "node-version"?: string[] } }; env?: Record<string, string>;
};
type Workflow = {
  concurrency?: unknown; jobs: Record<string, Job>;
  on?: { workflow_dispatch?: { inputs?: Record<string, { required?: boolean; type?: string }> } };
};
const readWorkflow = (path: string) => parse(readFileSync(path, "utf8")) as Workflow;
const gated = readWorkflow(gatedPath);
const publishSteps = gated.jobs.publish?.steps ?? [];
const verifySteps = gated.jobs.verify?.steps ?? [];
const ADMISSION_STEP = "Admit reviewed main-line prerelease tag";
const SUITE_COMMANDS = [
  "npm test", "npm run host:test", "npm run generator:test", "npm test --workspace @kynesyslabs/dacs-client",
  "npm run seller:prepare -- \"$DACS_SELLER_SMOKE_DIR\"", "npm run seller:test", "npm run release:test",
];
// The job is scanned as JSON, so a double quote inside an expression arrives escaped as `\"`. Expression names are not
// case-sensitive, and a name that follows a letter, digit, `_`, `-` or `.` (`needs.github.token`) is another name. The
// letter of an escape (`\n`, `\t`) is not part of a name.
const PUBLICATION_CREDENTIAL = new RegExp(
  String.raw`(?<!(?<!\\)[\w.-])(?:secrets\s*[.[]|github\s*(?:\.\s*(?:token\b|\*)|\[\s*\\?["']token\\?["']\s*\])|toJSON\s*\(\s*(?:github|secrets)\s*\))` +
    String.raw`|registry-url|NODE_AUTH_TOKEN|GH_TOKEN`,
  "iu",
);
// The whole job is scanned, so job-level `env` counts as well as step fields.
const mentionsPublicationCredential = (job: Job | undefined) => PUBLICATION_CREDENTIAL.test(JSON.stringify(job));
const PUBLICATION_CREDENTIAL_FORMS: Record<string, (verify: Job) => void> = {
  "a job-level secret in env": (verify) => { verify.env = { NPM_TOKEN: "${{ secrets.NPM_TOKEN }}" }; },
  "a secret read by index": (verify) => { verify.env = { NPM_TOKEN: "${{ secrets['NPM_TOKEN'] }}" }; },
  "the workflow token in a job-level env": (verify) => { verify.env = { TOKEN: "${{ github.token }}" }; },
  "the workflow token in a step": (verify) => { verify.steps?.push({ run: "echo ${{ github.token }}" }); },
  "the workflow token by single-quoted index": (verify) => { verify.env = { TOKEN: "${{ github['token'] }}" }; },
  "the workflow token by double-quoted index": (verify) => { verify.env = { TOKEN: "${{ github[\"token\"] }}" }; },
  "the workflow token by index in a step": (verify) => { verify.steps?.push({ run: "echo ${{ github['token'] }}" }); },
  "the workflow token by index with spaces": (verify) => { verify.env = { TOKEN: "${{ github [ 'token' ] }}" }; },
  "the workflow token with spaces around the dot": (verify) => { verify.env = { TOKEN: "${{ github . token }}" }; },
  "the workflow token with capitals in the name": (verify) => { verify.env = { TOKEN: "${{ GitHub.Token }}" }; },
  "the workflow token with a capitalised key": (verify) => { verify.env = { TOKEN: "${{ github.TOKEN }}" }; },
  "the workflow token by index with capitals": (verify) => { verify.env = { TOKEN: "${{ GITHUB['token'] }}" }; },
  "a secret with a capital first letter": (verify) => { verify.env = { X: "${{ Secrets.X }}" }; },
  "a secret by index with capitals": (verify) => { verify.env = { X: "${{ SECRETS['X'] }}" }; },
  "the whole github context as JSON": (verify) => { verify.env = { CONTEXT: "${{ toJSON(github) }}" }; },
  "the whole secrets context as JSON": (verify) => { verify.env = { CONTEXT: "${{ toJSON(secrets) }}" }; },
  "the workflow token at the start of a line": (verify) => { verify.env = { X: "always() &&\ngithub.token != ''" }; },
  "a secret at the start of a line in an env block": (verify) => { verify.env = { X: "${{\nsecrets.X }}" }; },
  "the workflow token after a tab": (verify) => { verify.steps?.push({ run: "echo ${{\tgithub.token }}" }); },
  "the whole github context as JSON on its own line": (verify) => { verify.env = { CONTEXT: "${{\ntoJSON(github) }}" }; },
  "every value of the github context": (verify) => { verify.env = { CONTEXT: "${{ toJSON(github.*) }}" }; },
  "every value of the github context in a join": (verify) => { verify.env = { CONTEXT: "${{ join(github.*, ',') }}" }; },
  "every value of the github context with spaces": (verify) => { verify.env = { CONTEXT: "${{ toJSON(github . *) }}" }; },
  "a registry-url on setup-node": (verify) => { verify.steps?.push({ uses: "actions/setup-node@v4", with: { "registry-url": "https://registry.npmjs.org" } }); },
};
const PUBLISH_COMMAND ="node scripts/publish-release-set.mjs --artifact-dir package-artifacts/release-set --tag next --job-started-at \"$DACS_PUBLISH_JOB_STARTED_AT\"";

// Each non-comment line of every step's `run`, in step order.
const commandsOf = (steps: Step[]) => steps.flatMap((step) =>
  (step.run ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")));
const isInOrder = (commands: string[], expected: string[]) => {
  let from = 0;
  for (const command of expected) {
    const at = commands.indexOf(command, from);
    if (at < 0) return false;
    from = at + 1;
  }
  return true;
};

const scratch: string[] = [];
afterEach(() => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); });

// A checkout holding the real policy and one manifest per policy directory.
function checkoutWithManifests(change: (name: string, manifest: Record<string, unknown>) => Record<string, unknown>) {
  const checkout = mkdtempSync(join(tmpdir(), "dacs-gated-admission-"));
  scratch.push(checkout);
  mkdirSync(join(checkout, "scripts"));
  copyFileSync(join(repoRoot, "scripts/release-policy.json"), join(checkout, "scripts/release-policy.json"));
  for (const { name, directory } of POLICY_PACKAGES) {
    mkdirSync(join(checkout, directory), { recursive: true });
    const manifest = { name, version: VERSION, publishConfig: { access: "public", provenance: true } };
    writeFileSync(join(checkout, directory, "package.json"), JSON.stringify(change(name, manifest)));
  }
  return checkout;
}

function runAdmission(checkout: string) {
  const script = workflowStepScript(ADMISSION_STEP, gatedPath);
  const PATH = stubBin(checkout, { git: "exit 0" });
  return runBash(["-e", "-c", script], { cwd: checkout, env: {
    PATH, CONFIRM_VERSION: VERSION, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: `v${VERSION}`, GITHUB_SHA: "0".repeat(40) } });
}

describe("the gated publish workflow", () => {
  it("the gated workflow's admission step accepts five matching manifests", () => {
    expect(runAdmission(checkoutWithManifests((_, manifest) => manifest)).status).toBe(0);
  });

  it("the gated workflow's admission step refuses when any one of the five has another version or publish policy", () => {
    const mutations: Record<string, (manifest: Record<string, unknown>) => Record<string, unknown>> = {
      "another version": (manifest) => ({ ...manifest, version: "0.1.0-alpha.5" }),
      "no publish policy": ({ publishConfig: _removed, ...manifest }) => manifest,
      "no provenance": (manifest) => ({ ...manifest, publishConfig: { access: "public" } }),
    };
    expect(POLICY_PACKAGES).toHaveLength(5);
    for (const { name: damaged } of POLICY_PACKAGES) {
      for (const [label, mutate] of Object.entries(mutations)) {
        const result = runAdmission(checkoutWithManifests((name, manifest) => (name === damaged ? mutate(manifest) : manifest)));
        expect(result.status, `${damaged}: ${label}`).not.toBe(0);
      }
    }
  });

  it("the gated workflow admits the tag and confirmed version in a job that verify and publish both wait for, with the full history the main-line check needs", () => {
    const admitting = Object.entries(gated.jobs).filter(([, job]) => job.steps?.some((step) => step.name === ADMISSION_STEP));
    expect(admitting.map(([id]) => id)).toHaveLength(1);
    const [admittingId, admittingJob] = admitting[0] ?? [];
    expect(gated.jobs.verify?.needs).toContain(admittingId);
    expect(gated.jobs.publish?.needs).toContain(admittingId);
    const checkout = admittingJob?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });

  it("the gated workflow's verify job requires a clean build tree after npm ci, builds core, dacs-node and the generator, and runs all five packages' suites and then release:test", () => {
    expect(isInOrder(commandsOf(verifySteps), [
      "npm ci",
      "test ! -e dist", "test ! -e packages/dacs-node/dist", "test ! -e packages/create-dacs-agent/dist",
      "npm run build", "npm run host:build", "npm run generator:build",
      ...SUITE_COMMANDS,
    ])).toBe(true);
  });

  it("the gated workflow's verify job runs the package suites on the npm that ships with Node and installs and requires the publish job's pinned npm client only before release:test", () => {
    const pin = commandsOf(publishSteps).find((command) => command.includes("npm install --global"));
    expect(pin).toContain("npm@11.19.0");
    const commands = commandsOf(verifySteps);
    const pinAt = commands.indexOf(pin ?? "");
    const lastPackageSuite = SUITE_COMMANDS.slice(0, -1).map((command) => commands.indexOf(command));
    expect(pinAt).toBeGreaterThan(-1);
    expect(lastPackageSuite.every((index) => index > -1 && index < pinAt)).toBe(true);
    expect(isInOrder(commands, [pin ?? "", "test \"$(npm --version)\" = 11.19.0", "npm run release:test"])).toBe(true);
  });

  it("the gated workflow's publish job requires a clean build tree, builds, and builds the release set before it publishes", () => {
    expect(isInOrder(commandsOf(publishSteps), [
      "npm ci",
      "test ! -e dist", "test ! -e packages/dacs-node/dist", "test ! -e packages/create-dacs-agent/dist",
      "npm run build", "npm run host:build", "npm run generator:build",
      "npm run release:set:verify -- --output-dir package-artifacts/release-set --strict",
      PUBLISH_COMMAND,
    ])).toBe(true);
  });

  it("the gated workflow's publish job runs none of the suites, so its 45-minute clock holds only the release set and the publish", () => {
    const commands = commandsOf(publishSteps);
    for (const suite of SUITE_COMMANDS) expect(commands, suite).not.toContain(suite);
    expect(commands.filter((command) => /\b(?:test|seller:prepare)\b/u.test(command))
      .filter((command) => command.startsWith("npm "))).toEqual([]);
  });

  it("the gated workflow's publish job waits for the verify job, which has its own longer time limit", () => {
    expect(gated.jobs.publish?.needs).toEqual(expect.arrayContaining(["verify"]));
    const verifyLimit = gated.jobs.verify?.["timeout-minutes"];
    expect(verifyLimit).toBeGreaterThan(gated.jobs.publish?.["timeout-minutes"] ?? Infinity);
  });

  it("the gated workflow's verify job gets no publication credential: no environment, no OIDC token, no secret", () => {
    const verify = gated.jobs.verify;
    expect(verify?.environment).toBeUndefined();
    expect(verify?.permissions).toEqual({ contents: "read" });
    expect(mentionsPublicationCredential(verify)).toBe(false);
    expect(gated.jobs.verify?.needs).toEqual(expect.arrayContaining(["registry-container-acceptance", "publish-environment"]));
  });

  it("a publication credential anywhere in the verify job is reported, whether in job-level env, by index, or as the workflow token", () => {
    for (const [label, addCredential] of Object.entries(PUBLICATION_CREDENTIAL_FORMS)) {
      const changed = structuredClone(gated);
      const verify = changed.jobs.verify;
      if (verify === undefined) throw new Error("the gated workflow has no verify job");
      addCredential(verify);
      expect(mentionsPublicationCredential(verify), label).toBe(true);
    }
  });

  it("a name that only ends in github or secrets, or sits behind another name, is not a publication credential", () => {
    for (const env of ["${{ needs.github.token }}", "${{ mygithub.token }}", "${{ needs.secrets.X }}", "${{ toJSON(needs) }}",
      "${{ github.event.* }}", "${{ needs.github.* }}", "${{ toJSON(needs.*) }}", "${{ github.event_name }}"]) {
      expect(mentionsPublicationCredential({ env: { X: env } }), env).toBe(false);
    }
  });

  it("the gated workflow's verify job checks out without keeping the workflow token in the repository config", () => {
    const checkouts = verifySteps.filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) expect(checkout.with?.["persist-credentials"]).toBe(false);
  });

  it("every artifact upload in a re-runnable job of the gated workflow carries the run attempt in its name, so \"Re-run failed jobs\" does not upload an existing name", () => {
    const uploads = Object.values(gated.jobs).flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
    expect(uploads.length).toBeGreaterThan(0);
    for (const upload of uploads) {
      expect(String(upload.with?.name), upload.name).toContain("${{ github.run_attempt }}");
    }
    expect(gated.jobs.publish?.steps?.some((step) => step.uses?.startsWith("actions/upload-artifact@"))).toBe(true);
  });

  it("every artifact upload in the acceptance workflow the gated workflow calls carries the run attempt in its name, so \"Re-run all jobs\" does not upload an existing name", () => {
    const acceptance = readWorkflow(join(workflowsDirectory, "registry-container-acceptance.yml"));
    expect(gated.jobs["registry-container-acceptance"]?.uses).toBe("./.github/workflows/registry-container-acceptance.yml");
    const uploads = Object.values(acceptance.jobs).flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
    expect(uploads.length).toBe(3);
    for (const upload of uploads) {
      expect(String(upload.with?.name), upload.name).toContain("${{ github.run_attempt }}");
    }
  });

  it("the gated workflow keeps one publication at a time", () => {
    expect(gated.concurrency).toEqual({ group: "dacs-npm-prerelease", "cancel-in-progress": false });
  });
});

describe("the publication runbook", () => {
  it("tells the operator to re-run only the failed publish job after publish_budget_exhausted, so the verified suites are not repeated", () => {
    const runbook = readFileSync(join(repoRoot, "docs/npm-prerelease-release.md"), "utf8");
    const line = runbook.split("\n").find((text) => text.includes("`publish_budget_exhausted`"));
    expect(line).toMatch(/Re-run failed jobs/u);
    expect(runbook).toMatch(/`verify` job/u);
  });
});

describe("code ownership", () => {
  it("CODEOWNERS covers release-checks, the consumer commands, release-policy, release-policy-rules and release-identity", () => {
    const owners = readFileSync(join(repoRoot, ".github/CODEOWNERS"), "utf8").split("\n");
    for (const path of ["scripts/release-checks.mjs", "scripts/release-consumer-commands.mjs", "scripts/release-policy.json",
      "scripts/release-policy-rules.mjs", "scripts/release-identity.mjs"]) {
      expect(owners, path).toContain(`/${path} @randomblocker`);
    }
  });

  it("CODEOWNERS covers the qualification observer, its suites and its trust file", () => {
    const owners = readFileSync(join(repoRoot, ".github/CODEOWNERS"), "utf8").split("\n");
    const paths = ["scripts/qualification-observe-command.mjs", "scripts/qualification-observation.mjs",
      "scripts/qualification-observer.mjs", "scripts/qualification-suites/", "scripts/qualification-trust.json",
      "deploy/qualification-child.mjs", "deploy/qualification-observer.sudoers",
      "scripts/qualification-resolution-recorder.mjs"];
    const covered = (lines: string[]) => paths.every(path => lines.includes(`/${path} @randomblocker`));
    expect(covered(owners)).toBe(true);
    for (const path of paths) expect(covered(owners.filter(line => !line.startsWith(`/${path} `))), path).toBe(false);
  });

  it("CODEOWNERS covers the release admission script", () => {
    const owners = readFileSync(join(repoRoot, ".github/CODEOWNERS"), "utf8").split("\n");
    expect(owners).toContain("/scripts/admit-qualified-release.mjs @randomblocker");
  });

  it("CODEOWNERS covers the dependency audit script", () => {
    const owners = readFileSync(join(repoRoot, ".github/CODEOWNERS"), "utf8").split("\n");
    expect(owners).toContain("/scripts/release-dependency-audit.mjs @randomblocker");
  });
});

// The release suite is run either through its npm script or by `node --test` over the release test glob. Words may be
// separated by any run of spaces, tabs or backslash-continued line breaks. npm options may come before or after `run` (or
// `run-script`), and Node options before `--test`; an option may be followed by its value as a separate word.
const GAP = String.raw`(?:[ \t]|\\\n)+`;
const OPTIONS = String.raw`(?:-\S+${GAP}(?:[^-\s]\S*${GAP})?)*`;
const RELEASE_SUITE = new RegExp(
  String.raw`npm${GAP}${OPTIONS}run(?:-script)?${GAP}${OPTIONS}release:(?:qualification:)?test(?![:\w-])` +
    String.raw`|node${GAP}${OPTIONS}--test\b(?:[^\n]|\\\n)*test\/scripts\/release-\*\.test\.mjs`,
  "u",
);
const CLEAN_TREE_AND_BUILDS = [
  "test ! -e dist", "test ! -e packages/dacs-node/dist", "test ! -e packages/create-dacs-agent/dist",
  "npm run build", "npm run host:build", "npm run generator:build",
];
const workflowFiles = () => readdirSync(workflowsDirectory).filter((name) => name.endsWith(".yml"));
const readWorkflows = () => Object.fromEntries(workflowFiles().map((file) => [file, readWorkflow(join(workflowsDirectory, file))]));

// Every job, in any workflow file (reusable ones included), that runs the release suite, with the steps before that run.
function releaseSuiteCallers(workflows: Record<string, Workflow>) {
  return Object.entries(workflows).flatMap(([file, workflow]) => Object.entries(workflow.jobs).flatMap(([id, job]) => {
    const steps = job.steps ?? [];
    const suiteAt = steps.findIndex((step) => RELEASE_SUITE.test(step.run ?? ""));
    return suiteAt < 0 ? [] : [{ name: `${file}:${id}`, before: steps.slice(0, suiteAt) }];
  }));
}

// A step with its own condition would skip the check on some run.
const hasCleanTreeAndBuilds = (before: Step[]) => isInOrder(commandsOf(before), CLEAN_TREE_AND_BUILDS)
  && before.filter((step) => CLEAN_TREE_AND_BUILDS.some((command) => (step.run ?? "").includes(command)))
    .every((step) => step.if === undefined);

const checkedSteps = CLEAN_TREE_AND_BUILDS.map((run): Step => ({ run }));
const jobRunning = (run: string, before: Step[] = []): Workflow => ({ jobs: { check: { steps: [...before, { run }] } } });
const RELEASE_GLOB_RUN = "node --test --test-concurrency=1 test/scripts/release-*.test.mjs";

describe("every workflow", () => {
  it("a job that runs the release test glob with node --test is a release-suite caller", () => {
    const callers = releaseSuiteCallers({ "direct.yml": jobRunning(RELEASE_GLOB_RUN) });
    expect(callers.map((caller) => caller.name)).toEqual(["direct.yml:check"]);
  });

  it("a release test glob run written across backslash-continued lines is a release-suite caller", () => {
    const continued = "node --test --test-concurrency=1 \\\n  test/scripts/release-*.test.mjs";
    const callers = releaseSuiteCallers({ "continued.yml": jobRunning(continued) });
    expect(callers.map((caller) => caller.name)).toEqual(["continued.yml:check"]);
  });

  it("a release test glob run with Node options before --test, or extra spaces, is a release-suite caller", () => {
    const callers = releaseSuiteCallers({
      "options.yml": jobRunning("node --no-warnings --test test/scripts/release-*.test.mjs"),
      "spaces.yml": jobRunning("node  --test   test/scripts/release-*.test.mjs"),
      "npm.yml": jobRunning("npm  run release:test"),
    });
    expect(callers.map((caller) => caller.name)).toEqual(["options.yml:check", "spaces.yml:check", "npm.yml:check"]);
  });

  it.each([
    "npm run --silent release:test",
    "npm --silent run release:test",
    "npm --prefix . run release:test",
    "npm run --prefix . release:test",
    "npm run-script release:test",
    "node --import tsx --test test/scripts/release-*.test.mjs",
    "node --no-warnings --import tsx --test test/scripts/release-*.test.mjs",
  ])("`%s` is a release-suite caller", (run) => {
    expect(releaseSuiteCallers({ "form.yml": jobRunning(run) }).map((caller) => caller.name)).toEqual(["form.yml:check"]);
  });

  it.each([
    "npm run --silent release:test:native",
    "npm --prefix . run release:check",
    "node --import tsx --test test/scripts/registry-*.test.mjs",
  ])("`%s` is not a release-suite caller", (run) => {
    expect(releaseSuiteCallers({ "form.yml": jobRunning(run) })).toEqual([]);
  });

  it("release:test:native and a single named release test file are not release-suite callers", () => {
    expect(releaseSuiteCallers({
      "native.yml": jobRunning("npm run release:test:native"),
      "single.yml": jobRunning("node --test test/scripts/release-workflow.test.mjs"),
    })).toEqual([]);
  });

  it("a release-suite caller without the clean-tree check and builds is reported, and one with them is accepted", () => {
    const [unchecked] = releaseSuiteCallers({ "direct.yml": jobRunning(RELEASE_GLOB_RUN) });
    expect(hasCleanTreeAndBuilds(unchecked?.before ?? [])).toBe(false);
    const [checked] = releaseSuiteCallers({ "direct.yml": jobRunning(RELEASE_GLOB_RUN, checkedSteps) });
    expect(hasCleanTreeAndBuilds(checked?.before ?? [])).toBe(true);
  });

  it("a job in a reusable workflow that runs the release test glob is checked like any other job", () => {
    const callers = releaseSuiteCallers({
      "caller.yml": { jobs: { suites: { uses: "./.github/workflows/reusable.yml" } } },
      "reusable.yml": jobRunning(RELEASE_GLOB_RUN),
    });
    expect(callers.map((caller) => caller.name)).toEqual(["reusable.yml:check"]);
    expect(hasCleanTreeAndBuilds(callers[0]?.before ?? [])).toBe(false);
  });

  it("in every workflow job that runs release:test or release:qualification:test, or the release test glob with node --test, a clean-tree check and the three builds run first in that job; package-artifact's release-packages job does so on all three matrix legs", () => {
    const callers = releaseSuiteCallers(readWorkflows());
    for (const caller of callers) expect(hasCleanTreeAndBuilds(caller.before), caller.name).toBe(true);
    expect(callers.map((caller) => caller.name)).toContain("package-artifact.yml:release-packages");
    expect(callers.map((caller) => caller.name)).toContain("publish-prerelease-gated.yml:verify");
    const legs = readWorkflow(join(workflowsDirectory, "package-artifact.yml")).jobs["release-packages"]?.strategy?.matrix?.["node-version"];
    expect(legs).toEqual(["20.19.0", "22.22.2", "24.15.0"]);
  });

  it("in every workflow, each step that runs the kit's tests is `npm run seller:test` and none runs an inline node command over `packages/dacs-seller/test/*`; `ci.yml` holds exactly one such step; no kit test asserts the removed inline command in a workflow text", () => {
    const kitTestLine = /seller:test|run-seller-tests|dacs-seller\/test/u;
    for (const file of workflowFiles()) {
      for (const job of Object.values(readWorkflow(join(workflowsDirectory, file)).jobs)) {
        for (const step of job.steps ?? []) {
          for (const line of commandsOf([step]).filter((command) => kitTestLine.test(command))) {
            expect(line, file).toBe("npm run seller:test");
          }
        }
      }
    }
    const ciSteps = Object.values(readWorkflow(join(workflowsDirectory, "ci.yml")).jobs).flatMap((job) => job.steps ?? []);
    expect(ciSteps.filter((step) => commandsOf([step]).includes("npm run seller:test"))).toHaveLength(1);
    const kitTests = join(repoRoot, "packages/dacs-seller/test");
    for (const name of readdirSync(kitTests).filter((file) => file.endsWith(".test.mjs"))) {
      const source = readFileSync(join(kitTests, name), "utf8");
      expect(source, name).not.toMatch(/assert\.(?:match|ok|equal)\([^\n]*run: node[^\n]*dacs-seller\/test/u);
    }
  });
});

// Release admission in the publish job. The `Admit qualified release` step runs the real command in a checkout that is its own
// git repository, on a fresh copy of a release set built with real archives, as a re-run job gets a fresh runner. The test hook
// (helpers/admission-hook.mjs) replaces the node reader, strict consume and graph admission as each run's plan says, and
// records every call. A step that passes is followed by stand-ins for the audit, upload and publish steps, recorded by name.
const QUALIFIED_ADMISSION_STEP = "Admit qualified release";
const VERIFY_STEP = "Verify package lifecycle and exact release set";
const AUDIT_STEP = "Audit the qualified dependency graphs";
const UPLOAD_STEP = "Upload exact reviewed release set";
const PUBLISH_STEP = "Publish or safely resume the exact release set";
const ADMISSION_COMMAND = "node scripts/admit-qualified-release.mjs --artifact-dir package-artifacts/release-set";
const STEP_ENVIRONMENT = {
  DACS_QUALIFICATION_MANIFEST: "${{ inputs.qualification_manifest }}",
  DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: "${{ inputs.qualification_manifest_sha256 }}",
  DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: "${{ vars.DACS_QUALIFICATION_MANIFEST_SHA256 }}",
};
const HOOK_REGISTER = join(repoRoot, "test/scripts/helpers/admission-hook-register.mjs");
const PINNED_NPM = "11.19.0";
const MEASURED_TOOLCHAIN = { node: process.version, npm: PINNED_NPM };
const EVIDENCE_LIMIT = 8 * 1024 * 1024;
const ARCHIVE_LIMIT = 16 * 1024 * 1024;
const NODE_READ_LIMIT_MS = 10_000;
// Each run is one cold child process; the refusal table makes about a hundred runs.
const RUN_TIMEOUT_MS = 60_000;
const TABLE_TIMEOUT_MS = 300_000;
// Real preparation, two real strict consumes (one building the driver from headers) and a refused run.
const CONSUME_INTEGRATION_TIMEOUT_MS = 1_500_000;
const COMMAND_RUN_SECONDS = 600;
const BOUNDED_RUN_TEST_TIMEOUT_MS = 30_000;
const WITHOUT_NATIVE_PACKAGES = ["@kynesyslabs/dacs", "@kynesyslabs/dacs-node", "@kynesyslabs/dacs-client"];
const CORE = POLICY_PACKAGES[0]?.name ?? "";
const NO_CALLS = [0, 0, 0];
const NODE_READ_ONLY = [1, 0, 0];
const EXPRESSION = /^\$\{\{\s*(inputs|vars)\.([A-Za-z0-9_]+)\s*\}\}$/u;
const EVIDENCE_UNREADABLE = "qualification_evidence_unreadable";
const SOURCE_MISMATCH = "qualification_source_mismatch";
const SBOM_CHANGED = "qualification_sbom_changed";

type HookPlan = { node?: string; consume?: string; graphs?: string; receipts?: Record<string, unknown> };
type ConsumedArchive = { name: string; tarball: string; files: string[]; releasable: boolean };
type HookEntry = {
  phase: string; deadlineMs?: number; outputDirectory?: string; receiptsDirectory?: string; archives?: ConsumedArchive[]; sourceRoot?: string;
  policyOfSetCheck?: boolean;
};
// `checkout`, `npmBin` (placed after the hook stubs on PATH, in place of the npm stub) and `environment` (merged last; it may
// not hold PATH) let a job run the command of another checkout with a real npm.
type JobOptions = {
  hook?: HookPlan | false; inputs?: Record<string, string>; vars?: Record<string, string | undefined>;
  runner?: Record<string, string | undefined>; npmVersion?: string; npmFails?: boolean; prepare?: (releaseSet: string) => void;
  checkout?: Checkout; npmBin?: string; environment?: Record<string, string>;
};
type JobRun = {
  status: number | null; stderr: string; codes: string[]; admitted: string[]; recorded: string[]; hook: HookEntry[]; scratchLeft: string[]; npmCalls: number;
};
type BoundedJobRun = JobRun & { timedOut: boolean; cause?: Error };
type JobSetup = { root: string; runnerTemp: string; log: string; npmLog: string; env: Record<string, string> };
type Archive = { name: string; version: string; integrity: string };
type LockEntry = { resolved?: string; optional?: boolean; inBundle?: boolean };
type Lock = { packages: Record<string, LockEntry> };
type ConsumeIntegrationWorld = {
  root: string; head: string; source: ReleaseSource; toolchain: { node: string; npm: string }; archives: (Archive & { bytes: Buffer })[];
  admitted: Archive[]; environment: Record<string, string>; npmBin: string; npmCli: string; preparationNpmCalls: { npm: string; args: string[] }[];
  gitResolution: string;
  consume(scratch: string, outputDirectory: string): Promise<void>;
  receiptGraphs(outputDirectory: string): Promise<{ graphs: Record<string, string>; lockBytes: Record<string, Buffer> }>;
  serveBuiltDriver(consumer: string): Promise<void>;
  takeNpmCalls(): string[][]; npmGroups(): number[]; takeRequests(): Promise<{ method: string; path: string }[]>; failures(): Promise<string[]>;
  close(): Promise<void>;
};
type ConsumeIntegrationModule = {
  createConsumeIntegrationWorld(directory: string): Promise<ConsumeIntegrationWorld>;
  installedEntries(lock: Lock, admitted: Archive[]): [string, LockEntry][];
  assertEnvironmentFits(variables: Record<string, string>): void;
};
type World = { releaseSet: string; manifest: QualificationManifest; archives: { name: string; filename: string }[] };
type Checkout = { root: string; head: string; source: ReleaseSource };
type AdmissionResult = { ok: boolean; codes?: string[]; manifestSha256?: string };
type DirectArtifact = { definition: { name: string }; manifest: { name: string }; tarball: string; files: string[]; releasable: boolean };
type AdmissionModule = { admitDispatchedRelease(input: Record<string, unknown>): Promise<AdmissionResult> };
type QualificationModule = { admitQualifiedRelease(input: Record<string, unknown>): Promise<AdmissionResult> };
type NodeFixtureModule = { createReleaseNodeFixture(): Promise<{ expectedNode: NodeFields }> };
type RefusalRow = {
  label: string; code: string; calls?: number[]; set?: Partial<ReleaseSetOptions>; mutate?: ManifestOptions["mutate"];
  job?: (world: World) => JobOptions;
};

// The scripts are plain JavaScript, which the strict TypeScript project loads by path rather than by a static import.
const admissionModulePath = "../../scripts/admit-qualified-release.mjs";
const qualificationModulePath = "../../scripts/qualification-manifest.mjs";
const releaseChecksModulePath = "../../scripts/release-checks.mjs";
const nodeFixturePath = "../helpers/release-node-fixture.mjs";
const consumeIntegrationPath = "./fixtures/release-consume-integration.mjs";
const loadAdmission = async (): Promise<AdmissionModule> => import(admissionModulePath);
const loadConsumeIntegration = async (): Promise<ConsumeIntegrationModule> => import(consumeIntegrationPath);

let admissionRoot: string;
let checkout: Checkout;
let expectedNode: NodeFields;
let reviewed: World;
let worldCount = 0;

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the fixture has no ${what}`);
  return value;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

const measuredSource = (root: string): ReleaseSource => ({ commit: git(root, "rev-parse", "HEAD"), tree: git(root, "rev-parse", "HEAD^{tree}"),
  lockfileSha256: sha256Hex(readFileSync(join(root, "package-lock.json"))) });

// A git repository holding the real scripts, package.json and lock, committed once; dist, packages and node_modules are links.
function isolatedCheckout(root: string): Checkout {
  mkdirSync(root);
  cpSync(join(repoRoot, "scripts"), join(root, "scripts"), { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(repoRoot, file), join(root, file));
  for (const link of ["dist", "packages", "node_modules"]) symlinkSync(join(repoRoot, link), join(root, link));
  writeFileSync(join(root, ".gitignore"), "/dist\n/packages\n/node_modules\n/package-artifacts/\n");
  const policyPath = join(root, "scripts/release-policy.json");
  writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(readFileSync(policyPath, "utf8")), seller: "TEST-seller", sellerOrigin: "https://seller.test" }));
  git(root, "init", "--quiet");
  git(root, "add", "--all");
  git(root, "commit", "--quiet", "--message", "release admission checkout");
  return { root, head: git(root, "rev-parse", "HEAD"), source: measuredSource(root) };
}

function buildWorld(options: { set?: Partial<ReleaseSetOptions>; mutate?: ManifestOptions["mutate"]; source?: ReleaseSource } = {}): World {
  worldCount += 1;
  const source = options.source ?? checkout.source;
  const set = buildReleaseSet(join(admissionRoot, `release-set-${worldCount}`), { source, toolchain: MEASURED_TOOLCHAIN, ...options.set });
  const manifest = buildQualificationManifest(set, { node: expectedNode, source, toolchain: MEASURED_TOOLCHAIN, mutate: options.mutate });
  return { releaseSet: set.directory, manifest, archives: set.archives.map(({ name, filename }) => ({ name, filename })) };
}

const releaseSetCopy = (root = checkout.root) => join(root, "package-artifacts/release-set");
const admissionStep = () => required(publishSteps.find((step) => step.name === QUALIFIED_ADMISSION_STEP), "admission step");
const coreArchive = (world: World) => required(world.archives[0], "core archive").filename;
const manifestEnvironment = ({ manifest }: World) => ({ DACS_QUALIFICATION_MANIFEST: manifest.text,
  DACS_QUALIFICATION_MANIFEST_INPUT_SHA256: manifest.sha256, DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: manifest.sha256 });
const dispatchOf = (text: string, sha256 = sha256Hex(text)) => ({
  inputs: { qualification_manifest: text, qualification_manifest_sha256: sha256 }, vars: { DACS_QUALIFICATION_MANIFEST_SHA256: sha256 },
});
const startedRecently = () => String(Date.now() - 1000);

// The step's `env:` with each `${{ inputs.* }}` and `${{ vars.* }}` replaced as GitHub does: an unset one is empty.
function stepEnvironment(step: Step, inputs: Record<string, string>, vars: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => {
    const match = EXPRESSION.exec(value);
    if (match === null) throw new Error(`${name} is not one dispatch input or variable`);
    const key = match[2] ?? "";
    return [name, (match[1] === "inputs" ? inputs[key] : vars[key]) ?? ""];
  }));
}

// The steps that run after a passing admission step; none has a condition (checked below), so a failing one runs none.
const stepsAfterAdmission = () => publishSteps.slice(publishSteps.indexOf(admissionStep()) + 1).map((step) => step.name ?? "");

// A fresh copy of the release set in the job's checkout, the hook plan, the stubs and the step's environment.
function setUpPublishJob(world: World, options: JobOptions): JobSetup {
  const run = realpathSync(mkdtempSync(join(tmpdir(), "dacs-admission-run-")));
  scratch.push(run);
  const jobCheckout = options.checkout ?? checkout;
  rmSync(join(jobCheckout.root, "package-artifacts"), { recursive: true, force: true });
  cpSync(world.releaseSet, releaseSetCopy(jobCheckout.root), { recursive: true });
  options.prepare?.(releaseSetCopy(jobCheckout.root));
  const runnerTemp = join(run, "runner-temp"), log = join(run, "hook.log"), plan = join(run, "plan.json");
  mkdirSync(runnerTemp);
  writeFileSync(log, "");
  writeFileSync(plan, JSON.stringify({ node: "fixture", consume: "write-receipts", graphs: "real", receipts: world.manifest.receiptLocks, log,
    ...(options.hook || {}) }));
  const npmLog = join(run, "npm.log");
  const stubs: Record<string, string> = options.npmBin !== undefined ? {}
    : { npm: `echo call >> ${shellQuote(npmLog)}\n${options.npmFails ? "exit 1" : `echo ${options.npmVersion ?? PINNED_NPM}`}` };
  if (options.hook !== false) stubs.node = `exec ${shellQuote(process.execPath)} --import ${shellQuote(HOOK_REGISTER)} "$@"`;
  // The stubs (the hook's node) come first; a real npm directory goes right after them.
  const [stubDirectory = "", ...restOfPath] = stubBin(run, stubs).split(delimiter);
  const path = options.npmBin === undefined ? [stubDirectory, ...restOfPath] : [stubDirectory, options.npmBin, ...restOfPath];
  if (options.environment !== undefined && Object.hasOwn(options.environment, "PATH")) throw new Error("a job environment may not set PATH");
  const dispatch = dispatchOf(world.manifest.text, world.manifest.sha256);
  const environment = {
    ...stepEnvironment(admissionStep(), { ...dispatch.inputs, ...options.inputs }, { ...dispatch.vars, ...options.vars }),
    PATH: path.join(delimiter), GITHUB_SHA: jobCheckout.head, RUNNER_TEMP: runnerTemp,
    DACS_PUBLISH_JOB_STARTED_AT: startedRecently(), DACS_ADMISSION_HOOK_PLAN: plan, ...options.runner, ...options.environment,
  };
  const env = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return { root: jobCheckout.root, runnerTemp, log, npmLog, env };
}

function publishJobResult(setup: JobSetup, result: { status: number | null; stdout: string; stderr: string }): JobRun {
  const lines = (text: string, prefix: string) => text.split("\n").filter((line) => line.startsWith(prefix));
  return {
    status: result.status, stderr: result.stderr,
    codes: lines(result.stderr, "qualification refused: ").map((line) => line.split(" ")[2] ?? ""),
    admitted: lines(result.stdout, "qualification admitted: "),
    recorded: result.status === 0 ? stepsAfterAdmission() : [],
    hook: readFileSync(setup.log, "utf8").split("\n").filter((line) => line !== "").map((line): HookEntry => JSON.parse(line)),
    scratchLeft: readdirSync(setup.runnerTemp),
    npmCalls: existsSync(setup.npmLog) ? readFileSync(setup.npmLog, "utf8").split("\n").filter((line) => line !== "").length : 0,
  };
}

const admissionStepArguments = () => ["-e", "-c", workflowStepScript(QUALIFIED_ADMISSION_STEP, gatedPath)];

function runPublishJob(world: World, options: JobOptions = {}): JobRun {
  const setup = setUpPublishJob(world, options);
  return publishJobResult(setup, runBash(admissionStepArguments(), { cwd: setup.root, env: setup.env }));
}

// The same job with the step in a process group of its own, ended at `seconds`; the environment's size is checked first.
async function runPublishJobBounded(world: World, options: JobOptions, seconds: number): Promise<BoundedJobRun> {
  const setup = setUpPublishJob(world, options);
  (await loadConsumeIntegration()).assertEnvironmentFits({ HOME: setup.root, ...setup.env });
  const result = await runBashBounded(admissionStepArguments(), { cwd: setup.root, env: setup.env, seconds });
  return { ...publishJobResult(setup, result), timedOut: result.timedOut, cause: result.cause };
}

const phaseCounts = (run: JobRun) => ["node", "consume", "graphs"].map((phase) => run.hook.filter((entry) => entry.phase === phase).length);

// The recorded strict consume call got the admitted checkout as its source root and the very policy object the strict set
// check used.
function expectPolicyForwarded(run: JobRun) {
  const consumed = run.hook.find((entry) => entry.phase === "consume");
  expect(consumed?.sourceRoot).toBe(checkout.root);
  expect(consumed?.policyOfSetCheck).toBe(true);
  expect(consumed?.outputDirectory).toBe(join(releaseSetCopy(), "consumer-receipts"));
}

function expectAdmitted(run: JobRun, world: World, label: string) {
  expect(run.admitted, `${label}\n${run.stderr}`).toEqual([`qualification admitted: manifest ${world.manifest.sha256}`]);
  expect(run.recorded, label).toEqual([AUDIT_STEP, UPLOAD_STEP, PUBLISH_STEP]);
  expect(run.scratchLeft, label).toEqual([]);
}

function expectRefusedBeforeUpload(run: JobRun, code: string, label: string) {
  expect(run.status, label).not.toBe(0);
  expect(run.codes, `${label}\n${run.stderr}`).toEqual([code]);
  expect(run.admitted, label).toEqual([]);
  expect(run.recorded, label).toEqual([]);
  expect(run.scratchLeft, label).toEqual([]);
}

// The error code an action throws, or undefined when it does not throw.
function thrownCode(action: () => unknown) {
  try { action(); } catch (error) { return error instanceof Error && "code" in error ? error.code : "an error without a code"; }
  return undefined;
}

const requestPath = (path: string) => decodeURIComponent(new URL(path, "http://127.0.0.1/").pathname);
const sha512Hex = (path: string) => createHash("sha512").update(readFileSync(path)).digest("hex");

// The receipt the real strict consume wrote for `phase`.
function consumeReceipt(receipts: string, phase: string): { artifacts: { name: string; version: string; sha512: string }[] } {
  return JSON.parse(readFileSync(join(receipts, phase, "receipt.json"), "utf8"));
}

const packedFiles = (tarball: string) => execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).trim().split("\n")
  .map((path) => path.slice("package/".length));
const consumedArchives = (world: World, directory: string): ConsumedArchive[] => world.archives.map(({ name, filename }) => (
  { name, tarball: join(directory, filename), files: packedFiles(join(directory, filename)), releasable: true }));
const recordOf = (records: ResultRecord[], kind: string) => required(records.find((record) => record.kind === kind), `${kind} result`);
const coreEntry = (provenance: Provenance) => required(provenance.packages[CORE], "core provenance");
const onCorePackage = (edit: (manifest: PackageManifest, files: Record<string, string>) => void): ReleaseSetOptions["editPackage"] =>
  (name, manifest, files) => { if (name === CORE) edit(manifest, files); };
const onCoreSbom = (edit: (sbom: Sbom) => void): ReleaseSetOptions["editSbom"] => (name, sbom) => { if (name === CORE) edit(sbom); };

// The manifest text with its first result bound to another core archive integrity, its content hash recomputed.
function withOtherArchiveBinding(text: string) {
  const manifest: { results: { record: { bindings: { archives: { integrity: string }[] } }; contentSha256: string }[] } = JSON.parse(text);
  const result = required(manifest.results[0], "result");
  required(result.record.bindings.archives[0], "bound archive").integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
  result.contentSha256 = sha256Hex(canonicalize(result.record));
  return canonicalize(manifest);
}

const SBOM_IDENTITY_EDITS: [string, (sbom: Sbom) => void][] = [
  ["another subject name", (sbom) => { sbom.metadata.component.name = "@kynesyslabs/dacs-other"; }],
  ["another subject version", (sbom) => { sbom.metadata.component.version = "0.0.1"; }],
  ["another subject SHA-512", (sbom) => { sbom.metadata.component.hashes = [{ alg: "SHA-512", content: "ab".repeat(64) }]; }],
  ["no subject SHA-512", (sbom) => { delete sbom.metadata.component.hashes; }],
  ["npm's synthetic consumer as its root", (sbom) => {
    sbom.components.push(sbom.metadata.component);
    sbom.metadata.component = { "bom-ref": "dacs-core-sbom-root@0.0.1", type: "library", name: "sbom-core", version: sbom.metadata.component.version };
  }],
];
const NODE_REFUSALS = ["qualification_node_unverified", "qualification_node_unavailable", "qualification_node_timeout", "qualification_node_fixture"];

// One row per refusal the command can print, each from one change to the reviewed world or the job.
const refusalRows = (): RefusalRow[] => [
  { label: "an absent job start time", code: "qualification_node_timeout", job: () => ({ runner: { DACS_PUBLISH_JOB_STARTED_AT: undefined } }) },
  { label: "a job start time that is not decimal", code: "qualification_node_timeout", job: () => ({ runner: { DACS_PUBLISH_JOB_STARTED_AT: "17e11" } }) },
  { label: "a job start time in the future", code: "qualification_node_timeout",
    job: () => ({ runner: { DACS_PUBLISH_JOB_STARTED_AT: String(Date.now() + 60 * 60_000) } }) },
  { label: "a job start time whose budget is spent", code: "qualification_node_timeout",
    job: () => ({ runner: { DACS_PUBLISH_JOB_STARTED_AT: String(Date.now() - 50 * 60_000) } }) },
  { label: "no RUNNER_TEMP", code: "qualification_input_invalid", job: () => ({ runner: { RUNNER_TEMP: undefined } }) },
  { label: "a consumer-receipts directory already in the release set", code: "qualification_input_invalid", calls: NODE_READ_ONLY,
    job: () => ({ prepare: (set) => mkdirSync(join(set, "consumer-receipts")) }) },
  { label: "no protected manifest digest", code: "qualification_manifest_digest_missing",
    job: () => ({ vars: { DACS_QUALIFICATION_MANIFEST_SHA256: undefined } }) },
  { label: "a protected digest of other bytes", code: "qualification_manifest_digest_mismatch",
    job: () => ({ vars: { DACS_QUALIFICATION_MANIFEST_SHA256: sha256Hex("TEST-other manifest") } }) },
  { label: "a manifest outside the schema with matching digests", code: "manifest_malformed", job: () => dispatchOf("{}") },
  { label: "a result bound to other archive integrity with coherent hashes", code: "manifest_result_binding_mismatch",
    job: (world) => dispatchOf(withOtherArchiveBinding(world.manifest.text)) },
  { label: "a linked provenance file", code: EVIDENCE_UNREADABLE, job: () => ({ prepare: (set) => {
    renameSync(join(set, "release-provenance.json"), join(set, "../provenance-target.json"));
    symlinkSync(join(set, "../provenance-target.json"), join(set, "release-provenance.json"));
  } }) },
  { label: "a missing SBOM file", code: EVIDENCE_UNREADABLE, job: () => ({ prepare: (set) => unlinkSync(join(set, "core.cdx.json")) }) },
  { label: "an oversized provenance file", code: EVIDENCE_UNREADABLE,
    job: () => ({ prepare: (set) => writeFileSync(join(set, "release-provenance.json"), Buffer.alloc(EVIDENCE_LIMIT + 1, " ")) }) },
  { label: "an oversized SBOM file", code: EVIDENCE_UNREADABLE,
    job: () => ({ prepare: (set) => writeFileSync(join(set, "core.cdx.json"), Buffer.alloc(EVIDENCE_LIMIT + 1, " ")) }) },
  { label: "an oversized archive", code: EVIDENCE_UNREADABLE,
    job: (world) => ({ prepare: (set) => writeFileSync(join(set, coreArchive(world)), Buffer.alloc(ARCHIVE_LIMIT + 1)) }) },
  { label: "a provenance file that is not JSON", code: EVIDENCE_UNREADABLE,
    job: () => ({ prepare: (set) => writeFileSync(join(set, "release-provenance.json"), "not json\n") }) },
  { label: "an archive with a member outside package/", code: EVIDENCE_UNREADABLE, job: (world) => ({ prepare: (set) =>
    writeFileSync(join(set, coreArchive(world)), gzipSync(tarArchive([{ name: "other/package.json", body: "{}" }]))) }) },
  { label: "an archive named with ../", code: EVIDENCE_UNREADABLE,
    set: { editProvenance: (provenance) => { coreEntry(provenance).filename = `../${coreEntry(provenance).filename}`; } } },
  { label: "a packed manifest the strict validator refuses", code: "qualification_consume_failed", calls: NODE_READ_ONLY,
    set: { editPackage: onCorePackage((manifest) => { delete manifest.exports["./wire"]; }) } },
  { label: "a strict consume failure", code: "qualification_consume_failed", calls: [1, 1, 0], job: () => ({ hook: { consume: "throw" } }) },
  { label: "another workflow commit", code: SOURCE_MISMATCH, job: () => ({ runner: { GITHUB_SHA: sha256Hex("TEST-other commit").slice(0, 40) } }) },
  { label: "provenance of another lock", code: "qualification_lockfile_changed",
    set: { editProvenance: (provenance) => { provenance.source.lockfileSha256 = sha256Hex("TEST-other lock"); } } },
  { label: "another measured npm", code: "qualification_toolchain_mismatch", job: () => ({ npmVersion: "11.18.0" }) },
  { label: "a readable archive whose recorded digests are stale", code: "qualification_archive_changed", job: (world) => {
    const rebuilt = buildWorld({ set: { editPackage: onCorePackage((_, files) => { files["README.md"] = "rebuilt\n"; }) } });
    return { prepare: (set) => copyFileSync(join(rebuilt.releaseSet, coreArchive(world)), join(set, coreArchive(world))) };
  } },
  { label: "a packed manifest with another name", code: "qualification_package_mismatch",
    set: { editPackage: onCorePackage((manifest) => { manifest.name = "@kynesyslabs/dacs-renamed"; }) } },
  { label: "a changed SBOM file", code: SBOM_CHANGED, job: () => ({ prepare: (set) => appendFileSync(join(set, "core.cdx.json"), "\n") }) },
  { label: "a removed required result", code: "qualification_result_missing",
    mutate: (_, records) => { records.splice(records.indexOf(recordOf(records, "r1")), 1); } },
  { label: "a failed required result", code: "qualification_result_failed",
    mutate: (_, records) => { Object.assign(recordOf(records, "r1"), { status: "failed", cause: "TEST-failed run" }); } },
  { label: "a plugin result bound to no plugin graph", code: "qualification_result_binding_mismatch",
    mutate: (_, records) => { delete recordOf(records, "plugin-regression:http-mcp").bindings.graphs["plugin:http-mcp"]; } },
  { label: "a result under fixture authority", code: "qualification_result_fixture",
    mutate: (_, records) => { recordOf(records, "r2").authority = "fixture"; } },
  { label: "another chain identity", code: "qualification_chain_mismatch", mutate: (manifest) => { manifest.node.chainIdentity = "TEST-other chain"; } },
  ...NODE_REFUSALS.map((code): RefusalRow => ({ label: `a node read refused with ${code}`, code, calls: NODE_READ_ONLY,
    job: () => ({ hook: { node: `throws:${code}` } }) })),
  { label: "a serving node that drifted from the manifest", code: "qualification_node_drift", calls: NODE_READ_ONLY, job: () => ({ hook: { node: "drift" } }) },
  { label: "a consumed graph that differs from the manifest", code: "qualification_dependency_graph_changed", calls: [1, 1, 1], job: (world) => {
    const native = required(world.manifest.receiptLocks["with-native"], "native receipt");
    return { hook: { receipts: { "without-native": native, "with-native": native } } };
  } },
  { label: "a receipt lock with no installed entry", code: "graph_lock_malformed", calls: [1, 1, 1],
    job: (world) => ({ hook: { receipts: { ...world.manifest.receiptLocks, "without-native": { packages: {} } } } }) },
  { label: "two results of one kind and none of another", code: "qualification_result_missing",
    mutate: (_, records) => { recordOf(records, "r2").kind = "r1"; } },
  ...SBOM_IDENTITY_EDITS.map(([label, edit]): RefusalRow => ({ label: `an SBOM with ${label}`, code: SBOM_CHANGED,
    set: { editSbom: onCoreSbom(edit) } })),
  { label: "provenance from a preparation run", code: SOURCE_MISMATCH, set: { editProvenance: (provenance) => { provenance.admission = "preparation"; } } },
  { label: "provenance of an unclean source", code: SOURCE_MISMATCH, set: { editProvenance: (provenance) => { provenance.source.clean = false; } } },
];

describe("release admission in the gated publish workflow", () => {
  beforeAll(async () => {
    admissionRoot = realpathSync(mkdtempSync(join(tmpdir(), "dacs-admission-")));
    checkout = isolatedCheckout(join(admissionRoot, "checkout"));
    const { createReleaseNodeFixture }: NodeFixtureModule = await import(nodeFixturePath);
    expectedNode = (await createReleaseNodeFixture()).expectedNode;
    reviewed = buildWorld();
  }, RUN_TIMEOUT_MS);
  afterAll(() => { rmSync(admissionRoot, { recursive: true, force: true }); });

  it("every admission refusal stops the job before upload and publish; the publisher stub is never called", () => {
    for (const row of refusalRows()) {
      expectAdmitted(runPublishJob(reviewed), reviewed, `${row.label}: unmutated control`);
      const world = row.set === undefined && row.mutate === undefined ? reviewed : buildWorld({ set: row.set, mutate: row.mutate });
      const run = runPublishJob(world, row.job?.(world));
      expectRefusedBeforeUpload(run, row.code, row.label);
      expect(phaseCounts(run), row.label).toEqual(row.calls ?? NO_CALLS);
    }
  }, TABLE_TIMEOUT_MS);

  it("a spent job budget or an unusable start time refuses with the timeout code before the checkout is read, whatever the checkout is", () => {
    const starts: [string, string | undefined][] = [
      ["an absent start time", undefined], ["a start time that is not decimal", "17e11"],
      ["a start time in the future", String(Date.now() + 60 * 60_000)], ["a spent budget", String(Date.now() - 50 * 60_000)],
      ["a budget spent by one second", String(Date.now() - 43 * 60_000 - 1000)],
    ];
    const settings: [string, JobOptions][] = [
      ["a healthy checkout", {}], ["a failing npm", { npmFails: true }],
      ["a runner temp that cannot be written", { runner: { RUNNER_TEMP: "/dacs-admission-no-such-runner-temp" } }],
    ];
    for (const [label, startedAt] of starts) {
      for (const [setting, options] of settings) {
        const name = `${label}, ${setting}`;
        const run = runPublishJob(reviewed, { ...options, runner: { ...options.runner, DACS_PUBLISH_JOB_STARTED_AT: startedAt } });
        expectRefusedBeforeUpload(run, "qualification_node_timeout", name);
        expect(run.npmCalls, name).toBe(0);
        expect(phaseCounts(run), name).toEqual(NO_CALLS);
      }
    }
    for (const [mark, startedAt] of [["a recent start", startedRecently()], ["two minutes of budget left", String(Date.now() - 41 * 60_000)]]) {
      const run = runPublishJob(reviewed, { runner: { DACS_PUBLISH_JOB_STARTED_AT: startedAt } });
      expectAdmitted(run, reviewed, mark ?? "");
      expect(run.npmCalls, mark).toBe(1);
    }
  }, TABLE_TIMEOUT_MS);

  it("strict release admission runs on the exact five archives in the release set, not on a second build", async () => {
    const { admitDispatchedRelease } = await loadAdmission();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dacs-admission-direct-")));
    scratch.push(directory);
    const releaseSet = join(directory, "release-set"), workspace = join(directory, "scratch"), receipts = join(releaseSet, "consumer-receipts");
    cpSync(reviewed.releaseSet, releaseSet, { recursive: true });
    mkdirSync(workspace);
    type ConsumeOptions = { outputDirectory?: string; sourceRoot?: string; policy?: unknown };
    const calls: string[] = [], deadlines: number[] = [], consumed: ({ artifacts: DirectArtifact[] } & ConsumeOptions)[] = [];
    const result = await admitDispatchedRelease({
      env: { ...manifestEnvironment(reviewed), DACS_PUBLISH_JOB_STARTED_AT: startedRecently() }, artifactDir: releaseSet,
      source: { ...checkout.source, workflowCommit: checkout.head, seller: "TEST-seller", sellerOrigin: "https://seller.test",
        driverSha256: sha256Hex(readFileSync(join(checkout.root, "scripts/qualification-client-driver.mjs"))) }, toolchain: MEASURED_TOOLCHAIN, scratch: workspace, log: () => undefined,
      readNodeBuild: async ({ deadlineMs }: { deadlineMs: number }) => { calls.push("node"); deadlines.push(deadlineMs); return expectedNode; },
      consume: async (artifacts: DirectArtifact[], scratchPath: string, log: unknown, options: ConsumeOptions) => {
        calls.push("consume");
        consumed.push({ artifacts, ...options });
      },
      admitGraphs: async ({ receiptsDirectory }: { receiptsDirectory: string }) => { calls.push(`graphs ${receiptsDirectory}`); return {}; },
    });
    expect(result).toEqual({ ok: true, manifestSha256: reviewed.manifest.sha256, graphs: {} });
    expect(calls).toEqual(["node", "consume", `graphs ${receipts}`]);
    expect(consumed.map(({ outputDirectory }) => outputDirectory)).toEqual([receipts]);
    // The command passes strict consume the checkout it runs in and that checkout's own policy.
    const ownRoot = realpathSync(process.cwd());
    expect(consumed[0]?.sourceRoot).toBe(ownRoot);
    expect(consumed[0]?.policy).toEqual(JSON.parse(readFileSync(join(ownRoot, "scripts/release-policy.json"), "utf8")));
    expect(consumed[0]?.artifacts.map(({ definition, manifest, tarball, files, releasable }) => ({ name: definition.name, packedName: manifest.name,
      tarball, files, releasable }))).toEqual(consumedArchives(reviewed, releaseSet).map((archive) => ({ ...archive, packedName: archive.name })));
    expect(readdirSync(workspace)).toEqual([]);
    expect(readdirSync(releaseSet).sort()).toEqual([...readdirSync(reviewed.releaseSet), "consumer-receipts"].sort());
    expect(deadlines).toHaveLength(1);
    expect(Number.isSafeInteger(deadlines[0]) && (deadlines[0] ?? 0) > 0 && (deadlines[0] ?? 0) <= NODE_READ_LIMIT_MS).toBe(true);

    const { admitQualifiedRelease }: QualificationModule = await import(qualificationModulePath);
    for (const deadlineMs of [undefined, 0, -1]) {
      const reads: unknown[] = [];
      const refused = await admitQualifiedRelease({ manifest: reviewed.manifest.manifest, provenance: {}, archives: {}, sbomFiles: {},
        source: { ...checkout.source, workflowCommit: checkout.head }, toolchain: MEASURED_TOOLCHAIN, deadlineMs,
        readNodeBuild: async (options: unknown) => { reads.push(options); return expectedNode; } });
      expect(refused, String(deadlineMs)).toEqual({ ok: false, codes: ["qualification_node_timeout"], causes: {} });
      expect(reads, String(deadlineMs)).toEqual([]);
    }
  }, RUN_TIMEOUT_MS);

  it("the manifest input reaches the script through the environment; quotes and `$(…)` in it run nothing", () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dacs-admission-quoting-")));
    scratch.push(directory);
    const marker = join(directory, "marker"), received = join(directory, "received");
    const value = `{"q":"\\"'\`touch ${marker}\`"} $(touch ${marker}) ; touch ${marker}`;
    const PATH = stubBin(directory, { node: `printf '%s' "$DACS_QUALIFICATION_MANIFEST" > ${shellQuote(received)}` });
    const env = { ...stepEnvironment(admissionStep(), { qualification_manifest: value, qualification_manifest_sha256: "TEST-digest" }, {}), PATH };
    const result = runBash(["-e", "-c", workflowStepScript(QUALIFIED_ADMISSION_STEP, gatedPath)], { cwd: directory, env });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(received, "utf8")).toBe(value);

    const publish = required(publishSteps.find((step) => step.name === PUBLISH_STEP), "publish step");
    for (const step of [admissionStep(), publish]) {
      expect(step.run, step.name).not.toMatch(/inputs\.qualification_manifest|vars\.DACS_QUALIFICATION_MANIFEST_SHA256/u);
    }
    expect(publish.env).toMatchObject(STEP_ENVIRONMENT);
    expect(JSON.stringify(publish.env)).not.toMatch(/rpc|endpoint|observer|claim|did:/iu);
    for (const input of ["qualification_manifest", "qualification_manifest_sha256"]) {
      expect(gated.on?.workflow_dispatch?.inputs?.[input], input).toMatchObject({ required: true, type: "string" });
    }
  });

  it("the publisher step receives all reviewed manifest values through env", () => {
    const publish = required(publishSteps.find((step) => step.name === PUBLISH_STEP), "publish step");
    for (const [name, value] of Object.entries(STEP_ENVIRONMENT)) expect(publish.env?.[name], name).toBe(value);
    expect(publish.run).toMatch(/^node scripts\/publish-release-set\.mjs /mu);
    expect(publish.run).not.toContain("${{");
  });

  it("admission, strict consume and publish run in this order with no if: or continue-on-error", () => {
    const names = publishSteps.map((step) => step.name);
    const at = names.indexOf(QUALIFIED_ADMISSION_STEP);
    expect(names.filter((name) => name === QUALIFIED_ADMISSION_STEP)).toHaveLength(1);
    expect(names.slice(at - 1, at + 4)).toEqual([VERIFY_STEP, QUALIFIED_ADMISSION_STEP, AUDIT_STEP, UPLOAD_STEP, PUBLISH_STEP]);
    expect(Object.keys(admissionStep()).sort()).toEqual(["env", "name", "run"]);
    expect(admissionStep().env).toEqual(STEP_ENVIRONMENT);
    expect(admissionStep().run?.trim()).toBe(ADMISSION_COMMAND);
    for (const step of publishSteps.slice(at)) {
      expect(step.if, step.name).toBeUndefined();
      expect(step["continue-on-error"], step.name).toBeUndefined();
    }
    const run = runPublishJob(reviewed);
    expectAdmitted(run, reviewed, "the reviewed release set");
    expect([...run.hook.map((entry) => entry.phase), ...run.recorded]).toEqual(["node", "consume", "graphs", AUDIT_STEP, UPLOAD_STEP, PUBLISH_STEP]);
    for (const phase of ["without-native", "with-native"]) {
      expect(existsSync(join(releaseSetCopy(), "consumer-receipts", phase, "package-lock.json")), phase).toBe(true);
    }
  }, RUN_TIMEOUT_MS);

  it("a missing reviewed-digest environment variable refuses", () => {
    const cases: [string, string | undefined, string][] = [
      ["no protected variable", undefined, "qualification_manifest_digest_missing"],
      ["a protected variable for other bytes", sha256Hex("TEST-other reviewed manifest"), "qualification_manifest_digest_mismatch"],
    ];
    for (const [label, reviewedDigest, code] of cases) {
      const run = runPublishJob(reviewed, { vars: { DACS_QUALIFICATION_MANIFEST_SHA256: reviewedDigest } });
      expectRefusedBeforeUpload(run, code, label);
      expect(phaseCounts(run), label).toEqual(NO_CALLS);
    }
  }, RUN_TIMEOUT_MS);

  it("a rerun with the same inputs after an interrupted publish admits identically", () => {
    const first = runPublishJob(reviewed);
    expectAdmitted(first, reviewed, "first run, whose publish step is the one interrupted");
    expect(existsSync(join(releaseSetCopy(), "consumer-receipts"))).toBe(true);
    let receiptsBeforeRerun = true;
    const rerun = runPublishJob(reviewed, { prepare: (set) => { receiptsBeforeRerun = existsSync(join(set, "consumer-receipts")); } });
    expect(receiptsBeforeRerun).toBe(false);
    expectAdmitted(rerun, reviewed, "rerun");
    expect(rerun.admitted).toEqual(first.admitted);
    expect(rerun.hook.map((entry) => entry.phase)).toEqual(["node", "consume", "graphs"]);
  }, RUN_TIMEOUT_MS);

  it("the parsed workflow admission command runs the real CLI and refuses a missing reviewed digest before upload and publish", () => {
    const run = runPublishJob(reviewed, { hook: false, vars: { DACS_QUALIFICATION_MANIFEST_SHA256: undefined } });
    expectRefusedBeforeUpload(run, "qualification_manifest_digest_missing", "the real command without the hook");
    expect(run.stderr).toBe("qualification refused: qualification_manifest_digest_missing cause=QualificationManifestError\n");
  }, RUN_TIMEOUT_MS);

  it("the real CLI guard rejects invalid arguments and carries an export refusal to a nonzero exit without an admitted summary", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dacs-admission-cli-")));
    scratch.push(directory);
    const runnerTemp = join(directory, "runner-temp");
    mkdirSync(runnerTemp);
    rmSync(join(checkout.root, "package-artifacts"), { recursive: true, force: true });
    cpSync(reviewed.releaseSet, releaseSetCopy(), { recursive: true });
    const withoutReviewed = { ...manifestEnvironment(reviewed), DACS_QUALIFICATION_MANIFEST_REVIEWED_SHA256: "", DACS_PUBLISH_JOB_STARTED_AT: startedRecently() };
    const command = (args: string[]) => spawnSync(process.execPath, ["scripts/admit-qualified-release.mjs", ...args], { cwd: checkout.root, encoding: "utf8",
      env: { PATH: stubBin(directory, { npm: `echo ${PINNED_NPM}` }), HOME: directory, RUNNER_TEMP: runnerTemp, GITHUB_SHA: checkout.head, ...withoutReviewed } });
    for (const args of [["--artifact-dir"], ["--artifact-dir", ""], ["--release-set", "package-artifacts/release-set"],
      ["--artifact-dir", "package-artifacts/release-set", "--strict"], ["--artifact-dir", "package-artifacts/release-set", "--artifact-dir", "other"]]) {
      const refused = command(args);
      expect(refused.status, args.join(" ")).toBe(1);
      expect(refused.stderr, args.join(" ")).toBe("qualification refused: qualification_input_invalid\n");
      expect(refused.stdout, args.join(" ")).toBe("");
    }

    const { admitDispatchedRelease } = await loadAdmission();
    const ports: string[] = [];
    const result = await admitDispatchedRelease({ env: withoutReviewed, artifactDir: releaseSetCopy(),
      source: { ...checkout.source, workflowCommit: checkout.head }, toolchain: MEASURED_TOOLCHAIN, scratch: directory, log: () => undefined,
      readNodeBuild: async () => { ports.push("node"); return expectedNode; }, consume: async () => { ports.push("consume"); },
      admitGraphs: async () => { ports.push("graphs"); return {}; } });
    expect(result).toMatchObject({ ok: false, codes: ["qualification_manifest_digest_missing"] });
    expect(ports).toEqual([]);
    const refused = command(["--artifact-dir", "package-artifacts/release-set"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe("qualification refused: qualification_manifest_digest_missing cause=QualificationManifestError\n");
    expect(refused.stdout).toBe("");
  }, RUN_TIMEOUT_MS);

  it("the parsed workflow admission command runs the real CLI through successful admission, consume and graph gates before upload and publish", () => {
    const run = runPublishJob(reviewed, { hook: { node: "fixture", consume: "record", graphs: "record" } });
    expect(run.status, run.stderr).toBe(0);
    expectAdmitted(run, reviewed, "the reviewed release set");
    const receipts = join(releaseSetCopy(), "consumer-receipts");
    expect(run.hook.map((entry) => entry.phase)).toEqual(["node", "consume", "graphs"]);
    const [node, consumed, graphs] = run.hook;
    expect(node?.deadlineMs).toBeGreaterThan(0);
    expect(node?.deadlineMs).toBeLessThanOrEqual(NODE_READ_LIMIT_MS);
    expect(consumed).toEqual({ phase: "consume", outputDirectory: receipts, sourceRoot: checkout.root, policyOfSetCheck: true,
      archives: consumedArchives(reviewed, releaseSetCopy()) });
    expect(graphs).toEqual({ phase: "graphs", receiptsDirectory: receipts });
  }, RUN_TIMEOUT_MS);

  it("the real admission command gives strict consume the checkout root it admitted and the policy loaded from that root, and uses that policy for its set check", () => {
    const run = runPublishJob(reviewed, { hook: { node: "fixture", consume: "record", graphs: "record" } });
    expectAdmitted(run, reviewed, "the reviewed release set");
    expectPolicyForwarded(run);
    const policyPath = join(checkout.root, "scripts/release-policy.json"), checkedIn = readFileSync(policyPath, "utf8");
    writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(checkedIn), preparationBlockers: [] }));
    try {
      const refused = runPublishJob(reviewed, { hook: { node: "fixture", consume: "record", graphs: "record" } });
      expectRefusedBeforeUpload(refused, "qualification_consume_failed", "an invalid checkout policy");
      expect(phaseCounts(refused)).toEqual(NODE_READ_ONLY);
    } finally { writeFileSync(policyPath, checkedIn); }
  }, RUN_TIMEOUT_MS);

  it("the policy-forwarding check fails on a copy of the admission command whose consume call drops the policy", () => {
    const hook: HookPlan = { node: "fixture", consume: "record", graphs: "record" };
    expectPolicyForwarded(runPublishJob(reviewed, { hook }));
    // Only the working copy of the command changes; the admitted commit, tree and lock stay the same.
    const commandPath = join(checkout.root, "scripts/admit-qualified-release.mjs"), command = readFileSync(commandPath, "utf8");
    const needle = "{ policy, sourceRoot, outputDirectory: receiptsDirectory }";
    expect(command.split(needle)).toHaveLength(2);
    writeFileSync(commandPath, command.replace(needle, "{ sourceRoot, outputDirectory: receiptsDirectory }"));
    try {
      const run = runPublishJob(reviewed, { hook });
      expectAdmitted(run, reviewed, "a command that drops the policy still admits");
      expect(() => expectPolicyForwarded(run)).toThrow();
    } finally { writeFileSync(commandPath, command); }
  }, RUN_TIMEOUT_MS);

  it("the admission command reads the release policy of the checkout it admitted, and a checkout whose policy is refused stops before strict consume and makes no receipts directory", () => {
    const hook: HookPlan = { node: "fixture", consume: "record", graphs: "record" };
    const control = runPublishJob(reviewed, { hook });
    expectAdmitted(control, reviewed, "the unchanged checkout");
    expect(control.hook.map((entry) => entry.phase)).toEqual(["node", "consume", "graphs"]);
    // Only the working copy of the policy changes; the admitted commit, tree and lock stay the same.
    const policyPath = join(checkout.root, "scripts/release-policy.json"), checkedIn = readFileSync(policyPath, "utf8");
    writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(checkedIn), preparationBlockers: [] }));
    try {
      const run = runPublishJob(reviewed, { hook });
      expectRefusedBeforeUpload(run, "qualification_consume_failed", "a refused checkout policy");
      expect(run.stderr.trim().endsWith("cause=Error"), run.stderr).toBe(true);
      expect(run.hook.map((entry) => entry.phase)).toEqual(["node"]);
      expect(existsSync(join(releaseSetCopy(), "consumer-receipts"))).toBe(false);
    } finally { writeFileSync(policyPath, checkedIn); }
  }, RUN_TIMEOUT_MS);

  it("the real CLI refuses independently changed workflow SHA, checkout commit, checkout tree, source lock and measured npm before upload and publish", () => {
    const { root } = checkout;
    const reset = () => {
      git(root, "reset", "--quiet", "--hard", checkout.head);
      git(root, "clean", "--quiet", "--force");
    };
    const cases: { label: string; code: string; arrange: () => { world: World; job: JobOptions } }[] = [
      { label: "workflow SHA", code: SOURCE_MISMATCH,
        arrange: () => ({ world: reviewed, job: { runner: { GITHUB_SHA: sha256Hex("TEST-other workflow commit").slice(0, 40) } } }) },
      { label: "checkout commit", code: SOURCE_MISMATCH, arrange: () => {
        git(root, "commit", "--quiet", "--allow-empty", "--message", "empty commit");
        return { world: reviewed, job: {} };
      } },
      { label: "checkout tree", code: SOURCE_MISMATCH, arrange: () => {
        writeFileSync(join(root, "tree-change.txt"), "changed\n");
        git(root, "add", "tree-change.txt");
        git(root, "commit", "--quiet", "--message", "tree change");
        const head = git(root, "rev-parse", "HEAD");
        return { world: buildWorld({ source: { ...checkout.source, commit: head } }), job: { runner: { GITHUB_SHA: head } } };
      } },
      { label: "source lock", code: "qualification_lockfile_changed", arrange: () => {
        appendFileSync(join(root, "package-lock.json"), "\n");
        return { world: reviewed, job: {} };
      } },
      { label: "measured npm", code: "qualification_toolchain_mismatch", arrange: () => ({ world: reviewed, job: { npmVersion: "11.18.0" } }) },
    ];
    try {
      for (const { label, code, arrange } of cases) {
        reset();
        expectAdmitted(runPublishJob(reviewed), reviewed, `${label}: unmutated control`);
        const { world, job } = arrange();
        const run = runPublishJob(world, job);
        expectRefusedBeforeUpload(run, code, label);
        expect(phaseCounts(run).slice(1), label).toEqual([0, 0]);
      }
    } finally { reset(); }
  }, RUN_TIMEOUT_MS);

  it("a provenance file that names a different SBOM file is refused by the admission core and nothing is uploaded or published", () => {
    expectAdmitted(runPublishJob(reviewed), reviewed, "unmutated control");
    const world = buildWorld({ set: { editProvenance: (provenance) => { coreEntry(provenance).sbom = "renamed.cdx.json"; } } });
    const run = runPublishJob(world);
    expectRefusedBeforeUpload(run, SBOM_CHANGED, "a provenance SBOM name other than the label's");
    expect(existsSync(join(releaseSetCopy(), "core.cdx.json"))).toBe(true);
    expect(phaseCounts(run)).toEqual(NO_CALLS);
  }, RUN_TIMEOUT_MS);

  it("dispatch admits a normalized SBOM of exactly 8 MiB and refuses one byte more", () => {
    // A subject description of n ASCII bytes adds `"description":"…",` to the canonical subject: n + 17 bytes.
    const padding = EVIDENCE_LIMIT - statSync(join(reviewed.releaseSet, "core.cdx.json")).size - 17;
    const padded = (length: number) => buildWorld({ set: { editSbom: onCoreSbom((sbom) => { sbom.metadata.component.description = "a".repeat(length); }) } });
    const atLimit = padded(padding);
    expect(statSync(join(atLimit.releaseSet, "core.cdx.json")).size).toBe(EVIDENCE_LIMIT);
    expectAdmitted(runPublishJob(atLimit), atLimit, "an SBOM of exactly 8 MiB");
    const over = padded(padding + 1);
    expect(statSync(join(over.releaseSet, "core.cdx.json")).size).toBe(EVIDENCE_LIMIT + 1);
    const run = runPublishJob(over);
    expectRefusedBeforeUpload(run, EVIDENCE_UNREADABLE, "an SBOM one byte over 8 MiB");
    expect(phaseCounts(run)).toEqual(NO_CALLS);
  }, RUN_TIMEOUT_MS);

  it("a bounded workflow command that runs past its deadline leaves no process of its groups to write afterwards", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dacs-bounded-run-")));
    try {
      const gate = join(directory, "gate"), late = join(directory, "late"), pidFile = join(directory, "inner.pid");
      execFileSync("mkfifo", [gate]);
      // The background job leads a process group of its own, as consume's npm commands do, and writes only once the FIFO
      // opens. It and the outer shell ignore SIGTERM, so only the runner's SIGKILL ends the outer group.
      const script = `set -m; ( trap '' TERM; read -r _ < "$1"; echo late > "$2" ) >/dev/null 2>&1 &\necho $! > "$3"; trap '' TERM; sleep 600`;
      const result = await runBashBounded(["-c", script, "_", gate, late, pidFile], { cwd: directory, env: { PATH: process.env.PATH ?? "" }, seconds: 1 });
      expect(result.timedOut).toBe(true);
      expect(result.status).toBe(124);
      const inner = Number(readFileSync(pidFile, "utf8"));
      expect(thrownCode(() => process.kill(-inner, 0)), "the nested group outlives the outer group's kill").toBeUndefined();
      await endProcessGroups([inner]);
      expect(thrownCode(() => process.kill(-inner, 0))).toBe("ESRCH");
      expect(thrownCode(() => openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK)), "no process holds the FIFO open to read").toBe("ENXIO");
      expect(existsSync(late)).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, BOUNDED_RUN_TEST_TIMEOUT_MS);

  it("the workflow admission command runs strict consume with the admitted root to two checked receipts that the audit step then reads; dropping that root refuses before installation", async () => {
    const integration = await loadConsumeIntegration();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dacs-consume-integration-")));
    try {
      const world = await integration.createConsumeIntegrationWorld(directory);
      try {
        // The pinned npm, through the wrapper prepare's own spawn reached on PATH, made the archives.
        const wrapper = join(world.npmBin, "npm");
        expect(world.preparationNpmCalls.filter(({ args }) => args.slice(0, 4).join(" ") === "pack --ignore-scripts --json --pack-destination")).toHaveLength(5);
        expect(world.preparationNpmCalls.map(({ npm }) => npm)).toEqual(world.preparationNpmCalls.map(() => wrapper));
        expect(world.preparationNpmCalls[0]?.args).toEqual(["--version"]);
        expect(world.toolchain.npm).toBe(PINNED_NPM);
        expect(JSON.parse(readFileSync(join(dirname(dirname(world.npmCli)), "package.json"), "utf8")).version).toBe(PINNED_NPM);
        const driver = `better-sqlite3@${JSON.parse(readFileSync(join(world.root, "packages/dacs-seller/package.json"), "utf8")).dependencies["better-sqlite3"]}`;
        const isPrebuildPath = (path: string) => path.includes(`${driver.replace("@", "-v")}-node-v`) && path.endsWith(".tar.gz");
        const headersPath = `/${process.version}/node-${process.version}-headers.tar.gz`;

        // The manifest's graph identities come from an independent real consume, which builds the driver from the headers.
        const preparationScratch = join(directory, "preparation-scratch");
        await world.consume(preparationScratch, join(directory, "preparation-receipts"));
        const { graphs } = await world.receiptGraphs(join(directory, "preparation-receipts"));
        expect(graphs["consume:without-native"]).not.toBe(graphs["consume:with-native"]);
        await world.serveBuiltDriver(join(preparationScratch, "consumer-with-native"));
        world.takeNpmCalls();
        const preparationRequests = (await world.takeRequests()).map(({ path }) => requestPath(path));
        expect(preparationRequests).toContain(headersPath);
        expect(preparationRequests).toContain(`/${process.version}/SHASUMS256.txt`);
        expect(preparationRequests.some(isPrebuildPath), "the prebuild was asked for while the binary host answered 404").toBe(true);

        // Each SBOM consumer here is the with-native consumer the independent consume left, kept under its own omit policy: the
        // consumers of the packages in SBOM_OMITS_OPTIONAL were installed without optional packages, so the lock stays as it is;
        // the others were installed with them, so the lock holds no entry that only an optional edge reaches (the loopback
        // registry cannot resolve those, and the audit refuses a required edge it cannot resolve).
        const checks = await import(releaseChecksModulePath) as { SBOM_OMITS_OPTIONAL: Set<string>; RELEASE_PACKAGE_LABELS: Record<string, string> };
        const qualification = await import(qualificationModulePath) as { dependencyGraphIdentity(lock: unknown, archives: Archive[]): string };
        const withNativeBytes = readFileSync(join(directory, "preparation-receipts/with-native/package-lock.json"), "utf8");
        const sbomLocks = Object.fromEntries(POLICY_PACKAGES.map(({ name }) => {
          const lock = JSON.parse(withNativeBytes) as Lock;
          if (!checks.SBOM_OMITS_OPTIONAL.has(required(checks.RELEASE_PACKAGE_LABELS[name], name))) {
            lock.packages = Object.fromEntries(Object.entries(lock.packages).filter(([, entry]) => entry.optional !== true));
          }
          return [name, `${JSON.stringify(lock, null, 2)}\n`];
        }));
        const sbomGraphs = Object.fromEntries(POLICY_PACKAGES.map(({ name }) => [`sbom:${name}`,
          qualification.dependencyGraphIdentity(JSON.parse(required(sbomLocks[name], name)), world.admitted)]));
        const set = buildReleaseSet(join(directory, "release-set"), { source: world.source, toolchain: world.toolchain,
          archives: Object.fromEntries(world.archives.map(({ name, bytes }) => [name, bytes])),
          editProvenance: (provenance) => { for (const { name } of POLICY_PACKAGES) required(provenance.packages[name], name).sbomGraph = sbomGraphs[`sbom:${name}`]; } });
        for (const { name } of POLICY_PACKAGES) {
          const retained = join(set.directory, "sbom-consumers", required(set.provenance.packages[name], name).sbom.replace(".cdx.json", ""));
          mkdirSync(retained, { recursive: true });
          copyFileSync(join(directory, "preparation-receipts/with-native/package.json"), join(retained, "package.json"));
          writeFileSync(join(retained, "package-lock.json"), required(sbomLocks[name], name));
        }
        const manifest = buildQualificationManifest(set, { node: expectedNode, source: world.source, toolchain: world.toolchain, mutate: (draft, records) => {
          draft.dependencyGraphs = Object.assign({}, draft.dependencyGraphs, graphs, sbomGraphs);
          for (const record of records) {
            Object.assign(record.bindings.graphs, graphs);
            for (const graph of Object.keys(sbomGraphs)) if (graph in record.bindings.graphs) record.bindings.graphs[graph] = sbomGraphs[graph] ?? "";
          }
        } });
        const reviewedReal: World = { releaseSet: set.directory, manifest, archives: set.archives.map(({ name, filename }) => ({ name, filename })) };
        expect(() => integration.assertEnvironmentFits({ DACS_QUALIFICATION_MANIFEST: "x".repeat(32_769) }))
          .toThrow("DACS_QUALIFICATION_MANIFEST is 32769 bytes, over 32768");
        integration.assertEnvironmentFits({ DACS_QUALIFICATION_MANIFEST: reviewedReal.manifest.text });

        const options: JobOptions = { checkout: { root: world.root, head: world.head, source: world.source },
          hook: { node: "fixture", consume: "real", graphs: "real" }, npmBin: world.npmBin, environment: world.environment };
        const runJob = async () => {
          try { return await runPublishJobBounded(reviewedReal, options, COMMAND_RUN_SECONDS); } finally { await endProcessGroups(world.npmGroups()); }
        };
        const copy = releaseSetCopy(world.root), receipts = join(copy, "consumer-receipts");
        const filenameOf = (name: string) => required(reviewedReal.archives.find((archive) => archive.name === name), name).filename;

        const run = await runJob();
        expect(run.timedOut).toBe(false);
        expect(run.cause).toBeUndefined();
        expectAdmitted(run, reviewedReal, "the command with the real strict consume");
        // Only the hook writes this log, so the command's node was the hook stub; the recording consume never ran.
        expect(run.hook.map((entry) => entry.phase)).toEqual(["node", "graphs"]);
        for (const phase of ["without-native", "with-native"]) {
          const names = POLICY_PACKAGES.map(({ name }) => name).filter((name) => phase === "with-native" || WITHOUT_NATIVE_PACKAGES.includes(name));
          expect(consumeReceipt(receipts, phase).artifacts).toEqual(names.map((name) => ({ name, version: VERSION, sha512: sha512Hex(join(copy, filenameOf(name))) })));
        }
        const commandReceipts = await world.receiptGraphs(receipts);
        expect(commandReceipts.graphs).toEqual(graphs);
        const receiptLocks: Lock[] = Object.values(commandReceipts.lockBytes).map((bytes) => JSON.parse(bytes.toString("utf8")));
        for (const lock of receiptLocks) {
          for (const [location, { resolved }] of integration.installedEntries(lock, world.admitted)) expect(resolved, location).toMatch(/^https:\/\/registry\.npmjs\.org\//u);
          for (const { name } of world.admitted) {
            const entry = lock.packages[`node_modules/${name}`];
            if (entry !== undefined) expect(entry.resolved, name).toMatch(/^file:/u);
          }
          // An optional git dependency resolves to the local repository's commit, which no git host holds.
          for (const [location, { resolved }] of Object.entries(lock.packages)) if (resolved?.startsWith("git")) expect(resolved, location).toBe(world.gitResolution);
        }

        // The npm wrapper ran every npm command of the command and of consume: the measurement, then two installs and the rebuild.
        const calls = world.takeNpmCalls();
        expect(calls[0]).toEqual(["--version"]);
        const archivePath = (name: string) => join(copy, filenameOf(name));
        const [plain, native, rebuild, ...extra] = calls.filter((args) => args[0] !== "--version");
        expect(extra).toEqual([]);
        expect(plain?.slice(0, 1)).toEqual(["install"]);
        expect(plain).toContain("--omit=optional");
        expect(plain?.[(plain?.indexOf("--cache") ?? -2) + 1]).toMatch(/\/npm-cache-without-native$/u);
        expect(plain?.filter((arg) => arg.endsWith(".tgz"))).toEqual(WITHOUT_NATIVE_PACKAGES.map(archivePath));
        expect(native?.slice(0, 1)).toEqual(["install"]);
        expect(native?.[(native?.indexOf("--cache") ?? -2) + 1]).toMatch(/\/npm-cache-with-native$/u);
        expect(native?.filter((arg) => arg.endsWith(".tgz"))).toEqual(POLICY_PACKAGES.map(({ name }) => archivePath(name)));
        expect(rebuild).toEqual(["rebuild", driver, "--ignore-scripts=false", "--foreground-scripts", "--no-audit", "--no-fund"]);
        // Only the redirect sends npm's requests to the loopback registry: the prebuild came from it, no header was needed.
        const requested = (await world.takeRequests()).map(({ path }) => requestPath(path));
        expect(requested.some(isPrebuildPath)).toBe(true);
        expect(requested).not.toContain(headersPath);
        for (const lock of receiptLocks) {
          for (const [location, { resolved = "" }] of integration.installedEntries(lock, world.admitted)) expect(requested, location).toContain(requestPath(resolved));
        }
        expect(await world.failures()).toEqual([]);

        // The audit step reads what this real consume left: the retained manifest and lock of each phase, bound to its receipt.
        const chained = await auditStepOver(world.root, manifest);
        const audited = chained.runStep();
        expect(audited.status, audited.stderr).toBe(0);
        expect(audited.stdout).toBe("dependency audit passed: 7 graphs\n");
        expect(chained.audits()).toBe(7);

        // The same world and job with only the consume call's source root removed from the working copy of the command.
        const commandPath = join(world.root, "scripts/admit-qualified-release.mjs"), command = readFileSync(commandPath, "utf8");
        const needle = "{ policy, sourceRoot, outputDirectory: receiptsDirectory }";
        expect(command.split(needle)).toHaveLength(2);
        writeFileSync(commandPath, command.replace(needle, "{ policy, outputDirectory: receiptsDirectory }"));
        try {
          const refused = await runJob();
          expect(refused.timedOut).toBe(false);
          expectRefusedBeforeUpload(refused, "qualification_consume_failed", "a consume call without the admitted root");
          expect(refused.stderr.split("\n")).toContain("qualification refused: qualification_consume_failed cause=Error");
          expect(refused.hook.map((entry) => entry.phase)).toEqual(["node"]);
          expect(readdirSync(receipts)).toEqual([]);
          expect(world.takeNpmCalls()).toEqual([["--version"]]);
          expect(await world.takeRequests()).toEqual([]);
        } finally { writeFileSync(commandPath, command); }
      } finally { await world.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, CONSUME_INTEGRATION_TIMEOUT_MS);

  // The admission step runs for real: its dispatch checks, its consumed-graph admission and the real retention of each phase's
  // manifest, lock and receipt (only the package installs are not run). The audit step then runs in a copy of the job's
  // `package-artifacts`, so it finds the receipts only where the admission step left them.
  it("the strict audit step reads the receipts and SBOM consumers that the real admission step leaves, at the path it is given; a delayed manifest starts nothing early", async () => {
    const qualification = await import(qualificationModulePath) as { dependencyGraphIdentity(lock: unknown, archives: Archive[]): string };
    const names = POLICY_PACKAGES.map(({ name }) => name);
    const graphs: Record<string, string> = {}, sbomConsumers: Record<string, { manifest: unknown; lock: unknown }> = {};
    const set = buildReleaseSet(join(admissionRoot, "audit-chain-release-set"), { source: checkout.source, toolchain: MEASURED_TOOLCHAIN, editProvenance: (provenance) => {
      const admitted = names.map((name) => ({ name, version: provenance.version, integrity: required(provenance.packages[name], name).integrity }));
      for (const name of names) {
        // An SBOM consumer installs its subject, and the core package too for the node package, which peers on it.
        const installed = name === POLICY_PACKAGES[1]?.name ? [CORE, name] : [name];
        const dependencies = Object.fromEntries(installed.map((release) => [release, `file:../${required(provenance.packages[release], release).filename}`]));
        const lock = { name: "sbom-consumer", version: "1.0.0", lockfileVersion: 3, requires: true, packages: {
          "": { name: "sbom-consumer", version: "1.0.0", dependencies },
          ...Object.fromEntries(installed.map((release) => [`node_modules/${release}`,
            { version: provenance.version, resolved: dependencies[release], integrity: required(provenance.packages[release], release).integrity }])),
        } };
        sbomConsumers[name] = { manifest: { name: "sbom-consumer", version: "1.0.0", dependencies }, lock };
        graphs[`sbom:${name}`] = required(provenance.packages[name], name).sbomGraph = qualification.dependencyGraphIdentity(lock, admitted);
      }
    } });
    for (const name of names) {
      const directory = join(set.directory, "sbom-consumers", required(set.provenance.packages[name], name).sbom.replace(".cdx.json", ""));
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "package.json"), JSON.stringify(required(sbomConsumers[name], name).manifest));
      writeFileSync(join(directory, "package-lock.json"), JSON.stringify(required(sbomConsumers[name], name).lock));
    }
    // The consume locks hold what each phase installs: the first three archives, or all five and the native driver.
    const admittedArchives = set.archives.map(({ name, version, integrity }) => ({ name, version, integrity }));
    const consumeLocks = Object.fromEntries(["without-native", "with-native"].map((phase) => [phase, { name: "dacs-release-consumer", version: "1.0.0",
      lockfileVersion: 3, requires: true, packages: {
        "": { name: "dacs-release-consumer", version: "1.0.0" },
        ...Object.fromEntries(set.archives.filter(({ name }) => phase === "with-native" || WITHOUT_NATIVE_PACKAGES.includes(name))
          .map(({ name, version, integrity, filename }) => [`node_modules/${name}`, { version, resolved: `file:../${filename}`, integrity }])),
        ...(phase === "with-native" ? { "node_modules/better-sqlite3": { version: "12.4.1", resolved: "https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-12.4.1.tgz",
          integrity: `sha512-${createHash("sha512").update("TEST better-sqlite3 archive").digest("base64")}` } } : {}),
      } }]));
    for (const [phase, lock] of Object.entries(consumeLocks)) graphs[`consume:${phase}`] = qualification.dependencyGraphIdentity(lock, admittedArchives);
    const manifest = buildQualificationManifest(set, { node: expectedNode, source: checkout.source, toolchain: MEASURED_TOOLCHAIN, mutate: (draft, records) => {
      Object.assign(draft.dependencyGraphs as Record<string, string>, graphs);
      for (const { bindings } of records) {
        for (const graph of Object.keys(bindings.graphs)) bindings.graphs[graph] = graphs[graph] ?? bindings.graphs[graph] ?? "";
      }
    } });
    const world: World = { releaseSet: set.directory, manifest, archives: set.archives.map(({ name, filename }) => ({ name, filename })) };

    const admission = runPublishJob(world, { hook: { consume: "retain-receipts", receipts: consumeLocks } });
    expectAdmitted(admission, world, "the real admission step with retained receipts");
    // The roots the real admission step gave strict consume, and where it left the receipts: the audit step's own argument.
    expectPolicyForwarded(admission);
    expect(admission.hook.find((entry) => entry.phase === "consume")?.outputDirectory).toBe(join(checkout.root, AUDIT_COMMAND.split(" --receipts ")[1] ?? ""));

    const { root, audits, runStep } = await auditStepOver(checkout.root, manifest);

    // Receipts left anywhere but the audit step's path are not found: it refuses before any npm command.
    const receipts = join(root, "package-artifacts/release-set/consumer-receipts");
    renameSync(receipts, `${receipts}-elsewhere`);
    const misplaced = runStep();
    expect(misplaced.status).not.toBe(0);
    expect(misplaced.stderr).toMatch(/^dependency audit refused: graph_receipt_unreadable/m);
    expect(audits()).toBe(0);
    renameSync(`${receipts}-elsewhere`, receipts);

    // A manifest and a consumed-graph admission that resolve late: nothing is admitted or audited before the manifest resolves.
    const plan = join(root, "audit-hook-plan.json"), log = join(root, "audit-hook.log");
    writeFileSync(plan, JSON.stringify({ manifest: { delay: 400 }, graphs: "real", log, npmLog: join(root, "npm-calls.jsonl") }));
    writeFileSync(log, "");
    const delayed = runStep({ NODE_OPTIONS: `--import ${join(repoRoot, "test/scripts/helpers/audit-admission-hook-register.mjs")}`, DACS_AUDIT_HOOK_PLAN: plan });
    expect(delayed.status, delayed.stderr).toBe(0);
    const events = readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line): { phase: string; event: string; npmCalls: number } => JSON.parse(line));
    expect(events.map(({ phase, event, npmCalls }) => `${phase} ${event} after ${npmCalls} npm calls`))
      .toEqual(["manifest start after 0 npm calls", "manifest resolved after 0 npm calls", "graphs start after 0 npm calls", "graphs resolved after 0 npm calls"]);
    expect(audits()).toBe(7);

    const passed = runStep();
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toBe("dependency audit passed: 7 graphs\n");
    expect(audits()).toBe(14);
  }, RUN_TIMEOUT_MS);
});

// The strict dependency audit in the publish job. Its parsed step runs the real command in a checkout whose release set
// holds the seven retained graphs where admission leaves them, with a recording npm answering every audit.
const AUDIT_COMMAND = "node scripts/release-dependency-audit.mjs --mode strict --release-set package-artifacts/release-set " +
  "--receipts package-artifacts/release-set/consumer-receipts";
type NpmReply = { stdout: string; exitCode: number };
type AuditWorldModule = {
  auditWorld(root: string): { releaseSet: string; receipts: string; environment(): Record<string, string>; retained(graph: string): string };
  recordingNpm(directory: string, replies: Record<string, NpmReply>): { PATH: string; calls(): { args: string[] }[] };
  auditReport(advisories: unknown[]): unknown;
  reportReply(report: unknown): NpmReply;
};
const auditWorldPath = "./helpers/release-audit-world.mjs";

// Runs the gated audit step in a copy of the `package-artifacts` that a job in `jobRoot` left, with a recording npm that
// answers every audit with no findings. `manifest` is the reviewed qualification manifest the step is dispatched with.
async function auditStepOver(jobRoot: string, manifest: { text: string; sha256: string }) {
  const { recordingNpm, auditReport, reportReply }: AuditWorldModule = await import(auditWorldPath);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dacs-gated-audit-chain-")));
  scratch.push(root);
  cpSync(join(jobRoot, "package-artifacts"), join(root, "package-artifacts"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs"));
  symlinkSync(join(repoRoot, "scripts/release-dependency-audit.mjs"), join(root, "scripts/release-dependency-audit.mjs"));
  writeFileSync(join(root, "scripts/release-advisory-assessments.json"), JSON.stringify({ schema: "dacs-release-advisory-assessments/v1", assessments: [] }));
  writeFileSync(join(root, "docs/release-advisory-assessments.md"), "# Release advisory assessments\n");
  const npm = recordingNpm(root, { default: reportReply(auditReport([])) });
  const audits = () => npm.calls().filter(({ args }) => args[0] === "audit").length;
  const step = required(publishSteps.find((candidate) => candidate.name === AUDIT_STEP), "audit step");
  const dispatch = dispatchOf(manifest.text, manifest.sha256);
  const runStep = (extra: Record<string, string> = {}) => runBash(["-e", "-c", workflowStepScript(AUDIT_STEP, gatedPath)],
    { cwd: root, env: { ...stepEnvironment(step, dispatch.inputs, dispatch.vars), PATH: npm.PATH, TMPDIR: tmpdir(), ...extra } });
  return { root, audits, runStep };
}

describe("the dependency audit in the gated publish workflow", () => {
  it("the gated workflow runs the strict SBOM checks before admission, and the strict audit after the consumed-graph admission and before upload and publish", async () => {
    const names = publishSteps.map((step) => step.name);
    const at = names.indexOf(AUDIT_STEP);
    expect(names.slice(at - 2, at + 3)).toEqual([VERIFY_STEP, QUALIFIED_ADMISSION_STEP, AUDIT_STEP, UPLOAD_STEP, PUBLISH_STEP]);
    expect(commandsOf(publishSteps.filter((step) => step.name === VERIFY_STEP)))
      .toContain("npm run release:set:verify -- --output-dir package-artifacts/release-set --strict");
    const step = required(publishSteps[at], "audit step");
    expect(Object.keys(step).sort()).toEqual(["env", "name", "run"]);
    expect(step.env).toEqual(STEP_ENVIRONMENT);
    expect(step.run?.trim()).toBe(AUDIT_COMMAND);

    const { auditWorld, recordingNpm, auditReport, reportReply }: AuditWorldModule = await import(auditWorldPath);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "dacs-gated-audit-")));
    scratch.push(root);
    const world = auditWorld(join(root, "package-artifacts"));
    renameSync(world.receipts, join(world.releaseSet, "consumer-receipts"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "docs"));
    symlinkSync(join(repoRoot, "scripts/release-dependency-audit.mjs"), join(root, "scripts/release-dependency-audit.mjs"));
    writeFileSync(join(root, "scripts/release-advisory-assessments.json"), JSON.stringify({ schema: "dacs-release-advisory-assessments/v1", assessments: [] }));
    writeFileSync(join(root, "docs/release-advisory-assessments.md"), "# Release advisory assessments\n");
    const npm = recordingNpm(root, { default: reportReply(auditReport([])) });
    const audits = () => npm.calls().filter(({ args }) => args[0] === "audit");
    const manifest = world.environment();
    const dispatch = dispatchOf(manifest.DACS_QUALIFICATION_MANIFEST ?? "", manifest.DACS_QUALIFICATION_MANIFEST_INPUT_SHA256);
    const runStep = (vars: Record<string, string | undefined>) => runBash(["-e", "-c", workflowStepScript(AUDIT_STEP, gatedPath)],
      { cwd: root, env: { ...stepEnvironment(step, dispatch.inputs, vars), PATH: npm.PATH, TMPDIR: tmpdir() } });

    const passed = runStep(dispatch.vars);
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toBe("dependency audit passed: 7 graphs\n");
    expect(audits()).toHaveLength(7);
    expect(audits().every(({ args }) => args.includes("--registry=https://registry.npmjs.org/"))).toBe(true);

    const refused = runStep({ DACS_QUALIFICATION_MANIFEST_SHA256: undefined });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/^dependency audit refused: qualification_manifest_digest_missing/m);
    unlinkSync(join(world.releaseSet, "consumer-receipts/with-native/package-lock.json"));
    const unadmitted = runStep(dispatch.vars);
    expect(unadmitted.status).not.toBe(0);
    expect(unadmitted.stderr).toMatch(/^dependency audit refused: graph_receipt_unreadable/m);
    expect(audits()).toHaveLength(7);
  }, RUN_TIMEOUT_MS);
});
