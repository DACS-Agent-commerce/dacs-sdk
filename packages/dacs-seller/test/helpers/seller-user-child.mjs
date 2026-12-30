// Unshipped test child that does, as the seller's own user, what an operator's install does by hand around the installed
// `dacs-seller` bin: stage a fresh seller key, write seller.json or set its start fields, sign a Listing and its storage CREATE
// with the installed key custody, report the publication stages and file modes, and read a kept payment-evidence CREATE back from
// the seller's journal. Run as `node seller-user-child.mjs <operation>` with one JSON
// object of at most 64 KiB on stdin; it writes one JSON object to stdout. It imports the installed packages by absolute URL
// only (under DACS_SELLER_APP, else /opt/dacs-seller) and returns no mnemonic, private key or key-record byte.
// A refused request is the stdout line {"refusal":"<code>"} (protocol) or {"refusal":"<code>","field":<string|null>}
// (operation), with exit status 2.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT_BYTES = 64 * 1024;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const SESSION_NONCE = /^[0-9a-f]{64}$/;
// The enrollment attestation key's form (43 base64url characters) and canonical decimal OS text, checked before the parser runs.
const ATTESTATION_KEY = /^[A-Za-z0-9_-]{43}$/;
const OS_TEXT = /^(?:0|[1-9][0-9]*)$/;
const CEILING_FIELDS = ['payFeeCeilingOs', 'anchorFeeCeilingOs'];
const CONFIG_MAX_BYTES = 64 * 1024;
// The payment-evidence journal the seller's wallet session keeps in its data directory.
const PAYMENT_EVIDENCE_JOURNAL = 'seller-payment-evidence.sqlite';
const app = process.env.DACS_SELLER_APP ?? '/opt/dacs-seller';

class ChildRefusal extends Error {
  constructor(code, field) {
    super(code);
    this.code = code;
    this.field = field;
  }
}

const installed = (path) => import(pathToFileURL(join(app, 'node_modules', '@kynesyslabs', path)).href);
const statOf = (path) => { const { uid, gid, mode } = statSync(path); return { uid, gid, mode: mode & 0o7777 }; };

// Writes `bytes` to a new file at `path` (mode 0600, refusing an existing file) and syncs it.
function writeNewFile(path, bytes) {
  const handle = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, PRIVATE_FILE_MODE);
  try { writeSync(handle, bytes); fsyncSync(handle); } finally { closeSync(handle); }
}

function syncDirectory(path) {
  const handle = openSync(path, constants.O_RDONLY);
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

// The installed identity seams `init` uses, and openSellerKey's `derive` over them, clearing the private key in `cleanup`.
async function installedIdentity() {
  const { generateWalletMnemonic, validateMnemonic, deriveWalletIdentity } = await installed('dacs-seller/src/cli/node-identity.mjs');
  const derive = async (mnemonic) => {
    const { claim, privateKey } = await deriveWalletIdentity(mnemonic);
    return { claim, ed25519PrivateKey: privateKey, cleanup: () => privateKey.fill(0) };
  };
  return { generateWalletMnemonic, validateMnemonic, deriveWalletIdentity, derive };
}

// Writes a fresh key record, as init writes it, into an existing private data directory of this user; returns the identity.
async function stageAdoptedKey({ dataDirectory }) {
  let directory = null;
  try { directory = lstatSync(dataDirectory); } catch { /* refused below */ }
  if (!directory?.isDirectory() || (directory.mode & 0o777) !== PRIVATE_DIRECTORY_MODE || directory.uid !== process.getuid()) {
    throw new ChildRefusal('TEST-seller-child:data-directory-missing', 'dataDirectory');
  }
  const [identity, { SELLER_KEY_FILE }, { SELLER_KEY_ALGORITHM, SELLER_KEY_FORMAT }, { readStoredIdentity }] = await Promise.all([installedIdentity(),
    installed('dacs-seller/src/cli/config.mjs'), installed('dacs-seller/src/seller-key.mjs'), installed('dacs-seller/src/cli/init.mjs')]);
  const mnemonic = await identity.generateWalletMnemonic();
  if (identity.validateMnemonic(mnemonic) !== true) throw new ChildRefusal('TEST-seller-child:mnemonic-invalid', null);
  const keyPath = join(dataDirectory, SELLER_KEY_FILE);
  const record = Buffer.from(`${JSON.stringify({ format: SELLER_KEY_FORMAT, algorithm: SELLER_KEY_ALGORITHM, mnemonic })}\n`);
  try { writeNewFile(keyPath, record); } finally { record.fill(0); }
  syncDirectory(dataDirectory);
  const { claim, address } = await readStoredIdentity(keyPath, identity);
  return { claim, address, keyStat: statOf(keyPath) };
}

// Replaces seller.json whole through a synced temporary file in the same directory.
async function writeSellerConfig({ dataDirectory, config }) {
  if (config?.dataDirectory !== dataDirectory) throw new ChildRefusal('TEST-seller-child:config-directory', 'config.dataDirectory');
  const { SELLER_CONFIG_FILE } = await installed('dacs-seller/src/cli/config.mjs');
  const path = join(dataDirectory, SELLER_CONFIG_FILE), temporary = `${path}.${process.pid}.tmp`;
  writeNewFile(temporary, Buffer.from(`${JSON.stringify(config, null, 2)}\n`));
  renameSync(temporary, path);
  syncDirectory(dataDirectory);
  return { configStat: statOf(path) };
}

// The bytes of this user's private regular seller.json at `path`, opened without following a link; refuses anything else.
function readPrivateConfig(path) {
  let handle;
  try { handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw new ChildRefusal('fixture_start_config_unavailable', 'seller.json'); }
  try {
    const { mode, uid, size } = fstatSync(handle);
    if ((mode & constants.S_IFMT) !== constants.S_IFREG || (mode & 0o777) !== PRIVATE_FILE_MODE || uid !== process.getuid() || size > CONFIG_MAX_BYTES) {
      throw new ChildRefusal('fixture_start_config_unavailable', 'seller.json');
    }
    const bytes = Buffer.alloc(size), bytesRead = readSync(handle, bytes, 0, size, 0);
    if (bytesRead !== size) throw new ChildRefusal('fixture_start_config_unavailable', 'seller.json');
    return bytes;
  } finally { closeSync(handle); }
}

// Refuses a start-config input outside its form, naming the field.
function assertStartConfigInput({ enrollmentAttestationKey, receiptFeeCeilings }) {
  if (typeof enrollmentAttestationKey !== 'string' || !ATTESTATION_KEY.test(enrollmentAttestationKey)) throw new ChildRefusal('fixture_start_config_invalid', 'enrollmentAttestationKey');
  if (!hasExactFields(receiptFeeCeilings, CEILING_FIELDS) || !CEILING_FIELDS.every((name) => typeof receiptFeeCeilings[name] === 'string' && OS_TEXT.test(receiptFeeCeilings[name]))) {
    throw new ChildRefusal('fixture_start_config_invalid', 'receiptFeeCeilings');
  }
}

// Sets the enrollment attestation key and both receipt fee ceilings in the existing private seller.json, keeping every other
// field. The candidate is written beside it (mode 0600) and checked by the installed parser and sellerReceiptFeeCeilings; only an
// accepted candidate is renamed over the old file, so a reader sees the old bytes or the new ones, never a partial file.
async function writeStartConfig(input) {
  const { dataDirectory, enrollmentAttestationKey, receiptFeeCeilings } = input;
  assertStartConfigInput(input);
  const { SELLER_CONFIG_FILE, parseSellerConfig, sellerReceiptFeeCeilings } = await installed('dacs-seller/src/cli/config.mjs');
  const path = join(dataDirectory, SELLER_CONFIG_FILE), candidatePath = `${path}.${process.pid}.candidate`;
  let config;
  try { config = JSON.parse(readPrivateConfig(path).toString('utf8')); } catch (error) {
    throw error instanceof ChildRefusal ? error : new ChildRefusal('fixture_start_config_invalid', 'seller.json');
  }
  config = { ...config, enrollmentAttestationKey, receiptFeeCeilings: { ...receiptFeeCeilings } };
  const candidate = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
  try { writeNewFile(candidatePath, candidate); } catch { throw new ChildRefusal('fixture_start_config_unavailable', 'seller.json'); }
  try {
    sellerReceiptFeeCeilings(parseSellerConfig(candidate));
    renameSync(candidatePath, path);
  } catch (error) {
    unlinkSync(candidatePath);
    throw typeof error?.code === 'string' && error.code.startsWith('seller_config_') ? error : new ChildRefusal('fixture_start_config_unavailable', 'seller.json');
  }
  syncDirectory(dataDirectory);
  return { configPath: path, mode: statOf(path).mode, config };
}

// Refuses a signing input value outside its form, naming the field.
function assertSigningInput(input) {
  const integer = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
  const fields = { presentedAt: integer(input.presentedAt, 0),
    ...(Object.hasOwn(input, 'sessionNonce') ? { sessionNonce: SESSION_NONCE.test(input.sessionNonce ?? '') } : {}),
    listingVersion: integer(input.listingVersion, 1),
    notBefore: integer(input.notBefore, 0), notAfter: integer(input.notAfter, 0) && input.notAfter > input.notBefore,
    createNonce: integer(input.createNonce, 1), timestamp: integer(input.timestamp, 0) };
  const refused = Object.keys(fields).find((field) => !fields[field]);
  if (refused !== undefined) throw new ChildRefusal('TEST-seller-child:input-invalid', refused);
}

// The Listing seller.json describes, signed with the installed key custody, and its storage CREATE on the approved TP-1 chain,
// hashed over its content in the member order the kit's wallet signs and signed by the same key.
async function signHeldListing(input) {
  assertSigningInput(input);
  const { dataDirectory, presentedAt, sessionNonce, listingVersion, notBefore, notAfter, createNonce, timestamp } = input;
  const [identity, { listingTermsFromConfig, readBoundSellerConfig }, { readStoredIdentity }, { SELLER_KEY_FORMAT, openSellerKey }, listingModule,
    { buildStorageProgramCreatePayload, deriveStorageAddress }, { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex }, { TP1_APPROVED_IDENTITY_RECORD: record }] = await Promise.all([
    installedIdentity(), installed('dacs-seller/src/cli/config.mjs'), installed('dacs-seller/src/cli/init.mjs'), installed('dacs-seller/src/seller-key.mjs'),
    installed('dacs-seller/src/dacs/listing.mjs'), installed('dacs-seller/src/dacs/wallet-transactions.mjs'), installed('dacs/dist/index.js'), installed('dacs/dist/wire/index.js')]);
  const { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage, logicalListingAddress } = listingModule;
  const config = await readBoundSellerConfig(dataDirectory);
  const { claim, address } = await readStoredIdentity(config.keyPath, identity);
  const key = await openSellerKey({ filePath: config.keyPath, dataDirectory, keyFormat: SELLER_KEY_FORMAT, listingSeller: claim, validateMnemonic: identity.validateMnemonic, derive: identity.derive });
  try {
    const sign = (text) => key.sign(Buffer.from(text));
    // The draft takes every term but the seller, whose identity is the presented bundle.
    const terms = listingTermsFromConfig(config, claim, listingVersion);
    delete terms.seller;
    const unsigned = buildUnsignedIdentityBundle({ address, presentedAt, ...(sessionNonce === undefined ? {} : { sessionNonce }) });
    const identityBundle = attachIdentityPresentation(unsigned, sign(unsigned.message).toString('base64url'));
    const draft = buildListingDraft({ ...terms, identityBundle, listingVersion, notBefore, notAfter });
    const listing = attachListingSignature(draft, sign(listingSigningMessage(draft)).toString('base64url'));
    const logicalAddress = logicalListingAddress(listing), programName = logicalToStorageProgramName(logicalAddress);
    const signedTransaction = buildStorageProgramCreatePayload({ from: address, storageAddress: deriveStorageAddress(address, programName, createNonce), programName,
      logicalAddress, signedListing: listing, nonce: createNonce, timestamp });
    const { type, from, to, data, nonce } = signedTransaction.content;
    data[1].metadata = { logicalAddress, artifactKind: 'Listing', contentHash: contentHash(listing), envelopeHash: sha256Hex(canonicalize(listing)),
      networkBinding: { network: record.network, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion } };
    const content = { amount: '0', chainIdentity: record.chainIdentity, data, from, from_ed25519_address: address, network: record.network, nonce, timestamp, to,
      transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0' }, type,
      gcr_edits: [{ type: 'nonce', operation: 'add', account: address, amount: 1, txhash: '', isRollback: false }], reference_block: 0 };
    signedTransaction.content = content;
    signedTransaction.hash = sha256Hex(JSON.stringify(content));
    signedTransaction.signature = { type: 'ed25519', data: `0x${sign(signedTransaction.hash).toString('hex')}` };
    return { listing, signedTransaction, claim };
  } finally { key.close(); }
}

// The Listing's validated publication stages and the modes of the key, seller.json and the data directory.
async function inspectSellerState({ dataDirectory, listingId }) {
  const [{ readListingPublication }, { SELLER_CONFIG_FILE, SELLER_KEY_FILE }] = await Promise.all([installed('dacs-seller/src/cli/listing-publication-record.mjs'),
    installed('dacs-seller/src/cli/config.mjs')]);
  const publication = await readListingPublication(dataDirectory, listingId);
  return { publication, keyStat: statOf(join(dataDirectory, SELLER_KEY_FILE)), configStat: statOf(join(dataDirectory, SELLER_CONFIG_FILE)), directoryStat: statOf(dataDirectory) };
}

// The kept payment-evidence CREATE at `logicalAddress` in the existing journal of `dataDirectory`, as `{ signedTransaction, txHash }`:
// the projection's JSON text and its hash. The installed journal is opened with callbacks that throw if called, asked only
// readSignedProjection and closed, so nothing is signed, sent or reconciled. Refuses a missing journal before opening one (an
// open creates the file) and an address with no live kept CREATE.
async function readPaymentEvidenceProjection({ dataDirectory, logicalAddress }) {
  if (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory)) throw new ChildRefusal('input_invalid', 'dataDirectory');
  if (typeof logicalAddress !== 'string' || logicalAddress === '') throw new ChildRefusal('input_invalid', 'logicalAddress');
  const path = join(dataDirectory, PAYMENT_EVIDENCE_JOURNAL);
  if (!existsSync(path)) throw new ChildRefusal('journal_missing', 'dataDirectory');
  const { createPaymentEvidenceWalletJournal } = await installed('dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs');
  const refuse = () => { throw new Error('TEST-seller-child:journal-callback'); };
  const journal = createPaymentEvidenceWalletJournal({ path, signCreate: refuse, broadcast: refuse, readAccountNonce: refuse, readTransactionState: refuse });
  try {
    const projection = await journal.readSignedProjection({ logicalAddress });
    if (projection === null) throw new ChildRefusal('projection_missing', 'logicalAddress');
    return { signedTransaction: JSON.stringify(projection), txHash: projection.hash };
  } finally { journal.close(); }
}

/**
 * The child's operations, `{ <selector>: { inputFields, resultFields, run(input) } }`. A later operation is one more entry here,
 * with its exact field lists; the argv, stdin, stdout, size and refusal rules apply to every entry.
 */
export const SELLER_CHILD_OPERATIONS = Object.freeze({
  stageAdoptedKey: Object.freeze({ inputFields: ['dataDirectory'], resultFields: ['claim', 'address', 'keyStat'], run: stageAdoptedKey }),
  writeSellerConfig: Object.freeze({ inputFields: ['dataDirectory', 'config'], resultFields: ['configStat'], run: writeSellerConfig }),
  writeStartConfig: Object.freeze({ inputFields: ['dataDirectory', 'enrollmentAttestationKey', 'receiptFeeCeilings'], resultFields: ['configPath', 'mode', 'config'],
    run: writeStartConfig }),
  signHeldListing: Object.freeze({ inputFields: ['dataDirectory', 'presentedAt', 'listingVersion', 'notBefore', 'notAfter',
    'createNonce', 'timestamp'], optionalInputFields: ['sessionNonce'], resultFields: ['listing', 'signedTransaction', 'claim'], run: signHeldListing }),
  inspectSellerState: Object.freeze({ inputFields: ['dataDirectory', 'listingId'], resultFields: ['publication', 'keyStat', 'configStat', 'directoryStat'], run: inspectSellerState }),
  readPaymentEvidenceProjection: Object.freeze({ inputFields: ['dataDirectory', 'logicalAddress'], resultFields: ['signedTransaction', 'txHash'],
    run: readPaymentEvidenceProjection }),
});

/** True when `value` is a plain JSON object whose own keys are exactly `fields`. */
export const hasExactFields = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...fields].sort());

// stdin as one JSON object, refusing more than MAX_INPUT_BYTES or anything else.
async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new ChildRefusal('TEST-seller-child:input-too-large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ChildRefusal('TEST-seller-child:input-malformed'); }
}

// The operation entry and its input, checked before any private file is opened.
async function readRequest() {
  const [operation, ...extra] = process.argv.slice(2);
  const entry = Object.hasOwn(SELLER_CHILD_OPERATIONS, operation ?? '') ? SELLER_CHILD_OPERATIONS[operation] : null;
  if (entry === null || extra.length > 0) throw new ChildRefusal('TEST-seller-child:argv');
  const input = await readInput();
  const optional = entry.optionalInputFields ?? [];
  if (!hasExactFields(input, entry.inputFields) && !(optional.length > 0 && hasExactFields(input, [...entry.inputFields, ...optional]))) {
    throw new ChildRefusal('TEST-seller-child:input-fields');
  }
  return { entry, input };
}

async function runChild() {
  let request;
  try { request = await readRequest(); } catch (refusal) {
    process.stdout.write(JSON.stringify({ refusal: refusal.code }));
    process.exitCode = 2;
    return;
  }
  try {
    process.stdout.write(JSON.stringify(await request.entry.run(request.input)));
  } catch (error) {
    if (typeof error?.code !== 'string') {
      process.stderr.write('TEST-seller-child:failed\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(JSON.stringify({ refusal: error.code, field: typeof error.field === 'string' ? error.field : null }));
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runChild();
