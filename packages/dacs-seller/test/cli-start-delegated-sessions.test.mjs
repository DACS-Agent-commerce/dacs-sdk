// `dacs-seller start` and the delegated sessions setting: with the `delegatedSessions` member in seller.json the host gets
// the key from the one fixed file in the data directory and serves the session routes; without it the host serves no session
// route. Every refusal at the key read happens before the lock and any store, and the start process zero-fills its own copy.
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { callbackSink, fixtureIdentity, hostStarts, runStartOver, startEvidence } from './helpers/cli-start-run.mjs';

// Loaded after the harness has installed its test hooks, so the client's purchase hold and the seller's test stand-ins apply.
const { SELLER_CONFIG_FILE, SELLER_SESSION_KEY_FILE } = await import('../src/cli/config.mjs');
const { runSessionKey } = await import('../src/cli/session-key.mjs');
const { sellerDelegatedKeyProbe } = await import('../src/dacs/seller-delegated-keys.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { testWallet } = await import('./helpers/protocol-fixture.mjs');
const { main } = await import('../src/cli/main.mjs');
const { START_DRAIN_DEADLINE_MS } = await import('../src/cli/start.mjs');
const SESSION_KEY_FORMAT = 'dacs-seller-session-key/v1';
const SESSION_KEY_PATTERN = /^did:demos:agent:[0-9a-f]{64}$/;
const JOB_ID = '01J8N4YV7YVYQ4DB7M8T000001';
// The last base64url character of a 32-byte key takes only its top four bits; the next character in its group sets the two pad
// bits and keeps the same 32 bytes, so the text is not the canonical encoding.
const NONCANONICAL_LAST = new Map([['A', 'B'], ['Q', 'R'], ['g', 'h'], ['w', 'x']]);
const nonCanonical = (text) => text.slice(0, -1) + (NONCANONICAL_LAST.get(text.at(-1)) ?? 'B');

const keyPathOf = (dataDirectory) => join(dataDirectory, SELLER_SESSION_KEY_FILE);
const sessionKeyRecord = (encryptionKey) => Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey })}\n`);
const validKeyText = () => Buffer.alloc(32, 1).toString('base64url');

/** Every entry under `directory` with its mode, owner and, for a regular file, its bytes. */
function snapshot(directory) {
  return readdirSync(directory).sort().map((name) => {
    const stat = lstatSync(join(directory, name));
    return [name, stat.mode, stat.uid, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
  });
}

/** The purchase world with delegated sessions turned on: its key file published, then seller.json naming it. */
async function delegatedWorld(t) {
  const world = await purchaseWorld(t);
  await runSessionKey({ dataDirectory: world.dataDirectory, stdout: { write() {} } });
  writeConfig(world.dataDirectory, { ...world.config, delegatedSessions: { encryptionKeyPath: keyPathOf(world.dataDirectory) } });
  return world;
}

/** The scope one job's session key is begun under, on the started host's own Listing pin. */
const scopeFor = (world) => ({ jobId: JOB_ID, buyer: testWallet(13).claim, listingPin: listingPin(world.listing), expiresAt: Date.now() + 60_000 });

/** Runs `dacs-seller start --data-dir <dir>` through the command table; resolves `{ status, stdout, stderr }`. */
async function dispatchStart(world) {
  const stdout = callbackSink(), stderr = callbackSink();
  const status = await main(['start', '--data-dir', world.dataDirectory], { stdout, stderr, identity: fixtureIdentity });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

/** A POST of `body` to `path` on `host`, with the public origin's Host header; resolves `{ status, body }`. */
function postRoute(host, path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const sent = httpRequest(new URL(path, host.url), { method: 'POST', headers: { host: new URL(host.publicOrigin).host,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (reply) => {
      let text = '';
      reply.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* a refusal body that is not JSON stays null */ }
        resolve({ status: reply.statusCode, body: parsed });
      });
    });
    sent.on('error', reject);
    sent.end(payload);
  });
}

test('start with delegatedSessions in seller.json gives the host the key from the session key file, and the host serves delegated sessions', async (t) => {
  const world = await delegatedWorld(t), run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  const options = hostStarts.at(-1).args[0];
  assert.equal(options.dataDirectory, world.dataDirectory);
  assert.equal(typeof options.buildCapabilities, 'function');
  assert.equal(typeof options.beforeListen, 'function');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);
  assert.equal(options.abortDeadlineMs, START_DRAIN_DEADLINE_MS);
  assert.ok(options.delegatedSessions?.encryptionKey instanceof Uint8Array, 'the host got the key read from the file');
  assert.match(run.host.sessions.begin(scopeFor(world)).claim, SESSION_KEY_PATTERN);
  assert.notEqual((await postRoute(run.host, DACS_SELLER_SESSION_PATHS.begin, {})).status, 404, 'the begin route is served');
  const direct = await postRoute(run.host, DACS_SELLER_HTTP_PATHS.payments, {});
  assert.deepEqual([direct.status, direct.body?.error], [403, 'seller_session_identity_required']);
  assert.equal(run.stdout.text, `listening: ${run.host.url}\npublic origin: ${world.config.publicOrigin}\n${DEFAULT_AGE_REPORT}`);
  await run.stop();
});

test('start without delegatedSessions passes no session key to the host, which serves no session route, as before', async (t) => {
  const world = await purchaseWorld(t), run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  assert.equal(Object.hasOwn(hostStarts.at(-1).args[0], 'delegatedSessions'), false);
  assert.equal(run.host.sessions, undefined);
  assert.equal((await postRoute(run.host, DACS_SELLER_SESSION_PATHS.begin, {})).status, 404);
  await run.stop();
});

test('start refuses a missing session key file with seller_session_key_missing before the lock, and writes nothing', async (t) => {
  const world = await delegatedWorld(t);
  rmSync(keyPathOf(world.dataDirectory));
  const before = snapshot(world.dataDirectory), starts = hostStarts.length, loads = startEvidence.loads.length;
  assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_missing"}\n' });
  assert.equal(hostStarts.length, starts, 'startSellerHost was never called');
  assert.equal(startEvidence.loads.length, loads, 'the packaged evidence was never read');
  assert.deepEqual(snapshot(world.dataDirectory), before);
  assert.equal(existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'there is no lock file');
});

test('start refuses a malformed session key file with seller_session_key_format_invalid and writes nothing', async (t) => {
  const world = await delegatedWorld(t), keyPath = keyPathOf(world.dataDirectory), canonical = validKeyText();
  const cases = {
    'not UTF-8': Buffer.from([0xff, 0xfe]),
    'not JSON': Buffer.from('{'),
    'an extra member': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: canonical, extra: true })}\n`),
    'a missing member': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT })}\n`),
    'another format string': Buffer.from(`${JSON.stringify({ format: 'dacs-seller-session-key/v2', encryptionKey: canonical })}\n`),
    'a non-string key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: 42 })}\n`),
    'a padded key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: `${canonical}=` })}\n`),
    'a non-canonical key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: nonCanonical(canonical) })}\n`),
    'a 31-byte key': sessionKeyRecord(Buffer.alloc(31, 1).toString('base64url')),
    'a 33-byte key': sessionKeyRecord(Buffer.alloc(33, 1).toString('base64url')),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    writeFileSync(keyPath, bytes, { mode: 0o600 });
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_format_invalid"}\n' }, label);
    assert.deepEqual(readFileSync(keyPath), bytes, `${label}: the stored file is unchanged`);
  }
});

test('start refuses a session key file that is not a private regular file of this user, or outside a private data directory, and writes nothing', async (t) => {
  const world = await delegatedWorld(t), dataDirectory = world.dataDirectory, keyPath = keyPathOf(dataDirectory);
  const target = join(dataDirectory, 'session-key-link-target.json');
  const cases = [
    ['mode 0644', () => { writeFileSync(keyPath, sessionKeyRecord(validKeyText())); chmodSync(keyPath, 0o644); }, 'seller_session_key_unavailable'],
    ['a symbolic link', () => { writeFileSync(target, sessionKeyRecord(validKeyText()), { mode: 0o600 }); rmSync(keyPath, { recursive: true, force: true }); symlinkSync(target, keyPath); }, 'seller_session_key_unavailable'],
    ['a directory', () => { rmSync(keyPath, { recursive: true, force: true }); mkdirSync(keyPath, { mode: 0o700 }); }, 'seller_session_key_unavailable'],
    ['an empty file', () => { rmSync(keyPath, { recursive: true, force: true }); writeFileSync(keyPath, Buffer.alloc(0), { mode: 0o600 }); }, 'seller_session_key_unavailable'],
    ['a 257-byte file', () => { rmSync(keyPath, { recursive: true, force: true }); writeFileSync(keyPath, Buffer.alloc(257, 0x20), { mode: 0o600 }); }, 'seller_session_key_unavailable'],
  ];
  for (const [label, arrange, code] of cases) {
    arrange();
    const before = snapshot(dataDirectory);
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: `{"code":"${code}"}\n` }, label);
    assert.deepEqual(snapshot(dataDirectory), before, `${label}: nothing is written`);
  }
  writeFileSync(keyPath, sessionKeyRecord(validKeyText()), { mode: 0o600 });
  chmodSync(dataDirectory, 0o755);
  try {
    const before = snapshot(dataDirectory);
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_location_invalid"}\n' });
    assert.deepEqual(snapshot(dataDirectory), before, 'nothing is written');
  } finally {
    chmodSync(dataDirectory, 0o700);
  }
});

test('no start output or refusal carries the session key in any encoding', async (t) => {
  const world = await delegatedWorld(t), key = Buffer.from(JSON.parse(readFileSync(keyPathOf(world.dataDirectory), 'utf8')).encryptionKey, 'base64url');
  const forms = [key.toString('hex'), key.toString('base64'), key.toString('base64url')];
  const run = await runStartOver(t, world);
  for (const form of forms) assert.ok(!run.stdout.text.includes(form), 'stdout carries no encoding of the key');
  await run.stop();
  rmSync(keyPathOf(world.dataDirectory));
  const refused = await dispatchStart(world);
  for (const form of forms) assert.ok(!refused.stderr.includes(form), 'a refusal carries no encoding of the key');
  const configBytes = readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), 'utf8');
  for (const form of forms) assert.ok(!configBytes.includes(form), 'seller.json carries no encoding of the key');
});

test('a restart with the same session key file reopens the stored session key, and a replaced key file leaves it unopened and unreplaced', async (t) => {
  const world = await delegatedWorld(t), scope = scopeFor(world), keyPath = keyPathOf(world.dataDirectory);
  const first = await runStartOver(t, world), claim = first.host.sessions.begin(scope).claim, revision = first.host.sessions.state(scope.jobId).revision;
  await first.stop();
  const second = await runStartOver(t, world);
  assert.equal(second.host.sessions.begin(scope).claim, claim, 'the restart replays the same claim');
  await second.stop();
  const replaced = sessionKeyRecord(Buffer.alloc(32, 0x42).toString('base64url'));
  writeFileSync(keyPath, replaced, { mode: 0o600 });
  const third = await runStartOver(t, world);
  assert.throws(() => third.host.sessions.begin(scope), (error) => error?.code === 'seller_session_row_invalid' && error.cause === undefined);
  const state = third.host.sessions.state(scope.jobId);
  assert.deepEqual([state.claim, state.revision], [claim, revision], 'the stored row is unchanged');
  await third.stop();
  assert.deepEqual(readFileSync(keyPath), replaced, 'the replaced key file is never replaced');
});

test('the start process zero-fills its own copy of the session key once the host has started or failed to start', async (t) => {
  const world = await delegatedWorld(t);
  const run = await runStartOver(t, world), options = hostStarts.at(-1).args[0];
  assert.ok(options.delegatedSessions.encryptionKey.every((byte) => byte === 0), 'the caller copy is zero after start');
  assert.match(run.host.sessions.begin(scopeFor(world)).claim, SESSION_KEY_PATTERN, 'the host keeps its own copy');
  await run.stop();

  const lock = await acquireSellerStateLock(world.dataDirectory);
  t.after(() => lock.release());
  assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_state_locked"}\n' });
  const refused = hostStarts.at(-1).args[0];
  assert.ok(refused.delegatedSessions.encryptionKey.every((byte) => byte === 0), 'the caller copy is zero after a refused start');
  assert.equal(sellerDelegatedKeyProbe(refused.delegatedSessions).keyCopyZeroed(), true, 'the host zero-filled its own copy');
});
