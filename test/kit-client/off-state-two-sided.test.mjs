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
  const source = 'if (isDelegated(operation)) return delegatedCommands(holder, handoffs);';
  const script = `(function () { ${tapDelegatedClient(source)} })()`;
  const handoffs = {};
  const context = { isDelegated: () => true, operation: {}, holder: {}, handoffs, delegatedCommands(holder, passed) {
    assert.equal(holder, context.holder);
    assert.equal(passed, handoffs);
    assert.equal(passed, context.handoffs);
    return adapter;
  } };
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

// The inputs are literal text, so this test holds whichever declaration the checkout ships.
const stateWith = (declaration) => `// admission state fixture\n${declaration}\nexport const OTHER = 1;\n`;
