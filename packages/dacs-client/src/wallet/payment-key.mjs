import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { requestHashOf } from '../client-errors.mjs';
import { buildNativeTransferPayload } from '../dacs/wallet-transactions.mjs';
import { noPaymentCopy } from '../devnet-demo/issued-readback.mjs';
import { checkPaymentEvents, held, noCopies, openOutcome } from './payment-proof.mjs';
import { paymentSignTooShortMessage } from './approval-hold.mjs';
import { nativeTransferTerms } from './devnet-native-transport.mjs';
import { requirePaymentPair } from './not-sent-refusal.mjs';
import { createJournals, registeredJournal } from './journal-identity.mjs';
import { signingReadFailed, uncalledRequest } from './key-calls.mjs';
import { knownPaymentCause, PAYMENT_KEY_PREFIX, paymentBinding, paymentLane, REFUSED } from './payment-key-end.mjs';
import { replacePayment } from './rfq-payment-reuse.mjs';
import { walletLane, walletLaneKey } from './wallet-lane.mjs';

const retryable = new Set(['user_rejected', 'busy', 'locked', 'stale_plan', 'network_binding_unavailable',
  'paid_approval_height', 'paid_approval_mismatch', 'tp1_authority_timeout', 'effect_pass_required']);
// The saved order statuses that prove how a payment ended.
const ENDED = new Set(['settled_verified', 'cancelled']);
const active = new AsyncLocalStorage();

function binding(operation, payload) {
  const operationId = operation?.id, agreement = operation && paymentBinding(operation);
  if (operation?.status !== 'payment_handoff' || !operationId || !(agreement?.createHash || agreement?.rfqJobId) || operation.terms.buyer.wallet !== payload.content.from) held();
  return { operationId, ...agreement, requestHash: requestHashOf(payload), nonce: payload.content.nonce };
}

async function save(journal, key, row) {
  await journal.put(key, row);
  if (!same(await journal.get(key), row)) held();
}

// Only a host with one durable journal for the wallet and its purchases keeps a key row for each payment.
const keepsKeyRows = (journal, store) => Boolean(registeredJournal(journal) && registeredJournal(store)) && createJournals(store, journal).stores.length === 1;

// The payment of this order's terms at `nonce` and the signed content's time, or null when that content is of another transfer.
function builtPayment({ buyer, seller, price }, nonce, content) {
  if (!Number.isSafeInteger(nonce) || nonce < 1 || !Number.isSafeInteger(content?.timestamp)) return null;
  const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs, nonce, timestamp: content.timestamp, encoding: 'os-string' });
  return same(nativeTransferTerms(content), nativeTransferTerms(payload.content)) ? payload : null;
}

/**
 * What the wallet's own store knows of a payment handed out for `operation`, whose coordinates the purchase database does not have. Null when
 * no record names the order. Otherwise `{ payload, requestHash }`: the exact original payment, or a null payload when the records cannot give it.
 * A key row names its order and the hash of its payload. Without one the signed transfers decide: a payment needs its own Agreement CREATE to be
 * the wallet's last one (readLane), so the last CREATE before a transfer names its order. An unreadable store or a damaged row throws.
 */
export async function readEarlierHandoff({ journal }, store, operation) {
  const rows = await journal.entries(), createHash = operation.state?.protocol?.agreement?.anchorReceipt?.transactionRef?.value;
  const under = prefix => rows.filter(([key]) => key.startsWith(prefix)).map(([, row]) => row), { terms } = operation;
  const keyRows = under(PAYMENT_KEY_PREFIX), unnamed = keyRows.filter(row => same(row, { stage: 'key-called' }));
  if (keyRows.some(row => typeof row?.operationId !== 'string' && !unnamed.includes(row))) held();
  const own = keyRows.filter(row => row.operationId === operation.id);
  if (!own.length && (!createHash || (!unnamed.length && keepsKeyRows(journal, store)))) return null;
  const sent = under('devnet/native-transfer/').map(row => row?.signedTransaction);
  if (sent.some(tx => !Number.isSafeInteger(tx?.content?.nonce))) held();
  if (own.length) {
    const [row] = own, contents = sent.map(tx => tx.content);
    try { if (row.contentJson !== undefined) contents.push(JSON.parse(row.contentJson)); } catch { held(); }
    const payload = own.length === 1 && row.createHash === createHash
      ? contents.map(content => builtPayment(terms, row.nonce, content)).find(built => built && requestHashOf(built) === row.requestHash) : null;
    return { payload: payload ?? null, requestHash: row.requestHash };
  }
  const creates = sent.filter(({ content }) => content.from === terms.buyer.wallet && content.data?.[1]?.metadata?.artifactKind === 'Agreement');
  const found = sent.map(({ content }) => builtPayment(terms, content.nonce, content)).filter(built => built
    && creates.filter(tx => tx.content.nonce < built.content.nonce).sort((a, b) => b.content.nonce - a.content.nonce)[0]?.hash === createHash);
  return found.length ? { payload: found.length === 1 ? found[0] : null, requestHash: null } : null;
}

// Called only while issuing the original guard. A retry of that step may find its own prepared row.
export async function armPayment(source, store, operation, coords, stores) {
  const { journal } = source;
  if (!keepsKeyRows(journal, store)) return {};
  requirePaymentPair(journal);
  const { payload, payloadHash, expectedNonce, from, target, amountOs } = coords;
  const terms = nativeTransferTerms(payload.content), where = paymentLane(source, payload.content);
  const own = binding(operation, payload);
  if (!where || coords.operationId !== own.operationId || own.requestHash !== payloadHash || own.nonce !== expectedNonce
    || expectedNonce !== coords.nonceFence + 1 || terms.payer !== from
    || terms.to !== target || terms.amountOs !== amountOs || operation.state.protocol.nativePaymentLaneIssued) held();
  const prepared = { ...own, stage: 'prepared' };
  const arm = async () => {
    const row = await journal.get(where.key);
    if (own.rfqJobId && stores) {
      const cancelled = await source.nativeTransferCancelled(from, payload);
      if (cancelled === true && row && (row.stage !== 'key-closed' || knownPaymentCause(row.causeCode))) {
        return replacePayment(source, stores, operation, payload, prepared, where);
      }
      if (cancelled !== false) held();
    }
    if (row == null) await save(journal, where.key, prepared);
    else if (!same(row, prepared)) held();
  };
  if (own.rfqJobId && stores) await withLocks(journal, where, arm);
  else await journal.withWalletLock(where.key, arm);
  return { nativePaymentRequestHash: own.requestHash };
}

function issued(operation, payload) {
  const own = binding(operation, payload), protocol = operation.state.protocol;
  if (protocol.nativePaymentLaneIssued !== true || protocol.nativePaymentRequestHash !== own.requestHash) held();
  return own;
}

async function lanePurchase(source, purchases, payload) {
  const address = payload.content.from, lane = walletLane({ ...source.pins, address });
  const retained = await source.journal.get(walletLaneKey(lane));
  const tx = retained?.signedTransaction, create = tx?.content?.data?.[1], jobId = create?.data?.jobId;
  if (create?.metadata?.artifactKind !== 'Agreement' || !jobId) return null;
  const operation = purchases.findByJobId(jobId);
  if (typeof operation?.then === 'function') { Promise.resolve(operation).catch(() => {}); held(); }
  return { operation, jobId, retained, lane };
}

async function owner(source, purchases, payload, previous) {
  if (previous?.rfqJobId) {
    const operation = purchases?.findByJobId(previous.rfqJobId);
    if (typeof operation?.then === 'function') { Promise.resolve(operation).catch(() => {}); held(); }
    if (!operation || operation.terms?.protocol?.jobId !== previous.rfqJobId) held();
    const own = issued(operation, payload);
    if (own.rfqJobId !== previous.rfqJobId) held();
    return own;
  }
  const purchase = await lanePurchase(source, purchases, payload);
  if (!purchase) held();
  const { operation, jobId, retained, lane } = purchase;
  if (retained.stage !== 'broadcast-accepted' || retained.lane !== lane || retained.signedTransaction.hash !== retained.hash) held();
  const own = issued(operation, payload);
  if (operation.terms.protocol.jobId !== jobId || own.createHash !== retained.hash) held();
  return own;
}

const closed = (own, causeCode) => ({ ...own, stage: 'key-closed', code: REFUSED, causeCode });
const refusal = ({ code, causeCode, operationId, requestHash }) => ({
  code, causeCode, operationId, requestHash, message: 'The wallet closed this payment before calling its transaction key.',
});

function withLocks(journal, { lane, key }, work) {
  return journal.withWalletLock(lane, () => journal.withWalletLock(key, work));
}

/**
 * Ends the payment of `operation` that readEarlierHandoff names without its content, while its key row shows that the key was never called.
 * Under the payer and key locks the closed row is saved and read back first, so no process can call the key for that request any more. Then the
 * source refuses its terms. Resolves false for any other row, a signed copy at its number or a source that does not send its own payments.
 */
export async function closeUncalledPayment(source, store, operation, handedHash) {
  const { journal } = source, { id: operationId, terms: { buyer, seller, price }, state: { protocol } } = operation;
  if (typeof source.rpc !== 'function' || !keepsKeyRows(journal, store)) return false;
  const [[key, row] = [], ...more] = (await journal.entries()).filter(([name, value]) => name.startsWith(PAYMENT_KEY_PREFIX) && value?.operationId === operationId);
  const createHash = protocol?.agreement?.anchorReceipt?.transactionRef?.value, { requestHash, nonce, call, causeCode } = row ?? {};
  if (more.length || !createHash || !/^[0-9a-f]{64}$/.test(requestHash) || [handedHash, protocol.nativePaymentRequestHash].some(hash => hash !== undefined && hash !== requestHash)) return false;
  const own = { operationId, createHash, requestHash, nonce }, ended = knownPaymentCause(causeCode) && same(row, closed(own, causeCode));
  if (!ended && !same(row, { ...own, stage: 'prepared' }) && !(same(row, { ...own, call }) && uncalledRequest(call, requestHash, nonce))) return false;
  // The original time is not known. The key row and the source's refusal are both bound to the terms alone.
  const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs, nonce, timestamp: 1, encoding: 'os-string' });
  if (paymentLane(source, payload.content)?.key !== key) return false;
  const unissued = () => journal.withWalletLock(key, async () => {
    if (!same(await journal.get(key), row) || !await noPaymentCopy(source, { from: buyer.wallet, payload, operationId })) return false;
    if (!ended) await save(journal, key, closed(own, 'buyer_cancelled'));
    return true;
  });
  return (await source.cancelNativeTransfer({ address: buyer.wallet, operationId, payload, unissued })).cancelled === true;
}

// Both wallet replay and the passive reader require the same closed request under both locks.
async function readClosed(source, payload, key, own, row, retained) {
  if (!knownPaymentCause(row?.causeCode) || !same(row, closed(own, row.causeCode))
    || !await noCopies(source, payload, own.operationId) || !same(await source.journal.get(key), row)) held();
  checkPaymentEvents(source.journal, own, retained);
  return refusal(row);
}

// Only the exact uncalled request can close or return to preparation. A late call must still match its original request id.
async function finish(source, purchases, payload, attempt, causeCode) {
  const { journal } = source, { key, own, taken } = attempt;
  return withLocks(journal, attempt, async () => {
    const row = await journal.get(key);
    if (attempt.keyCallBegun || !same(row, taken) || !uncalledRequest(row.call, own.requestHash, own.nonce)
      || !await noCopies(source, payload, own.operationId) || !same(await owner(source, purchases, payload, own), own)
      || !same(await journal.get(key), taken)) return null;
    checkPaymentEvents(journal, own);
    if (retryable.has(causeCode)) {
      await save(journal, key, { ...own, stage: 'prepared' });
      return null;
    }
    const final = closed(own, causeCode);
    if (signingReadFailed()) {
      await journal.compareAndPut(key, taken, final, [attempt.lane, key]);
      if (!same(await journal.get(key), final)) held();
    } else await save(journal, key, final);
    checkPaymentEvents(journal, own);
    return refusal(final);
  });
}

function checkMissingRfqKey({ journal, pins }, content, payload) {
  const { payer, to, amountOs, nonce } = nativeTransferTerms(content);
  let hash;
  checkPaymentEvents(journal, null, { pins, payer, check(status, requestHash, observation, unsigned) {
    // Supersession alone does not prove that the source's retained payments ended.
    const resolved = status === 'superseded' && observation?.nativeLaneResolved === true;
    if (!ENDED.has(status) && !resolved && unsigned !== true) held();
    // A direct key call has only the content. RFQ handoffs always use the OS-string payload.
    hash ??= requestHashOf(payload ?? buildNativeTransferPayload({ from: payer, to, amountOs, nonce, timestamp: content.timestamp, encoding: 'os-string' }));
    if (requestHash === hash) held();
  } });
}

async function take(source, purchases, payload, takeRefusal) {
  const { journal } = source, where = paymentLane(source, payload.content);
  if (!where) return null;
  const { key } = where;
  if (await journal.get(key) == null) {
    const order = (purchases && await lanePurchase(source, purchases, payload))?.operation, protocol = order?.state?.protocol ?? {};
    // A settled or cancelled order keeps only its own payment held. Every other status can still have that payment open.
    if (Object.hasOwn(protocol, 'nativePaymentRequestHash') && (!ENDED.has(order.status)
      || protocol.nativePaymentRequestHash === requestHashOf(payload))) held();
    checkMissingRfqKey(source, payload.content, payload);
    return null;
  }
  if (!registeredJournal(journal)) held();
  return withLocks(journal, where, async () => {
    const previous = await journal.get(key);
    const own = await owner(source, purchases, payload, previous);
    if (previous?.stage === 'key-closed') {
      return { refusal: await readClosed(source, payload, key, own, previous) };
    }
    if (!same(previous, { ...own, stage: 'prepared' })) held();
    if (checkPaymentEvents(journal, own).shared) {
      if (!await noCopies(source, payload, own.operationId) || !same(await owner(source, purchases, payload, own), own)
        || !same(await journal.get(key), previous)) held();
      checkPaymentEvents(journal, own);
    }
    const call = { stage: 'request-taken', requestId: randomUUID(), requestHash: own.requestHash, nonce: own.nonce };
    const taken = { ...own, call };
    const refusal = takeRefusal?.();
    if (refusal) return { refusal };
    await save(journal, key, taken);
    return { ...where, own, taken };
  });
}

function holdError(error) {
  if (error?.code === 'journal-busy') {
    return { code: 'paid_approval_used', message: 'The wallet journal is busy. The payment outcome is open. Check the original purchase when the journal is available and do not pay again.' };
  }
  const message = error?.details?.paymentReadersRequired
    ? openOutcome + ' The host must compose createProtocolPurchases on this wallet journal with live ops and coordinates.'
    : openOutcome;
  return { code: 'paid_approval_used', message };
}

// Only a verified key closure supplies REFUSED. Other provider codes can reach the caller without that proof.
export async function duringPayment(source, purchases, request, send, recordCause, takeRefusal) {
  const payload = request?.params?.[0];
  if (request?.method !== 'sendTransaction' || payload?.content?.type !== 'native') return send();
  try { requirePaymentPair(source.journal); }
  catch (error) { return { success: false, data: null, error: { code: error.code, message: error.message } }; }
  let attempt, requestHash;
  try {
    requestHash = requestHashOf(payload);
    attempt = await take(source, purchases, payload, takeRefusal);
  } catch (error) {
    const answer = { success: false, data: null, error: holdError(error) };
    // This journal read can fail before the SDK session records the private cause.
    if (error?.code === 'journal-integrity') recordCause?.(answer, error);
    return answer;
  }
  if (attempt?.refusal) return { success: false, data: null, error: attempt.refusal };
  let answer = await active.run({ attempt, payload, requestHash }, send);
  if (answer?.error?.code === REFUSED) return { success: false, data: null, error: { code: 'sdk_error', message: 'Check the original payment.' } };
  if (answer?.success !== false) return answer;
  // Keep the session envelope's identity for its private cause. A frozen provider answer needs a copy.
  if (Object.isFrozen(answer)) answer = { ...answer };
  const code = signingReadFailed() && !knownPaymentCause(answer.error?.code) ? 'upstream_unavailable' : answer.error?.code;
  if (/nothing was (signed|sent)/i.test(answer.error?.message)) {
    const message = code === 'payment_time_too_short' ? paymentSignTooShortMessage() + ' ' + openOutcome : openOutcome;
    answer.error = { ...answer.error, message };
  }
  if (!attempt || answer.data != null || (!knownPaymentCause(code) && !retryable.has(code))) return answer;
  try {
    const error = await finish(source, purchases, payload, attempt, code);
    if (error) answer.error = error;
  } catch (error) {
    if (error?.code === 'paid_approval_used') answer.error = holdError(error);
  }
  return answer;
}

// Both direct and scoped wallet calls check the same row. The last synchronous admission still runs at the key.
export async function paymentKeyCall(source, content, check, start, observed) {
  requirePaymentPair(source.journal);
  const { journal } = source, { attempt, payload, requestHash } = active.getStore() ?? {}, where = paymentLane(source, content);
  // Changed content has another lane. Its own check names the reason, and the key stays unused either way.
  if (!where || (attempt && attempt.key !== where.key)) { check(); held(); }
  return journal.withWalletLock(where.key, async () => {
    const row = await journal.get(where.key);
    if (!attempt) {
      if (row != null) held();
      checkMissingRfqKey(source, content, payload);
      // Without a prepared key row the purchase still owns the exact handoff request.
      if (observed && payload) observed.checkPayment = operation => {
        const own = binding(operation, payload);
        if (own.requestHash !== requestHash || own.nonce !== content.nonce || payload.content.timestamp !== content.timestamp
          || !same(nativeTransferTerms(payload.content), nativeTransferTerms(content))) held();
        checkPaymentEvents(journal, own);
      };
      // A call while the purchase still awaits its guard must remain visible to the guard issuer.
      if (observed?.retained && registeredJournal(journal)) {
        check();
        if (observed.beforePaymentGuard) await save(journal, where.key, { stage: 'key-called' });
      }
      return start();
    }
    if (attempt.keyCallBegun || !same(row, attempt.taken) || !uncalledRequest(row.call, attempt.own.requestHash, content.nonce)) held();
    if (observed) observed.paymentKey = attempt.own;
    check();
    // The checked content is the one the key signs. Its hash and reference block let the shared proof end a call that left no signed record.
    const { reference_block: referenceBlock } = content, contentJson = JSON.stringify(content);
    const bytes = Number.isSafeInteger(referenceBlock) && referenceBlock >= 0
      ? { requestId: row.call.requestId, hash: sha256Hex(contentJson), referenceBlock, contentJson } : {};
    attempt.keyCallBegun = true;
    await save(journal, where.key, { ...attempt.own, stage: 'key-called', ...bytes });
    return start();
  });
}

// The passive guard reader already revalidates the purchase, coordinates and issuance around this read.
export async function retainedRefusal(source, operation, coords, events) {
  try {
    if (!registeredJournal(source.journal)) return null;
    const own = issued(operation, coords.payload), where = paymentLane(source, coords.payload.content);
    return await withLocks(source.journal, where, async () => {
      const row = await source.journal.get(where.key);
      return readClosed(source, coords.payload, where.key, own, row, { coords, events });
    });
  } catch { return null; }
}
