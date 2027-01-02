import {
  canonicalize, contentHash, finalityCommitmentAddress,
  isChainTxRef, isReadableAnchorReceipt, isReadableFinalityCommitmentRecord,
} from '@kynesyslabs/dacs';
import { agreementTerms } from '../purchase-protocol.mjs';
import { isHex64 } from '../seller-saved-request.mjs';

const OS_RE = /^(0|[1-9][0-9]*)$/;
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const same = (left, right) => canonicalize(left) === canonicalize(right);
const refuse = (code, extra) => ({ ok: false, code, ...(extra ?? {}) });
const success = value => ({ ok: true, value });

const parseOs = value => (typeof value === 'string' && OS_RE.test(value) ? BigInt(value) : null);

/**
 * Compute the RFQ seller receipt: binds agreementHash and sets reservedMaximumOs
 * to the agreed principal plus payFeeCeilingOs. Omits anchorFeeCeilingOs completely.
 */
export function rfqSellerReceiptOf(agreement, ceilings) {
  if (!agreement || typeof agreement !== 'object') return refuse('agreement');
  const payCeiling = parseOs(ceilings?.payFeeCeilingOs);
  if (payCeiling === null) return refuse('budget');
  let terms;
  let agreementHash;
  try {
    terms = agreementTerms(agreement);
    agreementHash = contentHash(agreement);
  } catch {
    return refuse('agreement');
  }
  const principal = parseOs(terms.price?.amountOs);
  if (principal === null || principal <= 0n || !isHex64(agreementHash)) return refuse('agreement');
  return success({
    agreementHash,
    reservedMaximumOs: (principal + payCeiling).toString(10),
  });
}

/**
 * Build the exact signed response payload for an RFQ commitment:
 * only commitment, receipt and sellerReceipt. Never carries anchorFeeCeilingOs or extra fields.
 */
export function buildRfqCommitmentResponse({ commitment, receipt, sellerReceipt }) {
  if (!commitment || typeof commitment !== 'object' || !receipt || typeof receipt !== 'object'
      || !sellerReceipt || typeof sellerReceipt !== 'object' || !isHex64(sellerReceipt.agreementHash)
      || parseOs(sellerReceipt.reservedMaximumOs) === null) {
    return refuse('commitment');
  }
  return success({
    commitment: structuredClone(commitment),
    receipt: structuredClone(receipt),
    sellerReceipt: {
      agreementHash: sellerReceipt.agreementHash,
      reservedMaximumOs: sellerReceipt.reservedMaximumOs,
    },
  });
}

/**
 * Check seller clock against Agreement generatedAt, deadline and optional maxCreateAt
 * before creating a new commitment intent. Before generatedAt, keeps the command pending
 * with no intent saved. Once reached, fixes createdAt once.
 */
export function checkCommitmentClock({ nowMs, generatedAt, deadline, savedCreatedAt, maxCreateAt }) {
  if (!validTime(nowMs) || !validTime(generatedAt) || !validTime(deadline)) return refuse('runtime');
  if (nowMs >= deadline) return refuse('agreement_deadline_passed');
  if (savedCreatedAt !== undefined) {
    if (!validTime(savedCreatedAt) || savedCreatedAt < generatedAt) return refuse('commitment');
    return success({ action: 'reuse', createdAt: savedCreatedAt });
  }
  if (nowMs < generatedAt) return refuse('commitment_not_ready', { pending: true });
  if (maxCreateAt !== undefined && (!validTime(maxCreateAt) || nowMs >= maxCreateAt)) return refuse('late');
  return success({ action: 'create', createdAt: nowMs });
}

function matchesAnchoredRecord(anchored, expected) {
  const record = anchored?.record;
  const receipt = anchored?.anchorReceipt;
  if (!expected || !isReadableFinalityCommitmentRecord(record) || !isReadableAnchorReceipt(receipt)
      || !isChainTxRef(anchored?.anchorTxRef) || typeof anchored?.nativeAddress !== 'string'
      || anchored.nativeAddress.length === 0) return false;
  if (record.pattern !== 'rfq') return false;
  if (record.jobId !== expected.jobId || record.agreementHash !== expected.agreementHash) return false;
  if (!expected.seller || record.signature.signer !== expected.seller) return false;
  if (!same(record.listingRef, expected.listingPin)) return false;
  if (!Array.isArray(record.parties) || !Array.isArray(expected.parties)
      || record.parties.length !== 2 || expected.parties.length !== 2
      || !same(record.parties, expected.parties)) return false;
  if (receipt.state !== 'finalized' || receipt.observationDisposition !== 'established') return false;
  if (receipt.logicalAddress !== expected.logicalAddress) return false;
  if (receipt.nativeAddress !== anchored.nativeAddress) return false;
  if (receipt.contentHash !== contentHash(record)) return false;
  return validTime(receipt.blockRef?.timestamp);
}

/**
 * Classify a finalityCommitmentAddress lookup together with the seller journal.
 * A bare Demos lookup miss is indeterminate. First create requires complete absence
 * (every candidate read, no owned record) and a clear journal. Resume requires exact
 * intent match and proof signing never began and publish was never asked.
 */
export function classifyCommitmentLookup({ read, journal, savedIntent, expected }) {
  if (!expected || !isHex64(expected.agreementHash)
      || expected.logicalAddress !== finalityCommitmentAddress(expected.jobId)) {
    return { action: 'hold', code: 'commitment' };
  }
  if (read?.disposition === 'present') {
    if (read.receiptValid !== true || !matchesAnchoredRecord(read.anchored, expected)) {
      return { action: 'hold', code: 'commitment' };
    }
    if (savedIntent?.finalized) {
      const prior = savedIntent.finalized;
      let matches;
      try {
        matches = Boolean(prior.record && contentHash(prior.record) === contentHash(read.anchored.record))
          && same(prior.anchorTxRef, read.anchored.anchorTxRef)
          && same(prior.anchorReceipt, read.anchored.anchorReceipt);
      } catch {
        matches = false;
      }
      if (!matches
          || prior.logicalAddress !== expected.logicalAddress
          || prior.nativeAddress !== read.anchored.nativeAddress
          || prior.agreementHash !== expected.agreementHash
          || prior.recordKind !== 'finality'
          || prior.committedAt !== read.anchored.anchorReceipt.blockRef.timestamp) {
        return { action: 'hold', code: 'commitment' };
      }
    }
    return { action: 'reuse', anchored: read.anchored };
  }
  if (read?.disposition !== 'absent' || read.missOnly === true
      || read.complete !== true || read.unreadCandidates !== 0 || read.ownedRecord !== false) {
    return { action: 'hold', code: 'commitment' };
  }
  if (savedIntent === undefined || savedIntent === null) {
    if (journal?.clear !== true || journal.priorIntent !== false
        || journal.priorSignature !== false || journal.priorIssue !== false) {
      return { action: 'hold', code: 'commitment' };
    }
    return { action: 'create' };
  }
  if (savedIntent.jobId !== expected.jobId || savedIntent.logicalAddress !== expected.logicalAddress
      || savedIntent.agreementHash !== expected.agreementHash || !validTime(savedIntent.createdAt)
      || journal?.signingNeverBegan !== true
      || journal.priorSignature !== false || journal.priorIssue !== false) {
    return { action: 'hold', code: 'commitment' };
  }
  return { action: 'resume', intent: savedIntent };
}

/**
 * Enforce fee, gas, balance and spending gates before submitting an RFQ commitment CREATE.
 * Holds any unknown, missing or out-of-range amount. When expected is given, requires exact
 * principalOs and reservedMaximumOs agreement with the Agreement and sellerReceipt.
 */
export function checkCommitmentPublishGates(gates, expected) {
  if (!gates || typeof gates !== 'object') return refuse('commitment');
  const writeFee = parseOs(gates.writeFeeOs);
  const writeGas = parseOs(gates.writeGasOs ?? '0');
  const maxWrite = parseOs(gates.maxWriteTotalOs);
  const balance = parseOs(gates.balanceOs);
  const principal = parseOs(gates.principalOs);
  const livePayFee = parseOs(gates.livePayFeeOs);
  const reserved = parseOs(gates.reservedMaximumOs);
  const buyerPayCeiling = parseOs(gates.buyerPayFeeCeilingOs);
  if (writeFee === null || writeGas === null || maxWrite === null || balance === null
      || principal === null || livePayFee === null || reserved === null || buyerPayCeiling === null) {
    return refuse('commitment');
  }
  if (expected !== undefined) {
    const expPrincipal = parseOs(expected?.principalOs);
    const expReserved = parseOs(expected?.reservedMaximumOs);
    if (expPrincipal === null || expReserved === null
        || principal !== expPrincipal || reserved !== expReserved) {
      return refuse('commitment');
    }
  }
  const totalWrite = writeFee + writeGas;
  if (totalWrite > maxWrite) return refuse('budget');
  if (balance < totalWrite) return refuse('budget');
  if (gates.dailyCapOs !== undefined || gates.dailyUsedOs !== undefined) {
    const dailyCap = parseOs(gates.dailyCapOs);
    const dailyUsed = parseOs(gates.dailyUsedOs);
    if (dailyCap === null || dailyUsed === null || dailyUsed + totalWrite > dailyCap) return refuse('budget');
  }
  if (principal + livePayFee > reserved || reserved > principal + buyerPayCeiling) return refuse('budget');
  return success(true);
}

/**
 * Build the negotiate-rfq phase entry: records agreementHash and turnCount,
 * omits agreementRef, and uses agreementProposal.arrivedAt at or before session.lastUpdatedAt.
 */
export function buildRfqNegotiatePhase({ agreementHash, turnCount, arrivedAt, lastUpdatedAt, pipelineStep }) {
  if (!isHex64(agreementHash) || !Number.isSafeInteger(turnCount) || turnCount <= 0
      || !validTime(arrivedAt) || !pipelineStep || pipelineStep.kind !== 'negotiate-rfq') {
    return refuse('invalid');
  }
  if (lastUpdatedAt !== undefined && (!validTime(lastUpdatedAt) || arrivedAt > lastUpdatedAt)) {
    return refuse('changed');
  }
  const contextDelta = { 'negotiate-rfq': { agreementHash, turnCount } };
  return success({
    index: 0,
    step: structuredClone(pipelineStep),
    invokedAt: arrivedAt,
    result: { ok: true, contextDelta },
    contextDelta,
  });
}

/**
 * Build the commit-payee-bound-agreement phase entry from a finalized commitment.
 */
export function buildRfqCommitmentPhase({ finalized, seller, pipelineStep }) {
  if (!finalized || typeof finalized !== 'object' || typeof seller !== 'string' || !seller
      || !validTime(finalized.committedAt) || !pipelineStep || pipelineStep.kind !== 'commit-payee-bound-agreement') {
    return refuse('commitment');
  }
  const contextDelta = {
    'commit-payee-bound-agreement': {
      agreementHash: finalized.agreementHash,
      anchorTxRef: structuredClone(finalized.anchorTxRef),
      anchorReceipt: structuredClone(finalized.anchorReceipt),
      committedAt: finalized.committedAt,
    },
  };
  return success({
    index: 1,
    step: structuredClone(pipelineStep),
    invokedAt: finalized.committedAt,
    result: {
      ok: true,
      txRefs: [structuredClone(finalized.anchorTxRef)],
      attestationRef: {
        anchor: { kind: 'storage-program', locator: finalized.logicalAddress },
        contentHash: contentHash(finalized.record),
        signer: seller,
      },
      anchorReceipt: structuredClone(finalized.anchorReceipt),
      contextDelta,
    },
    contextDelta,
  });
}

/**
 * Build the finalized seller session copy on commitment finalization.
 * Sets session.agreement only here, together with commitment and both phases.
 * Omits agreementRef when not supplied.
 */
export function buildFinalizedSession({ session, agreement, agreementRef, finalized, rfqSession, arrivedAt, listing }) {
  if (!session || !agreement || !finalized || !rfqSession || !Array.isArray(listing?.pipeline)) {
    return refuse('missing');
  }
  const agreementHash = contentHash(agreement);
  if (session.agreementHash !== agreementHash || finalized.agreementHash !== agreementHash) {
    return refuse('changed');
  }
  const negPhase = buildRfqNegotiatePhase({
    agreementHash,
    turnCount: rfqSession.turnCount,
    arrivedAt,
    lastUpdatedAt: session.lastUpdatedAt,
    pipelineStep: listing.pipeline[0],
  });
  if (!negPhase.ok) return negPhase;
  const comPhase = buildRfqCommitmentPhase({
    finalized,
    seller: finalized.record?.signature?.signer,
    pipelineStep: listing.pipeline[1],
  });
  if (!comPhase.ok) return comPhase;
  const adopted = structuredClone(session);
  adopted.phaseResults = Array.isArray(adopted.phaseResults) ? adopted.phaseResults : [];
  for (const entry of [negPhase.value, comPhase.value]) {
    const existing = adopted.phaseResults[entry.index];
    if (existing) {
      if (!same(existing, entry)) return refuse('changed');
    } else if (adopted.phaseResults.length !== entry.index) {
      return refuse('changed');
    } else {
      adopted.phaseResults.push(entry);
    }
  }
  adopted.startedAt ??= negPhase.value.invokedAt;
  adopted.lastUpdatedAt = Math.max(adopted.lastUpdatedAt ?? adopted.startedAt, negPhase.value.invokedAt, comPhase.value.invokedAt);
  adopted.agreement = structuredClone(agreement);
  if (agreementRef !== undefined) adopted.agreementRef = structuredClone(agreementRef);
  adopted.commitment = structuredClone(finalized);
  if (adopted.stage === 'proposed') adopted.stage = 'committed';
  return success(adopted);
}
