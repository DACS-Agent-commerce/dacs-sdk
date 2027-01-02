import { contentHash, finalityCommitmentAddress, isReadableFinalityCommitmentRecord, validateRfqProposal } from '@kynesyslabs/dacs';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { agreementChallengeScope, exactKeys, same } from './agreement-context-consumer.mjs';
import { approvalDigest } from './rfq-approval.mjs';
import { os, requireThat } from './rfq-values.mjs';
import { isRange } from './rfq-window.mjs';

const substrate = 'source-pinned-native-rfq';

// A partial range binding must not fall through to the public Agreement path.
export const hasRfqPaymentTerms = row => Boolean(row && (isRange(row) || row.terms?.protocol?.substrate === substrate));

export function adoptedProjection(row) {
  const { terms, state: { protocol: p } } = row;
  const { agreementHash, price, deadline, ...original } = terms;
  const { buyer, termsHash, purchaseId } = p.sessionBegin.approvalSnapshot;
  const challenge = agreementChallengeScope({ operation: { terms: original }, buyer, listing: p.listing });
  const { jobId, seller, listingPin, payee, rail } = challenge;
  requireThat(row.kind === 'purchase' && purchaseId === row.id && original.buyer.accountId === row.accountId
    && contentHash(original) === termsHash && contentHash(terms) === row.termsHash
    && same(challenge, p.sessionBegin.challengeScope) && approvalDigest(challenge) === p.contextScopeHash
    && same(challenge, p.challengeScope) && p.listing.pricing.kind === 'negotiable'
    && terms.rail === rail.railId && terms.domain?.rail === terms.rail && terms.domain.network === terms.network
    && typeof terms.domain.chainIdentity === 'string' && terms.domain.chainIdentity.length > 0
    && !p.anchorWrite && !p.plan && !p.planned && /^[a-f0-9]{64}$/.test(agreementHash) && Number.isSafeInteger(deadline));
  const pair = { amount: price.amount, currency: 'DEM' };
  validateRfqProposal({ rfqProposalVersion: '1', price: pair }, p.listing.pricing);
  const expected = { jobId, buyer, seller, listing: listingPin, payee, rail: rail.railId, paymentPhaseIndex: 2, price, deadline };
  requireThat(same(price, { ...pair, amountOs: baseUnits(pair.amount, 9) })
    && same(p.agreement, { hash: agreementHash, terms: expected }));
  return { jobId, agreementHash, price: pair, payee, deadline };
}

// The receipt time comes from independent verification of the finalized block.
export function commitmentFields(row, answer, committedAt) {
  const { jobId, agreementHash, deadline } = adoptedProjection(row);
  const { buyer, seller, listing, price } = row.state.protocol.agreement.terms;
  const { validity, terms } = row.state.protocol.listing;
  const generatedAt = deadline - terms.deadlineSecAfterCommit * 1000;
  const { commitment, receipt, sellerReceipt } = answer;
  const { record, anchorReceipt, nativeAddress, anchorTxRef } = commitment;
  const address = finalityCommitmentAddress(jobId), hash = contentHash(record);
  requireThat(exactKeys(answer, ['commitment', 'receipt', 'sellerReceipt'])
    && exactKeys(sellerReceipt, ['agreementHash', 'reservedMaximumOs']) && sellerReceipt.agreementHash === agreementHash
    && os(sellerReceipt.reservedMaximumOs) >= os(price.amountOs)
    && isReadableFinalityCommitmentRecord(record) && record.signature.algorithm === 'ed25519'
    && record.pattern === 'rfq' && record.agreementHash === agreementHash && record.jobId === jobId
    && Number.isSafeInteger(generatedAt) && generatedAt >= validity.notBefore && record.createdAt >= generatedAt
    && same(record.listingRef, listing) && same(record.parties, [buyer, seller]) && record.signature.signer === seller
    && same(receipt, anchorReceipt) && receipt.logicalAddress === address && receipt.contentHash === hash
    && receipt.substrate === 'demos' && receipt.transactionRef.kind === 'demos-storage-program'
    && receipt.writer === seller && receipt.state === 'finalized' && receipt.observationDisposition === 'established'
    && receipt.nativeAddress === nativeAddress && same(anchorTxRef, { kind: 'storage-program', address: nativeAddress, writeTxHash: receipt.transactionRef.value })
    && Number.isSafeInteger(committedAt) && committedAt === receipt.blockRef.timestamp && committedAt <= deadline
    && committedAt >= generatedAt && (validity.notAfter === undefined || committedAt <= validity.notAfter), 'commitment');
  return { record, nativeAddress, anchorTxRef, anchorReceipt, address, contentHash: hash, signer: seller, committedAt,
    chain: row.terms.domain.chainIdentity };
}

// Retained evidence is independent of permission expiry. It never authorizes payment.
export function retainedDeal(row) {
  try {
    const { agreement, commitment, sellerReceipt } = row.state.protocol;
    const { verifiedAt, ...fields } = commitment;
    const answer = { commitment, receipt: commitment.anchorReceipt, sellerReceipt };
    if (Number.isFinite(Date.parse(verifiedAt)) && same(fields, commitmentFields(row, answer, fields.committedAt))) return agreement;
  } catch { /* Missing or inconsistent retained evidence. */ }
  return null;
}

// The payment screen and recovery use the same projection of the retained verification.
export function rfqPaymentRecord(row) {
  const agreement = retainedDeal(row);
  if (!agreement) return null;
  const { terms, state: { protocol: p } } = row;
  const { transportBinding } = terms.protocol;
  const generation = p.sessionCommandCapability?.generation;
  if (terms.protocol.substrate !== substrate || terms.domain.mode !== 'public-chain-read'
      || typeof terms.network !== 'string' || !terms.network
      || transportBinding?.network !== terms.network || transportBinding?.chainIdentity !== terms.domain.chainIdentity
      || !Number.isSafeInteger(generation) || generation <= 0
      || !same(p.agreementBinding, { agreementHash: agreement.hash, generation })
      || ['anchorWrite', 'plan', 'planned'].some(field => Object.hasOwn(p, field))) return null;
  const { contentHash, signer, committedAt } = p.commitment;
  return { agreementHash: agreement.hash, commitmentHash: contentHash, signer, committedAt };
}
