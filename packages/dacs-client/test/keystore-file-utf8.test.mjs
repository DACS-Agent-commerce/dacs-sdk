// The keystore reader decodes the file as strict UTF-8: a byte that is not UTF-8 inside an optional metadata string is refused
// keystore_unreadable instead of being replaced and unlocking. Keystores are written the way the plugin's writer does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKeystorePhrase } from '../src/wallet/keystore-file.mjs';

const PHRASE = [...Array(11).fill('abandon'), 'about'].join(' ');
const PASSPHRASE = 'TEST-utf8-passphrase';
const N = 2 ** 14;
const LABEL = 'TEST-utf8-label';

/** The plugin's version-1 keystore text for PHRASE under PASSPHRASE, with `metadata` appended as its optional members. */
function keystoreText(metadata, passphrase = PASSPHRASE) {
  const salt = randomBytes(32), iv = randomBytes(12);
  const key = scryptSync(passphrase.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 + 1024 * 1024 });
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    const ciphertext = Buffer.concat([cipher.update(PHRASE, 'utf8'), cipher.final()]);
    const ks = { version: 1, kdf: 'scrypt', kdfparams: { N, r: 8, p: 1, salt: salt.toString('base64') }, cipher: 'aes-256-gcm',
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'), ...metadata };
    return JSON.stringify(ks, null, 2) + '\n';
  } finally { key.fill(0); }
}

/** A private temporary directory removed after the test, and a writer of 0o600 files into it. */
function privateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'keystore-utf8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let count = 0;
  return bytes => {
    const path = join(dir, `keystore-${count++}.json`);
    writeFileSync(path, bytes, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
}

const phraseOf = (path, passphrase = PASSPHRASE) => {
  const bytes = readKeystorePhrase({ path, passphrase });
  try { return Buffer.from(bytes).toString('utf8'); } finally { bytes.fill(0); }
};

const unreadable = (path, name) => error => {
  assert.equal(error.name, 'OperationError', name);
  assert.equal(error.code, 'keystore_unreadable', name);
  assert.ok(!error.message.includes(path), `${name}: the message does not echo the path`);
  return true;
};

test('the owner can unlock a version-1 keystore with 31 combining marks in the passphrase', t => {
  const passphrase = 'x' + '\u0301'.repeat(31);
  const path = privateDir(t)(Buffer.from(keystoreText({}, passphrase), 'utf8'));
  assert.equal(phraseOf(path, passphrase), PHRASE);
});

test('a version-1 keystore whose optional metadata is valid UTF-8, non-ASCII included, unlocks to its phrase', t => {
  const write = privateDir(t);
  const text = keystoreText({ address: `${LABEL}-caf\u00e9`, onboarding: { createdAt: '2026-11-21T00:00:00.000Z', note: `${LABEL}-\u2713` } });
  assert.equal(phraseOf(write(Buffer.from(text, 'utf8'))), PHRASE);
});

test('a byte that is not UTF-8 inside the address or an onboarding string is refused keystore_unreadable, and the same file without it unlocks', t => {
  const write = privateDir(t);
  const fields = [
    ['address', () => ({ address: LABEL })],
    ['onboarding', () => ({ onboarding: { createdAt: '2026-11-21T00:00:00.000Z', note: LABEL } })],
  ];
  const replacements = [['a raw 0xff byte', 0xff], ['a lone continuation byte', 0x80], ['a lead byte followed by ASCII', 0xc3]];
  for (const [field, metadata] of fields) {
    const text = Buffer.from(keystoreText(metadata()), 'utf8');
    const at = text.indexOf(LABEL);
    assert.ok(at >= 0, `${field}: the label is in the file`);
    assert.equal(phraseOf(write(text)), PHRASE, `${field}: control, the unchanged file unlocks`);
    for (const [name, byte] of replacements) {
      const changed = Buffer.from(text);
      changed[at + 5] = byte;
      const path = write(changed);
      assert.throws(() => readKeystorePhrase({ path, passphrase: PASSPHRASE }), unreadable(path, `${field}: ${name}`));
    }
  }
});

test('a keystore that begins with a leading UTF-8 BOM is refused keystore_unreadable', t => {
  const write = privateDir(t);
  const path = write(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(keystoreText({ address: LABEL }), 'utf8')]));
  assert.throws(() => readKeystorePhrase({ path, passphrase: PASSPHRASE }), unreadable(path, 'a leading UTF-8 BOM'));
});
