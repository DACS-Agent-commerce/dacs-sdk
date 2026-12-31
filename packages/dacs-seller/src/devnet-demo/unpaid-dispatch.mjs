// A verified seller CREATE keeps its original signed bytes and one observed record on the same pass.
// The wallet reads both when it checks an operation, a number or the whole lane.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, compositeVerificationAddress, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { receiptBlockNumber } from './artifact-projection-check.mjs';
import { restampedOnly } from './artifact-publication-input.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { fullWindowEnd, historyFor } from './journal-filing.mjs';
import { MAX_LISTING_CREATES, recoveryKeyOf, replacementIdOf } from './retained-create-recovery.mjs';
import { signedContent, signedHistoryReader } from './signed-judge.mjs';

const VET = 'CompositeVerificationRecord', COMMITMENT = 'FinalityCommitmentRecord';
const height = n => Number.isSafeInteger(n) && n >= 0;

// Recovery intents are stored in the artifact journal. The transport journal
// contributes dispatch passes, never an intent for the same key.
function recoveryRows(artifactRows, transfers) {
  const recoveries = new Map(artifactRows.filter(([key]) => key.startsWith('demo/recovery/')));
  return key => {
    if (transfers.has(key)) throw new Error('conflicting recovery journals');
    return recoveries.get(key);
  };
}

// Walk the signed operations in order. Each earlier CREATE keeps all its passes,
// including any later confirmation that extends the window its proof must cover.
function replacementOperation(key, { input, supersedes: prior, hash }, { transfers, entries, recoveryRow, owner, network, chainIdentity }) {
  if (!Array.isArray(prior?.earlier) || prior.approvalHash !== undefined || prior.earlier.length + 2 > MAX_LISTING_CREATES) return null;
  const seen = new Set([hash]), readSigned = signedHistoryReader(entries);
  const history = id => entries.filter(([name, value]) => name.startsWith('eb/') && value.operationId === id)
    .map(([key, facts]) => ({ key, facts }));
  let operation = key;
  for (const id of [...prior.earlier, prior.hash]) {
    const saved = transfers.get('devnet/native-transfer/' + id);
    if (seen.has(id) || !saved || saved.hash !== id) return null;
    seen.add(id);
    const { signedTransaction: tx, networkBinding: pins } = saved, { content } = tx;
    const create = content.data[1], { metadata } = create;
    if (content.from !== owner || content.network !== network || content.chainIdentity !== chainIdentity
      || pins.network !== network || pins.chainIdentity !== chainIdentity || commitmentKey(content) !== key
      || metadata.artifactKind !== input.artifactKind || metadata.artifactBinding.jobId !== input.artifact.jobId
      || (!same(create.data, input.artifact) && !restampedOnly({ ...input, artifact: create.data }, input))
      || (id === prior.hash && (content.nonce !== prior.transaction.content.nonce || !same(content.data, prior.transaction.content.data)))) return null;
    let reference = historyFor(history(operation), readSigned, tx, operation, pins);
    const recovery = recoveryKeyOf(id), retries = history(recovery), issued = recoveryRow(recovery);
    if (retries.length || issued) {
      if (!['issued', 'intent'].includes(issued?.stage) || issued.projectionHash !== sha256Hex(canonicalize(tx))) return null;
      if (retries.length) reference = Math.max(reference, historyFor(retries, readSigned, tx, recovery, pins));
    }
    if (!fullWindowEnd(saved, reference)) return null;
    operation = replacementIdOf(id);
  }
  return operation;
}

// Match the signed operation to both inclusion records. A replacement has its own operation and history.
function observedWrite(key, row, context) {
  const { jobId, seller, owner, network, chainIdentity, lane, transfers, entries } = context;
  const { input, signedProjection: tx, hash, receipt } = row;
  const { logicalAddress, artifactKind, artifact } = input;
  const { content } = tx, { nonce, reference_block: referenceBlock } = content;
  const create = content.data[1], { metadata } = create, binding = metadata.artifactBinding;
  const latest = transfers.get(lane);
  const transfer = transfers.get('devnet/native-transfer/' + hash), blockNumber = receiptBlockNumber(receipt);
  if (row.stage !== 'verified' || row.expiredCommitment || row.commitmentClose?.proven
    || input.writer !== seller || artifact.jobId !== jobId || row.inputHash !== sha256Hex(canonicalize(input))
    || content.type !== 'storageProgram' || content.network !== network || content.chainIdentity !== chainIdentity || content.from !== owner
    || !height(nonce) || nonce === 0 || !height(referenceBlock) || commitmentKey(content) !== key || hash !== tx.hash
    || !same(create, row.transaction.content.data[1]) || !same(create.data, artifact) || (row.signedTransaction && !same(row.signedTransaction, tx))
    || metadata.logicalAddress !== logicalAddress || metadata.artifactKind !== artifactKind || binding.logicalAddress !== logicalAddress
    || binding.artifactKind !== artifactKind || binding.jobId !== jobId || binding.writer !== seller
    || receipt.writer !== seller || receipt.logicalAddress !== logicalAddress || receipt.transactionRef.value !== hash
    || receipt.nativeAddress !== content.to || receipt.contentHash !== contentHash(artifact) || !height(blockNumber)
    || !latest || (latest.hash === hash && (latest.stage !== 'observed' || !same(latest.signedTransaction, tx)))
    || transfer?.failure || transfer?.stage !== 'observed' || transfer.hash !== hash || transfer.nonce !== nonce || !same(transfer.signedTransaction, tx)
    || transfer.receipt?.hash !== hash || transfer.receipt.nonce !== nonce || transfer.receipt.blockNumber !== blockNumber
    || transfer.receipt.payer !== owner || transfer.receipt.payee !== content.to
    || transfer.receipt.network !== network || transfer.receipt.chainIdentity !== chainIdentity) return null;

  const operationId = row.supersedes === undefined ? key : replacementOperation(key, row, context);
  if (!operationId) return null;
  const first = entries.find(([name, value]) => name.startsWith('eb/') && value.operationId === operationId)?.[1];
  if (first?.state !== 'signed' || !same(signedContent(first, entries), content)) return null;
  return { key, operationId, tx: transfer.signedTransaction, blockNumber };
}

export function unpaidDispatchObserved(transport, row, owner) {
  const lane = nativeWalletLaneKey(transport.pins, owner), source = transport.journal;
  // A prior transaction already saved this outcome. This lookup can only skip work.
  const history = 'eb/' + encodeURIComponent(lane) + '/' + sha256Hex(JSON.stringify(row.signedProjection));
  return source.get(history + '/p1/observed');
}

export async function compactUnpaidDispatch({ transport, artifacts, key, row, seller, buyer, owner, current }) {
  const { network, chainIdentity } = transport.pins, source = transport.journal;
  const lane = nativeWalletLaneKey(transport.pins, owner), { jobId } = row.input.artifact;
  if (await unpaidDispatchObserved(transport, row, owner)) return true;
  // Leave the full history for a later sweep while another write holds the lane.
  if (source.inspectLocks().some(lock => lock.key === lane && lock.holder !== 'exited')) return false;
  const addresses = new Set([buyer, seller].map(party => compositeVerificationAddress(jobId, party)));
  const { saveObservedHistory } = await import('./unpaid-dispatch-store.mjs');
  return transport.withWalletNonceLock({ owner, network, chainIdentity }, () => artifacts.withWalletLock(key, () =>
    saveObservedHistory({ source, lane, artifacts, key, current }, (transportRows, artifactRows) => {
      const writes = artifactRows.filter(([name, value]) => name.startsWith('demo/artifact/') && value.input?.artifact?.jobId === jobId);
      if (writes.length !== 3 || !writes.some(([name, value]) => name === key && same(value, row))) return [];
      const transfers = new Map(transportRows);
      const context = { jobId, seller, owner, network, chainIdentity, lane, transfers,
        recoveryRow: recoveryRows(artifactRows, transfers), entries: [...transportRows, ...artifactRows] };
      const changes = [];
      for (const [name, value] of writes) {
        const { artifactKind, logicalAddress } = value.input;
        if (name === key ? artifactKind !== COMMITMENT : artifactKind !== VET || !addresses.delete(logicalAddress)) return [];
        const change = observedWrite(name, value, context);
        if (!change) return [];
        changes.push(change);
      }
      return changes;
    })));
}
