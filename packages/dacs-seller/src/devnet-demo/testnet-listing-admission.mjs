// The approved testnet's per-write Listing admission. Before payment the seller policy holds its two named writes, the seller Vet
// record and the finality commitment, for manual approval, because no node can yet prove the Listing unrevoked. On the pinned
// testnet identity only, this module lets the policy approve those two writes after a fresh authenticated read of the seller's
// own Listing from the finalized session's node, byte-equal to the retained stage-5 Listing, while its revocation marker read
// misses the node's name index. Each admitted read is appended and synced to an admission log before it counts.
import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalize, encodeAddressSegment, sha256Hex } from '@kynesyslabs/dacs';
import { networkIdentityRecord, readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../dacs/demos-sr2-adapter.mjs';
import { logicalListingAddress } from '../dacs/listing.mjs';
import { listingPin } from '../dacs/purchase-protocol.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { OperationError } from '../operations.mjs';
import { signedListingValid } from './listing.mjs';

/** The admission log's file name in the seller data directory. */
export const TESTNET_ADMISSION_LOG_FILE = 'testnet-listing-admissions.jsonl';
/** The admission log's size bound in bytes: a file over it, or a line that would take it over, refuses the append. */
export const TESTNET_ADMISSION_LOG_MAX_BYTES = 64 * 1024 * 1024;
/** The two seller writes the testnet admission can approve before payment. */
export const TESTNET_ADMISSION_KINDS = Object.freeze(['CompositeVerificationRecord', 'FinalityCommitmentRecord']);
const PHASES = new Set(['sign-refusal', 'sign-reread', 'confirmation']);
// Each node read's aggregate deadline, in milliseconds.
const READ_TIMEOUT_MS = 10_000;
const HASH = /^[0-9a-f]{64}$/;
const REFUSED = Object.freeze({ disposition: 'refused' });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// True when the session's pins, its transport binding and the host's profile all name the approved testnet, each field checked.
function pinnedTestnet(session, binding) {
  const { network, chainIdentity } = networkIdentityRecord(), { pins, transportBinding } = session.transport;
  return pins.network === network && transportBinding.network === network && binding.profile.chainIdentity === chainIdentity
    && pins.chainIdentity === chainIdentity && transportBinding.chainIdentity === chainIdentity;
}

// True when the fresh read is the stage-5 Listing at its retained reference: present, the same signed bytes, pin and writer.
function sameListing(read, { listing, reference }, pin, writer) {
  const receipt = read?.receipt;
  return read?.status === 'present' && signedListingValid(read.artifact, writer) && canonicalize(read.artifact) === canonicalize(listing)
    && receipt?.writer === writer && receipt.contentHash === pin.contentHash && receipt.nativeAddress === reference.nativeAddress
    && receipt.transactionRef?.value === reference.transactionRef.value;
}

// True when the Listing's revocation marker is present; false only for a read that misses the node's name index. Any other
// failure (a timeout, a native-address miss, an unauthenticated answer) rejects with the read's own error.
async function markerPresent(adapter, listing, writer, signal) {
  const marker = `dacs1-revoked:${encodeAddressSegment(writer)}:${listing.listingId}:v${listing.listingVersion}`;
  try {
    await adapter.read(marker, { expectedWriter: writer, signal });
  } catch (error) {
    if (error?.observation === 'name-index-miss') return false;
    throw error;
  }
  return true;
}

/**
 * Reads the testnet admission of one write: `{ jobId, listingPin, approvalHash, phase }` name the exact request and its policy
 * phase; `stage5` is the retained stage-5 record; `session`, `binding` and `observeIdentity` the finalized session's; `signal`
 * the caller's; `admissionLog` createTestnetListingAdmissionLog's; `keptBy` (optional) gives the
 * Listing read, not the marker read, the adapter's `isKept` from the seller's journals. Each call reads through its own live SR-2 adapter over
 * `session.transport` with a fresh journal. Resolves `{ disposition: 'admitted', jobId, listingPin, approvalHash, listingHash,
 * sourceConnection, observedBlockHeight }` once its record is synced, or `{ disposition: 'refused' }` for another identity than
 * the pinned testnet, another pin, a Listing that differs from stage 5 or a present revocation marker. Rejects with the read's,
 * the log's or the signal's error when nothing is decided.
 */
export async function readTestnetListingAdmission({ jobId, listingPin: pin, approvalHash, phase, stage5, session, binding, observeIdentity, signal, admissionLog, keptBy }) {
  signal.throwIfAborted();
  const { listing } = stage5, writer = listing.seller.identity.presentedBy;
  if (!pinnedTestnet(session, binding) || canonicalize(pin) !== canonicalize(listingPin(listing))) return REFUSED;
  const adapter = createDemosSr2Adapter({ rpcUrl: session.transport.pins.endpoint, journal: createInMemoryDemosSr2Journal(), sourceCapability: session.transport,
    binding, observeIdentity, ownWriter: writer, timeoutMs: READ_TIMEOUT_MS });
  const logicalAddress = logicalListingAddress(listing), signedProjection = stage5.signedProjection ?? undefined;
  const read = await adapter.read(logicalAddress, { expectedWriter: writer, expectedArtifactKind: 'Listing', signedProjection,
    nativeAddress: stage5.reference.nativeAddress, signal, isKept: keptBy?.(signedProjection, logicalAddress) });
  signal.throwIfAborted();
  if (!sameListing(read, stage5, pin, writer)) return REFUSED;
  if (await markerPresent(adapter, listing, writer, signal)) return REFUSED;
  signal.throwIfAborted();
  const listingCanonical = canonicalize(listing), listingHash = sha256Hex(Buffer.from(listingCanonical, 'utf8'));
  const admitted = { jobId, listingPin: pin, approvalHash, listingHash, sourceConnection: binding.local.connectionId, observedBlockHeight: read.demosEvidence.blockNumber };
  const admissionId = sha256(canonicalize({ jobId, listingPin: pin, approvalHash, phase }));
  await admissionLog.append({ admissionId, phase, ...admitted, endpoint: session.transport.pins.endpoint, listingCanonical });
  signal.throwIfAborted();
  return Object.freeze({ disposition: 'admitted', ...admitted });
}

/**
 * Returns the seller policy's `testnetListingAdmission({ jobId, listingPin, requestBytes, approvalHash, phase, signal })` over
 * the finalized session (`stage5`, `session`, `binding`, `observeIdentity`, `admissionLog`, `keptBy` as readTestnetListingAdmission takes
 * them). It refuses, before any read, bytes whose SHA-256 is not `approvalHash`, a request of another job or of a kind outside
 * TESTNET_ADMISSION_KINDS, and a phase other than `sign-refusal`, `sign-reread` or `confirmation`; otherwise it answers as
 * readTestnetListingAdmission.
 */
export function createTestnetListingAdmission({ stage5, session, binding, observeIdentity, admissionLog, keptBy }) {
  return async ({ jobId, listingPin: pin, requestBytes, approvalHash, phase, signal }) => {
    let content;
    try { content = JSON.parse(requestBytes).content; } catch { return REFUSED; }
    if (sha256(requestBytes) !== approvalHash || content?.jobId !== jobId || !TESTNET_ADMISSION_KINDS.includes(content.artifactKind) || !PHASES.has(phase)) return REFUSED;
    return readTestnetListingAdmission({ jobId, listingPin: pin, approvalHash, phase, stage5, session, binding, observeIdentity, signal, admissionLog, keptBy });
  };
}

const logTooLarge = () => new OperationError('testnet_admission_log_too_large', `the testnet admission log is over ${TESTNET_ADMISSION_LOG_MAX_BYTES} bytes`);

// The admission ids of the complete records in `text`: lines that end in a newline and parse with a well-formed admissionId.
function completeIds(text) {
  const ids = new Set();
  for (const line of text.split('\n').slice(0, -1)) {
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; /* an incomplete line is skipped */ }
    const { admissionId } = readEvidence(parsed) ?? {};
    if (typeof admissionId === 'string' && HASH.test(admissionId)) ids.add(admissionId);
  }
  return ids;
}

// Opens `path` with `flags`, runs `work(handle)`, then closes it on every exit. A close failure rejects; after a failed `work`
// it is kept as that error's cause.
async function withFile(path, flags, work) {
  const handle = await open(path, flags, 0o600);
  let result;
  try {
    result = await work(handle);
  } catch (error) {
    await handle.close().catch((closeError) => { error.cause ??= closeError; });
    throw error;
  }
  await handle.close();
  return result;
}

/**
 * Returns `{ append(record) }` over `<dataDirectory>/testnet-listing-admissions.jsonl`, an append-only file of one JSON record
 * per line. Appends run one at a time in call order. Each record's `admissionId` names one admission decision; the ids already
 * in the file are read once, at the first append, and kept for the life of the object. `append` resolves once the record's
 * line is in the file and synced: a record whose id is already synced writes nothing, one whose id is in the file unsynced
 * only syncs, and any other is written as one line (after a newline that ends a torn earlier line) and synced. Rejects
 * `testnet_admission_log_too_large` for a file over TESTNET_ADMISSION_LOG_MAX_BYTES or a line that would take it over, a
 * TypeError for a malformed id or a Listing over MAX_STORAGE_ARTIFACT_BYTES, and the file's own open, write, sync or close error.
 */
export function createTestnetListingAdmissionLog({ dataDirectory }) {
  const network = rememberNetwork();
  const path = join(dataDirectory, TESTNET_ADMISSION_LOG_FILE);
  let known = null, tail = Promise.resolve();

  async function load() {
    network.assertSame();
    let text;
    try {
      text = await withFile(path, 'r', async (handle) => {
        if ((await handle.stat()).size > TESTNET_ADMISSION_LOG_MAX_BYTES) throw logTooLarge();
        return readFile(handle, 'utf8');
      });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      text = '';
    }
    return new Map([...completeIds(text)].map((id) => [id, 'unsynced']));
  }

  async function appendOne(record) {
    network.assertWrite();
    if (!HASH.test(record?.admissionId ?? '')) throw new TypeError('an admission record needs a lower-case SHA-256 admissionId');
    if (Buffer.byteLength(record.listingCanonical, 'utf8') > MAX_STORAGE_ARTIFACT_BYTES) throw new TypeError('the admitted Listing is over the storage artifact limit');
    known ??= await load();
    const state = known.get(record.admissionId);
    if (state === 'synced') return;
    if (state === 'unsynced') {
      await withFile(path, 'r', (handle) => handle.sync());
      known.set(record.admissionId, 'synced');
      return;
    }
    await withFile(path, 'a+', async (handle) => {
      const { size } = await handle.stat(), last = Buffer.alloc(1);
      if (size > 0) await handle.read(last, 0, 1, size - 1);
      const line = `${size > 0 && last[0] !== 0x0a ? '\n' : ''}${JSON.stringify(stampEvidence(record))}\n`;
      if (size + Buffer.byteLength(line, 'utf8') > TESTNET_ADMISSION_LOG_MAX_BYTES) throw logTooLarge();
      await handle.writeFile(line, 'utf8');
      known.set(record.admissionId, 'unsynced');
      await handle.sync();
      known.set(record.admissionId, 'synced');
    });
  }

  return Object.freeze({
    append(record) {
      const run = tail.then(() => appendOne(record));
      tail = run.catch(() => {});
      return run;
    },
  });
}
