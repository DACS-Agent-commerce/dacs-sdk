// The seller's template test entry: the files in packages/dacs-seller/test/templates/, which need the pinned Caddy binary
// (scripts/seller-template-caddy.json), systemd-analyze, curl and a prepared seller consumer (DACS_SELLER_SMOKE_DIR).
//   --list                      prints the registry and checks nothing
//   --caddy <absolute path>     checks every prerequisite, then runs the files in one test process and exits with its status
//   --test-name-pattern <regex> is passed to that test process (for the entry's own tests; CI never gives it)
// A missing or different prerequisite is reported on its own stderr line and exits 1 before any test process starts.
// It downloads nothing and opens no socket.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { staleSetupReason } from './prepare-seller-consumer.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// The test directory and guard loader, as in scripts/run-seller-tests.mjs, which exports nothing.
const files = readdirSync(new URL('../packages/dacs-seller/test/templates/', import.meta.url)).filter((name) => name.endsWith('.test.mjs')).sort();
const guardFixture = pathToFileURL(fileURLToPath(new URL('../packages/dacs-seller/test/helpers/kit-guard-fixture.mjs', import.meta.url))).href;
const PREREQUISITE_TIMEOUT_MS = 30_000;

// Why the file at `caddy` is not the pinned binary, as [prerequisite, reason], or null when it is.
function caddyFailure(caddy) {
  const pinned = JSON.parse(readFileSync(new URL('./seller-template-caddy.json', import.meta.url), 'utf8'));
  try {
    if (!statSync(caddy).isFile()) return ['caddy-binary', `${caddy} is not a regular file`];
    accessSync(caddy, constants.X_OK);
  } catch (error) {
    return ['caddy-binary', `${caddy}: ${error.code ?? error.message}`];
  }
  const digest = createHash('sha256').update(readFileSync(caddy)).digest('hex');
  return digest === pinned.binarySha256 ? null : ['caddy-sha256', `${digest} is not Caddy ${pinned.version}'s pinned ${pinned.binarySha256}`];
}

// Why the prepared consumer cannot be used, or null when it is current for these sources.
function consumerFailure(directory) {
  if (!directory) return 'DACS_SELLER_SMOKE_DIR is unset';
  try {
    return staleSetupReason(directory);
  } catch (error) {
    return `checking ${directory} failed: ${error.message}`;
  }
}

// Every failed prerequisite as [name, reason], in a fixed order.
function failedPrerequisites(caddy) {
  const failed = [typeof caddy === 'string' && isAbsolute(caddy) ? caddyFailure(caddy) : ['caddy-argument', '--caddy <absolute path> is required']];
  for (const [name, command] of [['systemd-analyze', 'systemd-analyze'], ['curl-binary', 'curl']]) {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: PREREQUISITE_TIMEOUT_MS });
    if (result.status !== 0) failed.push([name, `${command} --version did not exit 0 (${result.error?.code ?? `exit ${result.status}`})`]);
  }
  const consumer = consumerFailure(process.env.DACS_SELLER_SMOKE_DIR);
  if (consumer !== null) failed.push(['prepared-consumer', consumer]);
  return failed.filter(Boolean);
}

const { values } = parseArgs({ options: { list: { type: 'boolean' }, caddy: { type: 'string' }, 'test-name-pattern': { type: 'string' } } });
if (values.list) {
  process.stdout.write(JSON.stringify(files) + '\n');
} else {
  const failed = failedPrerequisites(values.caddy);
  for (const [name, reason] of failed) process.stderr.write(`[seller-templates] prerequisite ${name}: ${reason}\n`);
  if (failed.length > 0) {
    process.exitCode = 1;
  } else {
    const pattern = values['test-name-pattern'] === undefined ? [] : [`--test-name-pattern=${values['test-name-pattern']}`];
    const nodeOptions = [process.env.NODE_OPTIONS, '--import=' + guardFixture].filter(Boolean).join(' ');
    const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', '--test-concurrency=1', ...pattern, ...files.map((name) => 'packages/dacs-seller/test/templates/' + name)],
      { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: nodeOptions, DACS_SELLER_CADDY: values.caddy } });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  }
}
