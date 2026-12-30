import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const workflowsDirectory = new URL("../../.github/workflows/", import.meta.url);
const scriptsDirectory = new URL("../../scripts/", import.meta.url);
const workflow = parse(readFileSync(new URL("package-artifact.yml", workflowsDirectory), "utf8"));
const ci = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
const release = workflow.jobs["release-packages"];
const step = run => {
  const matches = release?.steps.filter(step => step.run === run) ?? [];
  assert.equal(matches.length, 1, `expected one step running ${run}`);
  return matches[0];
};

test("required build CI runs the workflow contract regression", () => {
  // build-test-main holds every build-test step except the sharded suites (build-test).
  const contract = ci.jobs["build-test-main"].steps.find(step => step.run === "node --test test/scripts/release-workflow.test.mjs");
  assert.ok(contract);
  assert.equal(contract.if, undefined);
  assert.ok(!contract["continue-on-error"]);
});

test("build CI runs on pushes to main and phase0-completion only", () => {
  assert.deepEqual(ci.on.push, { branches: ["main", "phase0-completion"] });
});

test("build CI builds the Node host kit before any step that runs the client tests", () => {
  const steps = ci.jobs["build-test"].steps;
  const hostBuild = steps.findIndex(step => step.run === "npm run host:build");
  assert.notEqual(hostBuild, -1);
  const clientTests = steps.flatMap((step, index) => /npm test --workspace @kynesyslabs\/dacs-client\b|node scripts\/run-client-tests\.mjs/.test(step.run ?? "") ? [index] : []);
  assert.ok(clientTests.length > 0);
  for (const index of clientTests) assert.ok(hostBuild < index, `"${steps[index].name}" runs before the Node host kit is built`);
});

test("required build CI builds the Node host kit before it prepares the seller consumer", () => {
  const runs = ci.jobs["build-test"].steps.map(step => step.run);
  const hostBuild = runs.indexOf("npm run host:build");
  assert.ok(hostBuild >= 0);
  assert.ok(hostBuild < runs.findIndex(run => run?.startsWith("npm run seller:prepare")));
  assert.ok(hostBuild < runs.indexOf("npm run seller:test"));
});

test("main, pull requests and merge queues prepare on the three pinned Node versions", () => {
  for (const event of ["push", "pull_request", "merge_group", "workflow_dispatch"]) assert.ok(Object.hasOwn(workflow.on, event));
  assert.deepEqual(workflow.on.push, { branches: ["main"] });
  assert.ok(release);
  assert.equal(release.if, undefined);
  assert.ok(!release["continue-on-error"]);
  assert.equal(release.strategy["fail-fast"], false);
  assert.deepEqual(release.strategy.matrix["node-version"], ["20.19.0", "22.22.2", "24.15.0"]);
  const setup = release.steps.find(step => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(setup.with["node-version"], "${{ matrix.node-version }}");
  assert.equal(release.steps.find(step => step.name === "Pin release npm client").if, undefined);
  assert.equal(step("npm ci --ignore-scripts --no-audit --no-fund").id, "install");
  assert.equal(step("npm ci --ignore-scripts --no-audit --no-fund").if, undefined);
  assert.equal(step("npm run release:test").if, undefined);
  assert.ok(!step("npm run release:test")["continue-on-error"]);
});

test("strict admission is mandatory only during manual rehearsals", () => {
  const strict = step("npm run release:check");
  assert.equal(strict.if, "github.event_name == 'workflow_dispatch'");
  assert.ok(!strict["continue-on-error"]);
  assert.ok(release.steps.indexOf(step("npm run release:test")) < release.steps.indexOf(strict));
});

test("failed manual checks retain evidence and still prepare unless cancelled", () => {
  const strict = step("npm run release:check");
  const upload = release.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(upload);
  // An explicit status function overrides GitHub's implicit success() guard.
  assert.equal(upload.if, "${{ !cancelled() && github.event_name == 'workflow_dispatch' }}");
  assert.equal(upload.with.path, "package-artifacts/five-package/");
  assert.equal(upload.with.name, "five-package-consumers-node-${{ matrix.node-version }}");
  assert.equal(upload.with["if-no-files-found"], "warn");
  const preparation = step("npm run release:dry-run");
  assert.equal(preparation.if, "${{ !cancelled() && steps.install.outcome == 'success' }}");
  assert.ok(!preparation["continue-on-error"]);
  assert.ok(release.steps.indexOf(strict) < release.steps.indexOf(upload));
  assert.ok(release.steps.indexOf(upload) < release.steps.indexOf(preparation));
});

const workflows = readdirSync(workflowsDirectory).filter(name => name.endsWith(".yml"))
  .map(name => ({ name, jobs: parse(readFileSync(new URL(name, workflowsDirectory), "utf8")).jobs }));

test("checkout, setup-node and upload-artifact stay on the verified Node 24 action pins", () => {
  const pins = new Map([
    ["actions/checkout", "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09"], // v5.1.0
    ["actions/setup-node", "a0853c24544627f65ddf259abe73b1d18a591444"], // v5.0.0
    ["actions/upload-artifact", "b7c566a772e6b6bfb58ed0dc250532a479d7789f"], // v6.0.0
  ]);
  const seen = new Set();
  const mismatches = [];
  for (const { name, jobs } of workflows) for (const [id, job] of Object.entries(jobs)) {
    for (const { uses } of job.steps ?? []) {
      if (!uses) continue;
      const [action, ref] = uses.split("@");
      if (!pins.has(action)) continue;
      seen.add(action);
      if (ref !== pins.get(action)) mismatches.push(`${name} ${id}: ${uses}`);
    }
  }
  assert.equal(seen.size, pins.size, "all three action families are checked");
  assert.deepEqual(mismatches, [], "every use must keep its verified Node 24 pin, including newly added jobs");
});

const pinsNpm = line => /\bnpm (?:install|i)\b/.test(line) && /\s(?:-g|--global)\b/.test(line) && /\snpm@/.test(line);

// A global install of npm over the npm that is running it fails midway with
// the npm bundled in Node 22.22.2, so every pin must install to its own prefix.
test("no workflow or shell script installs npm over the running npm", () => {
  const sources = [
    ...workflows.flatMap(({ name, jobs }) => Object.values(jobs).flatMap(job => (job.steps ?? []).map(step => [name, step.run ?? ""]))),
    ...readdirSync(scriptsDirectory).filter(name => name.endsWith(".sh"))
      .map(name => [`scripts/${name}`, readFileSync(new URL(name, scriptsDirectory), "utf8")]),
  ];
  const pins = sources.flatMap(([name, text]) => text.split("\n").filter(pinsNpm).map(line => [name, line.trim()]));
  assert.ok(pins.length >= 4);
  for (const [name, line] of pins) assert.match(line, /\s--prefix\s/, `${name}: ${line}`);
});

test("every workflow job that pins npm checks the pinned version in the next step", () => {
  let checked = 0;
  for (const { name, jobs } of workflows) for (const [id, job] of Object.entries(jobs)) {
    const steps = job.steps ?? [];
    steps.forEach((step, index) => {
      if (!(step.run ?? "").split("\n").some(pinsNpm)) return;
      assert.match(steps[index + 1]?.run ?? "", /test "\$\(npm --version\)" = 11\.19\.0/, `${name} ${id}`);
      checked += 1;
    });
  }
  assert.equal(checked, 6);
});

test("the engine-floor job runs the SQLite lease, transaction nesting and iterator tests", () => {
  const floorTests = [
    "sqlite-write-lease.test.mjs",
    "sqlite-lease-result-options.test.mjs",
    "purchase-tx-nesting.test.mjs",
    "sqlite-floor-iterators.test.mjs",
    "sqlite-iterator-own-methods.test.mjs",
    "sqlite-iterator-own-next-refusal.test.mjs",
  ];
  const commands = ci.jobs["buyer-minimum-runtime"].steps.map(step => step.run ?? "").filter(run => run.startsWith("node --test"));
  const listed = commands.flatMap(run => run.match(/packages\/dacs-client\/test\/\S+\.test\.mjs/g) ?? []);
  for (const file of floorTests) assert.ok(listed.includes(`packages/dacs-client/test/${file}`), `${file} does not run in the floor job`);
  for (const file of listed) assert.ok(existsSync(new URL(`../../${file}`, import.meta.url)), `${file} does not exist`);
});

test("every pinned action names its version in a trailing comment", () => {
  const pinned = readdirSync(workflowsDirectory).filter(name => name.endsWith(".yml"))
    .flatMap(name => readFileSync(new URL(name, workflowsDirectory), "utf8").split("\n")
      .filter(line => /\buses: \S+@[0-9a-f]{40}/.test(line)).map(line => [name, line.trim()]));
  assert.ok(pinned.length > 10);
  for (const [name, line] of pinned) assert.match(line, /@[0-9a-f]{40} # v\d+$/, `${name}: ${line}`);
});

test("the buyer root smoke step and the floor job pack and install the candidate through one script", () => {
  const script = "scripts/pack-buyer-install.sh";
  const smoke = ci.jobs["build-test-main"].steps.find(step => step.name === "Package smoke (buyer root)");
  const floor = ci.jobs["buyer-minimum-runtime"].steps.find(step => step.name === "Check both packed JavaScript entry points at the engine floor");
  for (const { run } of [smoke, floor]) {
    assert.match(run, new RegExp(`^bash ${script} "\\$[a-z_]+"$`, "m"));
    assert.doesNotMatch(run, /npm pack|npm install/);
  }
  const path = new URL(`../../${script}`, import.meta.url);
  const syntax = spawnSync("bash", ["-n", path.pathname], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});

// The release test files run one at a time and include real npm installs, stalled-registry cases and the five-archive SBOM runs, which
// together take about twenty minutes on a hosted runner; a limit below this ends the job in the middle of the last files.
const RELEASE_TEST_MIN_TIMEOUT_MINUTES = 30;
test("the job that runs the release test files has a time limit that leaves room for all of them", () => {
  const job = workflow.jobs["release-packages"];
  assert.ok(job.steps.some((step) => step.run === "npm run release:test"), "release-packages runs release:test");
  assert.ok(job["timeout-minutes"] >= RELEASE_TEST_MIN_TIMEOUT_MINUTES, `release-packages timeout-minutes is ${job["timeout-minutes"]}`);
});

// A hung step must end the job instead of holding a runner for GitHub's default 360 minutes.
const MAX_JOB_TIMEOUT_MINUTES = 60;
test("every job of the CI, package-artifact and secret-scan workflows sets a timeout of at most an hour", () => {
  for (const { name, jobs } of workflows.filter(({ name }) => ["ci.yml", "package-artifact.yml", "secret-scan.yml"].includes(name))) {
    for (const [id, job] of Object.entries(jobs)) {
      const minutes = job["timeout-minutes"];
      assert.ok(Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_JOB_TIMEOUT_MINUTES, `${name} ${id}: timeout-minutes is ${minutes}`);
    }
  }
});


test("package-artifact runs the dependency audit in preparation mode right after the release set is verified, with no condition and no continue-on-error", () => {
  const steps = workflow.jobs["package-artifact"].steps;
  const at = steps.findIndex(({ run }) => run === "npm run release:set:verify -- --output-dir package-artifacts/release-set");
  const audit = steps[at + 1];
  assert.ok(at >= 0);
  assert.equal(audit.run, "npm run release:dependency-audit -- --mode preparation --release-set package-artifacts/release-set");
  assert.equal(audit.if, undefined);
  assert.equal(audit["continue-on-error"], undefined);
});

test("the seller-templates job checks out and sets up Node with the same pinned actions as the build-test job", () => {
  const pinned = (job, action) => {
    const uses = ci.jobs[job].steps.filter(step => step.uses?.startsWith(`${action}@`)).map(step => step.uses);
    assert.equal(uses.length, 1, `expected one ${action} step in ${job}`);
    return uses[0];
  };
  for (const action of ["actions/checkout", "actions/setup-node"]) assert.equal(pinned("seller-templates", action), pinned("build-test", action));
});
