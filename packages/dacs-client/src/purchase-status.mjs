// Every status a purchase can have, with its next-step text. In a module of its own, so the wallet code can read it without an
// import cycle through purchases.mjs.
export const PURCHASE_STATUS_HELP = {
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
  terms_changed: 'The listing changed or failed re-verification after approval; nothing was sent. Prepare a new purchase.',
  superseded: 'The transaction at this wallet number settled another operation. See supersededBy in the payment observation. This purchase cannot be paid and was not charged.',
  cancelled: 'Cancelled while the buyer wallet nonce proved the payment slot was not consumed, or (a payment handed to a wallet, with the nonce-slot gate on) once another transaction took the slot. A later confirmed read of the old transfer can still settle it.',
};
