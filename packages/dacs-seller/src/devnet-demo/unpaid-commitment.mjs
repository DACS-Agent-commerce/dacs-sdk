// The seller's authenticated order and its completed wire answer name one commitment.
// Only admission cleanup consumes this decision. Wallet and approval holds are independent.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths, inspectWireOperation, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { addressForClaim, normalizeDemosAddress } from '../dacs/demos-claims.mjs';
import { agreementTerms } from '../dacs/purchase-protocol.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { closedCommitmentProof } from './never-signed-line.mjs';

const hashOf = value => sha256Hex(canonicalize(value));
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
const distance = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;

function complete(proof, scope) {
  const { closingBlock, head, first, last } = proof;
  return proof.scope === scope && hash(closingBlock?.hash) && count(closingBlock.number)
    && count(head) && head >= closingBlock.number + distance && count(first) && first > 0
    && count(last) && count(closingBlock.account) && last >= closingBlock.account && closingBlock.account >= first
    && proof.digest === hashOf({ scope, closingBlock, head, first, last });
}

export function watchUnpaidCommitments({ agent, admissionRecord, db, journal, seller, profile, now, held }) {
  const proven = new Map(), missing = new Set(), timedOut = new Set();
  const commands = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delegated_command_requests'").get();
  const paymentReported = job => db.prepare('SELECT 1 FROM kit_payment_transactions WHERE jobId = ?').get(job)
    || db.prepare('SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ?').get(job, paths.payments)
    || (commands() && db.prepare('SELECT 1 FROM delegated_command_requests WHERE jobId = ? AND route = ?').get(job, paths.payments));

  // The accounting claim locates an order. Only its completed, authenticated answer proves payment.
  function paymentFor({ hash: txHash, blockNumber }, buyer) {
    const claim = db.prepare('SELECT jobId, operationId FROM kit_payment_transactions WHERE tx = ?').get(txHash);
    if (!claim) return null;
    const { jobId } = claim, path = paths.payments, target = { jobId, seller, path };
    if (claim.operationId !== wireOperationId(target)) return null;
    const session = agent.durableSessionOf(jobId);
    if (session?.jobId !== jobId || session.settlementBound !== true || session.settlementCredit === 'indeterminate'
      || !agent.retainsPaymentClaim(jobId, { txHash, payerPayingKey: buyer })) return null;
    const terms = agreementTerms(session.agreement), work = session.nativeEvidenceWork ?? session.paymentWork;
    const answer = inspectWireOperation(journal, target);
    if (terms.seller !== seller || terms.buyer !== buyer || terms.jobId !== jobId || terms.price.currency !== 'DEM'
      || work?.intake?.settlementIdentity?.blockNumber !== blockNumber || contentHash(session.agreement) !== session.agreementHash
      || answer.binding !== wireOperationBinding({ profile, buyer, agreementHash: session.agreementHash })) return null;
    return { jobId, txHash: work.txHash, amountOs: terms.price.amountOs, answer,
      verify: () => agent.revalidateCompletedAnswer({ jobId, path, outcome: answer.outcome }) };
  }

  function order(jobId) {
    if (!held() || paymentReported(jobId)) return null;
    const admission = admissionRecord(jobId);
    if (admission?.state !== 'settled' || admission.contextOutcome !== 'success' || !count(admission.admittedAt)
      || admission.jobId !== jobId || admission.seller !== seller) return null;
    const session = agent.durableSessionOf(jobId);
    if (session?.stage !== 'committed' || session.jobId !== jobId || session.settlementBound !== false
      || agent.holdsRecordedPayment(jobId) || agent.retainsPaymentWork(jobId) || !session.commitment) return null;
    const { agreement, agreementHash, agreementAnchor, commitment } = session;
    const terms = agreementTerms(agreement), { buyer, deadline } = terms;
    const address = addressForClaim(buyer), payee = normalizeDemosAddress(terms.payee);
    // Both references name a storage CREATE by its native address and hash. The commitment's receipt also names its block.
    const ref = agreementAnchor?.txRef, written = commitment.anchorTxRef, receipt = commitment.anchorReceipt;
    const tx = { txHash: written?.writeTxHash, blockNumber: Number(receipt?.blockRef?.height) };
    if (buyer !== admission.buyer || buyer !== session.buyerBundle.presentedBy || terms.seller !== seller
      || payee !== addressForClaim(seller) || terms.jobId !== jobId || !count(deadline) || !count(now()) || now() < deadline
      || contentHash(agreement) !== agreementHash || commitment.agreementHash !== agreementHash
      || commitment.record.agreementHash !== agreementHash || commitment.record.jobId !== jobId
      || ref?.kind !== 'storage-program' || !hash(ref.writeTxHash) || !ref.address || ref.address !== agreementAnchor.nativeAddress
      || written?.kind !== 'storage-program' || !hash(tx.txHash) || tx.txHash !== receipt.transactionRef?.value
      || !written.address || written.address !== receipt.nativeAddress
      || !count(tx.blockNumber) || String(tx.blockNumber) !== receipt.blockRef.height || !count(commitment.committedAt)) return null;
    const inspect = path => inspectWireOperation(journal, { jobId, seller, path });
    const answer = inspect(paths.commitments);
    if (answer.state !== 'completed' || answer.binding !== wireOperationBinding({ profile, buyer, agreementHash })
      || answer.outcome.status !== 200 || inspect(paths.payments).state !== 'none'
      || !['none', 'completed'].includes(inspect(paths.commitmentSignature).state)) return null;
    const body = JSON.parse(answer.outcome.text);
    if (body.status !== 'committed' || body.address !== commitment.logicalAddress) return null;
    const scope = hashOf({ jobId, seller, buyer, agreementHash, agreementAnchor, commitment, deadline, admittedAt: admission.admittedAt });
    return { scope, address, payee, deadline, ref, tx, commitment, jobId, amountOs: terms.price.amountOs,
      paymentFor: used => paymentFor(used, buyer) };
  }

  async function check({ key, row, artifacts, chain, pins }, turn) {
    const { jobId } = row.input.artifact;
    if (db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1').get(jobId)) {
      missing.delete(jobId);
      timedOut.delete(jobId);
      return;
    }
    const current = order(jobId);
    if (!current) { missing.delete(jobId); timedOut.delete(jobId); return; }
    const { scope, commitment, tx } = current;
    const signed = row.signedProjection;
    if (row.stage !== 'verified' || row.commitmentClose?.proven || row.expiredCommitment
      || row.input.writer !== seller || row.inputHash !== hashOf(row.input) || key !== commitmentKey(signed.content)
      || row.input.logicalAddress !== commitment.logicalAddress || !isDeepStrictEqual(row.input.artifact, commitment.record)
      || row.hash !== tx.txHash || signed.hash !== row.hash || signed.content.from !== addressForClaim(seller)
      || signed.content.chainIdentity !== pins.chainIdentity || signed.content.network !== pins.network
      || signed.content.data[1].metadata.artifactBinding.writer !== seller
      || (row.signedTransaction && !isDeepStrictEqual(row.signedTransaction, signed))
      || !isDeepStrictEqual(signed.content.data[1], row.transaction.content.data[1])
      || !isDeepStrictEqual(signed.content.data[1].data, commitment.record)
      || row.receipt.writer !== seller || row.receipt.contentHash !== contentHash(commitment.record)
      || row.receipt.logicalAddress !== commitment.logicalAddress || row.receipt.nativeAddress !== commitment.anchorReceipt.nativeAddress
      || row.receipt.transactionRef.value !== row.hash || row.receipt.blockRef.height !== String(tx.blockNumber)
      || !isDeepStrictEqual(row.receipt.blockRef, commitment.anchorReceipt.blockRef)
      || commitment.anchorReceipt.transactionRef.value !== row.hash) return;
    if (!isDeepStrictEqual(row, await artifacts.get(key))) return;
    const save = async change => {
      turn.check();
      return artifacts.withWalletLock(key, async () => {
        if (!isDeepStrictEqual(row, await artifacts.get(key)) || order(jobId)?.scope !== scope) throw new Error('order changed');
        turn.check();
        row = { ...row, unpaidClose: { scope, ...change } };
        await artifacts.put(key, row);
        if (!isDeepStrictEqual(row, await artifacts.get(key))) throw new Error('closing record changed');
        turn.progress();
      });
    };
    const saved = row.unpaidClose;
    if (saved !== undefined && (saved?.scope !== scope || !count(saved.closingBlock?.time) || saved.closingBlock.time < current.deadline
      || !count(saved.closingBlock.number) || saved.closingBlock.number < tx.blockNumber || !hash(saved.closingBlock.hash)
      || !count(saved.closingBlock.account) || typeof saved.closingBlock.build !== 'string')) return;
    if (!saved?.digest) {
      const { network, chainIdentity } = pins;
      const bind = (closingBlock, { first, through, block, below, agreementBlock }) => hashOf({ scope, closingBlock, network, chainIdentity, first, through, block, below, agreementBlock });
      // A checkpoint that doesn't name the Agreement's block and whether the lower numbers were read starts again.
      const kept = saved?.progress, progress = count(kept?.agreementBlock) && typeof kept.below === 'boolean' ? kept : undefined;
      if (progress !== undefined && (!hash(progress?.digest) || progress.digest !== bind(saved.closingBlock, progress))) return;
      const record = (closingBlock, checked) => {
        if (!checked) return save({ closingBlock });
        if (hash(checked.block.hash)) return save({ closingBlock, progress: { ...checked, digest: bind(closingBlock, checked) } });
      };
      const result = await turn.read(() => closedCommitmentProof({ chain, pins, address: current.address, tx: signed,
        closingBlock: saved?.closingBlock, save: record, unpaid: { ...current, progress, remaining: turn.check } }, turn.signal),
      () => timedOut.add(jobId));
      turn.check();
      if (result.timedOut) timedOut.add(jobId);
      else timedOut.delete(jobId);
      if (result.historyMissing) missing.add(jobId);
      if (result.historyMissing === false) missing.delete(jobId);
      if (!result.proven) return;
      const { head, first, last } = result, { closingBlock } = row.unpaidClose;
      await save({ closingBlock, head, first, last, digest: hashOf({ scope, closingBlock, head, first, last }) });
    }
    turn.check();
    if (complete(row.unpaidClose, scope) && order(jobId)?.scope === scope) {
      missing.delete(jobId);
      timedOut.delete(jobId);
      proven.set(jobId, scope);
    }
  }

  let reported = 0, reportedTimeouts = 0;
  return {
    begin() { proven.clear(); },
    check,
    ended: jobId => proven.has(jobId) && order(jobId)?.scope === proven.get(jobId),
    report() {
      if (reported !== missing.size) {
        reported = missing.size;
        process.stderr.write(`Seller places held because the node no longer shows the buyer's wallet transactions: ${reported}\n`);
      }
      if (reportedTimeouts !== timedOut.size) {
        reportedTimeouts = timedOut.size;
        process.stderr.write(`Seller places held because the unpaid proof timed out: ${reportedTimeouts}\n`);
      }
    },
  };
}
