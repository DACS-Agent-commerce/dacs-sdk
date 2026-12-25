import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';

/**
 * Reads the challenge and signed node artifacts independently. Throws for incomplete or duplicate effects.
 * `declinedApprovals` is how many approval challenges the buyer declined before the one it signed.
 */
export function observeCompletedPurchase({ seller, node, jobId }, { declinedApprovals = 0 } = {}) {
  const { events } = seller;
  const steps = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept',
    'agreementContextAccept', 'agreementPlan', 'agreementSubmit', ...Array(declinedApprovals + 1).fill('issueApprovalChallenge'), 'approve', 'nativePaymentLane', 'reportWalletResult'];
  assert.deepEqual(events.calls.filter(name => steps.includes(name)), steps);
  assert.equal(events.signatures.length, 5);
  const transactions = [...node.applied.values()];
  for (const tx of transactions) assert.equal(sha256Hex(JSON.stringify(tx.content)), tx.hash);
  const one = matches => {
    assert.equal(matches.length, 1);
    return matches[0];
  };
  const writes = kind => transactions.filter(tx => tx.content.data[1]?.metadata?.artifactKind === kind);
  const agreement = one(writes('Agreement'));
  const payment = one(transactions.filter(tx => tx.content.type === 'native'));
  const report = one(writes('Deliverable')).content.data[1].data;
  const commitment = one(writes('FinalityCommitmentRecord'));
  assert.equal(commitment.content.data[1].data.jobId, jobId);
  assert.equal(report.jobId, jobId);
  assert.equal(writes('SettlementEvidence').length, 2);
  assert.equal(events.signed, events.broadcast);
  assert.ok(node.applied.has(events.broadcast));
  const vet = role => {
    const { primaryClaim: claim } = one(agreement.content.data[1].data.parties.filter(p => p.role === role));
    const tx = one(writes('CompositeVerificationRecord').filter(tx => tx.content.data[1].data.evaluatedParty === claim));
    const { data: record, metadata } = tx.content.data[1];
    assert.equal(record.jobId, jobId);
    assert.equal(tx.content.from, commitment.content.from);
    return { anchor: { kind: 'storage-program', locator: metadata.logicalAddress }, contentHash: contentHash(record), signer: record.signature.signer };
  };
  const challenge = events.challenge;
  return Object.freeze({ challenge, buyerVetRef: vet('buyer'), sellerVetRef: vet('seller'), agreementCreateTxHash: agreement.hash,
    paymentTxHash: payment.hash, deliverable: { payloadHash: sha256Hex(canonicalize(report)), status: 'delivered' }, jobId });
}
