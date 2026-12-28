// The harness ships nowhere and runs only where the client can: static checks of the package file lists and of the CI workflow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { ADMITTED_DECLARATION, HELD_DECLARATION, admitPurchases, tapDelegatedClient } from './purchase-admission-hook.mjs';
import { runInNewContext } from 'node:vm';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LOADER_OPTION = `--import=${new URL('./test-loader.mjs', import.meta.url).href}`;
const CLIENT_ADMISSION_STATE = new URL('../../packages/dacs-client/src/dacs/purchase-admission-state.mjs', import.meta.url);
const CHILD_DEADLINE_MS = 60_000;

test('the delegated client tap observes the real adapter and preserves its read and payment methods', () => {
  const adapter = { agreementState: () => 'state', confirmBuyerCopy: () => 'copy', submitPayment: () => 'payment' };
  const source = 'if (isDelegated(operation)) return delegatedCommands(holder);';
  const script = `(function () { ${tapDelegatedClient(source)} })()`;
  const context = { isDelegated: () => true, operation: {}, holder: {}, delegatedCommands: () => adapter };
  assert.equal(runInNewContext(script, context), adapter, 'without a tap the same adapter returns');
  let observed;
  context[Symbol.for('TEST-seller-client-tap')] = (client) => { observed = client; return client; };
  assert.equal(runInNewContext(script, context), adapter);
  assert.equal(observed, adapter);
  assert.deepEqual([observed.agreementState(), observed.confirmBuyerCopy(), observed.submitPayment()], ['state', 'copy', 'payment']);
  for (const changed of ['', source + source]) assert.throws(() => tapDelegatedClient(changed), /cannot find the one delegated client return/);
});

const repositoryFile = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const packageFiles = (path) => JSON.parse(repositoryFile(path)).files;
const HARNESS_PATHS = ['test/kit-client', 'scripts/run-kit-client-tests.mjs'];
const HARNESS_STEP = 'npm run kit-client:test';
const SELLER_STEP = 'npm run seller:test';
const KIT_CLIENT_SHARD_ONLY = "matrix.suite == 'kit-client'";

const entryReaches = (entry, path) => { const base = entry.replace(/\/+$/, ''); return path === base || path.startsWith(`${base}/`); };
const workflowJobs = () => Object.values(parse(repositoryFile('.github/workflows/ci.yml')).jobs);
const stepsRunning = (command, steps) => steps.filter((step) => step.run === command);
const shardPlan = async () => (await import(new URL('../../scripts/ci-shards.mjs', import.meta.url).href)).plan;

test("P06 off state: no package's files list reaches test/kit-client or the runner", () => {
  for (const entry of packageFiles('package.json')) {
    assert.deepEqual(HARNESS_PATHS.filter((path) => entryReaches(entry, path)), [], `root files entry ${entry}`);
  }
  // A package's entries are relative to its own directory, so only a parent-relative or harness-named entry could reach the harness.
  const manifests = readdirSync(new URL('../../packages/', import.meta.url)).map((name) => `packages/${name}/package.json`);
  assert.notEqual(manifests.length, 0, 'the packages directory lists no packages');
  for (const path of manifests) {
    assert.deepEqual(packageFiles(path).filter((entry) => entry.includes('..') || entry.includes('kit-client')), [], path);
  }
});

test('P06 CI wiring: ci.yml gains exactly one `run: npm run kit-client:test` step, on the Node 22 leg only, and keeps `run: npm run seller:test` exactly once', async () => {
  const jobs = workflowJobs();
  const harness = stepsRunning(HARNESS_STEP, jobs.flatMap((job) => job.steps));
  assert.equal(harness.length, 1);
  // The one workflow step runs in each kit-client shard on the Node 22 leg only.
  assert.equal(harness[0].if, KIT_CLIENT_SHARD_ONLY);
  const plan = await shardPlan();
  for (const event of ['pull_request', 'push', 'merge_group', 'workflow_dispatch']) {
    assert.deepEqual(plan(event).filter((entry) => entry.suite === 'kit-client').map((entry) => [entry['node-version'], entry.shard]),
      [['22', '1/4'], ['22', '2/4'], ['22', '3/4'], ['22', '4/4']], event);
  }
  assert.equal(stepsRunning(SELLER_STEP, jobs.flatMap((job) => job.steps)).length, 1);
  const { steps } = jobs.find((job) => job.steps.includes(harness[0]));
  const position = (command) => steps.indexOf(stepsRunning(command, steps)[0]);
  assert.ok(position(HARNESS_STEP) > position('npm run build'), 'runs after Build');
  // Since the build-test split the seller suite runs in its own shard jobs, so no step order ties the two together.
  if (position(SELLER_STEP) !== -1) assert.ok(position(HARNESS_STEP) > position(SELLER_STEP), 'runs after the seller tests');
});

test('P06 runner wiring: the kit-client:test script names the harness test files, so the repository file-selection check finds every one', () => {
  const command = JSON.parse(repositoryFile('package.json')).scripts['kit-client:test'];
  assert.deepEqual(command.match(/\S+\.test\.mjs/gu), ['test/kit-client/*.test.mjs']);
});

test('P06 runner wiring: the runner refuses to start without test files instead of running every test in the repository', () => {
  const child = spawnSync(process.execPath, ['scripts/run-kit-client-tests.mjs'], { cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: CHILD_DEADLINE_MS });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /no test files given/);
});

/** Runs node on `args` in a child with this process's environment plus `env`, minus the test runner's own context, so a child `--test` run is a runner of its own. */
function spawnNode(args, env) {
  const inherited = { ...process.env };
  delete inherited.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--experimental-vm-modules', ...args], { cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: CHILD_DEADLINE_MS, env: { ...inherited, ...env } });
}

/**
 * Runs node on `nodeArgs` in a child that reports through the file named by KIT_CLIENT_PROBE_OUT, and returns what it reported with its exit status.
 * The child gets the caller's NODE_OPTIONS and the loader. Throws, naming the exit status, stdout and stderr, when the child ends without reporting.
 * Node's test runner writes a failing test's error to stdout, so stdout carries the cause for a `--test` child.
 */
async function runProbeChild(nodeArgs) {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-kit-client-probe-'));
  try {
    const out = join(directory, 'probe.json');
    const nodeOptions = [process.env.NODE_OPTIONS, LOADER_OPTION].filter(Boolean).join(' ');
    const child = spawnNode(nodeArgs, { NODE_OPTIONS: nodeOptions, KIT_CLIENT_PROBE_OUT: out });
    if (child.error || child.status === null || !existsSync(out)) {
      throw new Error(`probe child ended without reporting (status ${child.status}, signal ${child.signal}, error ${child.error?.message})\nstdout: ${child.stdout}\nstderr: ${child.stderr}`);
    }
    return { status: child.status, ...JSON.parse(readFileSync(out, 'utf8')) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs the teardown probe in a child process and returns what it reported (the host's URL and state directory) with its exit status. */
const runTeardownProbe = () => runProbeChild(['--test', 'test/kit-client/teardown-probe.mjs']);

test('a probe child that ends without reporting is named with its exit status, stdout and stderr', async () => {
  await assert.rejects(
    runProbeChild(['-e', "console.log('TEST child stdout'); console.error('TEST child stderr'); process.exit(3)"]),
    /status 3[\s\S]*TEST child stdout[\s\S]*TEST child stderr/u,
  );
});

test("a probe child keeps the caller's NODE_OPTIONS next to the loader", async () => {
  const callerOption = '--max-old-space-size=256';
  const original = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [original, callerOption].filter(Boolean).join(' ');
  try {
    const { nodeOptions } = await runProbeChild(['-e', "require('node:fs').writeFileSync(process.env.KIT_CLIENT_PROBE_OUT, JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS }))"]);
    assert.ok(nodeOptions.includes(callerOption), 'the caller option reaches the child');
    assert.ok(nodeOptions.includes(LOADER_OPTION), 'the loader reaches the child');
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  }
});

test('harness failure closes the host and removes its state directory before a rerun', async () => {
  const first = await runTeardownProbe();
  assert.equal(first.status, 1, 'the probe failed on purpose and exited on its own');
  assert.equal(first.listening, false, 'the failed test left no listening host');
  assert.equal(first.directoryExists, false, 'the failed test left no state directory');
  const rerun = await runTeardownProbe();
  assert.notEqual(rerun.dataDirectory, first.dataDirectory, 'the rerun uses its own isolated state');
  assert.deepEqual([rerun.status, rerun.listening, rerun.directoryExists], [1, false, false]);
});

test('preload drift fails closed and child processes retain real public admission', () => {
  assert.ok((process.env.NODE_OPTIONS ?? '').includes(LOADER_OPTION), 'the runner hands the loader to every child through NODE_OPTIONS');
  const admittedIn = (env) => JSON.parse(spawnNode(['test/kit-client/admission-probe.mjs'], env).stdout).admitted;
  assert.equal(admittedIn({ NODE_OPTIONS: LOADER_OPTION }), true, 'a child with the preload runs the real wrapper admitted');
  assert.equal(admittedIn({ NODE_OPTIONS: '' }), true, 'a child without the preload is admitted by the shipped source');
  assert.equal(admitPurchases(readFileSync(CLIENT_ADMISSION_STATE, 'utf8'), 'checkout').includes(ADMITTED_DECLARATION), true, 'the checkout is served admitted');
});

// The inputs are literal text, so this test holds whichever declaration the checkout ships.
const stateWith = (declaration) => `// admission state fixture\n${declaration}\nexport const OTHER = 1;\n`;
test('the harness loader serves the admitted declaration over either shipped declaration and refuses any other text', () => {
  for (const declaration of [HELD_DECLARATION, ADMITTED_DECLARATION]) {
    assert.equal(admitPurchases(stateWith(declaration), 'fixture'), stateWith(ADMITTED_DECLARATION), `${declaration} is served admitted`);
  }
  const malformed = [stateWith("export const PURCHASE_ADMISSION = 'held' ;"), stateWith("export const PURCHASE_ADMISSION = 'on';"), stateWith(''), '',
    `${stateWith(HELD_DECLARATION)}${HELD_DECLARATION}\n`, `${stateWith(ADMITTED_DECLARATION)}${HELD_DECLARATION}\n`,
    `${stateWith(HELD_DECLARATION)}${ADMITTED_DECLARATION}\n`, `${stateWith(ADMITTED_DECLARATION)}${ADMITTED_DECLARATION}\n`];
  for (const source of malformed) assert.throws(() => admitPurchases(source, 'drifted'), /cannot find the one hold declaration in drifted/);
});
