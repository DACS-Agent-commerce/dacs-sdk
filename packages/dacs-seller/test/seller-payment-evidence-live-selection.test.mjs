// The live-node selection of the payment-evidence rows that can run against a real node: each reads the private module the
// environment names, so a run that names one never reports such a row passed on the scripted node, and a module that cannot be
// imported is a setup TypeError. A live world also fails a row that the live endpoint never answered.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { assertLiveNodeUsed, liveFromEnvironment, liveNode } from './helpers/live-node-forwarder.mjs';

const VARIABLE = 'DACS_LIVE_NODE';
const here = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
// Each live-capable row: its file and a pattern that selects it by name.
const LIVE_ROWS = Object.freeze([
  ['seller-payment-evidence-host.test.mjs', 'a host closed while the journal waits for the operator'],
  ['seller-payment-evidence-host.test.mjs', 'the optional host callback waits after the production payment observation'],
  ['seller-payment-evidence-authority.test.mjs', 'withdrawn authority prevents the next wallet signature or broadcast'],
  ['seller-payment-evidence-authority.test.mjs', 'a closed payment authority cannot authorize a later wallet effect'],
  ['seller-effect-paths.test.mjs', 'the payment-evidence leg'],
]);

// The pattern that selects the payment-evidence leg also selects the test that holds it, whose Vet component signature subcases take
// half a minute and never read the variable, so a child skips them: its answer must come well inside the child's time limit.
const SLOW_SUBCASES = 'the Vet component signature subcases';
// A child that reaches its refusal does so in a few seconds; one that ran the slow subcases takes more than this on a quiet machine.
const CHILD_ANSWER_MS = 20_000;

test('every live-capable payment-evidence row reads the live-node module the environment names instead of forcing the scripted node', { timeout: 600_000 }, () => {
  // The child must run as a test runner of its own, not as a worker of this one.
  const environment = { ...process.env, [VARIABLE]: '/nonexistent/live-node.mjs' };
  delete environment.NODE_TEST_CONTEXT;
  for (const [file, pattern] of LIVE_ROWS) {
    const started = Date.now();
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', '--test-concurrency=1', `--test-name-pattern=${pattern}`, `--test-skip-pattern=${SLOW_SUBCASES}`, here(file)],
      { env: environment, encoding: 'utf8', timeout: 120_000 });
    const output = `${run.stdout}${run.stderr}`;
    assert.equal(run.signal, null, `${pattern}: the row was still running at the child's time limit`);
    assert.ok(Date.now() - started < CHILD_ANSWER_MS, `${pattern}: the row took ${Date.now() - started} ms to refuse the missing module`);
    assert.notEqual(run.status, 0, `${pattern}: the row ran on the scripted node although ${VARIABLE} named a live module`);
    assert.match(output, new RegExp(`${VARIABLE} must name a regular file`), `${pattern}: the row did not read ${VARIABLE}`);
  }
});

test('a live-node module that cannot be imported is a TypeError that keeps the import error as its cause', async (t) => {
  const directory = join(privateDataDirectory(t), 'live');
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, 'broken.mjs');
  writeFileSync(path, 'export default =\n');
  chmodSync(path, 0o600);
  const before = process.env[VARIABLE];
  process.env[VARIABLE] = path;
  t.after(() => { if (before === undefined) delete process.env[VARIABLE]; else process.env[VARIABLE] = before; });
  await assert.rejects(liveFromEnvironment(), (error) => error instanceof TypeError && error.cause instanceof SyntaxError);
});

test('a live-node path that cannot be inspected is a TypeError that keeps the filesystem error as its cause', async (t) => {
  const directory = join(privateDataDirectory(t), 'live');
  mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, 'plain.txt');
  writeFileSync(file, '');
  const before = process.env[VARIABLE];
  process.env[VARIABLE] = join(file, 'child.mjs');
  t.after(() => { if (before === undefined) delete process.env[VARIABLE]; else process.env[VARIABLE] = before; });
  await assert.rejects(liveFromEnvironment(), (error) => error instanceof TypeError && /must name a regular file/.test(error.message) && error.cause?.code === 'ENOTDIR');
});

test('a live row fails unless the live endpoint answered at least one forwarded request', async () => {
  const endpoint = 'https://node.invalid';
  const refusing = liveNode({ fetch: async () => new Response('{}', { status: 502 }), endpoint });
  const node = liveNode({ fetch: async () => new Response('{}', { status: 200 }), endpoint });
  assert.throws(() => assertLiveNodeUsed(node), /did not run on the live endpoint/, 'nothing was forwarded');
  node.reply = async () => new Response('{}', { status: 200 });
  await node.fetch(`${endpoint}/rpc`, { method: 'POST', body: '{}' });
  assert.throws(() => assertLiveNodeUsed(node), /did not run on the live endpoint/, 'an answer the test made is not the live endpoint\'s');
  node.reply = null;
  await refusing.fetch(`${endpoint}/rpc`, { method: 'POST', body: '{}' });
  assert.throws(() => assertLiveNodeUsed(refusing), /did not run on the live endpoint/, 'an error answer is not a successful one');
  await node.fetch(`${endpoint}/rpc`, { method: 'POST', body: '{}' });
  assert.doesNotThrow(() => assertLiveNodeUsed(node));
  assert.deepEqual(node.forwarded, [{ stage: null, status: 200 }]);
});
