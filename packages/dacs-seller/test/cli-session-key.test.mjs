// The `session-key` command: it creates one private key file in the seller data directory, keeps the file already there, and
// refuses a directory or a stored file it cannot use without writing anything. The key never appears in its output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SELLER_SESSION_KEY_FILE } from '../src/cli/config.mjs';
import { runInit } from '../src/cli/init.mjs';
import { identityDouble } from './helpers/init-identity-fixture.mjs';

const { main } = await import('../src/cli/main.mjs');
const SELLER_SESSION_KEY_FORMAT = 'dacs-seller-session-key/v1';

const sink = () => ({ text: '', write(chunk) { this.text += String(chunk); } });

/** A private parent directory and an `init`-made `seller` data directory in it, removed after the test. */
async function initializedDataDirectory(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-session-key-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  return dataDirectory;
}

/** Runs `dacs-seller session-key --data-dir <dir>` through the command table; resolves `{ status, stdout, stderr }`. */
async function dispatchSessionKey(dataDirectory) {
  const stdout = sink(), stderr = sink();
  const status = await main(['session-key', '--data-dir', dataDirectory], { stdout, stderr });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

/** Every entry under `directory` with its mode, owner and bytes, links not followed. */
function snapshot(directory) {
  return readdirSync(directory).sort().map((name) => {
    const stat = statSync(join(directory, name));
    return [name, stat.mode, stat.uid, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
  });
}

// The key a stored file holds, and its hex, base64 and base64url forms.
function keyForms(bytes) {
  const key = Buffer.from(JSON.parse(bytes.toString('utf8')).encryptionKey, 'base64url');
  return [key, [key.toString('hex'), key.toString('base64'), key.toString('base64url')]];
}

test('session-key creates one private key file in the seller data directory and prints its path, never the key', async (t) => {
  const dataDirectory = await initializedDataDirectory(t), keyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  const before = readdirSync(dataDirectory).sort();
  const result = await dispatchSessionKey(dataDirectory);
  assert.deepEqual(result, { status: 0, stdout: `session key: ${keyPath}\n`, stderr: '' });
  assert.deepEqual(readdirSync(dataDirectory).sort().filter((name) => !before.includes(name)), [SELLER_SESSION_KEY_FILE]);
  const stat = statSync(keyPath);
  assert.deepEqual([stat.mode & 0o777, stat.uid], [0o600, process.getuid()]);
  const bytes = readFileSync(keyPath);
  assert.equal(bytes.length, 102);
  assert.equal(bytes.at(-1), 0x0a);
  const record = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['encryptionKey', 'format']);
  assert.equal(record.format, SELLER_SESSION_KEY_FORMAT);
  const [key, forms] = keyForms(bytes);
  assert.equal(key.length, 32);
  assert.equal(key.toString('base64url'), record.encryptionKey);
  for (const form of forms) {
    assert.ok(!result.stdout.includes(form), 'stdout carries no encoding of the key');
    assert.ok(!result.stderr.includes(form), 'stderr carries no encoding of the key');
  }
});

test('session-key clears the raw key it draws and keeps no second copy of it', async (t) => {
  const dataDirectory = await initializedDataDirectory(t), keyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  const crypto = (await import('node:crypto')).default, originalRandomBytes = crypto.randomBytes, originalFrom = Buffer.from;
  // Snapshot the drawn key so the original can be cleared, and keep every buffer made from a 32-byte byte view during the run.
  let drawn = null;
  const copies = [];
  crypto.randomBytes = (...args) => {
    const bytes = originalRandomBytes(...args);
    if (args[0] === 32 && drawn === null) drawn = Uint8Array.from(bytes);
    return bytes;
  };
  syncBuiltinESMExports();
  Buffer.from = function (...args) {
    const value = originalFrom.apply(Buffer, args);
    if (args.length === 1 && args[0] instanceof Uint8Array && args[0].length === 32) copies.push(value);
    return value;
  };
  let result;
  try {
    result = await dispatchSessionKey(dataDirectory);
  } finally {
    Buffer.from = originalFrom;
    crypto.randomBytes = originalRandomBytes;
    syncBuiltinESMExports();
  }
  assert.deepEqual(result, { status: 0, stdout: `session key: ${keyPath}\n`, stderr: '' });
  assert.ok(drawn !== null, 'the command drew a 32-byte key');
  assert.deepEqual(copies.filter((copy) => Buffer.compare(copy, drawn) === 0).length, 0, 'no buffer holds the key after the run');
});

test('a second session-key run keeps the stored key file byte for byte and creates no other file', async (t) => {
  const dataDirectory = await initializedDataDirectory(t), keyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  const first = await dispatchSessionKey(dataDirectory), published = readFileSync(keyPath), inode = statSync(keyPath).ino, listing = readdirSync(dataDirectory).sort();
  const second = await dispatchSessionKey(dataDirectory);
  assert.deepEqual(second, first);
  assert.deepEqual(readFileSync(keyPath), published);
  assert.equal(statSync(keyPath).ino, inode);
  assert.deepEqual(readdirSync(dataDirectory).sort(), listing);
});

test('session-key refuses a data directory without seller.json or one that is not private, and writes nothing', async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-session-key-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const missing = join(parent, 'seller'), missingResult = await dispatchSessionKey(missing);
  assert.equal(missingResult.status, 1);
  assert.equal(JSON.parse(missingResult.stderr).code, 'seller_data_directory_unavailable');
  assert.equal(existsSync(missing), false);

  const dataDirectory = await initializedDataDirectory(t), before = snapshot(dataDirectory);
  chmodSync(dataDirectory, 0o755);
  try {
    const unsafe = await dispatchSessionKey(dataDirectory);
    assert.deepEqual(unsafe, { status: 1, stdout: '', stderr: '{"code":"data_directory_unsafe","detail":"not-private"}\n' });
    assert.deepEqual(snapshot(dataDirectory), before);
  } finally {
    chmodSync(dataDirectory, 0o700);
  }

  const refused = await (async () => {
    const stderr = sink(), status = await main(['session-key', '--data-dir', dataDirectory, 'extra'], { stdout: sink(), stderr });
    return { status, stderr: stderr.text };
  })();
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^unexpected argument\nUsage: /);
  assert.deepEqual(snapshot(dataDirectory), before);
});

test('two session-key runs at once leave one key file and both report the same path', async (t) => {
  const dataDirectory = await initializedDataDirectory(t), keyPath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  const [first, second] = await Promise.all([dispatchSessionKey(dataDirectory), dispatchSessionKey(dataDirectory)]);
  assert.deepEqual([first.status, second.status], [0, 0]);
  assert.equal(first.stdout, `session key: ${keyPath}\n`);
  assert.deepEqual(second, first);
  assert.deepEqual(readdirSync(dataDirectory).filter((name) => name.startsWith('seller-session-key')), [SELLER_SESSION_KEY_FILE]);
});

test('session-key refuses a stored key file it cannot read as a session key and leaves it unchanged', async (t) => {
  const malformedDirectory = await initializedDataDirectory(t), malformedPath = join(malformedDirectory, SELLER_SESSION_KEY_FILE);
  const malformed = Buffer.from(`{"format":"${SELLER_SESSION_KEY_FORMAT}"}\n`);
  writeFileSync(malformedPath, malformed, { mode: 0o600 });
  assert.deepEqual(await dispatchSessionKey(malformedDirectory), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_format_invalid"}\n' });
  assert.deepEqual(readFileSync(malformedPath), malformed);

  const unsafeDirectory = await initializedDataDirectory(t), unsafePath = join(unsafeDirectory, SELLER_SESSION_KEY_FILE);
  assert.equal((await dispatchSessionKey(unsafeDirectory)).status, 0);
  const published = readFileSync(unsafePath);
  chmodSync(unsafePath, 0o644);
  try {
    assert.deepEqual(await dispatchSessionKey(unsafeDirectory), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_unavailable"}\n' });
    assert.deepEqual(readFileSync(unsafePath), published);
  } finally {
    chmodSync(unsafePath, 0o600);
  }
});
