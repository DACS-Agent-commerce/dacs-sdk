import { sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../../src/client-errors.mjs';
import { inTransaction } from './sqlite-engine-floor.mjs';
import { paymentFeeCeilingOs } from '../../src/public-admission.mjs';

export function buildReviewPrompt(operation, { step, network, revision, expiresAt, feeCapOs, maximumDebitOs, approvalBinding }) {
  const fields = step === 'Pay' ? approvalBinding(operation) : { operation: operation.id };
  const text = JSON.stringify([step, fields, network, expiresAt, feeCapOs, maximumDebitOs]);
  return { operationId: operation.id, jobId: operation.terms.protocol.jobId, step, network, revision, expiresAt, hash: sha256Hex(text),
    text, feeCapOs, maximumDebitOs, counterpartyRows: [{ text: 'Example listing' }] };
}

export function displaySnapshot(db, read) {
  try { db.exec('BEGIN DEFERRED'); } catch { return { format: 'unavailable' }; }
  try {
    const value = read();
    db.exec('COMMIT');
    return value;
  } finally { if (inTransaction(db)) db.exec('ROLLBACK'); }
}

export function projectPurchaseDisplay({ operation, config, ops, approvalBinding, feeCeilingOs }) {
  const { id, status, accountId, terms, state, expiresAt } = operation;
  const revision = ops.history(id).at(-1).seq;
  const step = status === 'awaiting_approval' ? 'Pay' : 'Start';
  const version = config.version;
  const eligible = ['awaiting_approval', 'agreement_pending'].includes(status)
    && (version === 'matched' || (step === 'Start' && version === 'expected'));
  const feeCapOs = eligible && step === 'Pay' ? paymentFeeCeilingOs(operation, feeCeilingOs) : null;
  const maximumDebitOs = feeCapOs && String(BigInt(feeCapOs) + BigInt(terms.price.amountOs));
  const network = 'testnet';
  const payment = { state: ['expired', 'cancelled'].includes(status) ? 'unpaid' : status === 'settled_verified' ? 'paid'
    : ['payment_handoff', 'payment_uncertain'].includes(status) ? 'possible' : 'not started', feeCapOs, maximumDebitOs };
  const prompt = eligible && buildReviewPrompt(operation, { step, network, revision, expiresAt, feeCapOs, maximumDebitOs, approvalBinding });
  return { format: 'purchase-display/v1', operationId: id, jobId: terms.protocol.jobId, account: accountId, versionMatch: { state: version },
    network, revision, payment, delivery: state.protocol.delivery?.verified ? 'verified' : null, payloadHash: state.protocol.delivery?.payloadHash,
    review: prompt ? { step, hash: prompt.hash, expiresAt } : null, actions: prompt ? ['review ' + step] : [] };
}

export function requireInclusionMargin(operation, config) {
  if (!config.measured) throw new OperationError('payment_margin_unmeasured', 'no measured margin');
}
