// The shipped Caddy and systemd templates read as data, and the template test entry's prerequisite checks. The cases that
// need the pinned Caddy binary run only through that entry (test/templates/, npm run seller:templates-test); here they
// are skips that name it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { exactPattern } from '../../../scripts/ci-test-names.mjs';
import { networkTrapLogs, networkTrapNodeOptions } from './helpers/network-trap-log.mjs';
import { INSTALL_PLACEHOLDERS } from './helpers/readme-steps.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const UNIT = 'templates/dacs-seller.service', CADDYFILE = 'templates/Caddyfile';
const TEMPLATE_RUNNER = join(root, 'scripts', 'run-seller-template-tests.mjs');
const RUN_TIMEOUT_MS = 120000;
const PROXY_TITLE = 'the pinned Caddy binary running the shipped Caddyfile, with only its enumerated placeholders and the test certificate configuration substituted, routes to the packed installed CLI: discovery and /ready are served, a wrong Host and forged forwarding headers are refused, and a bad certificate fails';
const README_INSTALL_TITLE = 'the README adoption path runs from an empty directory with recorded fixture seeding of the externally held Listing prerequisite, through init, listing publish and start on the fixture node; publishing a Listing for a fresh key is outside this test';
const DELEGATED = 'delegated to seller-templates';
const INSTALL_HEADING = '## Install a testnet seller';
const template = (path) => readFileSync(join(packageDirectory, path), 'utf8');

// The unit file as { section: { key: [values] } }; comment and blank lines are skipped.
function parseUnit(text) {
  const sections = {};
  let current;
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[(\w+)\]$/.exec(line);
    if (header) { current = sections[header[1]] = {}; continue; }
    const entry = /^(\w+)=(.*)$/.exec(line);
    assert.ok(entry && current, `a key line inside a section: ${line}`);
    (current[entry[1]] ??= []).push(entry[2]);
  }
  return sections;
}

// The section's keys, each of which must appear once.
function singleValues(sections, name) {
  return Object.fromEntries(Object.entries(sections[name]).map(([key, values]) => {
    assert.equal(values.length, 1, `${name}.${key} appears once`);
    return [key, values[0]];
  }));
}

// Values a public template or README must not carry: hosts other than placeholders and loopback, addresses, accounts,
// handles and anything shaped like a key or a recovery phrase. Returns [kind, value] pairs.
const PLACEHOLDER_OR_LOOPBACK = /^(?:<[a-z-]+>|127\.0\.0\.1|\[::1\]|localhost)(?::\d+|:<[a-z-]+>)?$/;
const MNEMONIC_RUN = 12;
const BIP39_WORDS = new Set(wordlist);
const VALUE_PATTERNS = {
  url: /\b[a-z][a-z0-9+.-]*:\/\/([\w.~%:@<>[\]-]+)/gi,
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  ipv6: /(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi,
  address: /\b0x[0-9a-f]{8,}\b/gi,
  agent: /did:demos:agent:[0-9a-f]+/gi,
  email: /[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi,
  handle: /(?<![\w.+-])@[\w-]+/g,
  hex: /\b[0-9a-f]{32,}\b/gi,
  base64: /[A-Za-z0-9+/]{40,}={0,2}/g,
  base64url: /(?<![\w-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])[\w-]{40,}(?![\w-])/g,
  domain: /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app)\b/gi,
  pem: /-----BEGIN [A-Z ]+-----/g,
};
const ALLOWED = {
  url: (match) => PLACEHOLDER_OR_LOOPBACK.test(match[1]),
  ipv4: (match) => match[0] === '127.0.0.1',
  ipv6: (match) => match[0] === '::1' || !/[0-9a-f]/i.test(match[0]),
  handle: (match) => match[0] === '@kynesyslabs',
};
function forbiddenValues(text) {
  const found = [];
  for (const [kind, pattern] of Object.entries(VALUE_PATTERNS)) {
    for (const match of text.matchAll(pattern)) if (!ALLOWED[kind]?.(match)) found.push([kind, match[0]]);
  }
  let run = [];
  for (const word of text.split(/\s+/)) {
    run = BIP39_WORDS.has(word) ? [...run, word] : [];
    if (run.length === MNEMONIC_RUN) found.push(['mnemonic', run.join(' ')]);
  }
  return found;
}

// A directory of tools for the template entry's PATH: node and npm (for the prepared-consumer check's npm pack), and stand-ins
// for systemd-analyze and curl that answer --version, minus the ones named in `without`.
function toolDirectory(parent, without = []) {
  const directory = join(parent, 'bin');
  mkdirSync(directory);
  symlinkSync(process.execPath, join(directory, 'node'));
  symlinkSync(realpathSync(join(dirname(process.execPath), 'npm')), join(directory, 'npm'));
  for (const tool of ['systemd-analyze', 'curl'].filter((name) => !without.includes(name))) {
    writeFileSync(join(directory, tool), '#!/bin/sh\nexit 0\n');
    chmodSync(join(directory, tool), 0o755);
  }
  return directory;
}

test('the systemd unit runs as its own user with a 0700 state directory, UMask 0077, a stop timeout longer than the drain bound, and a start limit that leaves a crash loop failed', async () => {
  const { START_DRAIN_DEADLINE_MS } = await import('../src/cli/start.mjs');
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));
  const sections = parseUnit(template(UNIT));
  assert.deepEqual(Object.keys(sections), ['Unit', 'Service', 'Install']);
  const unit = singleValues(sections, 'Unit'), service = singleValues(sections, 'Service');
  singleValues(sections, 'Install');

  assert.equal(service.User, 'dacs-seller');
  assert.equal(service.Group, 'dacs-seller');
  for (const key of ['DynamicUser', 'Environment', 'EnvironmentFile']) assert.equal(Object.hasOwn(service, key), false, `no ${key}`);
  assert.equal(service.StateDirectory, 'dacs-seller');
  assert.equal(service.StateDirectoryMode, '0700');
  assert.equal(service.UMask, '0077');

  assert.doesNotMatch(service.ExecStart, /%/);
  const words = service.ExecStart.split(' ');
  assert.equal(words.length, 5, service.ExecStart);
  assert.equal(words[0], '<node-path>');
  assert.equal(words[1], posix.join('/opt/dacs-seller/node_modules', manifest.name, manifest.bin['dacs-seller']));
  assert.deepEqual(words.slice(-3), ['start', '--data-dir', `/var/lib/${service.StateDirectory}`]);

  assert.equal(service.Restart, 'on-failure');
  for (const key of ['StartLimitIntervalSec', 'StartLimitBurst']) assert.equal(Object.hasOwn(service, key), false, `${key} is in [Unit]`);
  assert.ok(Number(unit.StartLimitIntervalSec) > Number(unit.StartLimitBurst) * Number(service.RestartSec), 'a crash loop reaches the start limit');
  assert.ok(Number(service.TimeoutStopSec) * 1000 > START_DRAIN_DEADLINE_MS, `TimeoutStopSec ${service.TimeoutStopSec} s exceeds the ${START_DRAIN_DEADLINE_MS} ms drain bound`);
  assert.equal(service.NoNewPrivileges, 'yes');
});

test('the Caddy template terminates TLS for the placeholder domain, proxies to the loopback listener and keeps the Host header', () => {
  const lines = template(CADDYFILE).split('\n');
  const comments = lines.filter((line) => line.startsWith('#')), body = lines.filter((line) => line !== '' && !line.startsWith('#'));
  const placeholders = (part) => [...new Set(part.join('\n').match(/<[a-z-]+>/g))].sort();
  assert.deepEqual(placeholders(body), ['<listener-port>', '<your-domain>']);
  assert.deepEqual(placeholders(comments), placeholders(body), 'the header comment lists exactly the placeholders used');
  assert.deepEqual(body, ['<your-domain> {', '\treverse_proxy 127.0.0.1:<listener-port>', '}']);
  assert.doesNotMatch(body.join('\n'), /header_up|trusted_proxies|\btls\b|:\/\//);
});

// The README parts the install documentation owns: the introduction with its guard sentence, the install section, and key
// custody through package checks. The host API example between them stays outside the scan: its `standardRevision` is a long
// literal that belongs there.
function readmeScanSpans() {
  const text = readFileSync(join(packageDirectory, 'README.md'), 'utf8');
  const install = text.indexOf(`\n${INSTALL_HEADING}\n`), afterInstall = text.indexOf('\n## ', install + 1);
  const custody = text.indexOf('\n### Seller key custody\n');
  assert.ok(install > 0 && afterInstall > install && custody > afterInstall, 'the README has its introduction, install section and custody section in order');
  return { intro: text.slice(0, install), install: text.slice(install, afterInstall), custody: text.slice(custody) };
}

test('templates and README name no host, address or account and contain no key-like value', () => {
  for (const path of [UNIT, CADDYFILE]) assert.deepEqual(forbiddenValues(template(path)), [], path);
  for (const [name, span] of Object.entries(readmeScanSpans())) assert.deepEqual(forbiddenValues(span), [], `README ${name}`);
  // The same scan finds each kind of value planted in a copy of a shipped template and of the README install section.
  const pem = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const planted = { hex: 'ab'.repeat(32), url: 'https://seller.example/', ipv4: '192.0.2.10', ipv6: '2001:db8::10', address: `0x${'cd'.repeat(20)}`,
    agent: `did:demos:agent:${'ef'.repeat(4)}`, email: 'operator@example.org', handle: '@someone', base64: 'Q'.repeat(44), pem,
    mnemonic: wordlist.slice(0, MNEMONIC_RUN).join(' '), base64url: Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7)).toString('base64url'),
    domain: 'seller.example.org' };
  const { install } = readmeScanSpans();
  for (const [kind, value] of Object.entries(planted)) {
    for (const copy of [`${template(CADDYFILE)}# ${value}\n`, `${install}\n${value}\n`]) {
      const kinds = forbiddenValues(copy).map(([found]) => found);
      assert.ok(kinds.includes(kind), `a planted ${kind} is found: ${kinds}`);
    }
  }
});

test('the README install placeholders are the enumerated ones, the enrollment key and both receipt fee ceilings among them, and a key-like value in their place is found', () => {
  const { install } = readmeScanSpans();
  const used = [...new Set(install.match(/<[a-z-]+>/g))].sort();
  assert.deepEqual(used, [...INSTALL_PLACEHOLDERS].sort());
  for (const name of ['<enrollment-attestation-key>', '<pay-fee-ceiling-os>', '<anchor-fee-ceiling-os>']) assert.ok(used.includes(name), name);
  const keyLike = { '<enrollment-attestation-key>': Buffer.alloc(32, 0xa5).toString('base64url'), '<pay-fee-ceiling-os>': 'ab'.repeat(32),
    '<anchor-fee-ceiling-os>': `0x${'cd'.repeat(32)}` };
  for (const [placeholder, value] of Object.entries(keyLike)) {
    assert.ok(install.includes(placeholder), placeholder);
    assert.notDeepEqual(forbiddenValues(install.replaceAll(placeholder, value)), [], `${value} in place of ${placeholder} is found`);
  }
});

test(PROXY_TITLE, (t) => { t.skip(DELEGATED); });

test(README_INSTALL_TITLE, (t) => { t.skip(DELEGATED); });

test('with Caddy absent, the default suite runs the Caddy-free template assertions and reports the proxy and README install cases as delegated skips, never as passes', () => {
  const patterns = [PROXY_TITLE, README_INSTALL_TITLE].map((title) => `--test-name-pattern=${exactPattern(title)}`);
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...patterns, fileURLToPath(import.meta.url)],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: RUN_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
  for (const title of [PROXY_TITLE, README_INSTALL_TITLE]) {
    const skipped = new RegExp(`^ok \\d+ - ${exactPattern(title).slice(1, -1)} # SKIP ${DELEGATED}$`, 'gm');
    assert.equal(child.stdout.match(skipped)?.length, 1, title);
  }
  for (const count of ['# tests 2', '# pass 0', '# fail 0', '# skipped 2']) assert.match(child.stdout, new RegExp(`^${count}$`, 'm'));
  const listed = JSON.parse(spawnSync(process.execPath, ['scripts/run-seller-tests.mjs', '--list'], { cwd: root, encoding: 'utf8' }).stdout);
  const templateTests = readdirSync(join(packageDirectory, 'test', 'templates')).filter((name) => name.endsWith('.test.mjs'));
  assert.ok(templateTests.length > 0);
  assert.deepEqual(listed.filter((name) => templateTests.includes(name) || name.includes('/')), []);
});

test('the template entry exits 1 before running any test when the Caddy binary is missing or its SHA-256 differs, or another prerequisite is missing, and opens no network connection', (t) => {
  const consumer = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(consumer, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-template-prerequisites-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const otherBytes = join(work, 'caddy');
  writeFileSync(otherBytes, '#!/bin/sh\nexit 0\n');
  chmodSync(otherBytes, 0o755);
  const unprepared = join(work, 'unprepared');
  mkdirSync(unprepared);
  const variants = [
    { label: 'no --caddy', args: [], failed: ['caddy-argument'] },
    { label: 'a relative --caddy', args: ['--caddy', 'caddy'], failed: ['caddy-argument'] },
    { label: 'a missing Caddy file', args: ['--caddy', join(work, 'absent')], failed: ['caddy-binary'] },
    { label: 'a Caddy file of other bytes', args: ['--caddy', otherBytes], failed: ['caddy-sha256'] },
    { label: 'no systemd-analyze', args: ['--caddy', otherBytes], without: ['systemd-analyze'], failed: ['caddy-sha256', 'systemd-analyze'] },
    { label: 'no curl', args: ['--caddy', otherBytes], without: ['curl'], failed: ['caddy-sha256', 'curl-binary'] },
    { label: 'no prepared consumer named', args: ['--caddy', otherBytes], consumer: null, failed: ['caddy-sha256', 'prepared-consumer'] },
    { label: 'an unprepared consumer', args: ['--caddy', otherBytes], consumer: unprepared, failed: ['caddy-sha256', 'prepared-consumer'] },
  ];
  for (const [index, variant] of variants.entries()) {
    const directory = join(work, String(index));
    mkdirSync(directory);
    const smokeDirectory = variant.consumer === undefined ? consumer : variant.consumer;
    const env = { PATH: toolDirectory(directory, variant.without), HOME: directory, npm_config_update_notifier: 'false',
      NODE_OPTIONS: networkTrapNodeOptions(directory), ...(smokeDirectory === null ? {} : { DACS_SELLER_SMOKE_DIR: smokeDirectory }) };
    const child = spawnSync(process.execPath, [TEMPLATE_RUNNER, ...variant.args], { cwd: root, encoding: 'utf8', env, timeout: RUN_TIMEOUT_MS });
    assert.equal(child.status, 1, `${variant.label}: ${child.stderr}`);
    const named = [...child.stderr.matchAll(/^\[seller-templates\] prerequisite ([a-z0-9-]+): \S/gm)].map((match) => match[1]);
    assert.deepEqual(named, variant.failed, `${variant.label}: ${child.stderr}`);
    assert.doesNotMatch(child.stdout, /TAP version|^# tests/m, variant.label);
    const logs = networkTrapLogs(directory);
    assert.deepEqual(logs.filter((log) => log.pid === child.pid).map((log) => log.argv[1]), [TEMPLATE_RUNNER], `${variant.label}: the runner was observed`);
    const packs = logs.filter((log) => log.argv.includes('pack'));
    assert.equal(packs.length, smokeDirectory === null ? 0 : 2, `${variant.label}: both npm pack processes were observed`);
    assert.equal(logs.length, 1 + packs.length, `${variant.label}: no other process, and no test process, started`);
    for (const log of logs) assert.deepEqual(log.calls, [], `${variant.label}: ${log.argv.join(' ')} made no network call`);
  }
});
