// The write that holds the seller's wallet, for `dacs-seller status`: read from the transport and artifact journals, which it never
// writes to. Uses the shared blocking-row rule in wallet-lane-hold.mjs so `held` matches what blocks the next write.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { keptCreates } from '../devnet-demo/artifact-projection-check.mjs';
import { SELLER_ISSUANCE_JOURNALS } from '../devnet-demo/operator-approval.mjs';
import { heldConfirmation } from '../devnet-demo/job-create-continuation.mjs';
import { approvalsOf } from '../devnet-demo/retained-resume.mjs';
import { readLedger, readStatusApprovals } from './approvals.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from './config.mjs';
import { MAX_LISTING_CREATES, operationOf, recoveryKeyOf } from '../devnet-demo/retained-create-recovery.mjs';
import { findHeldWrite, isReleasedRow } from '../devnet-demo/wallet-lane-hold.mjs';
import { STATUS_ROW_LIMIT } from './report-limits.mjs';

const [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const SIDE_FILES = ['', '-wal', '-shm'];

/** The passive Listing reader's `keptBy` for the seller in `dataDirectory`: the anchor's own rule over both journals, read only. */
export const keptCreatesIn = (dataDirectory) => keptCreates(async () => {
  const { readDurableWalletJournalUsage } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  return [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL].flatMap((name) => readDurableWalletJournalUsage({ path: join(dataDirectory, name), describe: (key, value) => value })
    .rows.map(({ key, facts }) => [key, facts]));
});

/**
 * Reads which write holds the wallet of the seller in `dataDirectory`: `{ state }` `free` or `closed`, or `{ state: 'held', write }`
 * with `write` `{ hash, kind, nonce, tries, lastTryAt, reason }`, a member undefined when its row does not hold it. `closed` means
 * that a journal is missing or lacks a write-ahead file, as after a clean stop: a read of it could create files or miss the newest
 * row. Creates and writes nothing. Rejects with the journal reader's own error for a journal that is not intact.
 */
export async function readHeldWrite(dataDirectory) {
  const [transport, artifacts] = [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL].map((name) => join(dataDirectory, name));
  if (![transport, artifacts].every((path) => SIDE_FILES.every((suffix) => existsSync(path + suffix)))) return { state: 'closed' };
  const [{ readDurableWalletJournalUsage }, { isNativeWalletLaneKey }] = await Promise.all([
    import('@kynesyslabs/dacs-client/wallet/durable-journal'), import('@kynesyslabs/dacs-client/wallet/effect-history')]);
  const entries = (path, wanted) => readDurableWalletJournalUsage({ path, describe: (key, value) => (wanted(key, value) ? value : undefined) })
    .rows.filter(({ facts }) => facts !== undefined).map(({ key, facts }) => [key, facts]);
  const transportWrite = (key, value) => key.startsWith('eb/') || isNativeWalletLaneKey(key)
    || (value !== null && typeof value === 'object' && (value.signedTransaction != null || value.hash != null));
  const evidenceRows = entries(transport, (key, value) => transportWrite(key, value) || key.startsWith('devnet/signer-reservation/'));
  const sourceRows = evidenceRows.filter(([key, value]) => transportWrite(key, value));
  const artifactRows = entries(artifacts, (key) => key.startsWith('demo/wallet/') || key.startsWith('demo/artifact/') || key.startsWith('demo/recovery/'));
  const report = findHeldWrite({ sourceRows, artifactRows, isNativeWalletLaneKey, recoveryKeyOf });
  let ledger, lines;
  const signed = new Map(), ended = new Map();
  async function matchingApprovals(row, projection) {
    try {
      if (!ledger) {
        ledger = await readLedger(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
        if (ledger.state === 'ok') lines = (await readStatusApprovals(dataDirectory, ledger)).filter(line => line.signAuthorized && line.neverRuns);
      }
      if (!lines) return [];
      const create = projection.content.data[1];
      const matches = await approvalsOf({
        claim: row.input.writer, owner: projection.content.from, approvedCreateRequests: () => lines,
        createBinding: () => ({ jobId: create.metadata?.artifactBinding?.jobId ?? create.data?.jobId }),
      }, row, projection);
      ended.set(row, matches.filter(line => line.neverRuns));
      return matches;
    } catch {
      ledger = { state: 'unreadable', cause: 'seller_policy_ledger_unreadable' };
      return [];
    }
  }
  const pending = await heldConfirmation(sourceRows, artifactRows, matchingApprovals, (row, hash) => signed.set(row, hash));
  const held = report.state === 'held' ? report : pending ?? report;
  const { withEvidenceWait } = await import('./payment-evidence-wait.mjs');
  const result = withEvidenceWait(dataDirectory, held, evidenceRows, isNativeWalletLaneKey, artifactRows);
  const released = new Set(sourceRows.filter(([, row]) => isReleasedRow(row)).map(([, row]) => row.hash));
  const rows = [];
  let total = 0;
  for (const [key, row] of artifactRows) {
    const prior = row?.supersedes, kind = row?.input?.artifactKind;
    if (!key.startsWith('demo/artifact/') || !prior || kind !== 'Deliverable' || row.stage === 'verified') continue;
    const hash = row.hash ?? signed.get(row), { operationId } = operationOf(key, prior);
    const approval = ended.get(row)?.some(line => !line.operationId || line.operationId === operationId);
    if (!hash || (!approval && !released.has(hash))) continue;
    const reason = !Array.isArray(prior.earlier) ? 'Another replacement requires a complete list of earlier CREATE hashes.'
      : prior.earlier.length + 2 >= MAX_LISTING_CREATES ? 'CREATE replacement limit reached.'
      : approval ? 'Closed by approval and not replaced again.' : null;
    if (reason && ++total <= STATUS_ROW_LIMIT) rows.push({ jobId: row.input.artifact.jobId, kind, hash, reason });
  }
  const problem = ledger && !['ok', 'missing'].includes(ledger.state);
  if (total || problem) result.orderReviews = { rows, total, ...(problem ? { ledger } : {}) };
  return result;
}
