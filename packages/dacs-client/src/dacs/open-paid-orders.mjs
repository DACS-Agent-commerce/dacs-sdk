import { isDeepStrictEqual } from 'node:util';
import { OperationError } from '../client-errors.mjs';
import { usedByAgreementCreate } from './paid-order-create.mjs';
import { usesNativeAgreementPayment } from './native-agreement-payment-consumer.mjs';
import { maybeSameDemosAddress, sameDemosAddress } from './read-only-address.mjs';

const unresolved = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain']);
const delivered = new Set(['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bundle-rejected']);
export const serviceVerified = stage => delivered.has(stage);

function readStore(read) {
  try { return read(); }
  catch (cause) {
    throw new OperationError('open_paid_order_unknown', 'The purchase store could not be read. Check the existing orders before continuing.', undefined, { cause });
  }
}

// A cancellation accounts for the handoff with a saved confirmation for this wallet, chain and number, or with a checked failed
// execution of the reported transfer itself.
function couldLand(row, events, terms) {
  const end = events.findLast(event => event.type === 'cancelled')?.data;
  const proof = end?.confirmedConsumption;
  if (proof && typeof end.consumedBy === 'string' && /^(?:0x)?[0-9a-f]{64}$/i.test(end.consumedBy) && proof.txHash === end.consumedBy
    && row.transfer === 'dem-transfer' && Number.isSafeInteger(row.fence) && row.fence >= 0 && end.nonceFence === row.fence
    && Number.isSafeInteger(row.expected) && row.expected === row.fence + 1 && proof.nonce === row.expected
    && sameDemosAddress(proof.payer, row.sender) && sameDemosAddress(row.sender, terms.buyer.wallet) && proof.network === row.network && row.network === terms.network
    && proof.chainIdentity && proof.chainIdentity === terms.domain?.chainIdentity) return false;
  if (end?.txHash && end.txHash === row.txHash && end.nonceFence === row.fence
    && (events.some(event => event.type === 'payment_failure_checked' && event.data.txHash === end.txHash)
      || (row.failed === 'failed' && row.observedHash === end.txHash))) return false;
  if (!end || row.transfer !== null || end.nonceFence != null) return true;
  if (!events.some(event => event.type === 'created' && ['agreement_pending', 'awaiting_approval', 'approved'].includes(event.data?.status))) return true;
  return events.some(event => unresolved.has(event.type) || unresolved.has(event.data?.status));
}

function sameNumber(operation, terms, row, nonce) {
  const current = operation.terms;
  return Number.isSafeInteger(nonce) && nonce > 0 && nonce === row.expected && nonce === row.fence + 1
    && row.transfer === 'dem-transfer' && sameDemosAddress(row.sender, current.buyer.wallet) && sameDemosAddress(terms.buyer.wallet, row.sender)
    && row.network === current.network && terms.network === row.network && current.rail === 'demos-native:DEM'
    && terms.rail === current.rail && current.domain?.mode === 'public-chain-read' && terms.domain?.mode === current.domain.mode
    && current.domain.chainIdentity && current.domain.chainIdentity === terms.domain?.chainIdentity
    && usesNativeAgreementPayment(operation) && usesNativeAgreementPayment({ terms });
}

function orderTerms(terms) {
  const identity = [terms?.buyer?.wallet, terms?.seller?.claim, terms?.listing?.listingId];
  if (identity.some(value => typeof value !== 'string' || !value)) throw new TypeError('incomplete purchase identity');
  return terms;
}

function refuse(openPaidOrders) {
  throw new OperationError('open_paid_order', 'Review and acknowledge the open orders for this Listing before signing.', { openPaidOrders });
}

export function createPaidOrderCheck({ db, ops, chain }) {
  // Read the payment and its status together. An operation may outlive its
  // coordinates, so a missing transfer cannot hide an order. With unreadable
  // terms, exclude a foreign account only when its recorded addresses identify
  // other wallets. A matching or unreadable address, or no usable evidence, keeps the hold.
  function scan({ id = '', accountId, terms }) {
    const { buyer, seller, listing } = readStore(() => orderTerms(terms));
    const hasWallet = `CASE WHEN json_valid(o.terms) THEN
      json_type(o.terms, '$.buyer.wallet') = 'text' AND json_extract(o.terms, '$.buyer.wallet') != '' END`;
    const rows = readStore(() => db.prepare(`SELECT o.id, o.account_id AS account, CASE WHEN ${hasWallet} THEN json_extract(o.terms, '$.buyer.wallet') END AS wallet,
        o.terms, o.status, json_extract(o.state, '$.protocol.stage') AS stage,
        json_extract(w.observation, '$.txStatus') AS failed, json_extract(w.observation, '$.txHash') AS observedHash,
        w.kind AS transfer, w.network, w.from_address AS sender, w.nonce_fence AS fence, w.expected_nonce AS expected,
        w.verified_at AS paidAt, w.reported_tx_hash AS txHash
      FROM operations o LEFT JOIN write_coordinates w ON w.operation_id = o.id
      WHERE o.kind = 'purchase' AND o.id != ? AND o.status IN
        ('settled_verified','payment_mismatch','payment_handoff','broadcast_reported','payment_uncertain','cancelled')
        AND CASE WHEN ${hasWallet} THEN
          (json_type(o.terms, '$.seller.claim') IS NOT 'text' OR json_extract(o.terms, '$.seller.claim') IN ('', ?))
          AND (json_type(o.terms, '$.listing.listingId') IS NOT 'text' OR json_extract(o.terms, '$.listing.listingId') IN ('', ?))
        ELSE 1 END
      ORDER BY o.created_at, o.rowid`).all(id, seller.claim, listing.listingId));
    return rows.filter(row => row.account === accountId || (row.wallet === null ? recordedWallets(row.id) : [row.wallet])
      .some(address => maybeSameDemosAddress(address, buyer.wallet)));
  }

  // The wallets recorded for an order whose terms name none; one unreadable entry when nothing is recorded.
  function recordedWallets(id) {
    const recorded = readStore(() => db.prepare(`SELECT from_address AS address FROM write_coordinates WHERE operation_id = ?
      UNION ALL SELECT signer_address FROM approvals WHERE operation_id = ?
      UNION ALL SELECT from_address FROM wallet_nonce_consumptions WHERE operation_id = ?`).all(id, id, id));
    return recorded.length ? recorded.map(({ address }) => address) : [null];
  }

  // A verified payment by this wallet at this number can also be recorded
  // through a different purchase after the cancellation.
  function settledElsewhere(row, terms) {
    return db.prepare(`SELECT n.from_address AS sender FROM wallet_nonce_consumptions n JOIN operations o ON o.id = n.operation_id
      JOIN write_coordinates w ON w.operation_id = o.id AND w.reported_tx_hash = n.tx_hash
      WHERE n.network = ? AND n.nonce = ? AND o.id != ? AND o.status = 'settled_verified'
        AND w.verified_at IS NOT NULL AND json_extract(o.terms, '$.domain.chainIdentity') = ?`)
      .all(row.network, row.expected, row.id, terms.domain?.chainIdentity ?? null).some(({ sender }) => sameDemosAddress(sender, row.sender));
  }

  function list(operation, signing = false, nonce) {
    const orders = [];
    let atNumber = 0;
    let blocking;
    for (const row of scan(operation)) {
      const terms = readStore(() => {
        const value = orderTerms(JSON.parse(row.terms));
        if (value.listing.version == null) throw new TypeError('missing Listing version');
        return value;
      });
      if (terms.protocol && serviceVerified(row.stage)) continue;
      if (row.status === 'cancelled') {
        if (readStore(() => !couldLand(row, ops.history(row.id), terms) || settledElsewhere(row, terms)
          || usedByAgreementCreate(db, ops, row, terms))) continue;
        if (sameNumber(operation, terms, row, nonce)) atNumber++;
      }
      if (unresolved.has(row.status) && maybeSameDemosAddress(terms.buyer.wallet, operation.terms.buyer.wallet)) blocking ??= row;
      const paid = row.status === 'settled_verified';
      const settled = paid && !row.paidAt ? readStore(() => {
        const event = ops.history(row.id).find(entry => entry.type === 'settled_verified');
        return event && { at: event.at, txHash: event.data.txHash };
      }) : null;
      orders.push({ operationId: row.id, listingId: terms.listing.listingId, version: terms.listing.version,
        payment: paid ? 'paid' : row.status === 'payment_mismatch' ? 'mismatch' : 'unknown',
        paidAt: paid ? row.paidAt ?? settled?.at ?? null : null, txHash: row.txHash ?? settled?.txHash ?? null });
    }
    if (blocking && signing) throw new OperationError('unresolved_payment', 'Resolve the outstanding wallet payment before signing.',
      { operationId: blocking.id, status: blocking.status, openPaidOrders: orders });
    // A mixed list still needs the exact snapshot the buyer can acknowledge.
    return orders.length === atNumber ? [] : orders;
  }

  // Recheck the reserved payment number before issuing the wallet guard.
  async function guardNonce(operation, coordinates) {
    const wallet = readStore(() => orderTerms(operation.terms).buyer.wallet);
    if (!usesNativeAgreementPayment(operation) || !scan(operation).some(row => row.status === 'cancelled' && sameDemosAddress(row.sender, wallet))) return;
    let fence;
    try { fence = await chain.getAddressNonce(wallet); } catch { return; }
    if (!Number.isSafeInteger(fence) || fence < 0 || !Number.isSafeInteger(fence + 1)) return;
    if (readStore(() => coordinates.get(operation.id)?.expectedNonce) === fence + 1) return fence + 1;
  }

  async function handoffFence(operation) {
    let fence;
    try { fence = await chain.getAddressNonce(operation.terms.buyer.wallet); }
    catch (error) {
      check(operation);
      throw error;
    }
    if (!Number.isSafeInteger(fence) || fence < 0 || !Number.isSafeInteger(fence + 1)) {
      check(operation);
      throw new OperationError('nonce_readback_unavailable', 'The wallet nonce could not be read exactly. No payment was handed out.');
    }
    return fence;
  }

  // Preserve the native wallet lane's own refusal, including a blocker on
  // a different Listing or a publication.
  function laneRefusal(operation, error) {
    if (error?.code === 'unresolved_payment' || error?.code === 'anchor_nonce_unavailable') {
      try { error.details = { ...error.details, openPaidOrders: list(operation) }; }
      catch (cause) {
        if (cause?.code !== 'open_paid_order_unknown') throw cause;
        error.cause ??= cause;
      }
    }
    throw error;
  }

  function awaitingGuard(operation) {
    return operation.status === 'payment_handoff' && !operation.state.protocol?.nativePaymentLaneIssued;
  }

  function check(operation, nonce) {
    const orders = list(operation, true, nonce);
    if (!orders.length) return;
    const saved = readStore(() => ops.get(operation.accountId, operation.id).state.acknowledgedPaidOrders);
    if (awaitingGuard(operation) && Array.isArray(saved) && orders.length < saved.length) {
      const remaining = new Set(orders.map(order => order.operationId));
      if (isDeepStrictEqual(orders, saved.filter(order => remaining.has(order?.operationId)))) return;
    }
    if (!isDeepStrictEqual(orders, saved)) refuse(orders);
  }

  function acknowledge(operation, operationIds, assertNativeAgreement, assertNoUnresolved) {
    // Return the refusal so the portal's expiry is committed with the transaction.
    try { assertNativeAgreement(operation); }
    catch (error) {
      if (error?.code === 'agreement_required') return error;
      throw error;
    }
    if (!awaitingGuard(operation) && !['agreement_pending', 'awaiting_approval', 'approved'].includes(operation.status)) return new OperationError('invalid_state', `purchase is ${operation.status}`);
    assertNoUnresolved(operation);
    const orders = list(operation, true);
    const ids = Array.isArray(operationIds) ? new Set(operationIds) : null;
    if (!orders.length || ids?.size !== orders.length || operationIds.length !== orders.length || orders.some(order => !ids.has(order.operationId))) refuse(orders);
    const { id, status } = operation;
    return { operation: ops.transition(id, status, status, { state: { acknowledgedPaidOrders: orders }, event: 'paid_orders_acknowledged' }) };
  }

  return { list, check, guardNonce, handoffFence, acknowledge, readStore, laneRefusal };
}
