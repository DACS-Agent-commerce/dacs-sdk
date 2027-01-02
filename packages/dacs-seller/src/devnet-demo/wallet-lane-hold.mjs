// Pure read-only rules for when a seller wallet is held by a retained write in its transport or artifact journal.
// Shared by the artifact anchor's lane reconciliation and the read-only status/publish reports, with no I/O or writes.
import { savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { untriedReason } from './retained-create-recovery.mjs';

const HASH = /^[0-9a-f]{64}$/;
const broadcastRejected = (row) => row?.error === 'broadcast_rejected';
const laneTuple = (tx) => JSON.stringify([tx?.content?.from, tx?.content?.nonce, tx?.content?.data?.[1]?.metadata?.logicalAddress]);

/** Whether a transport row is a broadcast withheld at its last check before anything was sent. */
export const isWithheldTransportRow = (row) => row?.stage === 'failed' && row.failure?.withheld === true;

// A failed row that names the confirmed block its end was read at.
const failedAtBlock = (row) => row?.stage === 'failed' && row.failure !== null && typeof row.failure === 'object' && row.failure.withheld !== true
  && Number.isSafeInteger(row.failure.blockNumber) && row.failure.blockNumber >= 0;

/** Whether a transport row records a failure that is proven on the chain for its own hash: a confirmed block and the account number then. */
export const isProvenOnChainFailure = (row) => failedAtBlock(row) && row.failure.supersededByHash === undefined
  && Number.isSafeInteger(row.failure.nonceFence) && row.failure.nonceFence >= 0;

// An earlier release saved a closing block without the node build it was read on. Such a row proves nothing.
const closedWithoutBuild = (row) => row?.closing?.block != null && !savedWindowBuild(row.closing.build);

/** Whether a transport row holds the transport's final proof, from a closing block with its node build, that this seller CREATE can never run. */
export function isReleasedRow(row) {
  if (row?.stage !== 'failed') return false;
  const block = row.closing?.block, content = row.signedTransaction?.content;
  return content?.type === 'storageProgram' && !!content.data?.[1]?.metadata?.artifactBinding && !!row.storageWriteTries
    && HASH.test(row.hash ?? '') && row.hash === row.signedTransaction.hash && Number.isSafeInteger(row.nonce) && row.nonce > 0
    && content.nonce === row.nonce && isProvenOnChainFailure(row) && row.failure.nonceFence === row.nonce - 1
    && savedWindowBuild(row.closing?.build) && block?.number === row.failure.blockNumber && HASH.test(block.hash ?? '') && !closedWithoutBuild(row);
}

// The exact projection archived by the seller's unused-number proof.
export const expiredCommitment = (row) => row?.commitmentClose?.proven === true && HASH.test(row.commitmentClose.hash)
  && row.expiredCommitment?.hash === row.commitmentClose.hash && row.expiredCommitment.signedTransaction?.content?.nonce === row.commitmentClose.nonce;

// The transport keeps the signed projection under its closing mark.
// The Vet publication leaves the nonce floor only at the last save.
export function retiredVet(row) {
  const close = row?.vetClose;
  if (typeof close?.hash !== 'string' || !HASH.test(close.hash) || typeof close.artifactHash !== 'string' || !HASH.test(close.artifactHash)
    || !Number.isSafeInteger(close.nonce) || close.nonce < 1) return false;
  const archived = row.withheldVet;
  if (archived) {
    return row.stage === 'failed' && row.closing?.block === null && !row.hash && !row.signedTransaction
      && row.included !== true && archived.included !== true && archived.hash === close.hash && archived.signedTransaction?.hash === close.hash
      && archived.signedTransaction.content?.nonce === close.nonce && archived.signedTransaction.content.data?.[1]?.metadata?.artifactKind === 'CompositeVerificationRecord';
  }
  return row.stage === 'retired' && row.hash === close.hash && row.transaction?.content?.nonce === close.nonce && row.input?.artifactKind === 'CompositeVerificationRecord';
}

/** Whether a transport row leaves the wallet free for the next write. */
export const isFreeTransportRow = (row) => row?.stage === 'observed' || (isProvenOnChainFailure(row) && !closedWithoutBuild(row))
  || (row?.stage === 'failed' && (expiredCommitment(row) || retiredVet(row)));

/** Whether a `demo/wallet/...` row in the artifact journal blocks the next write in the wallet provider (`stage !== 'broadcast-accepted'`). */
export const isBlockingWalletLaneRow = (key, row) => key.startsWith('demo/wallet/') && row != null && row.stage !== 'broadcast-accepted'
  && !(row.stage === 'expired' && expiredCommitment(row));

/** The superseded hashes and rejected/superseded lane tuples read from the artifact journal's rows. */
export function artifactRowSuppression(walletRows) {
  const superseded = new Set(), rejected = new Set();
  for (const [, row] of walletRows) {
    if (broadcastRejected(row)) rejected.add(laneTuple(row.transaction));
    const prior = row?.supersedes;
    if (!HASH.test(prior?.hash ?? '')) continue;
    superseded.add(prior.hash);
    // At a reused number the new CREATE has the same lane tuple. Only the exact ended hashes are retired.
    if (prior.approvalHash !== undefined) continue;
    if (prior.earlier === undefined) rejected.add(laneTuple(prior.transaction));
    else for (const hash of prior.earlier) superseded.add(hash);
  }
  return {
    superseded,
    rejected: (row) => row?.included !== true && row?.stage !== 'observed' && row?.stage !== 'verified' && rejected.has(laneTuple(row?.signedTransaction ?? row?.transaction)),
  };
}

/**
 * The transport-journal rows that hold the wallet for `owner` (or any owner when omitted):
 * - any wallet lane row (`isNativeWalletLaneKey(key)`) that is not free;
 * - any non-superseded, non-rejected live source row (with `signedTransaction` or `hash`) that is not free.
 * With `includeProvenOnChainFailure: true`, only `observed` rows are treated as free (matching
 * reconcilePriorSourceLane).
 */
export function blockingSourceRows(sourceRows, walletRows, { owner, isNativeWalletLaneKey, includeProvenOnChainFailure = false } = {}) {
  const { rejected } = artifactRowSuppression(walletRows);
  const free = includeProvenOnChainFailure ? (row) => row?.stage === 'observed' : isFreeTransportRow;
  const rows = [];
  for (const [key, row] of sourceRows) {
    if (row == null) continue;
    if (isNativeWalletLaneKey?.(key)) {
      if ((owner === undefined || row.signedTransaction?.content?.from === owner) && !free(row)) rows.push([key, row]);
      continue;
    }
    if (!row.signedTransaction && !row.hash) continue;
    if (owner !== undefined && row.signedTransaction?.content?.from !== owner) continue;
    if (free(row) || (row.failure?.supersededByHash === undefined && rejected(row))) continue;
    rows.push([key, row]);
  }
  return rows;
}

// Why the bytes of a blocking transport row hold the wallet.
function sourceReasonOf(row, recovery) {
  if (isWithheldTransportRow(row)) return 'withheld_before_send';
  if (failedAtBlock(row) && HASH.test(row.failure.supersededByHash ?? '')) return 'awaiting_chain_proof';
  if (row.stage === 'failed') return closedWithoutBuild(row) ? 'closing_without_build' : 'not_sent_again';
  if (recovery?.reason === 'failed_in_block') return 'failed_in_block';
  if (row.signedTransaction?.content?.data?.[1]?.metadata?.artifactBinding === undefined) return untriedReason(recovery, 'not_sent_again');
  return row.storageWriteTries === undefined ? untriedReason(recovery, 'saved_before_resend_rule') : recovery?.reason ?? 'none';
}

/**
 * Pure held-write classification over `[key, value]` rows already read from the transport and artifact journals:
 * `{ state: 'free' }`, or `{ state: 'held', write }` where `write` is `{ hash, kind, nonce, tries, lastTryAt, reason }`.
 * Reports `held` in every case where reconcilePriorSourceLane, reconcilePriorWalletLane, the transport lane check, or
 * sdk-provider's `demo/wallet/...` gate refuses the next write; a failed write whose execution on the chain is proven stays free.
 */
export function findHeldWrite({ sourceRows, artifactRows, isNativeWalletLaneKey, recoveryKeyOf = (hash) => `demo/recovery/${hash}` }) {
  for (const [key, row] of artifactRows) {
    if (!key.startsWith('demo/artifact/')) continue;
    if (row?.vetClose && !retiredVet(row)) {
      const { hash, nonce } = row.vetClose;
      return { state: 'held', write: { hash, nonce, kind: row.input?.artifactKind, reason: 'Vet cleanup is waiting for its final save.' } };
    }
    const close = row?.commitmentClose, named = savedWindowBuild(String(close?.closingBlock?.build).split(' ')[0]);
    if (!close || (close.resolved && (close.observed || (close.neverRuns && close.proven === true && !close.numberUsedBy && named))) || row.stage === 'expired' || row.stage === 'verified') continue;
    if (close.closingBlock && !named) return { state: 'held', write: { hash: close.hash, kind: row.input.artifactKind, nonce: close.nonce,
      reason: `Commitment deadline reached. Its saved closing block ${close.closingBlock.number} names no known node build, so nothing is proven from it and it is not replaced. Only a person can close it.` } };
    const status = close.sent === false ? 'Never sent. Closed to sends.'
      : close.sent === true ? 'Sent with unknown outcome. Closed to further sends.' : 'Send history not yet classified. Closed to sends.';
    const blocks = Number.isSafeInteger(close.needed) ? ` Needs block ${close.needed}. Current block ${close.head ?? 'unknown'}.` : '';
    return { state: 'held', write: { hash: close.hash, kind: row.input.artifactKind, nonce: close.nonce,
      reason: `Commitment deadline reached. ${status} Number held for proof of non-execution. ${close.reason}.${blocks}` } };
  }
  const blocking = blockingSourceRows(sourceRows, artifactRows, { isNativeWalletLaneKey });
  if (blocking.length > 0) {
    const [, row] = blocking.find(([key]) => isNativeWalletLaneKey?.(key)) ?? blocking[0];
    const recovery = typeof row.hash === 'string' ? artifactRows.find(([key]) => key === recoveryKeyOf(row.hash))?.[1] : undefined;
    return {
      state: 'held',
      write: {
        hash: row.hash,
        kind: row.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind,
        nonce: row.nonce ?? row.signedTransaction?.content?.nonce,
        tries: row.storageWriteTries?.count,
        lastTryAt: row.storageWriteTries?.lastAt,
        reason: sourceReasonOf(row, recovery),
      },
    };
  }
  const walletEntry = artifactRows.find(([key, row]) => isBlockingWalletLaneRow(key, row));
  if (walletEntry !== undefined) {
    const [, walletRow] = walletEntry;
    const sourceRow = typeof walletRow.hash === 'string' ? sourceRows.find(([, row]) => row?.hash === walletRow.hash)?.[1] : undefined;
    const recovery = typeof walletRow.hash === 'string' ? artifactRows.find(([key]) => key === recoveryKeyOf(walletRow.hash))?.[1] : undefined;
    return {
      state: 'held',
      write: {
        hash: walletRow.hash,
        kind: walletRow.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind,
        nonce: walletRow.nonce ?? walletRow.signedTransaction?.content?.nonce,
        tries: sourceRow?.storageWriteTries?.count,
        lastTryAt: sourceRow?.storageWriteTries?.lastAt,
        reason: sourceRow ? (recovery?.reason ?? 'none') : 'stopped_before_send',
      },
    };
  }
  return { state: 'free' };
}
