// The shipped templates as the packed package installs them, checked by the programs that run them: the pinned Caddy
// binary (DACS_SELLER_CADDY, set by the template entry) and systemd-analyze, and the harness that runs that binary on the
// packed Caddyfile with recorded test-only lines. These tests run only through npm run seller:templates-test, which checks
// those prerequisites and the prepared consumer first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { exactPattern } from '../../../../scripts/ci-test-names.mjs';
import { startCaddy } from '../helpers/caddy-harness.mjs';
import { LISTING_AUTHORITY, tlsListener } from '../helpers/listener-host.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const PACKED_TEMPLATES = 'node_modules/@kynesyslabs/dacs-seller/templates';
const RUN_TIMEOUT_MS = 120000;
const SYNTAX_TITLE = 'the pinned Caddy validates the packed installed Caddyfile with only its two documented placeholders filled';
// Set only by the nested-run test below: the syntax test then appends an unmatched brace, so Caddy must refuse the file.
const BREAK_SYNTAX = 'DACS_TEST_BREAK_CADDYFILE';

// The packed template `name` from the prepared consumer, after checking it is the checkout's file byte for byte and the
// file the CI step whose command matches `stepCommand` reads.
function packedTemplate(name, stepCommand) {
  const consumer = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(consumer, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const packed = readFileSync(join(realpathSync(consumer), PACKED_TEMPLATES, name));
  assert.deepEqual(packed, readFileSync(new URL(`../../templates/${name}`, import.meta.url)), `the packed ${name} is the checkout's`);
  const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = ci.jobs['seller-templates'].steps.filter((step) => stepCommand.test(step.run ?? ''));
  assert.equal(steps.length, 1, String(stepCommand));
  assert.ok(steps[0].run.includes(`"$DACS_SELLER_SMOKE_DIR/${PACKED_TEMPLATES}/${name}"`), `CI checks the packed ${name}`);
  return packed.toString('utf8');
}

function workDirectory(t, prefix) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
}

test(SYNTAX_TITLE, (t) => {
  const caddy = process.env.DACS_SELLER_CADDY;
  assert.ok(caddy, 'DACS_SELLER_CADDY names the pinned Caddy binary; run npm run seller:templates-test -- --caddy <path>');
  const work = workDirectory(t, 'TEST-caddyfile-');
  const filled = packedTemplate('Caddyfile', /caddy" validate /).replaceAll('<your-domain>', 'seller.example').replaceAll('<listener-port>', '8080');
  writeFileSync(join(work, 'Caddyfile'), process.env[BREAK_SYNTAX] === '1' ? `${filled}}\n` : filled);
  const result = spawnSync(caddy, ['validate', '--adapter', 'caddyfile', '--config', join(work, 'Caddyfile')],
    { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work, XDG_CONFIG_HOME: work, XDG_DATA_HOME: work }, timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Valid configuration$/m);
});

test('systemd-analyze verifies the packed installed unit with only its Node-path placeholder filled', (t) => {
  const work = workDirectory(t, 'TEST-systemd-unit-');
  const unit = join(work, 'dacs-seller.service');
  writeFileSync(unit, packedTemplate('dacs-seller.service', /systemd-analyze verify /).replaceAll('<node-path>', process.execPath));
  const result = spawnSync('systemd-analyze', ['verify', unit], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
});

// The certificate a TLS client trusting `ca` is served at 127.0.0.1:`port` for the Listing's host.
const servedCertificate = (port, ca) => new Promise((resolve, reject) => {
  const socket = connect({ host: '127.0.0.1', port, servername: LISTING_AUTHORITY, ca }, () => { resolve(socket.getPeerCertificate()); socket.destroy(); });
  socket.on('error', reject);
});

test('through the template entry with `DACS_SELLER_CADDY` set, `startCaddy` starts the pinned binary on free ports, serves the test-only certificate and stops it; removing the harness fails the row', async (t) => {
  const caddy = process.env.DACS_SELLER_CADDY;
  assert.ok(caddy, 'DACS_SELLER_CADDY names the pinned Caddy binary; run npm run seller:templates-test -- --caddy <path>');
  const work = workDirectory(t, 'TEST-caddy-harness-');
  const { ca } = tlsListener(work);
  const certificate = join(work, 'listener-cert.pem'), key = join(work, 'listener-key.pem');
  const caddyfile = packedTemplate('Caddyfile', /caddy" validate /).replaceAll('<your-domain>', LISTING_AUTHORITY).replaceAll('<listener-port>', '8080');
  const testLines = { global: ['admin off', 'auto_https disable_certs', 'ocsp_stapling off'], site: [`tls ${certificate} ${key}`] };
  const harness = await startCaddy({ caddyBinary: caddy, caddyfile, work, testLines });
  let stopped = false;
  t.after(() => (stopped ? undefined : harness.close()));
  const port = Number(new URL(harness.origin).port);
  assert.equal((await servedCertificate(port, ca)).fingerprint256, new X509Certificate(ca).fingerprint256, 'Caddy serves the test-only certificate');
  const { addedLines } = harness.transcript();
  assert.deepEqual(addedLines.filter((line) => !/^https?_port \d+$/.test(line)), [...testLines.global, ...testLines.site]);
  assert.ok(addedLines.includes(`https_port ${port}`) && addedLines.some((line) => /^http_port \d+$/.test(line)));
  await harness.close();
  stopped = true;
  await assert.rejects(servedCertificate(port, ca), { code: 'ECONNREFUSED' });
});

test('with valid prerequisites the template entry starts the packed-template syntax test exactly once and returns a nested test failure', () => {
  // The nested entry is started as CI starts it: without this test process's loaders or its test-runner context.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_OPTIONS', 'NODE_TEST_CONTEXT'].includes(name)));
  const nested = (extra) => spawnSync('npm', ['run', '--silent', 'seller:templates-test', '--', '--caddy', process.env.DACS_SELLER_CADDY,
    '--test-name-pattern', exactPattern(SYNTAX_TITLE)], { cwd: root, encoding: 'utf8', env: { ...env, ...extra }, timeout: RUN_TIMEOUT_MS });
  const title = exactPattern(SYNTAX_TITLE).slice(1, -1);
  const passing = nested({});
  assert.equal(passing.status, 0, passing.stderr);
  assert.equal(passing.stdout.match(new RegExp(`^ok \\d+ - ${title}$`, 'gm'))?.length, 1, passing.stdout);
  for (const count of ['# tests 1', '# pass 1', '# skipped 0']) assert.match(passing.stdout, new RegExp(`^${count}$`, 'm'));

  const failing = nested({ [BREAK_SYNTAX]: '1' });
  assert.equal(failing.status, 1, failing.stderr);
  assert.equal(failing.stdout.match(new RegExp(`^not ok \\d+ - ${title}$`, 'gm'))?.length, 1, failing.stdout);
  for (const count of ['# tests 1', '# fail 1', '# skipped 0']) assert.match(failing.stdout, new RegExp(`^${count}$`, 'm'));
});
