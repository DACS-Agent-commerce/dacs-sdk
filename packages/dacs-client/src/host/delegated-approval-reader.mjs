// The buyer's approval of one delegated purchase, answered from the purchase store on every call. A delegated seller request is sent
// only while these answers allow it.
import { exactKeys } from '../dacs/agreement-context-consumer.mjs';
import { isRecord } from '../dacs/chain.mjs';
import { approvalDate } from '../wallet/approval-hold.mjs';
import { deliveryEvidenceIsFinal } from '../dacs/purchase-protocol.mjs';
import { isRange } from '../dacs/rfq-window.mjs';
import { sessionDelegationRev } from '../dacs/session-delegation-revision.mjs';
import { PURCHASE_STATUS_HELP, PURCHASE_TERMINAL_STATUSES } from '../purchase-status.mjs';
import { claimForAddress, verifyDemosSignature } from '../signatures.mjs';
import { isPurchaseOperationId } from '../util/ids.mjs';

// The open statuses a purchase has before its payment is approved.
const BEFORE_APPROVAL = new Set(['agreement_pending', 'awaiting_approval']);

const closed = (code) => ({ current: false, code });
const unreadable = (what) => new TypeError(`the saved ${what} cannot be read`);

// A saved object member, or null when it was never saved. Any other type cannot be read.
function savedObject(parent, name) {
  const value = parent?.[name] ?? null;
  if (value !== null && !isRecord(value)) throw unreadable(name);
  return value;
}

// When the purchase was approved: the purchase wallet's signature is over the one challenge this purchase used, and the text it
// signed names the saved purpose, purchase, terms and amount. The joined row has no approval or challenge columns when either link
// is broken.
function approvedAtOf(row, terms) {
  const { message, signature } = row, wallet = terms.buyer.wallet, lines = message.split('\n');
  const signed = [`purpose: ${row.purpose}`, `address: ${wallet}`, `operation: ${row.id}`, `terms-hash: ${row.terms_hash}`, `amount-os: ${terms.price.amountOs}`];
  if (row.signer_address !== wallet || !signed.every(line => lines.includes(line)) || !verifyDemosSignature({ address: wallet, message, signature })) throw unreadable('approval');
  approvalDate(row.consumed_at);
  return approvalDate(row.approved_at);
}

// The answer for a saved row; anything that cannot be read throws.
function answerFrom(row, method, binding) {
  if (row.withdrawn_at !== null) return closed('approval_withdrawn');
  const { status } = row, paid = status === 'settled_verified';
  if (!paid && PURCHASE_TERMINAL_STATUSES.has(status)) return closed('approval_terminal');
  if (!Object.hasOwn(PURCHASE_STATUS_HELP, status)) throw unreadable('status');
  const state = JSON.parse(row.state);
  if (!isRecord(state)) throw unreadable('state');
  const protocol = savedObject(state, 'protocol');
  // A paid purchase stays open until its delivery is final.
  if (paid && deliveryEvidenceIsFinal(protocol)) return closed('approval_terminal');
  const terms = JSON.parse(row.terms), buyer = claimForAddress(terms.buyer.wallet);
  // A price range has no price until both sides agreed on one and the purchase saved it.
  const unpriced = status === 'agreement_pending' && isRange({ state }) && !Object.hasOwn(terms, 'price');
  const amountOs = unpriced ? null : terms.price.amountOs;
  if (!unpriced && typeof amountOs !== 'string') throw unreadable('price');
  const originalDeadline = approvalDate(terms.approvalExpiresAt), currentDeadline = approvalDate(row.expires_at);
  if (savedObject(savedObject(protocol, 'sessionBegin'), 'approvalSnapshot') === null) return closed('approval_missing');
  if (method === 'readBeginState') {
    if (status !== 'agreement_pending') throw unreadable('begin');
    return { current: true };
  }
  const delegation = savedObject(protocol, 'sessionDelegation');
  // A delegation message the wallet has not signed yet is saved without a signature.
  if (delegation?.signature === undefined) return closed('approval_missing');
  const signedDelegation = { payload: delegation.payload, signature: delegation.signature }, rev = sessionDelegationRev(signedDelegation);
  const approvedAt = BEFORE_APPROVAL.has(status) ? null : approvedAtOf(row, terms);
  return { current: true, purchaseId: row.id, buyer, binding, signedDelegation, rev, originalDeadline, currentDeadline,
    approvedAt, approvedAmountOs: approvedAt === null ? null : amountOs, terminal: false, withdrawn: false };
}

/**
 * Creates the `approval` of one delegated purchase, the member `delegatedCommandsFor` returns beside `endpoint`: `readBeginState(id)`
 * for the begin request and `read(id)` for every later one. Each call is synchronous and runs one SELECT on `db`, also inside an open
 * transaction. It writes, asks and keeps nothing, reads no clock and needs no close, so a resolver makes a new one at every lookup.
 * A closed answer is `{current: false, code}`: approval_missing (another purchase or account, or nothing saved yet),
 * approval_withdrawn, approval_terminal or approval_unreadable. `binding` is the live session's binding and is returned as given.
 * @throws {TypeError} approval_reader_invalid for a missing, extra or malformed input. Preparing the SELECT throws SQLite's own error
 * for a store without the `withdrawn_at` column; a call throws it for a busy or closed database.
 */
export function createDelegatedPurchaseApprovalReader(inputs) {
  if (!exactKeys(inputs, ['db', 'accountId', 'purchaseId', 'binding'])) throw new TypeError('approval_reader_invalid');
  const { db, accountId, purchaseId, binding } = inputs;
  if (typeof db?.prepare !== 'function' || typeof accountId !== 'string' || !accountId || !isPurchaseOperationId(purchaseId) || !isRecord(binding)) {
    throw new TypeError('approval_reader_invalid');
  }
  const select = db.prepare(`SELECT o.id, o.status, o.terms, o.terms_hash, o.state, o.expires_at, o.withdrawn_at,
      a.signer_address, a.signature, a.approved_at, c.purpose, c.message, c.consumed_at
    FROM operations o LEFT JOIN approvals a ON a.operation_id = o.id AND a.terms_hash = o.terms_hash
    LEFT JOIN challenges c ON c.id = a.challenge_id AND c.consumed_by = o.id
    WHERE o.id = ? AND o.account_id = ? AND o.kind = 'purchase'`);
  const answer = (method) => (id) => {
    const row = id === purchaseId ? select.get(purchaseId, accountId) : undefined;
    if (!row) return closed('approval_missing');
    try { return answerFrom(row, method, binding); } catch { return closed('approval_unreadable'); }
  };
  return Object.freeze({ readBeginState: answer('readBeginState'), read: answer('read') });
}
