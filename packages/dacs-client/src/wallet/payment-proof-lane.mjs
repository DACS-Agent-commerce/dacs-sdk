import { bindPaymentReader, paymentReader } from '../dacs/payment-inclusion.mjs';
import { readWalletRelease } from '../dacs/wallet-release-reader.mjs';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { readNativeSendAmount } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { normalizeDemosAddress } from '../signatures.mjs';
import { nativePayloadDigest } from './payload-helpers.mjs';

export const CANCELLED_UNISSUED = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';
// The one reason saved when a payment proven failed ends its order. The purchase service writes it and the lane below looks for it.
export const CANCELLED_FAILED = 'native payment execution failed; its exact hash stands as failed in a confirmed block and is never applied again';
// Earlier versions saved these two for the same end.
const EARLIER_FAILED = 'native payment execution failed; bound chain nonce still equals the saved fence';
const EARLIER_FAILED_USED = 'native payment execution failed and used its own nonce; read again after that, it is still failed in the same block';
export const CANCELLED_CLOSED = 'native payment closed before signing; the source refuses this transfer';
// The two ends of a signed payment by the proof for its own exact hash, as the purchase service saves them.
export const FAILED_FOR_GOOD = CANCELLED_FAILED;
export const NEVER_EXECUTED = 'payment proven never executed';
// The end of a negotiated payment after its handoff: the complete wallet record shows no signature and its time is over.
export const UNSIGNED_END = 'negotiated_payment_unsigned';

// Keep the journal writer private to its transport and the protocol that owns it.
const writers = new WeakMap();
const releases = new WeakMap();

const sameAddress = (a, b) => { try { return normalizeDemosAddress(a) === normalizeDemosAddress(b); } catch { return false; } };

export function registerPaymentLane(source, { journal, laneLock, lane, intent, retain }) {
  writers.set(source, {
    async release(address, hash, id, nonce) {
      return laneLock(address, async () => {
        const observed = await journal.get(intent(hash));
        const latest = await journal.get(lane(address));
        if (!observed || observed.stage !== 'observed' || observed.hash !== hash
          || observed.signedTransaction?.content?.from !== address || observed.signedTransaction.content.type !== 'native') return false;
        if (!latest || writers.get(source).held(address, nonce, id)) return false;
        if (latest.hash !== hash) {
          // A later issue can replace the freed lane before this purchase saves its proof.
          const tx = latest.signedTransaction, payment = observed.signedTransaction;
          return observed.nonce === nonce && payment.hash === hash && payment.content.nonce === nonce
            && typeof latest.hash === 'string' && /^[0-9a-f]{64}$/.test(latest.hash) && tx?.hash === latest.hash
            && Number.isSafeInteger(latest.nonce) && latest.nonce > nonce && tx.content?.nonce === latest.nonce
            && tx.content.from === address && ['native', 'storageProgram'].includes(tx.content.type)
            && ['broadcast-started', 'broadcast-accepted', 'broadcast-answered', 'observed', 'failed'].includes(latest.stage);
        }
        if (latest.stage !== 'observed') await retain(lane(address), observed);
        return true;
      });
    },
  });
}

export function bindPaymentLane(protocol, source, db, passiveOnly = false) {
  const writer = writers.get(source);
  if (!writer && source && !passiveOnly) throw new TypeError('An Agreement transport requires a payment lane writer');
  if (!writer || db == null) return;
  // A cancellation must name this handoff and agree with the saved payment history.
  writer.held = (address, nonce, except = '') => {
    return db.prepare(`SELECT c.from_address FROM write_coordinates c JOIN operation_events e ON c.operation_id = e.operation_id
      JOIN operations o ON o.id = c.operation_id
      WHERE c.expected_nonce = ? AND o.id != ? AND e.type = 'payment_handoff'
      AND o.status NOT IN ('superseded', 'payment_mismatch', 'payment_failed')
      AND NOT EXISTS (
        SELECT 1 FROM operation_events u WHERE o.status = 'expired' AND u.operation_id = o.id AND u.type = ? AND u.seq > e.seq
        AND c.verified_at IS NULL AND c.reported_tx_hash IS NULL AND c.observation IS NULL AND c.expected_nonce = c.nonce_fence + 1
        AND json_extract(u.data, '$.nonceFence') = c.nonce_fence AND json_extract(u.data, '$.payloadHash') = c.payload_hash
        AND json_extract(e.data, '$.payloadHash') = c.payload_hash)
      AND NOT EXISTS (
        SELECT 1 FROM operation_events x JOIN operation_events k ON k.operation_id = x.operation_id AND k.seq = x.seq - 1
        WHERE json_extract(o.terms, '$.protocol.substrate') = 'source-pinned-native-rfq' AND o.status = 'cancelled' AND x.operation_id = o.id
        AND x.type = 'cancelled' AND x.seq > e.seq AND json_extract(x.data, '$.reason') IN (?, ?) AND k.type = 'payment_failure_checked'
        AND c.verified_at IS NULL AND c.expected_nonce = c.nonce_fence + 1 AND json_extract(e.data, '$.payloadHash') = c.payload_hash
        AND json_extract(x.data, '$.txHash') = c.reported_tx_hash AND json_extract(k.data, '$.txHash') = c.reported_tx_hash
        AND json_extract(x.data, '$.nonceFence') = c.nonce_fence AND json_extract(k.data, '$.nonceFence') = c.nonce_fence
        AND NOT EXISTS (SELECT 1 FROM operation_events s WHERE s.operation_id = o.id AND s.seq > e.seq
          AND json_extract(s.data, '$.txHash') IS NOT NULL AND json_extract(s.data, '$.txHash') IS NOT c.reported_tx_hash))
      AND NOT EXISTS (
        SELECT 1 FROM operation_events x WHERE o.status = 'cancelled' AND x.operation_id = o.id
        AND x.type = 'cancelled' AND x.seq > e.seq AND c.verified_at IS NULL
        AND c.expected_nonce = c.nonce_fence + 1 AND json_extract(x.data, '$.nonceFence') = c.nonce_fence
        AND json_extract(e.data, '$.nonceFence') = c.nonce_fence AND json_extract(e.data, '$.expectedNonce') = c.expected_nonce
        AND json_extract(e.data, '$.payloadHash') = c.payload_hash
        AND ((c.reported_tx_hash IS NULL AND c.observation IS NULL AND (json_extract(x.data, '$.reason') = ? OR (json_extract(x.data, '$.reason') = ? AND EXISTS (
          SELECT 1 FROM operation_events k WHERE k.operation_id = o.id AND k.seq = x.seq - 1 AND k.type = 'payment_close_checked'
          AND json_extract(k.data, '$.nonceFence') = c.nonce_fence AND json_extract(k.data, '$.payloadHash') = c.payload_hash))))
        OR (length(c.reported_tx_hash) = 64 AND c.reported_tx_hash NOT GLOB '*[^0-9a-f]*'
          AND json_extract(x.data, '$.reason') IN (?, ?, ?) AND json_extract(x.data, '$.txHash') = c.reported_tx_hash
          AND json_extract(c.observation, '$.txHash') = c.reported_tx_hash AND json_extract(c.observation, '$.txStatus') = 'failed'
          AND json_extract(c.observation, '$.txNonce') = c.expected_nonce
          AND (json_extract(c.observation, '$.observation.txHash') = c.reported_tx_hash
            OR (json_type(c.observation, '$.observation.txHash') IS NULL AND json_extract(c.observation, '$.observation.status') IN ('failed', 'invalid')))
          AND EXISTS (SELECT 1 FROM operation_events k WHERE k.operation_id = o.id AND k.seq = x.seq - 1 AND k.type = 'payment_failure_checked'
            AND json_extract(k.data, '$.nonceFence') = c.nonce_fence AND json_extract(k.data, '$.txHash') = c.reported_tx_hash)))
        AND NOT EXISTS (SELECT 1 FROM operation_events s WHERE s.operation_id = o.id AND s.seq > e.seq
          AND ((json_extract(s.data, '$.txHash') IS NOT NULL AND json_extract(s.data, '$.txHash') IS NOT c.reported_tx_hash)
            OR (json_extract(s.data, '$.hashNamed') = 1 AND (s.type != 'wallet_error' OR c.reported_tx_hash IS NULL
              OR json_extract(s.data, '$.txHash') IS NOT c.reported_tx_hash))
            OR json_extract(s.data, '$.consumedBy') IS NOT NULL
            OR ((json_extract(s.data, '$.nonce') > c.nonce_fence OR json_extract(s.data, '$.usedNonce') > c.nonce_fence)
              -- The checked failure itself used the number that was read as used.
              AND NOT EXISTS (SELECT 1 FROM operation_events k WHERE k.operation_id = o.id AND k.seq = x.seq - 1 AND k.type = 'payment_failure_checked'
                AND json_extract(k.data, '$.txHash') = c.reported_tx_hash AND json_extract(k.data, '$.numberExplained') = 1)))))
      AND json_type(e.data, '$.proofStart') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM operation_events p WHERE o.status = 'settled_verified' AND p.operation_id = c.operation_id
        AND p.type = 'payment_in_signed_block' AND json_extract(p.data, '$.txHash') = c.reported_tx_hash)`)
      .all(nonce, except, UNSIGNED_END, FAILED_FOR_GOOD, NEVER_EXECUTED, CANCELLED_UNISSUED, CANCELLED_CLOSED, CANCELLED_FAILED, EARLIER_FAILED, EARLIER_FAILED_USED)
      .some(r => sameAddress(r.from_address, address));
  };
  // The one negotiated purchase at this number whose reported payment is this hash, or ''.
  writer.talkOf = (nonce, hash) => {
    const rows = db.prepare(`SELECT o.id FROM write_coordinates c JOIN operations o ON o.id = c.operation_id
      WHERE c.expected_nonce = ? AND c.reported_tx_hash = ? AND c.verified_at IS NULL AND o.status = 'payment_uncertain'
      AND json_extract(o.terms, '$.protocol.substrate') = 'source-pinned-native-rfq'`).all(nonce, hash);
    return rows.length === 1 ? rows[0].id : '';
  };
  // The transport can serve both kinds of order. Neither a bound store nor
  // a held nonce identifies the order whose signed bytes were just included.
  writer.includedTwoSided = async (address, hash, transfer) => {
    if (!transfer?.readable) return false;
    const candidates = db.prepare(`SELECT c.from_address, c.payload, c.reported_tx_hash, c.target, c.amount_os,
      json_extract(o.terms, '$.domain.chainIdentity') AS chain,
      json_extract(o.terms, '$.protocol.partyCheck') AS party_check
      FROM write_coordinates c JOIN operations o ON o.id = c.operation_id
      WHERE o.kind = 'purchase' AND c.network = ? AND c.expected_nonce = ?`).all(transfer.network, transfer.nonce);
    const rows = [];
    for (const r of candidates) {
      if (!sameAddress(r.from_address, address) || (r.chain != null && r.chain !== transfer.chainIdentity)) continue;
      try { if (await nativePayloadDigest(JSON.parse(r.payload)?.content) === transfer.payloadDigest) rows.push(r); }
      catch { return false; }
    }
    if (rows.length !== 1) return false;
    const [row] = rows;
    return row.party_check === 'two-sided' && (row.reported_tx_hash === null || row.reported_tx_hash === hash)
      && sameAddress(row.target, transfer.to) && row.amount_os === transfer.amountOs;
  };
  // The persisted purchase owns this decision, including after a restart with
  // vetting disabled. A shared wallet or nonce alone does not identify a payment.
  writer.twoSided = async (address, transfer) => {
    const rows = db.prepare(`SELECT o.id, o.kind, o.terms, o.terms_hash, c.from_address, c.expected_nonce, c.nonce_fence,
        c.target, c.amount_os, c.payload, c.payload_hash, e.data
      FROM operations o LEFT JOIN write_coordinates c ON c.operation_id = o.id
      LEFT JOIN operation_events e ON e.operation_id = o.id AND e.type = 'payment_handoff'
      WHERE c.expected_nonce = ? OR c.nonce_fence = ? OR json_extract(e.data, '$.expectedNonce') = ?`)
      .all(transfer.nonce, transfer.nonce - 1, transfer.nonce);
    const damaged = () => { throw new Error('inconsistent saved payment'); };
    let matched = false, ordinary = false;
    for (const row of rows) {
      const terms = JSON.parse(row.terms);
      if (!sameAddress(row.from_address, address) && !sameAddress(terms?.buyer?.wallet, address)) continue;
      const protocol = terms?.protocol, handoff = JSON.parse(row.data);
      if ([terms, protocol ?? {}].some(value => !value || typeof value !== 'object' || Array.isArray(value)) || protocol === null) damaged();
      if (protocol?.partyCheck === undefined) {
        // A sole signature needs its own ordinary purchase to pass the same integrity checks.
        if (protocol?.requirementHash !== undefined || handoff?.proofStart !== undefined) damaged();
        if (!transfer.requiredOperationId || row.id !== transfer.requiredOperationId || row.kind !== 'purchase') continue;
      } else if (protocol.partyCheck !== 'two-sided') damaged();
      if (contentHash(terms) !== row.terms_hash) damaged();
      const payload = JSON.parse(row.payload), content = payload?.content;
      const args = content?.data?.[1]?.args;
      const amount = readNativeSendAmount(content?.amount, args?.[1]);
      if (!content || sha256Hex(canonicalize(payload)) !== row.payload_hash || content.type !== 'native'
        || !sameAddress(row.from_address, address) || !sameAddress(terms.buyer?.wallet, address)
        || !sameAddress(content.from, address) || !sameAddress(content.to, row.target)
        || !sameAddress(args?.[0], row.target) || amount.status !== 'readable' || amount.amountOs !== row.amount_os
        || content.nonce !== row.expected_nonce
        || row.expected_nonce !== row.nonce_fence + 1
        || (handoff && (handoff.expectedNonce !== row.expected_nonce || handoff.payloadHash !== row.payload_hash))) damaged();
      if (await nativePayloadDigest(content) !== transfer.payloadDigest) continue;
      if (matched || !sameAddress(row.target, transfer.to) || row.amount_os !== transfer.amountOs) damaged();
      if (protocol?.partyCheck === undefined) { ordinary = true; continue; }
      matched = true;
    }
    if (transfer.requiredOperationId && !ordinary && !matched) damaged();
    return matched;
  };
  writer.reopenable = async (address, hash, transfer) => {
    if (!transfer?.readable || typeof transfer.payloadDigest !== 'string') return false;
    let payer;
    try { payer = normalizeDemosAddress(address); } catch { return false; }
    const rows = db.prepare(`SELECT o.id, c.from_address, c.payload FROM write_coordinates c JOIN operations o ON o.id = c.operation_id
      WHERE c.expected_nonce = ?`).all(transfer.nonce);
    const matched = [];
    for (const r of rows) {
      let from;
      try { from = normalizeDemosAddress(r.from_address); } catch { return false; }
      if (from !== payer) continue;
      try { if (await nativePayloadDigest(JSON.parse(r.payload)?.content) === transfer.payloadDigest) matched.push(r.id); }
      catch { return false; }
    }
    if (matched.length !== 1) return false;
    const row = db.prepare(`SELECT o.status, c.reported_tx_hash, c.target, c.amount_os
      FROM write_coordinates c JOIN operations o ON o.id = c.operation_id WHERE o.id = ?`).get(matched[0]);
    return Boolean(row) && ['payment_handoff', 'payment_uncertain'].includes(row.status)
      && (row.reported_tx_hash === null || row.reported_tx_hash === hash)
      && sameAddress(row.target, transfer.to) && row.amount_os === transfer.amountOs;
  };
  releases.set(protocol, writer.release);
  // Re-read through the same pinned Agreement source that owns the journal.
  if (!passiveOnly && typeof source.readRpc === 'function') {
    bindPaymentReader(protocol, async ({ payment, history, signal }) => {
      const node = async (message, data) => {
        signal.throwIfAborted();
        const reply = await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
        return reply?.result === 200 ? reply.response : null;
      };
      return (await readWalletRelease(payment, node, undefined, history)).decision;
    });
  }
}

export function sharePaymentLane(facade, protocol) {
  if (writers.has(protocol)) writers.set(facade, writers.get(protocol));
  if (releases.has(protocol)) releases.set(facade, releases.get(protocol));
  if (paymentReader(protocol)) bindPaymentReader(facade, paymentReader(protocol));
}

export async function isTwoSidedPayment(source, address, hash, transfer) {
  return (await writers.get(source)?.includedTwoSided?.(address, hash, transfer)) === true;
}

export function paymentLaneHeld(source, address, nonce) {
  return writers.get(source)?.held?.(address, nonce) === true;
}

// Whether a failed payment stays held whatever its proof says. A negotiated purchase does not hold its own reported hash against the
// proof that this hash failed for good. Every other purchase at the number does.
export function failedPaymentHeld(source, address, nonce, hash) {
  const writer = writers.get(source);
  return writer?.held?.(address, nonce, writer.talkOf(nonce, hash)) === true;
}

export const paymentStoreBound = source => Boolean(writers.get(source)?.twoSided);

// The facade and its transport share this requirement only for this wallet session.
export function requirePaymentStoreForReopen(source) {
  const writer = writers.get(source);
  if (!writer) throw new TypeError('An Agreement transport requires a payment lane writer');
  writer.requireBound = true;
}

export const paymentStoreRequiredForReopen = source => writers.get(source)?.requireBound === true;

export async function twoSidedPayment(source, address, transfer) {
  try {
    return await writers.get(source)?.twoSided?.(address, transfer) === true;
  } catch (cause) {
    throw Object.assign(new Error('the saved payment cannot be checked', { cause }), { code: 'outcome_unknown' });
  }
}

export async function paymentLaneReopenable(source, address, hash, transfer) {
  const writer = writers.get(source);
  return await twoSidedPayment(source, address, transfer) && await writer.reopenable(address, hash, transfer);
}

export function releasePaymentLane(protocol, address, hash, id, nonce) {
  return releases.get(protocol)?.(address, hash, id, nonce);
}
