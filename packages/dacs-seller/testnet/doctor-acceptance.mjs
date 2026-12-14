// The operator-run acceptance of `dacs-seller doctor` against the public testnet: never part of the test suite and never packed.
// It runs the installed package's own bin once, with the unshipped guard fixture registered for the installed guard module, on a
// complete private data directory whose seller.json names a reviewed testnet node and whose key is funded. It passes only when
// the bin exits 0 with every preflight check PASS (local TLS may be not yet applicable in proxy mode) and the running-only checks
// not yet applicable, and prints one JSON record of the run.
//
//   node packages/dacs-seller/testnet/doctor-acceptance.mjs --app <dir made by npm run seller:prepare> --data-dir <seller directory>
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const RUN_TIMEOUT_MS = 120_000;
const KIT_GUARD_FIXTURE_URL = new URL('../test/helpers/kit-guard-fixture.mjs', import.meta.url).href;
const PREFLIGHT_PASSES = ['config', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', 'node-pin', 'node-qualification', 'balance'];
const RUNNING_ONLY = ['served-certificate', 'signed-discovery'];

const { values: { app, 'data-dir': dataDirectory } } = parseArgs({ options: { app: { type: 'string' }, 'data-dir': { type: 'string' } } });
if (!app || !dataDirectory) throw new TypeError('usage: doctor-acceptance.mjs --app <prepared consumer> --data-dir <seller directory>');

const work = realpathSync(mkdtempSync(join(tmpdir(), 'doctor-acceptance-')));
try {
  const installedGuard = pathToFileURL(realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'kit-operation-guard.mjs'))).href;
  const register = join(work, 'register-kit-guard-fixture.mjs');
  writeFileSync(register, `import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_FIXTURE_URL)};\nregisterKitGuardFixture([${JSON.stringify(installedGuard)}]);\n`);
  const started = performance.now();
  const child = spawnSync(process.execPath, [join(app, 'node_modules', '.bin', 'dacs-seller'), 'doctor', '--data-dir', dataDirectory], {
    cwd: app, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, NODE_OPTIONS: `--import=${pathToFileURL(register).href}` } });
  const elapsedMs = Math.round(performance.now() - started);
  const lines = child.stdout.trimEnd().split('\n');
  const statusOf = (name) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const problems = [
    ...PREFLIGHT_PASSES.filter((name) => !statusOf(name)?.startsWith('PASS')).map((name) => `${name} did not pass`),
    ...(/^(PASS|NOT-APPLICABLE-YET)/.test(statusOf('tls') ?? '') ? [] : ['tls did not pass']),
    ...RUNNING_ONLY.filter((name) => !statusOf(name)?.startsWith('NOT-APPLICABLE-YET')).map((name) => `${name} was not reported as not yet applicable`),
    ...(child.status === 0 && lines.at(-1) === 'doctor: passed' ? [] : [`doctor exited ${child.status}`]),
  ];
  process.stdout.write(`${JSON.stringify({ guard: 'test-set', node: process.version, exit: child.status, elapsedMs, report: lines, problems })}\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
