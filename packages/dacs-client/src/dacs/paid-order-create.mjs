import { decodeDemosAnchorReceiptProof } from '@kynesyslabs/dacs';
import { claimForAddress } from '../signatures.mjs';
import { usesNativeAgreementPayment } from './native-agreement-payment-consumer.mjs';
import { sameDemosAddress } from './read-only-address.mjs';

function confirmedCreate(protocol, claim, writer, chainIdentity, nonce) {
  const intent = protocol.walletAnchor;
  const receipt = protocol.agreement?.anchorReceipt ?? protocol.walletAnchorReceipt;
  if (protocol.walletAnchorClaimed !== true || intent?.artifactKind !== 'Agreement' || intent.writer !== writer
    || claim?.nonce !== nonce || receipt?.nonce !== String(nonce) || receipt.writer !== writer
    || receipt.nativeAddress !== claim.nativeAddress || receipt.logicalAddress !== claim.logicalAddress
    || receipt.logicalAddress !== intent.logicalAddress || receipt.contentHash !== claim.agreementHash
    || receipt.contentHash !== intent.receiptContentHash || !/^[0-9a-f]{64}$/i.test(receipt.transactionRef?.value)) return false;
  const agreement = protocol.agreement;
  if (agreement && agreement.hash !== receipt.contentHash) return false;
  if (agreement?.signedProjection && agreement.signedProjection.hash !== receipt.transactionRef.value) return false;
  try {
    const proof = decodeDemosAnchorReceiptProof(receipt);
    return proof.operation === 'create' && proof.chainIdentity === chainIdentity;
  } catch { return false; }
}

// The claim reserves the number. Only its saved native readback shows that
// the wallet actually used it, including a readback after the purchase ended.
export function usedByAgreementCreate(db, ops, row, terms) {
  const chainIdentity = terms.domain?.chainIdentity;
  if (!chainIdentity || terms.domain.mode !== 'public-chain-read' || row.transfer !== 'dem-transfer'
    || row.network !== terms.network || !sameDemosAddress(row.sender, terms.buyer.wallet) || terms.rail !== 'demos-native:DEM'
    || !Number.isSafeInteger(row.expected) || row.expected < 1 || row.expected !== row.fence + 1) return false;
  const candidates = db.prepare(`SELECT o.id, o.terms, o.state FROM operations o
    WHERE o.kind = 'purchase' AND o.id != ? AND CASE WHEN json_valid(o.terms) THEN
      lower(json_extract(o.terms, '$.buyer.wallet')) = lower(?) AND json_extract(o.terms, '$.network') = ?
      AND json_extract(o.terms, '$.domain.chainIdentity') = ? END
    AND EXISTS (SELECT 1 FROM operation_events e WHERE e.operation_id = o.id AND e.type = 'protocol_wallet_anchor_claimed'
      AND CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.nonce') END = ?)`);
  for (const candidate of candidates.iterate(row.id, row.sender, row.network, chainIdentity, row.expected)) {
    const next = JSON.parse(candidate.terms);
    if (next.domain.mode !== 'public-chain-read' || next.rail !== terms.rail || !usesNativeAgreementPayment({ terms: next })) continue;
    const protocol = JSON.parse(candidate.state).protocol;
    if (!protocol?.agreement?.anchorReceipt && !protocol?.walletAnchorReceipt) continue;
    const claims = ops.history(candidate.id).filter(event => event.type === 'protocol_wallet_anchor_claimed');
    if (claims.length === 1 && confirmedCreate(protocol, claims[0].data, claimForAddress(row.sender), chainIdentity, row.expected)) return true;
  }
  return false;
}
