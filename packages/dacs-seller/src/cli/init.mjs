import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DURABLE_SYNC, publishFileExclusive, syncDirectory, syncFile } from '../devnet-demo/durable-file.mjs';
import { createPrivateDirectory } from '../private-directory.mjs';
import { SELLER_KEY_ALGORITHM, SELLER_KEY_FORMAT, SellerKeyError, loadKeyFile, parseSellerKeyRecord } from '../seller-key.mjs';
import { SELLER_CONFIG_FILE, SELLER_CONFIG_FORMAT, SELLER_KEY_FILE, SellerConfigError, commandProfileRefusal, readBoundSellerConfig } from './config.mjs';
import { LISTING_WITHOUT_NONCE } from '../dacs/listing.mjs';

const CLAIM_PATTERN = /^did:demos:agent:[0-9a-f]{64}$/;
const ADDRESS_PATTERN = /^(?:0x)?[0-9a-f]{1,128}$/;
// Operator-specific fields start unset; `assertSellerConfigComplete` refuses them until the operator fills them in.
const UNSET_OPERATOR_FIELDS = ['rpcUrl', 'publicOrigin', 'listener', 'directoryOrigin', 'listing', 'service', 'sellerApproval'];

const refusal = (code, detail, cause) => Object.assign(new Error(detail === undefined ? code : `${code}{${detail}}`, { cause }), { code, detail });
const unavailable = cause => refusal('seller_data_directory_unavailable', undefined, cause);

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw unavailable(cause);
  }
}

// A failed sync means the file may not survive a power cut, so none may end in a printed identity.
async function durably(operation) {
  try { return await operation(); } catch (cause) { throw refusal('init_durability_failed', undefined, cause); }
}

const REFUSING_SYNC = Object.freeze({
  file: (handle, path) => durably(() => DURABLE_SYNC.file(handle, path)),
  directory: path => durably(() => DURABLE_SYNC.directory(path)),
});

// Publishes `text` at `path` exactly once, never replacing a file. The result is ignored: the stored file, whoever wrote it, is what init verifies.
async function publish(path, text) {
  try { await publishFileExclusive(path, text, REFUSING_SYNC); } catch (cause) {
    throw cause.code === 'init_durability_failed' ? cause : unavailable(cause);
  }
}

// Whatever is already at `path`, even a dangling link, is verified by the caller, so a rerun on stored files needs no free
// temporary file and no new text. Only a missing file is published, and a publication that loses a race to another run is fine.
async function publishIfAbsent(path, textOf) {
  if (await lstatOrNull(path) === null) await publish(path, await textOf());
}

/** Loads the key file that is now stored, whoever published it, and derives its identity through `identity.deriveWalletIdentity`.
 * Copies of the secret are zeroed. Returns `{ claim, address }`; throws SellerKeyError (`seller_key_*`). */
export async function readStoredIdentity(keyPath, identity) {
  const loader = await loadKeyFile(keyPath);
  let recordBytes, derived;
  try {
    recordBytes = loader.bytes();
    derived = await identity.deriveWalletIdentity(parseSellerKeyRecord(recordBytes, identity.validateMnemonic).mnemonic);
  } catch (error) {
    // No cause is kept for a failed derivation: its text can quote the mnemonic.
    throw error instanceof SellerKeyError ? error : new SellerKeyError('seller_key_derivation_failed');
  } finally {
    recordBytes?.fill(0);
    loader.destroy();
  }
  if (derived?.privateKey instanceof Uint8Array) derived.privateKey.fill(0);
  if (!CLAIM_PATTERN.test(derived?.claim) || !ADDRESS_PATTERN.test(derived.address)) throw new SellerKeyError('seller_key_derivation_failed');
  return { claim: derived.claim, address: derived.address };
}

// A generated mnemonic is published for good, so a bad one is refused before it is written.
async function generatedKeyRecordText(identity) {
  const mnemonic = await identity.generateWalletMnemonic();
  if (identity.validateMnemonic(mnemonic) !== true) throw new SellerKeyError('seller_key_derivation_failed', 'generate');
  return JSON.stringify({ format: SELLER_KEY_FORMAT, algorithm: SELLER_KEY_ALGORITHM, mnemonic }) + '\n';
}

const configTemplateText = dataDirectory => JSON.stringify({
  format: SELLER_CONFIG_FORMAT, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE),
  ...Object.fromEntries(UNSET_OPERATOR_FIELDS.map(field => [field, null])),
}, null, 2) + '\n';

// Syncs both files, then the data directory and its parent and nothing above, so a run that published nothing still finishes what a killed winner left.
const syncBarrier = (keyPath, configPath, dataDirectory) => durably(async () => {
  await syncFile(keyPath);
  await syncFile(configPath);
  await syncDirectory(dataDirectory);
  await syncDirectory(dirname(dataDirectory));
});

/**
 * Creates the private data directory (its parent must exist), then the seller key and a `seller.json` of unset
 * operator fields, each published whole and never replaced, and writes `claim: <claim>` and `address: <address>`
 * to `stdout` only after both files and their directories are synced. A repeat, a rerun after a crash and a run
 * that loses a race verify the stored files and print the stored key's identity; a file that is already stored
 * is neither generated nor written again. `identity` supplies
 * `generateWalletMnemonic()`, `validateMnemonic(text)` and `deriveWalletIdentity(mnemonic)`.
 * Throws `seller_identity_unavailable` without `identity`; `data_directory_unsafe{detail}`, `data_directory_parent_missing`,
 * `seller_data_directory_unavailable` (a filesystem failure, with its cause), `init_durability_failed` (a sync failure,
 * with its cause), `seller_key_*` and SellerConfigError refusals.
 */
export async function runInit({ dataDirectory, identity, stdout }, testDependencies = {}) {
  const profileRefusal = await commandProfileRefusal(testDependencies.profilePath);
  if (profileRefusal !== null) throw new SellerConfigError(profileRefusal.code, profileRefusal.field);
  if (identity === undefined) throw refusal('seller_identity_unavailable');
  await createPrivateDirectory(dataDirectory);
  const keyPath = join(dataDirectory, SELLER_KEY_FILE), configPath = join(dataDirectory, SELLER_CONFIG_FILE);
  // An ordinary seller.json is judged below, once the key is stored. Only a mismatched profile block is refused before that.
  if (await lstatOrNull(configPath) !== null) await readBoundSellerConfig(dataDirectory).catch(error => {
    if (LISTING_WITHOUT_NONCE || /^profile\b/.test(error.field)) throw error;
  });
  await publishIfAbsent(keyPath, () => generatedKeyRecordText(identity));
  const { claim, address } = await readStoredIdentity(keyPath, identity);
  await publishIfAbsent(configPath, () => configTemplateText(dataDirectory));
  await readBoundSellerConfig(dataDirectory);
  await syncBarrier(keyPath, configPath, dataDirectory);
  stdout.write(`claim: ${claim}\naddress: ${address}\n`);
}
