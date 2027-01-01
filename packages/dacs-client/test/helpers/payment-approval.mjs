/** The consumed challenge and approval of a purchase seeded directly at approved. */
export function savePaymentApproval(db, operation, time) {
  const { id, accountId, terms, termsHash, expiresAt } = operation, at = new Date(time).toISOString();
  db.prepare('INSERT INTO challenges (id,nonce,purpose,account_id,binding,message,issued_at,expires_at,consumed_at,consumed_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, id, 'approve-purchase', accountId, '{}', 'TEST-approval', at, expiresAt, at, id);
  db.prepare('INSERT INTO approvals (id,operation_id,challenge_id,signer_address,terms_hash,signature,approved_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, id, id, terms.buyer.wallet, termsHash, 'TEST-signature', at);
}
