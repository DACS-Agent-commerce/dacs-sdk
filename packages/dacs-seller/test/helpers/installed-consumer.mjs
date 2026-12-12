// The prepared seller consumer (npm run seller:prepare) and the child processes tests run in it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { staleSetupReason } from '../../../../scripts/prepare-seller-consumer.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
/** The deadline of one child run in the prepared consumer. */
export const INSTALLED_RUN_TIMEOUT_MS = 120000;

/** Returns the real path of the prepared consumer named by DACS_SELLER_SMOKE_DIR; fails unless it is outside the repository and current for these sources. */
export function preparedConsumer() {
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(preparedPath);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}

/**
 * Runs `script` as a module with `nodeBinary` in a child in `app`, with only PATH, TMPDIR (`work`) and `nodeOptions`, and returns
 * the JSON of its last stdout line. Fails unless the child exits 0.
 */
export function runInConsumer(app, work, script, { nodeBinary = process.execPath, nodeOptions, args = [] } = {}) {
  const env = { PATH: process.env.PATH, TMPDIR: work, ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}) };
  const child = spawnSync(nodeBinary, ['--input-type=module', '-e', script, ...args], { cwd: app, env, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(child.status, 0, `the consumer child failed\n${child.stdout}\n${child.stderr}`);
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

/**
 * Returns the file: URL of `path` (package-relative, such as 'src/host.mjs') in the seller installed in `app`. Test inspection
 * only: it reads the installed package's files past its exports, which are only the root, package.json and PROFILE.json.
 * Fails for an absolute path, a `..` segment, a missing file or a file outside the installed package.
 */
export function installedSellerFile(app, path) {
  assert.ok(!isAbsolute(path) && !path.split('/').includes('..'), `${path} is a package-relative path`);
  const packageRoot = realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller'));
  const file = realpathSync(join(packageRoot, path));
  assert.ok(file.startsWith(packageRoot + sep), `${path} is inside the installed seller`);
  return pathToFileURL(file).href;
}
