// The delegated sessions key: one fixed file in the seller's private data directory holds the key that seals the session
// keys buyers delegate to the seller. The seller host keeps those keys, never the buyer, so a seller started without this
// setting serves no session route. The key is published once, loaded only through the custody loader in `live-demos` mode
// from that file, and never replaced; every refusal keeps the key out of its text.
import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isCanonicalBase64Url } from '@kynesyslabs/dacs';
import { loadDacsSecretV1 } from '@kynesyslabs/dacs-node/secrets';
import { publishFileExclusive, syncDirectory, syncFile } from '../devnet-demo/durable-file.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { SellerKeyError } from '../seller-key.mjs';
import { readBoundSellerConfig, SELLER_SESSION_KEY_FILE } from './config.mjs';

const SELLER_SESSION_KEY_FORMAT = 'dacs-seller-session-key/v1';
const SELLER_SESSION_KEY_SECRET_NAME = 'dacs-seller-session-key';
const SESSION_KEY_BYTES = 32;
const SESSION_KEY_TEXT_LENGTH = 43;
const SESSION_KEY_MAX_BYTES = 256;
const RECORD_KEYS = ['encryptionKey', 'format'];
const FIXED_CODE = /^[a-z][a-z0-9_-]{0,63}$/;

const fixedCode = (value) => (typeof value === 'string' && FIXED_CODE.test(value) ? value : undefined);
const locationInvalid = () => new SellerKeyError('seller_session_key_location_invalid');
const missing = () => new SellerKeyError('seller_session_key_missing');
const unavailable = (detail, cause) => new SellerKeyError('seller_session_key_unavailable', detail, cause);
const formatInvalid = () => new SellerKeyError('seller_session_key_format_invalid');
const refusal = (code, detail, cause) => Object.assign(new Error(detail === undefined ? code : `${code}{${detail}}`, { cause }), { code, detail });
const filesystemFailure = (cause) => refusal('seller_data_directory_unavailable', undefined, cause);

// The one-line record holding `key`, as `session-key` publishes it. `key` is a Buffer, and its own `toString` encodes it
// without a second raw copy that would outlive the caller's zero-fill.
const recordText = (key) => `${JSON.stringify({ format: SELLER_SESSION_KEY_FORMAT, encryptionKey: key.toString('base64url') })}\n`;

// The 32-byte key of a stored record, a new array the caller zero-fills; throws seller_session_key_format_invalid for anything
// else, keeping no cause because the text could quote the key.
function parseRecord(bytes) {
  let record;
  try {
    record = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw formatInvalid();
  }
  const closed = record !== null && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).sort().join() === RECORD_KEYS.join();
  if (!closed || record.format !== SELLER_SESSION_KEY_FORMAT || typeof record.encryptionKey !== 'string'
    || record.encryptionKey.length !== SESSION_KEY_TEXT_LENGTH || !isCanonicalBase64Url(record.encryptionKey)) throw formatInvalid();
  const decoded = Buffer.from(record.encryptionKey, 'base64url');
  try {
    if (decoded.length !== SESSION_KEY_BYTES) throw formatInvalid();
    return Uint8Array.from(decoded);
  } finally {
    decoded.fill(0);
  }
}

/**
 * Reads the delegated sessions key from `filePath`, which must be `<dataDirectory>/seller-session-key.json` in the private
 * `dataDirectory`, through `loadDacsSecretV1` in `live-demos` mode. Resolves a new 32-byte `Uint8Array` that the caller
 * zero-fills; the loader's copy and the decoded buffer are zero-filled and the loader is destroyed on every path. Throws
 * `SellerKeyError` `seller_session_key_location_invalid` for another path or an unsafe directory,
 * `seller_session_key_missing` when the file is absent, `seller_session_key_unavailable` for a file the loader refuses (its
 * reason code as `details`, the loader error as `cause`), and `seller_session_key_format_invalid` for any other content.
 */
export async function readSellerSessionKey({ filePath, dataDirectory }) {
  if (typeof filePath !== 'string' || typeof dataDirectory !== 'string' || !isAbsolute(filePath)
    || dirname(filePath) !== dataDirectory || basename(filePath) !== SELLER_SESSION_KEY_FILE || !isPrivateDirectory(dataDirectory)) throw locationInvalid();
  let loader = null;
  try {
    try {
      loader = await loadDacsSecretV1({ name: SELLER_SESSION_KEY_SECRET_NAME, mode: 'live-demos', filePath, maxBytes: SESSION_KEY_MAX_BYTES });
    } catch (cause) {
      if (cause?.reasonCode === 'secret-not-found') throw missing();
      throw unavailable(fixedCode(cause?.reasonCode), cause);
    }
    if (loader.source !== 'file') {
      loader.destroy();
      throw unavailable('secret-source-not-file');
    }
    const bytes = loader.bytes();
    try {
      return parseRecord(bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    loader?.destroy();
  }
}

/**
 * Creates the delegated sessions key file in `dataDirectory` when it is absent, or keeps the key file already there, and
 * writes exactly `session key: <path>` to `stdout`. Reads the bound `seller.json` first and checks that the data directory is
 * private; the stored file is then read back through `readSellerSessionKey`, so a malformed or unsafe file is refused and
 * never replaced. Throws `SellerKeyError` `seller_session_key_*` for the reader's refusals, `data_directory_unsafe` with
 * detail `not-private`, and `seller_data_directory_unavailable` with the filesystem error as `cause` for a failed create or
 * sync.
 */
export async function runSessionKey({ dataDirectory, stdout }) {
  await readBoundSellerConfig(dataDirectory);
  if (!isPrivateDirectory(dataDirectory)) throw refusal('data_directory_unsafe', 'not-private');
  const filePath = join(dataDirectory, SELLER_SESSION_KEY_FILE);
  let present = true;
  try {
    await lstat(filePath);
  } catch (cause) {
    if (cause.code !== 'ENOENT') throw filesystemFailure(cause);
    present = false;
  }
  if (!present) {
    const seed = randomBytes(SESSION_KEY_BYTES);
    let text;
    try {
      text = recordText(seed);
    } finally {
      seed.fill(0);
    }
    try {
      await publishFileExclusive(filePath, text);
    } catch (cause) {
      throw filesystemFailure(cause);
    }
  }
  (await readSellerSessionKey({ filePath, dataDirectory })).fill(0);
  try {
    await syncFile(filePath);
    await syncDirectory(dataDirectory);
  } catch (cause) {
    throw filesystemFailure(cause);
  }
  stdout.write(`session key: ${filePath}\n`);
}
