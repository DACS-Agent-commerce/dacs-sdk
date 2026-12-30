import { canonicalSellerSettlementId } from '@kynesyslabs/dacs';

const HEX64 = /^[0-9a-f]{64}$/;
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Validated unapproved confirmed payment kept in operations.state.alternatePayment.
// An older stored purchase without this field simply reads as null.
export function alternatePaymentOf(operation) {
  const entry = operation?.state?.alternatePayment;
  if (!plain(entry) || typeof entry.txHash !== 'string' || !HEX64.test(entry.txHash)) return null;
  if (!Number.isSafeInteger(entry.blockNumber) || entry.blockNumber < 0) return null;
  if (typeof entry.signerDiffers !== 'boolean') return null;
  return {
    txHash: entry.txHash,
    blockNumber: entry.blockNumber,
    signerDiffers: entry.signerDiffers,
    ...(typeof entry.observedAt === 'string' ? { observedAt: entry.observedAt } : {}),
    ...(entry.eligible === true ? { eligible: true } : {}),
    ...(plain(entry.delivery) && entry.delivery.status === 'delivered' ? { delivery: entry.delivery } : {}),
  };
}

// Plain status/recheck text for an unapproved confirmed payment.
// "signed by another key" appears only when the transaction signer was read and differed.
export function alternatePaymentMessage(operation, settledTxHash = null) {
  const entry = alternatePaymentOf(operation);
  if (!entry) return null;
  const signerNote = entry.signerDiffers ? ', signed by another key,' : '';
  const approvedHash = typeof settledTxHash === 'string' && HEX64.test(settledTxHash)
    ? settledTxHash
    : (typeof operation?.state?.protocol?.transfer?.txHash === 'string' && HEX64.test(operation.state.protocol.transfer.txHash)
      ? operation.state.protocol.transfer.txHash
      : null);
  if (operation?.status === 'settled_verified' && approvedHash && approvedHash !== entry.txHash) {
    return `Both payments landed: the approved payment ${approvedHash} and transaction ${entry.txHash}${signerNote} which was not the payment approved here. Nothing is hidden as settled once; check your wallet history and do not pay again.`;
  }
  if (entry.delivery?.status === 'delivered') {
    const keySentence = entry.signerDiffers ? ' It was signed by another key.' : '';
    return `delivered, paid by transaction ${entry.txHash}, which was not the payment approved here.${keySentence} This purchase stays open and the wallet stays held: nothing new is paid or signed, do not pay again.`;
  }
  const reason = entry.signerDiffers
    ? 'was signed by another key and was not the payment approved here'
    : 'was not the payment approved here';
  return `Transaction ${entry.txHash} was confirmed on the network, ${reason}. This purchase stays open and the wallet stays held: nothing new is paid or signed, do not pay again.`;
}

// Returns a state patch preserving any previously saved delivery for the same hash
// (or keeping an already-delivered alternate record if a different hash arrives).
export function withAlternatePaymentState(current, { txHash, blockNumber, signerDiffers, observedAt, eligible = false }) {
  const prior = alternatePaymentOf(current);
  if (prior && prior.txHash !== txHash && prior.delivery) return null;
  const keepDelivery = prior && prior.txHash === txHash && prior.delivery ? { delivery: prior.delivery } : {};
  const keptEligible = prior && prior.txHash === txHash ? Boolean(prior.eligible && eligible) : Boolean(eligible);
  return {
    alternatePayment: {
      txHash,
      blockNumber,
      signerDiffers: Boolean(signerDiffers),
      observedAt,
      ...(keptEligible ? { eligible: true } : {}),
      ...keepDelivery,
    },
  };
}

export function alternatePaymentFields(operation, settledTxHash = null) {
  const entry = alternatePaymentOf(operation);
  if (!entry) return null;
  const approvedHash = typeof settledTxHash === 'string' && HEX64.test(settledTxHash)
    ? settledTxHash
    : (operation?.state?.protocol?.transfer?.txHash ?? null);
  const bothPaymentsLanded = Boolean(operation?.status === 'settled_verified' && approvedHash && approvedHash !== entry.txHash);
  return {
    alternatePayment: entry,
    ...(bothPaymentsLanded ? { bothPaymentsLanded: true, approvedTxHash: approvedHash } : {}),
    message: alternatePaymentMessage(operation, settledTxHash),
  };
}

// True if any other operation in this store references txHash in coordinates,
// wallet nonce consumptions, alternatePayment state, or events.
export function alternateHashUsedElsewhere({ db, operationId, txHash }) {
  if (!db || typeof operationId !== 'string' || typeof txHash !== 'string' || !HEX64.test(txHash)) return true;
  if (db.prepare('SELECT 1 FROM write_coordinates WHERE reported_tx_hash = ? AND operation_id != ? LIMIT 1').get(txHash, operationId)) return true;
  if (db.prepare('SELECT 1 FROM wallet_nonce_consumptions WHERE tx_hash = ? AND operation_id != ? LIMIT 1').get(txHash, operationId)) return true;
  if (db.prepare("SELECT 1 FROM operations WHERE json_extract(state, '$.alternatePayment.txHash') = ? AND id != ? LIMIT 1").get(txHash, operationId)) return true;
  if (db.prepare("SELECT 1 FROM operation_events WHERE json_extract(data, '$.txHash') = ? AND operation_id != ? LIMIT 1").get(txHash, operationId)) return true;
  return false;
}

// Strict check binding the seller's answer to this job, this evidence address,
// and the exact alternate transaction's canonical settlement id.
export function validateAlternateSellerAnswer({ answer, jobId, txHash, evidenceAddress }) {
  if (!plain(answer) || answer.status !== 'payment-evidenced') return false;
  if (typeof jobId !== 'string' || !jobId || (answer.jobId !== undefined && answer.jobId !== jobId)) return false;
  if (typeof txHash !== 'string' || !HEX64.test(txHash)) return false;
  if (answer.settlementId !== canonicalSellerSettlementId({ kind: 'demos', txHash })) return false;
  if (typeof evidenceAddress !== 'string' || answer.evidenceAddress !== evidenceAddress) return false;
  return answer.delivery?.status === 'delivery-ready' || answer.delivery?.status === 'delivered';
}

// Ask the seller for its signed payment and delivery records for an eligible
// alternate transfer, read both back from the network, and save delivery only
// when every check passes. Never changes operation status, pointer, or wallet hold.
export async function readAlternateDeliveryRecords({
  db, ops, transaction, operation, alternate, sourceCapability,
  nativeEvidence, nativeDemDelivery, chainReadback, anchors,
  sellerFor, buyerClaim, verifyAgreement, agreementTerms, paymentEvidenceAddress,
  nativeEvidenceSource, readDemDeliveryReady, signedCreateFor, plainJson,
}) {
  const entry = alternatePaymentOf({ state: { alternatePayment: alternate } });
  const p = operation?.state?.protocol;
  const agreement = p?.agreement?.artifact;
  const listing = p?.listing;
  if (!entry?.eligible || entry.delivery || !nativeEvidence || !nativeDemDelivery || !chainReadback || !sourceCapability) return operation;
  if (operation.terms?.network !== sourceCapability.pins?.network || operation.terms?.domain?.chainIdentity !== sourceCapability.pins?.chainIdentity) return operation;
  if (!agreement || !listing || p?.commitment?.committedAt === undefined) return operation;
  if (alternateHashUsedElsewhere({ db, operationId: operation.id, txHash: entry.txHash })) return operation;
  const jobId = operation.terms?.protocol?.jobId;
  let paymentTerms;
  try { paymentTerms = agreementTerms(agreement); } catch { return operation; }
  const evidenceAddress = paymentEvidenceAddress(jobId, paymentTerms.rail, paymentTerms.paymentPhaseIndex);
  let answer, read, delivered;
  try {
    await verifyAgreement(operation, { reuseVerified: true });
    const seller = sellerFor({ get: () => operation, set: (next) => { operation = next; } });
    answer = await seller.submitPayment({
      jobId,
      txHash: entry.txHash,
      payerPayingKey: buyerClaim(operation),
      nativePaymentEvidence: nativeEvidenceSource,
    });
    if (!validateAlternateSellerAnswer({ answer, jobId, txHash: entry.txHash, evidenceAddress })) return operation;
    const ownPayment = signedCreateFor(evidenceAddress, { retained: p.chainReadback });
    const signedProjection = ownPayment ?? answer.signedProjection;
    read = await nativeEvidence.readEvidence({
      agreement,
      writer: operation.terms.seller.claim,
      txHash: entry.txHash,
      blockNumber: entry.blockNumber,
      committedAt: p.commitment.committedAt,
      ...(signedProjection ? { signedProjection, projectionAttribution: ownPayment ? 'retained-payment-projection' : 'seller-answer' } : {}),
    });
    if (read?.disposition !== 'present' || read.ref?.anchor?.locator !== evidenceAddress || read.artifact?.jobId !== jobId) return operation;
    delivered = await readDemDeliveryReady({
      anchors,
      nativeDemDelivery,
      agreement,
      listing,
      seller: operation.terms.seller.claim,
      answer,
      chainReadback,
      retainedSignedCreates: p.chainReadback,
    });
  } catch {
    return operation;
  }
  if (delivered?.disposition !== 'present' || delivered.delivery?.status !== 'delivered'
    || delivered.delivery.evidenceHold || !delivered.delivery.evidenceRef) return operation;
  return transaction(db, () => {
    const current = ops.get(operation.accountId, operation.id);
    const saved = alternatePaymentOf(current);
    if (!current || !saved || saved.txHash !== entry.txHash || !saved.eligible || saved.delivery) return current ?? operation;
    if (alternateHashUsedElsewhere({ db, operationId: current.id, txHash: entry.txHash })) return current;
    const delivery = plainJson({
      ...delivered.delivery,
      paymentEvidence: { ref: read.ref, anchorReceipt: read.receipt, txHash: entry.txHash, blockNumber: entry.blockNumber },
    });
    return ops.transition(current.id, current.status, current.status, {
      state: { alternatePayment: { ...current.state.alternatePayment, delivery } },
      event: 'alternate_payment_delivered',
      data: { txHash: entry.txHash, blockNumber: entry.blockNumber, deliverableHash: delivery.payloadHash, evidenceHash: delivery.evidenceHash },
    });
  });
}
