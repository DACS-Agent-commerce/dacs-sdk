// Every status a purchase can have, with its next-step text. In a module of its own, so the wallet code can read it without an
// import cycle through purchases.mjs.
export const PURCHASE_STATUS_HELP = Object.freeze({
  agreement_pending: 'Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller\'s finalized commitment is read back and you approve the payment.',
  agreement_rejected: 'The DACS Agreement was refused, could not be bound to these terms, or its commitment did not verify. Nothing was paid. Prepare a new purchase if you still want it.',
  awaiting_approval: 'Open the approval link and approve the exact terms with your wallet. A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
  approved: 'Approved; the portal is preparing the wallet transaction (re-open the link to continue). A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
  payment_handoff: 'The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.',
  broadcast_reported: 'Your wallet reported a transaction. Waiting for the configured Demos RPC node to report it included (call verify_deal).',
  payment_uncertain: 'The payment is unresolved. Retry is blocked; provide the transaction hash from your wallet history to verify_deal.',
  settled_verified: 'The configured Demos RPC node reports an included transfer matching the approved payer, payee, amount and reserved nonce slot. One node’s view only: not finality, not a purchase-specific receipt (a native DEM transfer carries no purchase commitment), and it does not trigger service fulfillment.',
  payment_failed: 'The chain reports the transfer failed. Prepare a new purchase if you still want it.',
  payment_mismatch: 'A transaction was found but it does not match the approved terms. Nothing was accepted as settlement.',
  expired: 'The approval window expired before approval. Prepare a new purchase.',
  terms_changed: 'The listing changed or failed re-verification. Prepare a new purchase to see the current terms.',
  superseded: 'This purchase has ended. See supersededBy in the payment observation for the settled operation. Do not send this payment.',
  cancelled: 'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.',
});

export const PURCHASE_TERMINAL_STATUSES = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);

export function openPaymentHelp(operation) {
  if (operation?.terms?.protocol?.partyCheck === 'two-sided') {
    if (operation.status === 'payment_handoff') return 'The payment was handed to your wallet once. If the page got no answer, open it again to look for this payment. Do not pay again.';
    if (operation.status === 'payment_uncertain') return 'The payment outcome is uncertain. This wallet stays locked for new purchases here until the payment is resolved. Check this purchase and your wallet. Do not pay again.';
  }
  return null;
}
