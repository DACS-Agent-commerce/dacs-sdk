// A verified seller CREATE keeps its original signed bytes and one observed record on the same pass.
// The wallet reads both when it checks an operation, a number or the whole lane.
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize, compositeVerificationAddress, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { receiptBlockNumber } from './artifact-projection-check.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { signedContent } from './signed-judge.mjs';

const VET = 'CompositeVerificationRecord', COMMITMENT = 'FinalityCommitmentRecord';
const height = n => Number.isSafeInteger(n) && n >= 0;

// Match the signed operation to both inclusion records. A replacement has its own operation and history.
function observedWrite(key, row, { jobId, seller, owner, network, chainIdentity, lane, transfers, entries }) {
  const { input, signedProjection: tx, hash, receipt } = row;
  const { logicalAddress, artifactKind, artifact } = input;
  const { content } = tx, { nonce, reference_block: referenceBlock } = content;
  const create = content.data[1], { metadata } = create, binding = metadata.artifactBinding;
  const latest = transfers.get(lane);
  const transfer = transfers.get('devnet/native-transfer/' + hash), blockNumber = receiptBlockNumber(receipt);
  if (row.stage !== 'verified' || row.supersedes || row.expiredCommitment || row.commitmentClose?.proven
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

  const first = entries.find(([name, value]) => name.startsWith('eb/') && value.operationId === key)?.[1];
  if (first?.state !== 'signed' || !same(signedContent(first, entries), content)) return null;
  return { key, tx: transfer.signedTransaction, blockNumber };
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
      const context = { jobId, seller, owner, network, chainIdentity, lane, transfers: new Map(transportRows), entries: [...transportRows, ...artifactRows] };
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
