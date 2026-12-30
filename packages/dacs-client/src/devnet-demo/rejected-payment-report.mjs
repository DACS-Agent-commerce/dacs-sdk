import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { storeCall } from '../dacs/purchase-store-failure.mjs';
import { readRetainedNativeLaneProof } from '../dacs/retained-native-lane-proof.mjs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';
import { provenEnd } from '../wallet/native-dispatch-history.mjs';
import { nativePayloadDigest } from '../wallet/payload-helpers.mjs';
import { laneArtifacts } from './payment-dispatch-proof.mjs';

// A refused read records no observation. Keep the full histories for the final comparison.
const observations = events => events.filter(event => event.type !== 'readback_refused');

// A wallet error can precede its portal report, with a transition to payment_uncertain
// on the first error. A marker without the actual hash still needs proof.
function pairedReports(events, hash) {
  let paired = false;
  for (let i = 0; i < events.length; i++) {
    const { type, data } = events[i];
    if (!data?.hashNamed && data?.txHash === undefined) continue;
    const named = type === 'wallet_error' && data?.hashNamed === true;
    if (named) {
      if (data.txHash !== hash) return false;
      const next = events[++i];
      if (next?.type === 'payment_uncertain' && !next.data?.hashNamed && next.data?.txHash === undefined) i++;
    }
    const report = events[i], rejection = events[++i];
    if (report?.type !== 'broadcast_reported' || report.data?.hashNamed || report.data?.txHash !== hash
        || report.data.source !== (named ? 'portal-wallet-error' : 'portal')
        || rejection?.type !== 'pointer_rejected' || rejection.data?.hashNamed || rejection.data?.txHash !== hash) return false;
    paired = true;
  }
  return paired;
}

// A report that the portal attached and readback detached can be accounted for
// by another purchase's checked end. Keep both records for the final recheck.
export function rejectedPaymentReport({ db, ops, coordinates, assertBuyerAccess, operation, coords }) {
  const { id, accountId } = operation, seen = coords.observation, hash = seen?.txHash;
  if (operation.status !== 'payment_uncertain' || !operation.state.protocol?.nativePaymentLaneIssued
      || coords.reportedTxHash || coords.verifiedAt || seen?.slotConsumed !== false || !/^[a-f0-9]{64}$/.test(hash)) return null;
  // Mark store reads separately so a proof refusal remains a refusal.
  const reads = {
    get: (account, key) => storeCall(() => ops.get(account, key)),
    history: key => storeCall(() => ops.history(key)),
  };
  const payments = { get: key => storeCall(() => coordinates.get(key)) };
  const events = reads.history(id), after = events.slice(events.findIndex(e => e.type === 'payment_handoff') + 1);
  if (after.some(({ data }) => data?.nonce > coords.nonceFence || data?.usedNonce > coords.nonceFence)
      || !pairedReports(observations(after), hash)) return null;
  const owners = storeCall(() => db.prepare('SELECT operation_id FROM write_coordinates WHERE reported_tx_hash = ? AND operation_id != ?').all(hash, id));
  if (owners.length !== 1) return null;
  const otherId = owners[0].operation_id, owner = reads.get(accountId, otherId), payment = payments.get(otherId);
  if (owner?.kind !== 'purchase' || payment?.observation?.txHash !== hash || payment.network !== coords.network
      || payment.from !== coords.from || payment.from !== owner.terms.buyer.wallet || payment.target !== owner.terms.seller.payee
      || payment.amountOs !== owner.terms.price.amountOs || payment.payloadHash !== sha256Hex(canonicalize(payment.payload))
      || (payment.expectedNonce === coords.expectedNonce && payment.target === coords.target && payment.amountOs === coords.amountOs)) return null;
  const history = reads.history(otherId), failed = owner.status === 'cancelled';
  if (failed) {
    const [check, end] = observations(history).slice(-2);
    if (payment.verifiedAt || payment.observation.txStatus !== 'failed' || check?.type !== 'payment_failure_checked' || end?.type !== 'cancelled'
        || [check, end].some(e => e.data.txHash !== hash || e.data.nonceFence !== payment.nonceFence)) return null;
  } else if (owner.status !== 'settled_verified' || !payment.verifiedAt || !history.some(e => e.type === 'settled_verified' && e.data.txHash === hash)) return null;
  const { snapshot } = readRetainedNativeLaneProof({ id, accountId, ops: reads, coordinates: payments, assertBuyerAccess,
    approvalFor: key => storeCall(() => db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(key)), statuses: ['payment_uncertain'] });
  return { hash, failed, payment, snapshot, owner: canonicalize({ owner, history }) };
}

// The source must retain that exact other transfer. The whole payer history
// must also agree that this handoff has no signed payment.
export async function confirmedOtherReport({ hash, payment, failed }, rows, pins, coords, records, signed) {
  const row = rows.find(([key]) => key === 'devnet/native-transfer/' + hash)?.[1], tx = row?.signedTransaction;
  const terms = nativeTransferTerms(tx?.content);
  if (!terms || row.hash !== hash || tx.hash !== hash || sha256Hex(JSON.stringify(tx.content)) !== hash
      || tx.content.from !== coords.from || terms.payer !== coords.from || terms.nonce !== payment.expectedNonce || row.nonce !== terms.nonce
      || terms.to !== payment.target || terms.amountOs !== payment.amountOs
      || await nativePayloadDigest(tx.content) !== await nativePayloadDigest(payment.payload.content)
      || !['network', 'chainIdentity', 'pinVersion'].every(key => row.networkBinding?.[key] === pins[key])
      || (failed ? !provenEnd(row, tx, pins, row.nonce) : row.stage !== 'observed')
      || !laneArtifacts(records, coords.from)) return false;
  return signed.every(({ transaction: { content } }) => {
    if (content.type === 'storageProgram') return true;
    const value = nativeTransferTerms(content);
    return value?.payer === coords.from && value.nonce !== null && value.to && value.amountOs
      && (value.nonce < coords.expectedNonce || value.to !== coords.target || value.amountOs !== coords.amountOs);
  });
}
