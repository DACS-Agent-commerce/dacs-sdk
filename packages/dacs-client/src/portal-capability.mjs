import { createHash, timingSafeEqual } from 'node:crypto';
import { OperationError } from './client-errors.mjs';

const MAX_OPERATION_ID_LENGTH = 256;
const MAX_HANDOFF_TOKEN_LENGTH = 1024;
const MAX_EPOCH_MILLISECONDS = 8640000000000000;
const validClock = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MILLISECONDS;
const refuse = () => { throw new OperationError('not_found', 'unknown or invalid approval link'); };
const openPayments = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']);

// Settlement can leave the purchase at seller-committed until the seller is contacted.
export function pendingDeliveryStage({ terms, state }) {
  const protocol = state?.protocol;
  const stage = protocol?.stage;
  if (!terms?.protocol || typeof stage !== 'string' || !stage) return null;
  if (['delivered', 'awaiting-countersignature', 'completed'].includes(stage)
    || stage.endsWith('-rejected') || stage.endsWith('-failed')) return null;
  if (stage === 'delivery-ready' && !protocol.delivery?.report) return null;
  return stage;
}

function storedTime(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!validClock(ms) || new Date(ms).toISOString() !== value) refuse();
  return ms;
}

// Private authentication for portal entries. Host refusals retain their identity.
export function createPortalCapability({ db, ops, now }) {
  const stored = db.prepare(`SELECT account_id, kind, status, terms, created_at, handoff_token_hash, handoff_expires_at,
    CASE WHEN status = 'settled_verified' THEN state END AS delivery_state FROM operations WHERE id = ?`);
  return (operationId, token, scope = 'live') => {
    // Ill-formed UTF-16 has no exact UTF-8 bytes: an unpaired surrogate hashes and
    // binds as U+FFFD, so distinct ids or tokens would match the same stored value.
    if (typeof operationId !== 'string' || !operationId || operationId.length > MAX_OPERATION_ID_LENGTH || !operationId.isWellFormed()
      || typeof token !== 'string' || !token || token.length > MAX_HANDOFF_TOKEN_LENGTH || !token.isWellFormed()) refuse();
    const capability = stored.get(operationId);
    if (!capability || capability.kind !== 'purchase' || typeof capability.account_id !== 'string' || !capability.account_id) refuse();
    let businessClock, wallClock;
    try { businessClock = now(); wallClock = Date.now(); }
    catch { refuse(); }
    if (!validClock(businessClock) || !validClock(wallClock)) refuse();
    const expiry = storedTime(capability.handoff_expires_at);
    if (storedTime(capability.created_at) >= expiry) refuse();
    const elapsed = expiry <= businessClock || expiry <= wallClock;
    const settled = elapsed && capability.status === 'settled_verified';
    // 'display' only shows the saved state, so it outlives the link in every status. No step that approves, pays or saves may use it.
    if (elapsed && scope !== 'display' && (!openPayments.has(capability.status) || (scope !== 'readback' && (scope !== 'report' || settled)))) refuse();
    const hash = capability.handoff_token_hash;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) refuse();
    const supplied = createHash('sha256').update(`dacs-handoff-hash:${token}`).digest();
    if (!timingSafeEqual(supplied, Buffer.from(hash, 'hex'))) refuse();
    let terms, state;
    try {
      terms = JSON.parse(capability.terms);
      if (settled) state = JSON.parse(capability.delivery_state);
    } catch { refuse(); }
    const wallet = terms?.buyer?.wallet;
    if (typeof wallet !== 'string' || !wallet) refuse();
    const stage = settled && pendingDeliveryStage({ terms, state });
    if (settled && !stage && scope !== 'display') refuse();
    const found = ops.getByHandoff(operationId, token);
    if (!found || found.kind !== 'purchase' || found.id !== operationId || found.accountId !== capability.account_id) refuse();
    if (settled && pendingDeliveryStage(found) !== stage) refuse();
    if (found.status !== capability.status || !found.terms || typeof found.terms !== 'object' || Array.isArray(found.terms)
      || !found.terms.buyer || typeof found.terms.buyer !== 'object' || Array.isArray(found.terms.buyer)
      || found.terms.buyer.wallet !== wallet) refuse();
    return { operation: found, elapsed };
  };
}
