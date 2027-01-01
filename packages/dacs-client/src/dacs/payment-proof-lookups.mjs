import { twoSidedOrder } from '../host/purchase-ops.mjs';
import { OperationError } from '../client-errors.mjs';
import { EARLIER_PAYMENT_OPEN, handoffStart, knownBlock, lacksProof, ONE_NODE, readProofStart, validStart } from './payment-inclusion.mjs';
import { isRecord } from './chain.mjs';
import { confirmedPayment } from './purchase-completion.mjs';
import { releasePaymentLane } from '../wallet/payment-proof-lane.mjs';

const PROOF_WAIT_MS = 15_000;
const PURCHASE_CHECKS = ['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment'];

export function paymentChecks(twoSided, checks, passive) {
  if (passive) return null;
  if (twoSided && !PURCHASE_CHECKS.every((name) => typeof checks?.[name] === 'function')) {
    throw new TypeError('purchase_checks_required');
  }
  return checks;
}

export function startAtHandoff(operation, checks) {
  return operation?.terms?.protocol?.partyCheck === 'two-sided' ? readProofStart(checks) : undefined;
}

function savedPayment(operation, coords) {
  if (!confirmedPayment(operation, coords)) return null;
  const txHash = coords.reportedTxHash;
  return { txHash, from: coords.from, to: coords.target, amountOs: coords.amountOs, nonce: coords.expectedNonce };
}

export function createPaymentProofs({ db, ops, coordinates, transaction, protocol, checks, read, hostStop, logger,
  blockers, assertPurchaseOpen }) {
  const running = new Map();
  const proofMissing = (op) => op?.status === 'settled_verified' && twoSidedOrder(op)
    && lacksProof(op, coordinates.get(op.id)?.reportedTxHash, ops.history(op.id));

  function settledHolds(wallet, except = '') {
    const held = [];
    // Replacement settles from passive evidence before the journal records the payment.
    // An order whose terms cannot be read is held or let go by the review of paid orders, as in phase 0.
    const settled = db.prepare(`SELECT id, account_id, EXISTS (
        SELECT 1 FROM write_coordinates WHERE operation_id = operations.id
        AND json_type(observation, '$.replacedTxHash') IS NOT NULL
        AND json_type(observation, '$.nativeNonceResolved') IS NOT 'true') AS awaitingJournal
      FROM operations WHERE kind = 'purchase' AND status = 'settled_verified'
      AND id != ? AND CASE WHEN json_valid(terms) THEN json_extract(terms, '$.buyer.wallet') END = ? AND (awaitingJournal OR EXISTS (
        SELECT 1 FROM operation_events WHERE operation_id = operations.id AND type = 'payment_handoff'
        AND json_type(data, '$.proofStart') IS NOT NULL))`).all(except, wallet);
    for (const row of settled) {
      const op = ops.get(row.account_id, row.id);
      if (twoSidedOrder(op) && (row.awaitingJournal || proofMissing(op))) held.push({ ...op, operationId: op.id });
    }
    return held;
  }

  function assertNoUnresolved(wallet, except, open) {
    const held = (open ?? blockers(wallet, except ?? ''))[0] ?? settledHolds(wallet, except)[0];
    if (open?.length) {
      // The caller still applies the ordinary lane refusal. Only the blocking
      // purchase's own saved terms select the signed-payment guidance.
      const row = db.prepare("SELECT account_id FROM operations WHERE id = ? AND kind = 'purchase' AND json_valid(terms) AND json_valid(state)").get(held.operationId);
      if (!row || !twoSidedOrder(ops.get(row.account_id, held.operationId))) return;
    }
    if (held) throw new OperationError('unresolved_payment', EARLIER_PAYMENT_OPEN, { operationId: held.operationId, status: held.status });
  }

  function save(operation, txHash, block, reached) {
    transaction(db, () => {
      const { id, accountId } = operation;
      const current = ops.get(accountId, id), coords = coordinates.get(id);
      if (!proofMissing(current) || savedPayment(current, coords)?.txHash !== txHash) return;
      if (!block) {
        if (reached) ops.appendEvent(id, 'payment_look_up_reached', reached);
        return;
      }
      const { height, hash } = block;
      const event = 'payment_in_signed_block', data = { txHash, height, hash };
      const obs = coords.observation.observation;
      if (obs.blockNumber !== height) {
        const updated = db.prepare(`UPDATE write_coordinates SET observation = json_set(observation, '$.observation.blockNumber', ?)
          WHERE operation_id = ? AND reported_tx_hash = ? AND verified_at IS NOT NULL`).run(height, id, txHash);
        if (updated.changes !== 1) throw new Error('stale_readback');
      }
      const p = current.state?.protocol;
      if (!p?.transfer || p.transfer.blockNumber === height) return ops.appendEvent(id, event, data);
      const revision = p.revision ?? 0;
      const protocol = { ...p, transfer: { ...p.transfer, blockNumber: height },
        revision: revision + 1, progressGeneration: (p.progressGeneration ?? revision) + 1 };
      ops.transition(id, current.status, current.status, { state: { protocol }, event, data });
    });
  }

  async function proveSettled(operation, reading, signal) {
    const { id } = operation, history = ops.history(id);
    const payment = savedPayment(operation, coordinates.get(id));
    const proofStart = handoffStart(history);
    if (!payment || !checks || proofStart === ONE_NODE || !proofMissing(operation)) return;
    if (!proofStart) {
      logger?.warn('not-proven', { operationId: id, reason: 'The saved payment start could not be verified. Do not pay again.' });
      return;
    }
    const { txHash } = payment;
    const previous = history.findLast((event) => event.type === 'payment_look_up_reached')?.data;
    const reached = validStart(previous, proofStart) ? previous : null;
    let last = null, reason = 'not-proven', saved = false;
    try {
      hostStop.assert();
      if (!reading && !read) return;
      const answer = reading ?? await read({ operation, payment, history, signal });
      if (answer?.seen !== true || !Number.isSafeInteger(answer.blockNumber) || answer.blockNumber <= proofStart.height) return;
      const { blockNumber } = answer;
      const onReached = (block) => {
        if (validStart(block, proofStart) && block.height > (last ?? proofStart).height && block.height < blockNumber) {
          last = block;
        }
      };
      signal.throwIfAborted();
      const inclusion = await checks.provePayment({ txHash, blockNumber, proofStart, reached, onReached, signal });
      if (inclusion?.state === 'further') onReached(inclusion.last);
      if (inclusion?.state === 'not-checked') reason = inclusion.reason;
      if (!isRecord(inclusion) || inclusion.state !== 'listed' || inclusion.txHash !== txHash || !knownBlock(inclusion.block)
        || inclusion.block.height !== blockNumber) return;
      const decision = answer.decide(inclusion);
      if (decision.release !== 'executed' || decision.basis !== 'signed-block' || decision.txHash !== txHash
        || decision.blockNumber !== blockNumber) return;
      signal.throwIfAborted();
      hostStop.assert();
      const current = ops.get(operation.accountId, id);
      const fresh = savedPayment(current, coordinates.get(id));
      if (current?.terms?.protocol?.partyCheck !== 'two-sided' || current.termsHash !== operation.termsHash
        || !fresh || Object.keys(payment).some(key => payment[key] !== fresh[key])) return;
      if (!proofMissing(operation) || await releasePaymentLane(protocol, payment.from, txHash, id, payment.nonce) !== true) return;
      save(operation, txHash, inclusion.block);
      saved = true;
    } finally {
      if (!saved) {
        if (last) save(operation, txHash, null, last);
        logger?.warn('not-proven', { operationId: id, reason });
      }
    }
  }

  function lookForProof(operation, reading = null) {
    const { id } = operation;
    if (running.has(id) || !proofMissing(operation)) return;
    const ending = new AbortController();
    const watch = setInterval(() => { try { hostStop.assert(); } catch (stop) { ending.abort(stop); } }, 1_000);
    watch.unref();
    const task = Promise.resolve().then(() => proveSettled(operation, reading, ending.signal))
      .catch(error => logger?.warn('payment_proof_failed', { operationId: id, errorCode: error?.code ?? error?.name ?? null }))
      .catch(() => { /* A failed log changes nothing here. */ }).finally(() => { clearInterval(watch); running.delete(id); });
    running.set(id, task);
  }

  async function waitForProof(id) {
    if (!running.has(id)) return;
    let timer;
    const over = new Promise((resolve) => { timer = setTimeout(resolve, PROOF_WAIT_MS); });
    try { await Promise.race([running.get(id), over]); } finally { clearTimeout(timer); }
  }

  async function afterProof(result) {
    const { operation } = result;
    if (operation.status !== 'settled_verified' || handoffStart(ops.history(operation.id)) === ONE_NODE) return result;
    await waitForProof(operation.id);
    return { ...result, operation: ops.get(operation.accountId, operation.id) };
  }

  async function askForMissingProofs(wallet, except) {
    const holders = settledHolds(wallet, except);
    if (holders.length === 0 || blockers(wallet, except ?? '').length || !holders.every((held) => proofMissing(held))) return;
    holders.forEach((held) => lookForProof(held));
    await Promise.all(holders.map((held) => waitForProof(held.id)));
    assertPurchaseOpen();
  }

  function requireCompletionProof(operation, message) {
    const hash = operation.state?.protocol?.transfer?.txHash;
    if (!confirmedPayment(operation, coordinates.get(operation.id)) || lacksProof(operation, hash, ops.history(operation.id))) {
      throw new OperationError('payment_state_unknown', message);
    }
  }

  return { proofMissing, lookForProof, afterProof, askForMissingProofs, assertNoUnresolved, requireCompletionProof };
}
