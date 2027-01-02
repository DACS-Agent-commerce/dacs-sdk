import { OperationError } from '../client-errors.mjs';
import { same } from '../dacs/agreement-context-consumer.mjs';
import { confirmedPayment } from '../dacs/purchase-completion.mjs';
import { readPaidPurchase } from '../dacs/rfq-paid.mjs';
import { deliveryNotice, purchaseDelivered } from '../dacs/purchase-protocol.mjs';
import { isRange } from '../dacs/rfq-window.mjs';

const refuse = code => ({ ok: false, code });

// Leads the paid order of a negotiated price from its settled payment to the payment report and the delivery check. It never
// pays or signs, and it frees nothing itself: the unpaid places end with the verified payment, the open order for this Listing
// ends when the readback of the ordinary paid order (`continueOrder`) has verified the delivery and saved it.
// `lane` is paidOrderOf(protocol) and `purchase` the talk's purchase host. Without one of them the order is refused.
export function leadPaidOrder(payments, { lane, purchase, read, coordinates, continueOrder }) {
  // The saved transfer is verified, is the one of this Agreement and settles no other purchase.
  function proven({ id, accountId }, hash) {
    const row = read(accountId, id), coords = coordinates.get(id);
    return confirmedPayment(row, coords) && row.terms.agreementHash === hash && coordinates.verifiedOwnerOf(coords.reportedTxHash) === id;
  }

  async function lead({ id, accountId }) {
    const row = read(accountId, id), { agreementHash } = row.terms;
    if (!isRange(row) || !proven(row, agreementHash)) return refuse('payment');
    if (!lane || !purchase) return refuse('runtime');
    const paid = lane.keepTransfer(row, coordinates.get(id));
    if (!paid.state.protocol.paymentEvidence) {
      let asked = false;
      const checked = await readPaidPurchase({ ...purchase, evidence: lane.evidence, nativeDemDelivery: lane.nativeDemDelivery,
        chainReadback: lane.chainReadback, verifiedPaid: proven, verifiedClaim: saved => proven(saved, agreementHash),
        submitPayment(report, binding) {
          const latest = read(accountId, id);
          if (!same(binding, latest.state.protocol.agreementBinding)) throw new Error('The Agreement binding changed');
          asked = true;
          return lane.report(latest, report);
        } }, paid);
      // Before the report every refusal ends the step. After it the readback below makes its own checks and saves why the order waits.
      if (!checked.ok && !asked) return checked;
      if (!proven(row, agreementHash)) return refuse('payment');
    }
    const { operation, verification } = await continueOrder({ operation: read(accountId, id), verification: null });
    if (verification?.outcome === 'not_matched_yet') return refuse('payment');
    const { stage } = operation.state.protocol, notice = deliveryNotice(operation);
    return { ok: true, value: { stage, delivered: purchaseDelivered(operation), sellerWritesNone: notice !== null, notice } };
  }

  // A failed step never hides that the payment was verified: `order` tells its own result beside the payment's.
  async function recover(row) {
    const result = await payments.recover(row);
    if (!result.ok || read(row.accountId, row.id)?.status !== 'settled_verified') return result;
    let order;
    try { order = await lead(row); } catch (error) { order = refuse(error instanceof OperationError ? error.code : 'store'); }
    return { ...result, order };
  }
  return { ...payments, recover };
}
