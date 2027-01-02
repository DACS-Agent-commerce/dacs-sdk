// The seller command line's composition pieces: the node connection, the publication policies and the stage inputs a
// production port and its stages are opened with; the signed rail and deployment evidence the shipped package carries;
// the retained local Listing pins; the Listing CREATE lane, read passively from the wallet's own dispatch history and
// sent again, at most once, only through the client's one-use reopen of a withheld broadcast; and the capability factory
// `dacs-seller start` gives the host.
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { admitRawJson, canonicalize, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { TP1_PROFILE_REVISION, savedOrderKind, selectedNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES, DEVNET_SETTLEMENT_POLICY,
  tp1AuthorityLabel } from '@kynesyslabs/dacs-client/node-wallet';
import { createEffectHistoryReader } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createEffectHistory } from '../dacs/effect-history.mjs';
import { attachIdentityPresentation, attachListingSignature, storedListingMessage } from '../dacs/listing.mjs';
import { listingPin } from '../dacs/purchase-protocol.mjs';
import { railAuthorityConfig } from '../dacs/rail-authority.mjs';
import { SellerTransportError } from '../dacs/seller-transport-auth.mjs';
import { own as ownPin } from '../dacs/two-sided-host.mjs';
import { SELLER_WALLET_LANE } from '../devnet-demo/artifact-anchor.mjs';
import { MAX_LISTING_CREATES, replacementIdOf } from '../devnet-demo/retained-create-recovery.mjs';
import { savedSignatureDomainEntries } from '../devnet-demo/artifact-projection-check.mjs';
import { NOT_KNOWN, WALLET_MAY_BE_ASKED, isWalletMessage, judgeSigned, signedContent } from '../devnet-demo/signed-judge.mjs';
import { isReleasedRow } from '../devnet-demo/wallet-lane-hold.mjs';
import { createOperatorBuyerAccess } from '../devnet-demo/buyer-access.mjs';
import { SELLER_TRANSPORT_AUTHORITY } from '../devnet-demo/connection-authority.mjs';
import { isDevnetPurchasedReport } from '../devnet-demo/deliverable.mjs';
import { createVerifiedDeploymentEvidenceReader, lastNewOrderAt, readPackagedDeploymentRecord } from '../devnet-demo/deployment-qualification.mjs';
import { readFileUpTo } from '../devnet-demo/durable-file.mjs';
import { authenticatedListingReadback, signedListingValid } from '../devnet-demo/listing.mjs';
import { SELLER_ISSUANCE_JOURNALS, sellerStartsPerHour } from '../devnet-demo/operator-approval.mjs';
import { KIT_TP1_VET_MODE } from '../host.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { createSellerWalletSession, sellerWithheldReopen } from '../devnet-demo/seller-wallet-session.mjs';
import { STORAGE_WRITE_SUBMISSION_PROFILE, storageWriteRpcSigner } from '../devnet-demo/storage-write-recovery.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { SELLER_KEY_FORMAT, loadKeyFile, openSellerKey } from '../seller-key.mjs';
import { SellerConfigError, differingListingTerms, listingTermsFromConfig, listingTermsFromListing, sellerClockBounds, sellerEnrollmentTrustPin, sellerReceiptFeeCeilings } from './config.mjs';
import { keptCreatesIn } from './held-write-report.mjs';
import { listingRefusal, readListingPublication } from './listing-publication-record.mjs';
import { capabilityUnavailable, createSellerApprovers } from './seller-approvers.mjs';
import { loadServiceProducer, resolveProducerReportSize } from './service-producer.mjs';
import { buildSessionCapabilities } from './testnet-capabilities.mjs';

// The client composition's and the artifact anchor's journals, which a port opens; the third is never opened by one.
const [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL, WALLET_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const MANUAL_STARTS_PER_HOUR = 12;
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
export const PINNED_RAIL_SHA256 = '952fc8ea90c84bf9625d452fd975d70706605f5158a7c6c7e7cc0c677e898d0b';
export const PINNED_STEWARD_PUBLIC_KEY = 's5RhP_Jo0RSPfVHbqwYmSiBELbCF_iqqAU6AMbF_B5M';
const OS_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const OS_PER_DEM = 1_000_000_000n;
const RETAINED_CREATE_ACTION = 'retained DACS storage anchor CREATE';
const NATIVE_TRANSFER_PREFIX = 'devnet/native-transfer/';
const PUBLISHED_STAGE = 5;
// A TLS listener's certificate and private key files, each a regular PEM file of at most 64 KiB.
const PEM_FILE_MAX_BYTES = 65_536;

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
  if (present.length === 1 || existsSync(join(dataDirectory, WALLET_JOURNAL))) throw capabilityUnavailable('walletSession');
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
  if (selectedNodeEndpoint(endpoint) !== endpoint) throw new OperationError('transport_mismatch', 'rpcUrl must be the node\'s https root, with no path');
  return Object.freeze({ endpoint, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl });
}

/** Returns the TP-1 authority label of the approved identity record, the label every binding the seller's stages make carries. */
export const sellerPublicationAuthority = () => tp1AuthorityLabel({ recordDigest: sha256Hex(canonicalize(networkIdentityRecord())) });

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
  const rig = activeRig();
  if (rig) {
    const { stewardClaim, stewardPublicKey } = rig.railRecord;
    const railBytes = Buffer.from(canonicalize(rig.railRecord)), pinnedRailSha256 = sha256Hex(railBytes);
    return verifyPackagedListingEvidence({ railBytes, digestBytes: Buffer.from(pinnedRailSha256 + '\n'),
      keyBytes: Buffer.from(canonicalize({ stewardClaim, stewardPublicKey })), pinnedRailSha256, pinnedStewardPublicKey: stewardPublicKey,
      readDeploymentRecord: readPackagedDeploymentRecord, clock: { now: () => Date.now() }, signal });
  }
  const railBytes = await readEvidenceFile(RAIL_RECORD_FILE, signal), digestBytes = await readEvidenceFile(RAIL_DIGEST_FILE, signal);
  const keyBytes = await readEvidenceFile(STEWARD_KEY_FILE, signal);
  return verifyPackagedListingEvidence({ railBytes, digestBytes, keyBytes, pinnedRailSha256: PINNED_RAIL_SHA256, pinnedStewardPublicKey: PINNED_STEWARD_PUBLIC_KEY,
    readDeploymentRecord: readPackagedDeploymentRecord, clock: { now: () => Date.now() }, signal });
}

function signedBytesOf(record) {
  if (typeof record.bytes !== 'string') return null;
  const bytes = Buffer.from(record.bytes, 'base64');
  return bytes.toString('base64') === record.bytes && sha256Hex(bytes) === record.artifactHash ? bytes : null;
}

function signedTransactionOf(bytes) {
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

// Whether `tx` is a Listing storage CREATE from `address` at `logicalAddress`.
function isListingCreateOf(tx, address, logicalAddress) {
  const write = tx?.content?.data?.[1];
  return tx?.content?.type === 'storageProgram' && tx.content.from === address && write?.operation === 'CREATE_STORAGE_PROGRAM'
    && write.metadata?.logicalAddress === logicalAddress && write.metadata?.artifactKind === 'Listing';
}

// Whether an earlier version ended this intent row because its account number was used. Later writes may hold the lane row since.
const endedByUsedNumber = (row) => row?.stage === 'failed' && row.failure?.withheld !== true
  && Number.isSafeInteger(row.failure?.blockNumber) && row.failure.blockNumber >= 0 && /^[a-f0-9]{64}$/.test(row.failure.supersededByHash ?? '');

// 'not-accepted' or 'accepted' when the lane and intent rows both hold that broadcast answer for `tx`, else null; a pair that
// does not name `tx` exactly refuses history-unavailable.
function submissionOf(rows, lane, tx) {
  const laneRow = rows.get(lane), intentRow = rows.get(`${NATIVE_TRANSFER_PREFIX}${tx.hash}`);
  if (intentRow === undefined && laneRow?.hash !== tx.hash) return null;
  if (endedByUsedNumber(intentRow) && laneRow?.hash !== tx.hash) return null;
  const names = (row) => row?.hash === tx.hash && JSON.stringify(row.signedTransaction) === JSON.stringify(tx);
  if (!names(laneRow) || !names(intentRow)) throw historyUnavailable(new TypeError('the lane and intent rows do not name the retained CREATE'));
  const answered = (stage, submission) => [laneRow, intentRow].every((row) => row.stage === stage && row.storageWriteSubmission === submission
    && row.storageWriteSubmissionProfile === STORAGE_WRITE_SUBMISSION_PROFILE);
  if (answered('broadcast-answered', 'unknown')) return 'not-accepted';
  return answered('broadcast-accepted', 'accepted') ? 'accepted' : null;
}

/**
 * Resolves the Listing CREATE history of `address` at `logicalAddress` from dispatch history and saved signature domains. It returns
 * `{ signed: null, records: [], submission: null }` when no signed Listing CREATE is retained but released ones (proven over, or
 * already replaced by an earlier version), otherwise
 * `{ signed: { tx, lane, artifactHash, operationId }, records, submission }` (with `suspensionOf: [publication]` for the
 * replacement of a released CREATE), where `records` are every dispatch record of that
 * artifact in commit order, checked by the client's history reader, and `submission` is 'not-accepted', 'accepted' or null
 * from the transaction's lane and intent rows. Writes nothing. Rejects
 * listing_publication_unresolved{history-unavailable} (cause kept) for an unreadable journal, an unverifiable Listing CREATE,
 * a record the client's reader refuses, a gap in the wallet's history where no signed Listing CREATE is found, two Listing CREATEs, records naming two operations, or lane and intent rows that do not name the transaction.
 */
export async function readListingCreateHistory({ transport, artifactJournal, address, logicalAddress }) {
  let rows, history;
  try {
    rows = await transport.journal.entries();
    // An intent can carry the only domain when signing preceded the transport
    // save. Dispatch, submission and release still come only from transport.
    const artifacts = artifactJournal === undefined ? [] : await artifactJournal.entries();
    history = [...rows, ...artifacts.filter(([key, row]) => key.startsWith('demo/') && savedSignatureDomainEntries(row).length)];
  } catch (cause) { throw historyUnavailable(cause); }
  const lanes = new Map(), kept = new Map(), signatures = [];
  for (const row of rows) {
    const [key, record] = row;
    kept.set(key, record);
    if (!key.startsWith('eb/')) continue;
    const slash = key.indexOf('/', 3), encoded = slash > 3 ? key.slice(3, slash) : '';
    let lane;
    try { lane = encoded ? decodeURIComponent(encoded) : ''; } catch (cause) { throw historyUnavailable(cause); }
    if (!lane || encodeURIComponent(lane) !== encoded) throw historyUnavailable(new TypeError(`the key ${key} is not a history record key`));
    if (!lanes.has(lane)) lanes.set(lane, []);
    lanes.get(lane).push(row);
    if (record?.state === 'signed') signatures.push(record);
  }
  const reader = lane => createEffectHistoryReader({ entries: async () => lanes.get(lane) });
  for (const lane of lanes.keys()) {
    try { await reader(lane).readOperation({ lane, operationId: '-' }); } catch (cause) { throw historyUnavailable(cause); }
  }
  const signed = new Map(), publications = new Map();
  // Each replacement has its own history and consults the original publication suspension.
  // One an earlier version ended by its used number counts as released only where its replacement is signed already.
  const released = ({ hash }) => {
    const row = kept.get(`${NATIVE_TRANSFER_PREFIX}${hash}`);
    return isReleasedRow(row) || (endedByUsedNumber(row) && signatures.some(record => {
      if (record.operationId !== replacementIdOf(hash)) return false;
      const bytes = signedBytesOf(record), successor = bytes && signedTransactionOf(bytes);
      return isListingCreateOf(successor, address, logicalAddress) && successor.hash !== hash;
    }));
  };
  for (const record of signatures) {
    const bytes = signedBytesOf(record);
    if (bytes && isWalletMessage(record, bytes)) continue;
    const tx = bytes && signedTransactionOf(bytes);
    if (tx === null) throw historyUnavailable(new TypeError('a signed history record cannot be decoded'));
    if (!isListingCreateOf(tx, address, logicalAddress)) continue;
    try { signedContent(record, history); } catch (cause) { throw historyUnavailable(cause); }
    if (released(tx)) publications.set(replacementIdOf(tx.hash), record.operationId);
    else signed.set(`${record.lane}\n${record.artifactHash}`, { tx, lane: record.lane, artifactHash: record.artifactHash });
  }
  if (signed.size === 0) {
    // A signature that a gap hides could be this Listing's. A whole history without one leaves the end to the publication row, which publish reads.
    const judged = await judgeSigned(history, { address });
    if (judged.verdict === NOT_KNOWN && judged.reason !== WALLET_MAY_BE_ASKED) throw historyUnavailable(judged.cause);
    return Object.freeze({ signed: null, records: [], submission: null });
  }
  if (signed.size > 1) throw historyUnavailable(new TypeError('the journal holds more than one Listing CREATE for this address'));
  const [{ tx, lane, artifactHash }] = signed.values();
  let records;
  try { records = await reader(lane).read({ lane, artifactHash }); } catch (cause) { throw historyUnavailable(cause); }
  const operations = new Set(records.map((record) => record.operationId));
  if (operations.size !== 1 || typeof records[0].operationId !== 'string') throw historyUnavailable(new TypeError('the Listing CREATE records name more than one operation'));
  const { operationId } = records[0], submission = submissionOf(kept, lane, tx);
  let publication = publications.get(operationId);
  // The current CREATE and its immediate predecessor already count toward the total.
  for (let count = 2; publications.has(publication); count++) {
    if (count >= MAX_LISTING_CREATES) throw historyUnavailable(new TypeError('invalid Listing replacement history'));
    publication = publications.get(publication);
  }
  return Object.freeze({ signed: Object.freeze({ tx, lane, artifactHash, operationId, ...(publication ? { suspensionOf: [publication] } : {}) }), records, submission });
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
  const listing = draft === undefined ? null : heldSignature(await kitLaneRecords(read, `listing-signature-${sha256Hex(storedListingMessage(draft))}`));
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
  const { tx, lane, operationId, suspensionOf } = history.signed, totalOs = signedDebitOs(tx);
  if ((await approve(retainedListingApproval(tx, totalOs))) !== true) throw new OperationError('not-authorized', 'the operator did not approve the retained Listing CREATE; nothing was sent');
  const { network, chainIdentity } = session.transport.pins;
  return session.transport.withWalletNonceLock({ owner: tx.content.from, network, chainIdentity }, () => runCreate(
    { operationId, ...(suspensionOf ? { suspensionOf } : {}), lane: SELLER_WALLET_LANE, operationClass: 'job-create', currentAuthorization, debitOs: totalOs },
    ({ guardedSigner }) => {
      const scope = { operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization };
      const capability = signedHeldListingCreate ? withheldReopen.registerListingSignedHeld(scope) : withheldReopen.register(scope);
      return withheldReopen.reopen({ capability, signRpc: guardedSigner(storageWriteRpcSigner(signer, signer.claim)) });
    }));
}

/**
 * A capability factory's build step: resolves what `build()` resolves, and rejects OperationError
 * seller_capability_unavailable naming `name` (as `capability` and `detail`), with the build's own error as `cause`.
 */
export async function capabilityStep(name, build) {
  try { return await build(); } catch (cause) { throw capabilityUnavailable(name, cause); }
}

// The seller.json field a Listing term comes from.
const termField = (term) => (term === 'publicEndpoint' ? 'publicOrigin' : `listing.${term}`);

// Paid orders need the service their Listing was published with, so that comes before any new Listing.
const RESTORE_SERVICE_ADVICE = 'restore the text or module this Listing was published with, so that open orders can be delivered; use a new listingId only for new sales';

// The report size of the loaded `text-module`; a size refusal of a published Listing also says to restore its module.
function publishedModuleSize(config, sellerClaim, { listingVersion, seller, offering }, produce) {
  const published = { expectedSizeBytes: offering.deliverable.expectedSizeBytes, identity: seller.identity };
  try { return resolveProducerReportSize(config, sellerClaim, listingVersion, produce, published); } catch (error) {
    if (['service_report_size_required', 'service_report_size_mismatch', 'service_module_async', 'service_report_invalid'].includes(error?.code)) error.hint = 'restore-published-service';
    throw error;
  }
}

function sizeMismatchError(listing) {
  const missing = listing.offering.deliverable.expectedSizeBytes === undefined;
  const error = new OperationError('listing_expected_size_mismatch', missing
    ? 'the published Listing declares no expectedSizeBytes, so no order can be open on it; publish with a new listingId'
    : `the published Listing expectedSizeBytes differs from the configured service report size; ${RESTORE_SERVICE_ADVICE}`);
  if (missing) error.detail = 'missing-size';
  error.hint = missing ? 'publish-with-new-listing-id' : 'restore-published-service';
  return error;
}

/**
 * Checks that seller.json describes `listing`: its `publicOrigin`, every `listing` term and the report size must equal the
 * Listing's own. Throws SellerConfigError `seller_config_listing_mismatch` whose `field` lists each differing field,
 * comma-separated, or `$` (with the cause) for a Listing the kit does not build, and OperationError
 * `listing_expected_size_mismatch` when only `expectedSizeBytes` is missing or differs. Reads nothing else.
 */
export function assertConfigMatchesListing(config, listing, resolvedSize, { deferModuleSize = false } = {}) {
  let fromListing;
  try { fromListing = listingTermsFromListing(listing); } catch (cause) { throw new SellerConfigError('seller_config_listing_mismatch', '$', cause); }
  const fromConfig = listingTermsFromConfig(config, fromListing.seller, listing.listingVersion, resolvedSize);
  const differing = differingListingTerms(fromListing, fromConfig);
  if (differing[0] === 'expectedSizeBytes') {
    if (fromListing.expectedSizeBytes === undefined) throw sizeMismatchError(listing);
    if (deferModuleSize && config.service.kind === 'text-module' && resolvedSize === undefined) return;
    if (fromConfig.expectedSizeBytes !== undefined) throw sizeMismatchError(listing);
    return;
  }
  if (differing.length > 0) throw new SellerConfigError('seller_config_listing_mismatch', differing.map(termField).join(','));
}

/**
 * Resolves the host's listener from seller.json: `{ mode, host, port, publicOrigin }` in proxy mode, and in tls mode also
 * `tls: { cert, key }`, the bytes of `certificatePath` and `privateKeyPath`. Rejects with the read's own error for a PEM file
 * that is missing, a link or not a regular file, and a TypeError for one over 64 KiB.
 */
export async function listenerOptions(config) {
  const { mode, host, port, certificatePath, privateKeyPath } = config.listener, listener = { mode, host, port, publicOrigin: config.publicOrigin };
  if (mode !== 'tls') return listener;
  const [cert, key] = await Promise.all([certificatePath, privateKeyPath].map(async (path) => {
    const bytes = await readFileUpTo(path, PEM_FILE_MAX_BYTES);
    if (bytes.length > PEM_FILE_MAX_BYTES) throw new TypeError(`${path} is over its ${PEM_FILE_MAX_BYTES}-byte limit`);
    return bytes;
  }));
  return { ...listener, tls: { cert, key } };
}

// The stage-5 record of seller.json's Listing, confirmed: stored, validly signed by its seller, described by seller.json and read
// back from chain through a passive reader against its stored reference and signed projection. Writes nothing and recovers nothing.
async function confirmPublishedStage(dataDirectory, config, connection) {
  const published = (await readListingPublication(dataDirectory, config.listing.listingId)).find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) throw listingRefusal('seller_listing_unpublished');
  const { listing } = published;
  if (!signedListingValid(listing, listing.seller?.identity?.presentedBy)) throw listingRefusal('seller_listing_signature_invalid');
  assertConfigMatchesListing(config, listing, undefined, { deferModuleSize: true });
  const reader = createPassiveListingReader({ endpoint: connection.endpoint, fetchImpl: connection.fetchImpl, keptBy: keptCreatesIn(dataDirectory) });
  try {
    await authenticatedListingReadback({ reader, logicalAddress: published.logicalAddress, listing, expectedReference: published.reference,
      signedProjection: published.signedProjection });
  } finally { await reader.close(); }
  return published;
}

// The seller key at seller.json's keyPath, opened for the Listing's seller with `identity`'s derivation.
function openConfiguredKey(dataDirectory, config, identity, listingSeller) {
  return openSellerKey({ filePath: config.keyPath, dataDirectory, keyFormat: SELLER_KEY_FORMAT, listingSeller, validateMnemonic: identity.validateMnemonic,
    derive: async (mnemonic) => {
      const { claim, privateKey } = await identity.deriveWalletIdentity(mnemonic);
      return { claim, ed25519PrivateKey: privateKey, cleanup: () => privateKey.fill(0) };
    } });
}

// The delivery schema check of a Listing the kit built: its deliverable is the seller's purchased report, produced by `producer`.
// The agent matches the report to its job before it asks.
const purchasedReportSchema = (listing, producer) => ({ schemaUrl: listing.offering.deliverable.schemaUrl,
  verify: ({ cleartextPayload }) => (isDevnetPurchasedReport(cleartextPayload, { producer }) ? { disposition: 'valid' }
    : { disposition: 'invalid', reason: 'the deliverable is not the seller\'s purchased report' }) });

// Fresh bytes of the key record at `keyPath`, as the wallet session's loadKeyRecord reads them.
async function keyRecordBytes(keyPath) {
  const loader = await loadKeyFile(keyPath);
  try { return loader.bytes(); } finally { loader.destroy(); }
}

/**
 * The participant source of a two-sided build. A new order and a saved two-sided order are answered from the seller's own list, read
 * on every call; `node` is asked only for a saved ordinary order. The host gives its open store with `bindOwnList`. What can't be
 * read is held. After a recorded payment the order's saved admission of this buyer counts, so a removed buyer gets the delivery.
 */
function ownListParticipants(node) {
  let host;
  function listed(buyer, jobId) {
    const { modules, ...profile } = host.profile, ask = { jobId, role: 'buyer', party: buyer };
    const saved = host.holdsRecordedPayment(jobId) ? host.readSavedRequest(jobId).admission : null;
    const kept = saved && stillAdmitted(saved, [{ party: saved.party, pin: saved.pin, addedAt: saved.admittedAt }], ownPin, ask);
    const answer = kept?.ok ? kept : expectParticipant(host.ownList.read(), ownPin, ask);
    if (answer.ok) return [{ claim: buyer, profile, modules, evidence: 'own-list', revoked: false }];
    if (answer.error.code === 'ADMISSION-LIST-UNREADABLE') throw new Error(answer.error.code);
    return [];
  }
  return Object.freeze({ bindOwnList(ports) { host = ports; }, async entriesFor(buyer, options) {
    try {
      const jobId = options?.sessionId, saved = host.savedProfile(jobId);
      const isNew = saved === null && host.readSavedRequest(jobId).jobSaved === false;
      const kind = isNew ? 'two-sided' : savedOrderKind(saved, host.profile);
      if (kind === 'two-sided') return listed(buyer, jobId);
      if (kind !== 'ordinary') throw new Error('the saved profile of this order cannot be read');
    } catch (cause) { throw new SellerTransportError('PROFILE-JOB-HELD', 503, { cause }); }
    return node.entriesFor(buyer, options);
  } });
}

/**
 * Returns the capability factory `buildCapabilities(lease)` startSellerHost runs for the parsed, complete `config`, whose
 * `sellerApproval` is resolved (sellerApprovalFromConfig). Before returning it checks the kit guard, `now` and
 * `enrollmentSourceFactory` (functions), a resolved `sellerApproval`, the enrollment trust pin, the receipt fee
 * ceilings and the node connection (`fetchImpl`). The factory runs under the host's state lock and, in order:
 * 1. Confirms the Listing: stage 5 must be stored (seller_listing_unpublished), its signature valid for its seller
 *    (seller_listing_signature_invalid), seller.json must describe it (seller_config_listing_mismatch), and a passive reader must
 *    read it back from chain against the stored reference and signed projection (listing_publication_unconfirmed{detail}).
 * 2. Opens the seller key for the Listing's seller with `identity` (the key's own seller_key_* refusals).
 * 3. Builds the listener, open buyer access over the lease's admission buyer reader and the deliverable producer, each in its
 *    capabilityStep.
 * 4. Builds the approvers and opens their approval channel (createSellerApprovers, with the lease's manual approval signal and the
 *    port's payment observer), whose stop the lease calls once. A channel refusal `report_limit_exceeded` refuses the start as it
 *    is; any other failure refuses seller_capability_unavailable{approval} with it as the cause.
 * 5. Opens the enrollment source `enrollmentSourceFactory(...)` and the production wallet-session port, each in its step, with
 *    `readDeploymentEvidence` and the journal mode of sellerJournalMode, then works out the last time a new order still fits the
 *    deployment evidence (lastNewOrderAt), in a step of its own.
 * Everything opened is registered with the lease, which closes it on a failed start. The result holds the port, its artifact
 * anchor, the key as signer, the Listing, the listener, buyer access, producer, a delivery schema verifier for the Listing's schema
 * (valid only for the seller's own purchased report), enrollment source, maxJobs, maxRecords, `now`, the receipt fee ceilings, `newOrdersUntil` and
 * an `afterFinalize` hook. The hook binds the approvers to the finalized session's transport binding, then binds their testnet
 * Listing admission to that session and the confirmed stage-5 record (bindFinalizedAdmission),
 * then resolves the six session capabilities of buildSessionCapabilities (with `railAuthority`), each in its capabilityStep.
 * Throws KitOperationGuardError, TypeError, SellerConfigError seller_config_incomplete or seller_config_invalid, or
 * transport_mismatch, before anything opens.
 */
export function createSellerCapabilityFactory(config, { identity, now, railAuthority, readDeploymentEvidence, enrollmentSourceFactory,
  fetchImpl = globalThis.fetch }) {
  assertKitOperationAdmitted('createSellerCapabilityFactory');
  if (typeof now !== 'function' || typeof enrollmentSourceFactory !== 'function') throw new TypeError('now and enrollmentSourceFactory must be functions');
  // The approvers and the wallet session both read this one mode.
  if (config.sellerApproval === null) throw new TypeError('sellerApproval must be resolved with sellerApprovalFromConfig before the factory');
  let maxStartsPerHour, bounds;
  if (KIT_TP1_VET_MODE === 'counterparty') {
    bounds = sellerClockBounds(config);
    maxStartsPerHour = config.sellerApproval.mode === 'policy' ? sellerStartsPerHour(config.sellerApproval) : MANUAL_STARTS_PER_HOUR;
    if (maxStartsPerHour < 1) {
      const field = config.sellerApproval.maxWritesPerHour < 6 ? 'maxWritesPerHour' : 'maxTotalOsPerHour';
      throw new SellerConfigError('seller_config_invalid', 'sellerApproval.' + field);
    }
  }
  const trustedNode = sellerEnrollmentTrustPin(config), receiptFeeCeilings = sellerReceiptFeeCeilings(config);
  const connection = sellerNodeConnection(config, { fetchImpl });
  return async (lease, purchaseProfile) => {
    const { dataDirectory } = lease;
    const stage5 = await confirmPublishedStage(dataDirectory, config, connection), { listing } = stage5;
    const key = await openConfiguredKey(dataDirectory, config, identity, listing.seller.identity.presentedBy);
    lease.register(() => key.close());
    const listener = await capabilityStep('listener', () => listenerOptions(config));
    const buyerAccess = await capabilityStep('buyerAccess', () => createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: lease.admissionBuyerForJob,
      buyerLookupReady: lease.admissionBuyerLookupReady }));
    const deliverableProducer = await capabilityStep('deliverableProducer', () => loadServiceProducer(config.service, key.claim));
    if (config.service.kind === 'text-module') {
      const expectedSizeBytes = publishedModuleSize(config, key.claim, listing, deliverableProducer);
      assertConfigMatchesListing(config, listing, expectedSizeBytes);
    }
    // The policy observes payments through the port built below; it decides nothing before the binding, after finalize.
    let port = null;
    // Not a capabilityStep: a channel whose pending asks are over the read bound refuses the start under its own code.
    let approvers;
    try {
      approvers = await createSellerApprovers({ config, dataDirectory, claim: key.claim, listing, buyerAccess, sellerSessions: lease.sellerSessions, purchaseProfile, vetMode: KIT_TP1_VET_MODE,
        observePayment: (query, options) => port.observePayment(query, options), artifactAuthority: sellerPublicationAuthority(),
        manualApprovalSignal: lease.manualApprovalSignal, now });
    } catch (cause) { throw cause?.code === 'report_limit_exceeded' ? cause : capabilityUnavailable('approval', cause); }
    lease.register(() => undefined, undefined, { stop: approvers.stop });
    const enrollmentSource = await capabilityStep('enrollmentSource', () => enrollmentSourceFactory({ endpoint: connection.endpoint, fetchImpl: connection.fetchImpl,
      transportAuthority: connection.transportAuthority, claim: key.claim, listingPin: listingPin(listing), trustedNode, clock: { now } }));
    lease.register(() => enrollmentSource.close());
    const participantImplementations = KIT_TP1_VET_MODE === 'counterparty' && TP1_PROFILE_REVISION !== 'TP-1' ? ownListParticipants(enrollmentSource) : enrollmentSource;
    const journalMode = sellerJournalMode(dataDirectory);
    port = await capabilityStep('walletSession', () => createSellerWalletSession({ ...connection, signer: { claim: key.claim, sign: key.sign },
      loadKeyRecord: () => keyRecordBytes(config.keyPath), approve: approvers.approve, approvalMode: config.sellerApproval.mode, journalMode,
      publications: sellerPublications(sellerPublicationAuthority()), clock: { now, ...bounds }, buyerAccess, participantImplementations,
      sessionOf: lease.sellerSessions.durableSessionOf, readDeploymentEvidence }));
    const newOrdersUntil = await capabilityStep('deploymentRecord', () => lastNewOrderAt({ readDeploymentEvidence, deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit }));
    const afterFinalize = async ({ session, binding, observeIdentity, lease: hookLease }) => {
      approvers.bindSourceBinding(session.transport.transportBinding);
      approvers.bindFinalizedAdmission({ stage5, session, binding, observeIdentity });
      return buildSessionCapabilities({ session, binding, observeIdentity, lease: hookLease, walletSession: port, key, listing, buyerAccess, now, railAuthority,
        policyDigest: config.profile?.policyDigest, ownCredentials: config.ownCredentials, credentialAges: config.credentialAges },
        { step: capabilityStep });
    };
    return { walletSession: port, artifactAnchor: port.artifactAnchor, signer: key, listing, listener, buyerAccess, deliverableProducer,
      deliverySchemaVerifier: purchasedReportSchema(listing, key.claim), participantImplementations, maxJobs: config.maxJobs,
      ...(config.negotiation === undefined ? {} : { negotiation: config.negotiation, negotiationApprover: approvers.talk, negotiationNode: { rpcUrl: connection.endpoint, fetchImpl: connection.fetchImpl } }),
      maxRecords: config.maxRecords, ...(maxStartsPerHour === undefined ? {} : { maxStartsPerHour }),
      ...(config.commitOnSignature === undefined ? {} : { commitOnSignature: config.commitOnSignature }),
      now, receiptFeeCeilings, newOrdersUntil, afterFinalize };
  };
}
