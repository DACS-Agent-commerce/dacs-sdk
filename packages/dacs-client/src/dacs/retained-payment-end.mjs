// The purchase can act only on the wallet's proof for its own approved handoff.
// The source keeps both closed rows. Cancellation never authorizes another handoff of this purchase.
import { settleOnAbort } from '../util/http.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { confirmedOnly, endedKeptPayments, findIssuedNativeTransfer, isNonPayingConsumer, observeTransferReadOnly, readBackOtherSigned, unissuedAfterPaymentEnd } from '../devnet-demo/issued-readback.mjs';
import { paysHandoff, readIssuedRows } from '../devnet-demo/payment-attribution.mjs';
import { nativeTransferTerms, nativeWalletLaneKey } from '../wallet/devnet-native-transport.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS, heldReason } from '../wallet/storage-write-fate.mjs';
import { closedEnd, withheldRow } from '../wallet/native-dispatch-history.mjs';
import { NEVER_EXECUTED } from '../wallet/payment-proof-lane.mjs';
import { lastRunBlock } from '../wallet/reference-block-window.mjs';
import { fullWindow } from '../wallet/create-end.mjs';
import { usesNativeAgreementPayment } from './native-agreement-payment-consumer.mjs';
import { hasRfqPaymentTerms } from './rfq-payment-record.mjs';

const waiting = 'The payment is unresolved. Retry is blocked because it may have been sent. Use verify_deal to check the original payment.';
const warning = record => record?.observation?.reason === 'transaction state is dropped'
  ? 'The payment may have been sent. Do not pay again. Use verify_deal to check the original payment.' : waiting;
const ended = 'The chain shows this payment cannot run. Use cancel_wallet_handoff before preparing a new purchase.';

export function paymentWindow(context, { retainedRows, coordinates, ops, namedElsewhere, sameTransferElsewhere, move, atomic }) {
  const { nativePayment, walletConfig } = context ?? {};
  const source = walletConfig?.sourceCapability;
  // `replaces` is the report still saved while `hash` is checked to take its place. Its own observation says nothing about `hash`.
  function current(operation, hash, replaces) {
    const { id, accountId } = operation, saved = coordinates.get(id);
    if (!saved || saved.verifiedAt || saved.reportedTxHash !== (replaces ?? hash) || (!replaces && saved.observation?.slotConsumed)
        || namedElsewhere.get({ id, hash }) || sameTransferElsewhere.get(id)) return null;
    return retainedRows(accountId, id).proof;
  }

  async function node(message, data, signal = AbortSignal.timeout(10_000)) {
    const reply = await settleOnAbort(source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal }), signal);
    return reply.result === 200 ? reply.response : null;
  }
  async function reached(height, signal) {
    const head = await node('getLastBlockNumber', {}, signal);
    return Number.isSafeInteger(height) && Number.isSafeInteger(head) && head >= height;
  }
  async function confirmed(number, signal) {
    const block = await node('getBlockByNumber', { blockNumber: number }, signal);
    if (block?.number !== number || block.status !== 'confirmed' || !/^[a-f0-9]{64}$/.test(block.hash)) throw new Error('unconfirmed closing block');
    return { number, hash: block.hash };
  }

  async function read(operation, coords, status) {
    if (!source || !nativePayment || !usesNativeAgreementPayment(operation) || !operation.state.protocol.nativePaymentLaneIssued
        || canonicalize(operation.terms.protocol.transportBinding) !== canonicalize(source.transportBinding)) return null;
    const hash = coords.reportedTxHash, address = coords.from;
    const snapshot = current(operation, hash);
    if (!snapshot) return null;
    const intent = await source.journal.get(`devnet/native-transfer/${hash}`);
    // The inclusion read came first. Without a dispatch the wallet starts
    // closing by writing just the intent. That first mark cannot end a payment.
    if (!intent && status === 'not-found' && await confirmedOnly(source, operation, coords)) {
      const result = await source.binding({ phase: 'readback', address, hash });
      return result.disposition === 'included' ? { included: true } : { pending: true };
    }
    const content = intent?.signedTransaction?.content;
    if (!Number.isSafeInteger(content?.reference_block) || content.type !== 'native' || content.from !== address
        || content.nonce !== coords.expectedNonce || !['broadcast-started', 'broadcast-answered', 'broadcast-accepted', 'failed'].includes(intent.stage)) return null;
    const terms = nativeTransferTerms(content);
    if (terms.payer !== address || terms.to !== coords.target || terms.amountOs !== coords.amountOs) return null;
    if (intent.stage === 'failed' && !closedEnd(intent) && intent.failure?.supersededByHash === undefined) {
      if (intent.hash !== hash || intent.signedTransaction.hash !== hash || status !== 'not-found') return null;
      if (!withheldRow(intent) && !(intent.failure?.unsent === true && intent.closing && await confirmedOnly(source, operation, coords, intent))) return null;
      // Repair may have just saved the withheld lane. Read it back again only once the wallet can start closing it.
      if (!intent.closing && !await reached(lastRunBlock(content.reference_block, intent.storageWriteReferenceBlock))) return null;
    }
    // Check an earlier payment reference before readback can replace the failure row.
    const other = intent.failure?.supersededByHash;
    const pending = { pending: true };
    if (other !== undefined && (status !== 'not-found' || !await isNonPayingConsumer(source, coords, other, { original: intent, why: pending }))) return pending;
    // Before the look-up, which waits for every open row at this number.
    const othersEnded = status === 'not-found' && await readBackOtherSigned(source, operation, coords);
    let resumed;
    const resumeClosing = status === 'not-found' && intent.closing ? async pair => {
      if (canonicalize(pair.intent) !== canonicalize(intent)) throw new Error('the closing intent changed');
      resumed = await source.binding({ phase: 'readback', address, hash, closingPair: pair });
    } : undefined;
    const found = await findIssuedNativeTransfer({ sourceCapability: source, operation, coordinates: coords, resumeClosing });
    if (found.hash !== hash || canonicalize(found.signedTransaction) !== canonicalize(intent.signedTransaction)) return null;
    if (status !== 'not-found') return pending;
    const block = intent.closing?.block;
    const openBroadcast = intent.stage !== 'failed' && intent.closing?.stage === intent.stage && !intent.failure;
    if (!resumed && block && (openBroadcast || closedEnd(intent) || (intent.stage === 'failed' && (intent.failure?.unsent || withheldRow(intent))))
        && intent.failure?.usedByFailure === undefined) {
      const replacement = await confirmed(block.number);
      if (replacement.hash !== block.hash) {
        const laneRow = await source.journal.get(nativeWalletLaneKey(source.pins, address));
        await source.binding({ phase: 'readback', address, hash, closingPair: { intent, laneRow, replacement } });
        return pending;
      }
    }
    const result = resumed ?? await source.binding({ phase: 'readback', address, hash });
    if (result.disposition === 'included') return { included: true };
    if (result.disposition === 'pending' && heldReason(result) &&
        (await observeTransferReadOnly({ sourceCapability: source, hash, signal: AbortSignal.timeout(10_000) })).status === 'included') return { included: true };
    if (result.hash !== hash || result.nonce !== coords.expectedNonce || result.disposition !== 'failed' || result.resolved !== true
        || result.neverExecuted !== true) return { ...pending, reason: heldReason(result) };
    const closing = await closingBlock(source, operation, coords);
    if (!closing || !await reached(closing.last)) return pending;
    if (!othersEnded) return pending;
    return { snapshot, closing };
  }

  async function observe(operation, coords, readTransfer, readStore = run => run(), replaces) {
    const hash = coords.reportedTxHash;
    const native = source && nativePayment && usesNativeAgreementPayment(operation) && !coords.verifiedAt;
    // Keep the journal as it stood before chain readback. A failed journal read cannot support settlement or cancellation.
    const retained = native && await readIssuedRows(source, operation, coords, readStore(() => ops.history(operation.id))).catch(error => ({ error }));
    const proofBefore = native && readStore(() => current(operation, hash, replaces));
    let transfer = await readTransfer(operation, hash);
    const { status } = transfer.observation;
    if (retained?.error && status === 'failed') throw retained.error;
    if (!replaces && (status === 'pending' || status === 'not-found')) {
      if (retained?.error) return { ...transfer, proof: { pending: true } };
      const proof = await read(operation, coords, status).catch(() => ({ pending: true }));
      transfer = proof?.included ? await readTransfer(operation, hash) : { ...transfer, proof };
    }
    if (!native || transfer.observation.status !== 'included') return retained?.error ? { ...transfer, historyUnavailable: true } : transfer;
    if (retained.error) throw retained.error;
    const match = await retained.reportedMatch(transfer);
    if (match) {
      if (!proofBefore) throw match.fail('the retained handoff needs confirmation');
      await match.check(transfer);
      if (readStore(() => current(operation, hash, replaces)) !== proofBefore) throw match.fail('the retained handoff changed during readback');
    }
    return transfer;
  }

  function decide(operation, result, proof, record) {
    const hash = result.txHash;
    const complete = proof?.snapshot && current(operation, hash) === proof.snapshot;
    if (proof) result.nextStep = complete ? ended : proof.reason ? `${warning(result)} Transaction ${hash}: ${proof.reason}.` : warning(result);
    const next = complete ? move(operation, 'payment_uncertain', { txHash: hash, reason: ended }) : operation;
    record(result);
    return { operation: next, verification: { outcome: complete ? 'never_executed' : 'awaiting_inclusion', ...result } };
  }

  async function cancel(operation, hash, closing) {
    const { id, accountId } = operation, coords = coordinates.get(id);
    const snapshot = current(operation, hash);
    const unchanged = () => current(operation, hash) === snapshot;
    if (!snapshot || !closing || operation.status !== 'payment_uncertain' || !unchanged()) return null;
    // Before the saved end cancels the order, the address history is read once, on its own deadline. If it lists this hash, in any state,
    // the order stays held. A page that is missing or cannot be read leaves the saved end valid.
    const page = await node('getTransactionHistory', { address: coords.from, type: 'all', start: 0, limit: 10 }).catch(() => null);
    if (Array.isArray(page) && page.some(row => String(row?.hash).replace(/^0x/i, '').toLowerCase() === hash)) return null;
    const signal = AbortSignal.timeout(10_000);
    const observe = () => settleOnAbort(observeTransferReadOnly({ sourceCapability: source, hash, signal }), signal);
    try {
      if (closing.single) {
        const seen = await observe();
        if (seen.status === 'included') return { included: true };
        if (seen.status !== 'not-found') return null;
      }
      if (!await reached(closing.last, signal) || (await confirmed(closing.block.number, signal)).hash !== closing.block.hash) return null;
    } catch { return null; }
    const locked = work => nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, work));
    const result = await locked(async () => {
      const unissued = async () => {
        const checked = await closingBlock(source, operation, coords);
        return checked?.intent === closing.intent && checked.single === closing.single
          && await unissuedAfterPaymentEnd(source, operation, coords, { neverExecuted: true, single: closing.single }) && unchanged();
      };
      return source.cancelNativeTransfer({ address: coords.from, operationId: id, payload: coords.payload, unissued, expiredClaim: closing.expiredClaim });
    });
    if (!result.cancelled) return null;
    // The durable refusal stops late wallet calls. Check for an inclusion reported
    // during the lock wait before ending the purchase, with all locks released.
    if (closing.single) {
      const seen = await observe().catch(() => null);
      if (seen?.status === 'included') return { included: true };
      if (seen?.status !== 'not-found') return null;
    }
    return locked(() => {
      return atomic(() => {
        if (!unchanged() || ops.get(accountId, id).status !== 'payment_uncertain') return null;
        const checked = { txHash: hash, nonceFence: coords.nonceFence };
        ops.record(id, 'payment_failure_checked', checked);
        return { operation: ops.transition(id, 'payment_uncertain', 'cancelled', { data: { ...checked, reason: 'payment proven never executed' } }), cancelled: true };
      });
    });
  }

  // Bytes of a negotiated payment that were signed and never sent stand only in the wallet's history, and the purchase names no hash.
  // The source reads back every copy kept for this handoff: a first cancel saves the closing block, a later one the proof of the whole
  // window. Only that proof for the one signed transfer ends the purchase. The account number is not read.
  async function cancelUnsent(operation) {
    const { id, accountId } = operation, coords = coordinates.get(id);
    if (!source || !nativePayment || !hasRfqPaymentTerms(operation) || !usesNativeAgreementPayment(operation)
        || !coords || coords.reportedTxHash || coords.observation || coords.verifiedAt
        || canonicalize(operation.terms.protocol.transportBinding) !== canonicalize(source.transportBinding)) return null;
    const saved = () => canonicalize({ operation: ops.get(accountId, id), coords: coordinates.get(id) }), before = saved();
    return nativePayment.withWorkflow(operation, () => nativePayment.withPaymentLane(operation, async () => {
      if (!source.isWalletIdle?.(coords.from)) return null;
      const hashes = await endedKeptPayments({ sourceCapability: source, operation, coordinates: coords });
      if (hashes?.length !== 1) return null;
      const [hash] = hashes, own = { ...coords, reportedTxHash: hash };
      const unchanged = () => saved() === before && !namedElsewhere.get({ id, hash }) && !sameTransferElsewhere.get(id);
      const result = await source.cancelNativeTransfer({ address: coords.from, operationId: id, payload: coords.payload,
        unissued: async () => await unissuedAfterPaymentEnd(source, operation, own, { neverExecuted: true }) && unchanged() });
      if (!result.cancelled) return null;
      return atomic(() => {
        if (!unchanged() || !coordinates.reportHash(id, hash)) return null;
        const checked = { txHash: hash, nonceFence: coords.nonceFence };
        ops.record(id, 'payment_failure_checked', checked);
        return { operation: ops.transition(id, operation.status, 'cancelled', { data: { ...checked, reason: NEVER_EXECUTED } }), cancelled: true };
      });
    }));
  }
  // Closed bytes of that kind can never be sent, so a recovery has no payment to attach. The lane names every payment that a send began.
  async function closedUnsent(operation, coords) {
    if (!source || !hasRfqPaymentTerms(operation) || coords.reportedTxHash) return false;
    const lane = await source.journal.get(nativeWalletLaneKey(source.pins, coords.from));
    return (await source.journal.entries()).some(([key, row]) => key === `devnet/native-transfer/${row?.hash}` && row.stage === 'failed'
      && row.closing !== undefined && lane?.hash !== row.hash && paysHandoff(row.signedTransaction?.content, coords));
  }
  function guidance(operation, coords, payment) {
    if (!coords || coords.verifiedAt || !['payment_uncertain', 'broadcast_reported'].includes(operation.status)
        || !usesNativeAgreementPayment(operation) || !operation.state.protocol.nativePaymentLaneIssued) return null;
    const record = coords.observation;
    if (record?.txHash === coords.reportedTxHash && record?.nextStep === ended && record.consumedByHash === undefined) return { next: ended };
    if (!record || ['pending', 'not-found', 'unavailable'].includes(record.observation?.status)) {
      return payment ? { next: `${warning(record)} ${payment.message}`, unconfirmedPayment: payment } : { next: warning(record) };
    }
    return null;
  }
  return { observe, decide, cancel, cancelUnsent, closedUnsent, guidance };
}

async function closingBlock(source, operation, coords) {
  const { from, expectedNonce, reportedTxHash: hash, nonceFence } = coords;
  const lane = await source.journal.get(nativeWalletLaneKey(source.pins, from));
  const intent = await source.journal.get(`devnet/native-transfer/${hash}`);
  const end = closedEnd(intent), block = intent?.closing?.block;
  if (!end || intent.hash !== hash || intent.nonce !== expectedNonce || !fullWindow(intent, intent.signedTransaction)
      || !Number.isSafeInteger(block?.number) || block.number < 0 || !/^[a-f0-9]{64}$/.test(block.hash)
      || intent.failure.nonceFence !== nonceFence) return null;
  const single = lane?.hash !== hash, proof = {};
  if (single) {
    if (canonicalize(intent.failure) !== canonicalize({ blockNumber: block.number, nonceFence })
        || !await confirmedOnly(source, operation, coords, intent, undefined, proof)) return null;
  } else if (lane?.hash !== hash || canonicalize(lane) !== canonicalize(intent)) return null;
  return { single, intent: canonicalize([intent, lane ?? null, proof]), expiredClaim: proof.claims?.claims[0],
    block, last: block.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS };
}
