// The seller command line's composition pieces: the node connection, the publication policies and the stage inputs a
// production port and its stages are opened with; the signed rail and deployment evidence the shipped package carries;
// the retained local Listing pins; and the Listing CREATE lane, read passively from the wallet's own dispatch history and
// sent again, at most once, only through the client's one-use reopen of a withheld broadcast.
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { admitRawJson, canonicalize, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { canonicalNodeEndpoint, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES, DEVNET_SETTLEMENT_POLICY,
  tp1AuthorityLabel } from '@kynesyslabs/dacs-client/node-wallet';
import { createEffectHistoryReader } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createEffectHistory } from '../dacs/effect-history.mjs';
import { attachIdentityPresentation, attachListingSignature, listingSigningMessage } from '../dacs/listing.mjs';
import { listingPin } from '../dacs/purchase-protocol.mjs';
import { railAuthorityConfig } from '../dacs/rail-authority.mjs';
import { SELLER_WALLET_LANE } from '../devnet-demo/artifact-anchor.mjs';
import { SELLER_TRANSPORT_AUTHORITY } from '../devnet-demo/connection-authority.mjs';
import { createVerifiedDeploymentEvidenceReader, readPackagedDeploymentRecord } from '../devnet-demo/deployment-qualification.mjs';
import { readFileUpTo } from '../devnet-demo/durable-file.mjs';
import { SELLER_ISSUANCE_JOURNALS } from '../devnet-demo/operator-approval.mjs';
import { sellerWithheldReopen } from '../devnet-demo/seller-wallet-session.mjs';
import { STORAGE_WRITE_SUBMISSION_PROFILE, storageWriteRpcSigner } from '../devnet-demo/storage-write-recovery.mjs';
import { OperationError } from '../operations.mjs';
import { listingRefusal, readListingPublication } from './listing-publication-record.mjs';

// The client composition's and the artifact anchor's journals, which a port opens; the third is never opened by one.
const [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL, WALLET_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const LISTING_DIRECTORY = 'listing';
// The packaged rail record, its digest and the steward key, each a regular file of at most 4 MiB.
const EVIDENCE_DIRECTORY = new URL('../../vectors/testnet-records/', import.meta.url);
const RAIL_RECORD_FILE = 'rail-record.json';
const RAIL_DIGEST_FILE = 'rail.sha256';
const STEWARD_KEY_FILE = 'steward-public-key.json';
const EVIDENCE_FILE_MAX_BYTES = 4 * 1024 * 1024;
const DEPLOYMENT_EVIDENCE_MAX_AGE_MS = 2_592_000_000;
// Reviewed release data: the SHA-256 hex of the packaged rail record and the steward's raw Ed25519 key (base64url). Until a
// reviewed release sets both, the packaged loader refuses listing_evidence_unavailable.
const PINNED_RAIL_SHA256 = null;
const PINNED_STEWARD_PUBLIC_KEY = null;
const OS_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const OS_PER_DEM = 1_000_000_000n;
const RETAINED_CREATE_ACTION = 'retained DACS storage anchor CREATE';
const NATIVE_TRANSFER_PREFIX = 'devnet/native-transfer/';

const isPlainRecord = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const hasExactKeys = (value, keys) => isPlainRecord(value) && canonicalize(Object.keys(value).sort()) === canonicalize([...keys].sort());
const historyUnavailable = (cause) => listingRefusal('listing_publication_unresolved', { detail: 'history-unavailable', cause });
const retainedSignature = (cause) => listingRefusal('listing_publication_held', { detail: 'retained-signature', cause });

/** The kit effect-history lane of a Listing's identity presentation signature, under operation `listing-presentation-<bundleHash>`. */
export const LISTING_PRESENTATION_LANE = 'seller-listing';
const evidenceInvalid = (message, cause) => listingRefusal('listing_evidence_invalid', { cause: cause ?? new Error(message) });

/**
 * Returns the journal mode a port opens the seller's issuance journals with: 'create' when neither the composition's nor the
 * artifact anchor's journal exists, 'open' when both do. Throws OperationError seller_capability_unavailable{walletSession}
 * when exactly one exists or when `seller-wallet.sqlite` exists, which no port creates. Reads only whether the files exist.
 */
export function sellerJournalMode(dataDirectory) {
  const present = [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL].filter((name) => existsSync(join(dataDirectory, name)));
  if (present.length === 1 || existsSync(join(dataDirectory, WALLET_JOURNAL))) throw listingRefusal('seller_capability_unavailable', { detail: 'walletSession' });
  return present.length === 0 ? 'create' : 'open';
}

/**
 * Returns the frozen node connection `{ endpoint, transportAuthority, fetchImpl }` every command-line port and passive reader
 * shares: `endpoint` is the canonical https root of `config.rpcUrl`, `transportAuthority` the fixed SELLER_TRANSPORT_AUTHORITY
 * and `fetchImpl` the given fetch. Throws TypeError for a `fetchImpl` that is not a function and OperationError
 * transport_mismatch for an `rpcUrl` that is not a canonical root, both before anything opens.
 */
export function sellerNodeConnection(config, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  let endpoint;
  try { endpoint = new URL(config.rpcUrl).href; } catch (cause) { throw Object.assign(new OperationError('transport_mismatch', 'rpcUrl is not a node URL'), { cause }); }
  if (canonicalNodeEndpoint(endpoint) !== endpoint) throw new OperationError('transport_mismatch', 'rpcUrl must be the node\'s https root, with no path');
  return Object.freeze({ endpoint, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl });
}

/** Returns the TP-1 authority label of the approved identity record, the label every binding the seller's stages make carries. */
export const sellerPublicationAuthority = () => tp1AuthorityLabel({ recordDigest: sha256Hex(canonicalize(TP1_APPROVED_IDENTITY_RECORD)) });

/** Returns the frozen `{ settlementPublication, deliveryPublication, demoArtifactPublication }` the seller's port declares under `authority`. */
export function sellerPublications(authority) {
  return Object.freeze({
    settlementPublication: Object.freeze({ artifactKind: 'SettlementEvidence', authority, phase: 'pay-dem', phaseIndex: 2, policy: DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' }),
    deliveryPublication: Object.freeze({ artifactKind: 'Deliverable', authority, phase: 'deliver-storage-program', phaseIndex: 3, policy: DEVNET_DELIVERY_POLICY }),
    demoArtifactPublication: Object.freeze({ authority, policy: DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: Object.freeze([...DEVNET_DEMO_ARTIFACT_TYPES]) }),
  });
}

/**
 * Returns the frozen stage inputs `{ sellerClaim, participantImplementations, listingPin }` of a publication, which admits no
 * buyer: `participantImplementations.entriesFor()` answers an empty list. The pin is `listingPin(listing)` for a published
 * Listing, else `{ listingId, version, contentHash: null }`. Throws TypeError for a claim or listingId that is not a string or a
 * version that is not a positive safe integer.
 */
export function sellerStageInputs({ claim, listingId, version, listing = null }) {
  if (typeof claim !== 'string' || typeof listingId !== 'string' || !Number.isSafeInteger(version) || version < 1) {
    throw new TypeError('stage inputs need a claim, a listingId and a positive version');
  }
  const pin = listing === null ? { listingId, version, contentHash: null } : listingPin(listing);
  return Object.freeze({ sellerClaim: claim, participantImplementations: Object.freeze({ entriesFor: () => [] }), listingPin: Object.freeze(pin) });
}

// The authenticated rail config of a steward-signed record, live for a new session; anything else refuses listing_evidence_invalid.
function liveRailConfig(record) {
  let config;
  try { config = railAuthorityConfig(record); } catch (cause) { throw evidenceInvalid('the rail record is not a steward-signed DEM rail', cause); }
  if (config === null) throw evidenceInvalid('no rail record was given');
  const decision = config.evaluate(config.pin(), 'new');
  if (decision.decision !== 'pass') throw evidenceInvalid(`the rail is not available for a new Listing (${decision.reason})`);
  return config;
}

/**
 * Returns the Listing publisher's `loadRailResolution()` for the steward-signed rail record `railAuthority`: a PA-1 resolution
 * whose one in-code definition is a copy of the verified config's listingDefinition. Throws OperationError
 * listing_evidence_invalid, before anything is signed, unless the record verifies and its rail is live for a new session.
 */
export function sellerListingRailResolution(railAuthority) {
  const { listingDefinition } = liveRailConfig(railAuthority);
  return () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
    inCodeDefinitions: [{ ...listingDefinition }] });
}

/**
 * Resolves the set of canonical stage-5 Listing pins kept under `<dataDirectory>/listing/` (each `canonicalize(listingPin(...))`,
 * so a resumed publication's pin is already in it), read with readListingPublication under the caller's state lock. Rejects
 * listing_publication_unresolved{history-unavailable} (cause kept) for an unreadable directory, an entry that is not a
 * directory (a link included), a Listing whose stages do not read, or a published Listing filed under another listing id;
 * an incomplete view is never empty.
 */
export async function readRetainedListingPins(dataDirectory) {
  let entries;
  try { entries = await readdir(join(dataDirectory, LISTING_DIRECTORY), { withFileTypes: true }); } catch (cause) {
    if (cause?.code === 'ENOENT') return new Set();
    throw historyUnavailable(cause);
  }
  const pins = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) throw historyUnavailable(new TypeError(`listing/${entry.name} is not a directory`));
    let stages;
    try { stages = await readListingPublication(dataDirectory, entry.name); } catch (cause) { throw historyUnavailable(cause); }
    const published = stages.at(-1);
    if (published?.stage !== 5) continue;
    if (published.listing.listingId !== entry.name) throw historyUnavailable(new TypeError(`listing/${entry.name} holds the Listing ${published.listing.listingId}`));
    pins.add(canonicalize(listingPin(published.listing)));
  }
  return pins;
}

// The UTF-8 JSON value of `bytes`, or listing_evidence_invalid.
function evidenceJson(bytes, name) {
  try { return admitRawJson(bytes, { maxBytes: EVIDENCE_FILE_MAX_BYTES }); } catch (cause) { throw evidenceInvalid(`${name} is not JSON`, cause); }
}

// The rail record whose exact bytes match the pinned digest and digest file and whose steward is the pinned key.
function pinnedRailRecord({ railBytes, digestBytes, keyBytes, pinnedRailSha256, pinnedStewardPublicKey }) {
  if (sha256Hex(railBytes) !== pinnedRailSha256 || Buffer.from(digestBytes).toString('utf8') !== `${pinnedRailSha256}\n`) {
    throw evidenceInvalid('the rail record is not the pinned record');
  }
  const record = evidenceJson(railBytes, RAIL_RECORD_FILE), key = evidenceJson(keyBytes, STEWARD_KEY_FILE);
  if (!hasExactKeys(key, ['stewardClaim', 'stewardPublicKey']) || key.stewardPublicKey !== pinnedStewardPublicKey
      || record?.stewardClaim !== key.stewardClaim || record.stewardPublicKey !== key.stewardPublicKey) throw evidenceInvalid('the steward key is not the pinned key');
  liveRailConfig(record);
  return record;
}

// A node_build_* refusal, from the deployment record read or the verified reader, as deployment_unqualified with its original code.
function deploymentRefusal(cause) {
  const original = cause?.code === 'deployment_unqualified' ? cause.details : cause?.code;
  if (typeof original !== 'string' || !original.startsWith('node_build_')) return cause;
  return Object.assign(new OperationError('deployment_unqualified', 'the packaged deployment evidence does not qualify the node', original), { cause });
}

// The verified deployment reader over the packaged record, after one read of it has passed.
async function qualifiedDeploymentReader({ readDeploymentRecord, clock, signal }) {
  try {
    const recordBytes = await readDeploymentRecord({ signal });
    const readDeploymentEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: DEPLOYMENT_EVIDENCE_MAX_AGE_MS, clock });
    await readDeploymentEvidence({ signal });
    return readDeploymentEvidence;
  } catch (cause) { throw deploymentRefusal(cause); }
}

/**
 * Verifies the packaged rail and deployment evidence from their exact bytes and resolves frozen `{ railAuthority,
 * readDeploymentEvidence }`: the rail record whose bytes match `pinnedRailSha256` and the digest file, whose steward key matches
 * `pinnedStewardPublicKey` and the key file, and whose signed rail is live for a new session; and the verified deployment
 * reader over `readDeploymentRecord({ signal })`, after one read of it on `clock` has passed. Rejects listing_evidence_unavailable
 * for an unset pin, listing_evidence_invalid for any other rail mismatch, and deployment_unqualified (the node_build_* code in
 * `details`, the original error as `cause`) for a deployment refusal. Opens no key, wallet or effect.
 */
export async function verifyPackagedListingEvidence({ railBytes, digestBytes, keyBytes, pinnedRailSha256, pinnedStewardPublicKey, readDeploymentRecord, clock, signal }) {
  if (pinnedRailSha256 === null || pinnedStewardPublicKey === null) throw listingRefusal('listing_evidence_unavailable', { detail: 'unpinned' });
  const railAuthority = pinnedRailRecord({ railBytes, digestBytes, keyBytes, pinnedRailSha256, pinnedStewardPublicKey });
  const readDeploymentEvidence = await qualifiedDeploymentReader({ readDeploymentRecord, clock, signal });
  return Object.freeze({ railAuthority, readDeploymentEvidence });
}

// One packaged evidence file, opened without following a link: a regular file of at most EVIDENCE_FILE_MAX_BYTES.
async function readEvidenceFile(name, signal) {
  signal?.throwIfAborted();
  let bytes;
  try { bytes = await readFileUpTo(new URL(name, EVIDENCE_DIRECTORY), EVIDENCE_FILE_MAX_BYTES); } catch (cause) {
    if (cause?.code === 'ENOENT') throw listingRefusal('listing_evidence_unavailable', { detail: 'missing', cause });
    throw evidenceInvalid(`${name} is not a readable regular file`, cause);
  }
  if (bytes.length > EVIDENCE_FILE_MAX_BYTES) throw evidenceInvalid(`${name} is over its byte limit`);
  return bytes;
}

/**
 * Reads the package's rail record, digest and steward key files and its deployment record, and resolves what
 * verifyPackagedListingEvidence resolves for them under this release's reviewed pins and the wall clock. Rejects
 * listing_evidence_unavailable for a missing file or an unset pin, listing_evidence_invalid for a link, a non-regular or
 * oversized file or any rail mismatch, and deployment_unqualified as verifyPackagedListingEvidence does.
 */
export async function readPackagedListingEvidence({ signal } = {}) {
  const railBytes = await readEvidenceFile(RAIL_RECORD_FILE, signal), digestBytes = await readEvidenceFile(RAIL_DIGEST_FILE, signal);
  const keyBytes = await readEvidenceFile(STEWARD_KEY_FILE, signal);
  return verifyPackagedListingEvidence({ railBytes, digestBytes, keyBytes, pinnedRailSha256: PINNED_RAIL_SHA256, pinnedStewardPublicKey: PINNED_STEWARD_PUBLIC_KEY,
    readDeploymentRecord: readPackagedDeploymentRecord, clock: { now: () => Date.now() }, signal });
}

// The signed transaction a signed history record holds, with the exact bytes it was decoded from, or null.
function signedTransactionOf(record) {
  if (typeof record?.bytes !== 'string') return null;
  const bytes = Buffer.from(record.bytes, 'base64');
  if (bytes.toString('base64') !== record.bytes || sha256Hex(bytes) !== record.artifactHash) return null;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

// Whether `tx` is a Listing storage CREATE from `address` at `logicalAddress`.
function isListingCreateOf(tx, address, logicalAddress) {
  const write = tx?.content?.data?.[1];
  return tx?.content?.type === 'storageProgram' && tx.content.from === address && write?.operation === 'CREATE_STORAGE_PROGRAM'
    && write.metadata?.logicalAddress === logicalAddress && write.metadata?.artifactKind === 'Listing';
}

// 'not-accepted' or 'accepted' when the lane and intent rows both hold that broadcast answer for `tx`, else null; a pair that
// does not name `tx` exactly refuses history-unavailable.
function submissionOf(rows, lane, tx) {
  const laneRow = rows.get(lane), intentRow = rows.get(`${NATIVE_TRANSFER_PREFIX}${tx.hash}`);
  if (intentRow === undefined && laneRow?.hash !== tx.hash) return null;
  const names = (row) => row?.hash === tx.hash && JSON.stringify(row.signedTransaction) === JSON.stringify(tx);
  if (!names(laneRow) || !names(intentRow)) throw historyUnavailable(new TypeError('the lane and intent rows do not name the retained CREATE'));
  const answered = (stage, submission) => [laneRow, intentRow].every((row) => row.stage === stage && row.storageWriteSubmission === submission
    && row.storageWriteSubmissionProfile === STORAGE_WRITE_SUBMISSION_PROFILE);
  if (answered('broadcast-answered', 'unknown')) return 'not-accepted';
  return answered('broadcast-accepted', 'accepted') ? 'accepted' : null;
}

/**
 * Resolves the Listing CREATE history of `address` at `logicalAddress` from one `transport.journal.entries()` read:
 * `{ signed: null, records: [], submission: null }` when no signed Listing CREATE is retained, otherwise
 * `{ signed: { tx, lane, artifactHash, operationId }, records, submission }`, where `records` are every dispatch record of that
 * artifact in commit order, checked by the client's history reader, and `submission` is 'not-accepted', 'accepted' or null
 * from the transaction's lane and intent rows. Reads nothing else and writes nothing. Rejects
 * listing_publication_unresolved{history-unavailable} (cause kept) for an unreadable journal, a record the client's reader
 * refuses, two Listing CREATEs, records naming two operations, or lane and intent rows that do not name the transaction.
 */
export async function readListingCreateHistory({ transport, address, logicalAddress }) {
  let rows;
  try { rows = await transport.journal.entries(); } catch (cause) { throw historyUnavailable(cause); }
  const signed = new Map();
  for (const [key, record] of rows) {
    if (!key.startsWith('eb/') || record?.state !== 'signed') continue;
    const tx = signedTransactionOf(record);
    if (isListingCreateOf(tx, address, logicalAddress)) signed.set(`${record.lane}\n${record.artifactHash}`, { tx, lane: record.lane, artifactHash: record.artifactHash });
  }
  if (signed.size === 0) return Object.freeze({ signed: null, records: [], submission: null });
  if (signed.size > 1) throw historyUnavailable(new TypeError('the journal holds more than one Listing CREATE for this address'));
  const [{ tx, lane, artifactHash }] = signed.values();
  let records;
  try { records = await createEffectHistoryReader({ entries: async () => rows }).read({ lane, artifactHash }); } catch (cause) { throw historyUnavailable(cause); }
  const operations = new Set(records.map((record) => record.operationId));
  if (operations.size !== 1 || typeof records[0].operationId !== 'string') throw historyUnavailable(new TypeError('the Listing CREATE records name more than one operation'));
  const submission = submissionOf(new Map(rows), lane, tx);
  return Object.freeze({ signed: Object.freeze({ tx, lane, artifactHash, operationId: records[0].operationId }), records, submission });
}

// The records of the kit effect-history `lane`; an unreadable lane refuses retained-signature with its read error as the cause.
async function kitLaneRecords(read, lane) {
  try { return await read(lane); } catch (cause) { throw retainedSignature(cause); }
}

// The signature a `signed-held` record among a kit lane's `records` holds back, as the kit retained it (the wallet's string form),
// or null when nothing is held. A held record with no retained signature before it refuses retained-signature.
function heldSignature(records) {
  if (!records.some((record) => record.state === 'signed-held')) return null;
  const retained = records.findLast((record) => record.state === 'signed');
  if (typeof retained?.bytes !== 'string') throw retainedSignature();
  return Buffer.from(retained.bytes, 'base64').toString('utf8');
}

// Whether `attach(value)` (attachIdentityPresentation or attachListingSignature) accepts the signature `value`.
function verifies(attach, value) {
  try { attach(value); return true; } catch { return false; }
}

/**
 * Checks, before a Listing rerun signs or sends anything, whether a signature the kit held back after making it may be reused:
 * on lane `seller-listing`, a `signed-held` record of operation `listing-presentation-<bundleHash>`; when stage 3 is stored, any
 * `signed-held` record on the Listing signature's lane `listing-signature-<sha256 of the draft's signing bytes>`. `stages` are the
 * stored stage records (stage 1 required). A held signature is reused (its kit pass returns the retained bytes, so the key signs
 * nothing again) only when the Listing CREATE history `readCreateHistory(logicalAddress)` resolves for stage 1's address is empty
 * (no signed CREATE, no record, no answer), and the signature equals its stored stage-2 or stage-4 value and verifies for stage 1's
 * bundle or stage 3's draft. Resolves undefined; appends and opens nothing. Rejects listing_publication_held{retained-signature}
 * otherwise and for a lane that cannot be read (its error as cause), and as readCreateHistory does
 * (listing_publication_unresolved{history-unavailable}).
 */
export async function assertRetainedKitSignaturesReusable({ dataDirectory, stages, readCreateHistory }) {
  const stage = (number) => stages.find((record) => record.stage === number);
  const intent = stage(1), draft = stage(3)?.draft, { read } = createEffectHistory({ dataDirectory });
  const operation = `listing-presentation-${intent.bundleHash}`;
  const presentation = heldSignature((await kitLaneRecords(read, LISTING_PRESENTATION_LANE)).filter((record) => record.operationId === operation));
  const listing = draft === undefined ? null : heldSignature(await kitLaneRecords(read, `listing-signature-${sha256Hex(listingSigningMessage(draft))}`));
  if (presentation === null && listing === null) return;
  const history = await readCreateHistory(listingAddress(intent.unsignedIdentityBundle.presentedBy, intent.terms.listingId, intent.listingVersion));
  if (history.signed !== null || history.records.length > 0 || history.submission !== null) throw retainedSignature();
  const bundle = { bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash };
  if (presentation !== null && (presentation !== stage(2)?.presentationSignature || !verifies((value) => attachIdentityPresentation(bundle, value), presentation))) throw retainedSignature();
  if (listing !== null && (listing !== stage(4)?.signature.value || !verifies((value) => attachListingSignature(draft, value), listing))) throw retainedSignature();
}

// An OS amount as signed: a canonical decimal OS string, or a whole-DEM safe integer; null for anything else.
const signedOs = (value) => (typeof value === 'string' && OS_DECIMAL.test(value) ? BigInt(value)
  : Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null);

// The edit types a storage CREATE signs, in order: its storage fee removal, the program, the SDK gas removal and the nonce step.
const CREATE_EDIT_TYPES = ['balance', 'storageProgram', 'balance', 'nonce'];

// The storage fee and SDK gas removals the CREATE `content` signs, as OS amounts (null for one that is not an amount), or null
// when its edits are not exactly a CREATE's four or either removal is not a removal from its sender.
function signedRemovalsOs(content) {
  const edits = content?.gcr_edits;
  if (!Array.isArray(edits) || edits.length !== CREATE_EDIT_TYPES.length || edits.some((edit, i) => edit?.type !== CREATE_EDIT_TYPES[i])) return null;
  const removals = [edits[0], edits[2]];
  if (removals.some((edit) => edit.operation !== 'remove' || edit.account !== content.from || edit.isRollback !== false)) return null;
  return removals.map((edit) => signedOs(edit.amount));
}

// The whole debit of `tx` in OS, as a canonical decimal string: its amount, its three signed fees, and the storage fee and SDK
// gas its signed edits remove from the sender. The node regenerates those edits and compares them with the signed ones.
function signedDebitOs(tx) {
  const fee = tx.content?.transaction_fee, removals = signedRemovalsOs(tx.content);
  const amounts = [tx.content?.amount, fee?.network_fee, fee?.rpc_fee, fee?.additional_fee].map(signedOs).concat(removals ?? [null]);
  if (amounts.includes(null)) throw historyUnavailable(new TypeError('the retained CREATE does not sign one canonical amount, fee set and storage fee and gas removals'));
  return amounts.reduce((sum, amount) => sum + amount, 0n).toString();
}

// The exact operator request for one send of the retained Listing CREATE `tx`, built from its signed bytes only.
function retainedListingApproval(tx, totalOs) {
  const metadata = tx.content.data[1].metadata, address = tx.content.from;
  return { method: 'sendTransaction', address, purpose: `Send the retained Listing CREATE ${tx.hash} once. Total debit ${totalOs} OS.`,
    content: { kind: DEVNET_DEMO_ARTIFACT_KIND, action: RETAINED_CREATE_ACTION, artifactKind: 'Listing', owner: metadata.artifactBinding?.writer ?? null, wallet: address,
      logicalAddress: metadata.logicalAddress, hash: tx.hash, nonce: tx.content.nonce, timestamp: tx.content.timestamp, debit: { totalOs } } };
}

/**
 * Sends `history.signed.tx`, the retained Listing CREATE readListingCreateHistory found, at most once. In order: the signed debit
 * (amount, the three signed fees, and the storage fee and SDK gas removals of its signed edits) must read; `approve(request)` must answer exactly true for the exact request of those bytes;
 * then, on the session's wallet nonce lane, `runCreate` opens one paid pass (`debitOs` that debit, with `currentAuthorization`)
 * in which the client's one-use reopen is registered for the operation and sends the bytes: it reads their whole history again,
 * refuses outcome_unknown unless nothing can have been sent, then asks the node once to confirm the bytes, even when it
 * acknowledged an earlier confirmation, and broadcasts only that new answer. No transaction is signed; `signer` signs only RPC
 * authentication. With `signedHeldListingCreate`, the one-use reopen registered is the client's grant for the first send of a
 * Listing CREATE it held right after its signature, which the client admits only when that held pass is the whole history and
 * no row names the bytes. Resolves the broadcast answer. Throws TypeError for a session no port finalized. Rejects listing_publication_unresolved{history-unavailable} for no retained CREATE or an unreadable debit,
 * not-authorized for any other approval answer (nothing registered or sent), or the pass's or reopen's first refusal.
 */
export async function dispatchRetainedListingCreate({ session, runCreate, history, approve, signer, currentAuthorization, signedHeldListingCreate = false }) {
  const withheldReopen = sellerWithheldReopen(session);
  if (withheldReopen === null) throw new TypeError('the retained dispatch needs a session a seller wallet-session port finalized');
  if (history?.signed == null) throw historyUnavailable(new TypeError('no retained Listing CREATE was found'));
  const { tx, lane, operationId } = history.signed, totalOs = signedDebitOs(tx);
  if ((await approve(retainedListingApproval(tx, totalOs))) !== true) throw new OperationError('not-authorized', 'the operator did not approve the retained Listing CREATE; nothing was sent');
  const { network, chainIdentity } = session.transport.pins;
  return session.transport.withWalletNonceLock({ owner: tx.content.from, network, chainIdentity }, () => runCreate(
    { operationId, lane: SELLER_WALLET_LANE, operationClass: 'job-create', currentAuthorization, debitOs: totalOs },
    ({ guardedSigner }) => {
      const scope = { operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization };
      const capability = signedHeldListingCreate ? withheldReopen.registerListingSignedHeld(scope) : withheldReopen.register(scope);
      return withheldReopen.reopen({ capability, signRpc: guardedSigner(storageWriteRpcSigner(signer, signer.claim)) });
    }));
}
