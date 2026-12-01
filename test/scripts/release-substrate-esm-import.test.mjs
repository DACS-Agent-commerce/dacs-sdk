// Pins a plain Node ESM import of @kynesyslabs/dacs/substrate (#645).
// demosdk 4.0.16 imports the directory demoswork/operations/, which Node refuses.
// The peer floor is 4.0.17, and this entry loads that build with no loader.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const { lowestAllowedVersion } = await import('../../scripts/verify-packed-entry-imports.mjs');

test('the demosdk peer floor excludes the 4.0.16 directory import', () => {
  const lowest = lowestAllowedVersion(manifest.peerDependencies['@kynesyslabs/demosdk']);
  const [major, minor, patch] = lowest.split('.').map(Number);
  assert.ok(major > 4 || (major === 4 && (minor > 0 || patch >= 17)), `lowest allowed demosdk is ${lowest}`);
});

test('plain Node ESM imports @kynesyslabs/dacs/substrate with no loader', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('@kynesyslabs/dacs/substrate')"], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
});
