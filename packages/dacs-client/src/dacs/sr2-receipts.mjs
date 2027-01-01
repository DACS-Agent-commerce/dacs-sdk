// The installed SR-2 receipt entry: the private adapter's authenticated `read` and `verifyReceipt`, bounded, with no
// write, wallet or handoff method. A present read is single-node evidence (`finality: 'not-established'`); it asserts
// neither consensus finality nor Listing eligibility, and an absent read does not prove a revocation absent.
import { canonicalize, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, DemosSr2Error, isDemosSr2Contradiction } from './demos-sr2-adapter.mjs';

const SR2_OPERATION_MAX_MS = 30000;
const SR2_TIMEOUT_MAX_MS = 10000;
const SR2_MAX_RETAINED_RECORDS = 400;
const SR2_RETAINED_MAX_BYTES = 1048576;
const SR2_READ_ARTIFACT_MAX_BYTES = 65536;
const SR2_PROGRAM_NAME_MAX_CHARS = 256;

// A refusal with fixed local text: the adapter's own message can quote node data, so only its code is kept.
const refusal = (code) => new DemosSr2Error(code, `SR-2 source read refused: ${code}`);
function publicRefusal(error) {
  if (!(error instanceof DemosSr2Error)) return refusal('indeterminate');
  const fixed = refusal(error.code);
  return isDemosSr2Contradiction(error) ? Object.assign(fixed, { contradiction: true }) : fixed;
}

const nameWithinBound = (logicalAddress) => typeof logicalAddress === 'string'
  && logicalToStorageProgramName(logicalAddress).length <= SR2_PROGRAM_NAME_MAX_CHARS;

function artifactWithinBound(artifact) {
  if (artifact === null || typeof artifact !== 'object' || Array.isArray(artifact)) return false;
  try { return Buffer.byteLength(canonicalize(artifact)) <= SR2_READ_ARTIFACT_MAX_BYTES; } catch { return false; }
}

// One snapshot of the caller's retained records, refused past 400 records or 1 MiB of canonical bytes.
async function retainedSnapshot(journal) {
  const records = journal === undefined ? [] : await journal.records();
  if (!Array.isArray(records)) throw refusal('indeterminate');
  if (records.length > SR2_MAX_RETAINED_RECORDS) throw refusal('source-read-over-limit');
  let bytes;
  try { bytes = Buffer.byteLength(canonicalize(records)); } catch { throw refusal('indeterminate'); }
  if (bytes > SR2_RETAINED_MAX_BYTES) throw refusal('source-read-over-limit');
  return records;
}

// The adapter's journal over a snapshot: it lists records and nothing can be written through it.
function readOnlyJournal(records) {
  const refuseWrite = () => { throw refusal('readonly_only'); };
  return Object.freeze({ records: () => structuredClone(records), get: () => null, put: refuseWrite, withWalletLock: refuseWrite });
}

// Runs `work(signal)` under one operation deadline. The deadline aborts `signal` and settles the call even if the work
// ignores the abort; work that settles on the abort itself is the answer. The timer is cleared when the work settles.
function withOperationDeadline(work) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_resolve, rejectDeadline) => {
    timer = setTimeout(() => {
      const timedOut = refusal('source-read-timeout');
      controller.abort(timedOut);
      setImmediate(rejectDeadline, timedOut);
    }, SR2_OPERATION_MAX_MS);
  });
  return Promise.race([work(controller.signal), deadline]).finally(() => clearTimeout(timer));
}

/**
 * Creates the public SR-2 reader over a registered `sourceCapability` whose pinned endpoint is exactly `rpcUrl`. `journal` is
 * an optional read-only `{records()}` of retained SR-2 records (default none); `timeoutMs` (an integer from 1 to 10000,
 * default 10000) is each node read's deadline, and every operation also ends at 30 seconds. `fetchImpl` and `now` pass to the
 * adapter; `fetchImpl` never replaces the source.
 *
 * Returns a frozen `{read, verifyReceipt}`. `read(logicalAddress, {expectedWriter, expectedArtifactKind,
 * expectedDeliveryBinding, signedProjection, signedCreateOf})` resolves the adapter's `present` or `absent` result. Instead of a
 * `signedProjection`, `signedCreateOf(createdByTx, signal)` supplies one for the program found. It rejects with
 * `DemosSr2Error`: `source-read-over-limit` for a program name over 256 characters, a native artifact over 64 KiB, a reply
 * over 1 MiB, an exhausted name index or retained records over their bound; `source-read-timeout` at a deadline, unless only other
 * programs of the name were still being read beside the authenticated one that `signedProjection` names; otherwise the adapter's code
 * (a contradiction keeps its mark) or `indeterminate`. Messages are fixed text. `verifyReceipt(input)` takes the adapter's input
 * and resolves `valid`, `invalid` or `indeterminate`: `invalid` with no node call for a program name over 256 characters or a
 * caller artifact that is not a JSON object of at most 64 KiB, and `indeterminate` at the deadline.
 *
 * Throws `DemosSr2Error` at construction: `source-held` for an unregistered source, `offline-only` for another endpoint,
 * `invalid` for a bad `timeoutMs` and `journal-required` for a journal without `records`.
 */
export function createAuthenticatedReceiptReader({ rpcUrl, journal, fetchImpl, timeoutMs = SR2_TIMEOUT_MAX_MS, now, sourceCapability }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > SR2_TIMEOUT_MAX_MS) throw refusal('invalid');
  if (journal !== undefined && typeof journal?.records !== 'function') throw refusal('journal-required');
  const adapterFor = (signal, records) => createDemosSr2Adapter({ rpcUrl, journal: readOnlyJournal(records), fetchImpl, timeoutMs, now,
    sourceCapability, signal, readArtifactMaxBytes: SR2_READ_ARTIFACT_MAX_BYTES });
  // An adapter checks the source and its endpoint when it is made; one made here refuses a wrong source at construction.
  try { adapterFor(undefined, []); } catch (error) { throw publicRefusal(error); }
  const operate = (use) => withOperationDeadline(async (signal) => use(adapterFor(signal, await retainedSnapshot(journal))));

  async function read(logicalAddress, options) {
    try {
      if (typeof logicalAddress !== 'string') throw refusal('invalid');
      if (!nameWithinBound(logicalAddress)) throw refusal('source-read-over-limit');
      return await operate((adapter) => adapter.read(logicalAddress, options));
    } catch (error) {
      throw publicRefusal(error);
    }
  }

  async function verifyReceipt(input) {
    if (!nameWithinBound(input.logicalAddress) || !artifactWithinBound(input.artifact)) return 'invalid';
    try {
      return await operate((adapter) => adapter.verifyReceipt(input));
    } catch {
      return 'indeterminate';
    }
  }

  return Object.freeze({ read, verifyReceipt });
}
