// The exit status of the dacs-seller bin, read from a child process. Each child runs a copy of the bin beside a fixture `main`
// and an empty identity module, so no seller starts and no wallet or chain SDK loads. The fixtures act in setImmediate, after
// the bin has taken main's status, and print the exit code they find to show it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 30_000;
const LATE_FAILURE = 'setImmediate(() => { throw new Error(`TEST late failure after ${process.exitCode}`); });';

/** Runs the bin in a child over a `main` with the body `mainBody`, and returns the child's exit status and output. */
async function runBinOver(t, mainBody) {
  const root = await mkdtemp(join(tmpdir(), 'TEST-bin-exit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin', 'dacs-seller.mjs'), cli = join(root, 'src', 'cli');
  await mkdir(join(root, 'bin'));
  await mkdir(cli, { recursive: true });
  await copyFile(BIN, bin);
  await writeFile(join(cli, 'node-identity.mjs'), 'export {};\n');
  await writeFile(join(cli, 'main.mjs'), `export async function main() {\n  ${mainBody}\n}\n`);
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  return { status, stdout, stderr };
}

test('a zero status from main exits zero', async (t) => {
  const child = await runBinOver(t, "process.stdout.write('TEST done\\n'); return 0;");
  assert.deepEqual(child, { status: 0, stdout: 'TEST done\n', stderr: '' });
});

test('a nonzero status from main is the exit status after a runtime resets the exit code to zero', async (t) => {
  const child = await runBinOver(t, `process.stderr.write('TEST refused\\n');
  setImmediate(() => { process.stdout.write(\`TEST reset from \${process.exitCode}\\n\`); process.exitCode = 0; });
  return 1;`);
  assert.deepEqual(child, { status: 1, stdout: 'TEST reset from 1\n', stderr: 'TEST refused\n' });
});

test('an uncaught failure after main answered zero exits 1 and prints the failure', async (t) => {
  const child = await runBinOver(t, `${LATE_FAILURE} return 0;`);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /^Error: TEST late failure after 0$/m);
});

test("an uncaught failure after main answered a nonzero status exits with the failure's code", async (t) => {
  const child = await runBinOver(t, `${LATE_FAILURE} return 2;`);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /^Error: TEST late failure after 2$/m);
});
