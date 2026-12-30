import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { requestHashOf } from '../client-errors.mjs';
import { checkPaymentEvents, held, noCopies, openOutcome } from './payment-proof.mjs';
import { HOST_STOP_CODES } from '../host-stop.mjs';
import { paymentSignTooShortMessage } from './approval-hold.mjs';
import { nativeTransferTerms } from './devnet-native-transport.mjs';
import { requirePaymentPair } from './not-sent-refusal.mjs';
import { createJournals, registeredJournal } from './journal-identity.mjs';
import { signingReadFailed, uncalledRequest } from './key-calls.mjs';
import { paymentLane, REFUSED } from './payment-key-end.mjs';
import { walletLane, walletLaneKey } from './wallet-lane.mjs';

const causes = new Set(['payload_mismatch', 'upstream_unavailable', 'sdk_error', ...HOST_STOP_CODES]);
const retryable = new Set(['user_rejected', 'busy', 'locked', 'stale_plan', 'network_binding_unavailable',
  'paid_approval_height', 'paid_approval_mismatch', 'tp1_authority_timeout', 'effect_pass_required']);
// The saved order statuses that prove how a payment ended.
const ENDED = new Set(['settled_verified', 'cancelled']);
const active = new AsyncLocalStorage();

function binding(operation, payload) {
  const protocol = operation?.state?.protocol;
  const operationId = operation?.id, createHash = protocol?.agreement?.anchorReceipt?.transactionRef?.value;
  if (operation?.status !== 'payment_handoff' || !operationId || !createHash || operation.terms.buyer.wallet !== payload.content.from) held();
  return { operationId, createHash, requestHash: requestHashOf(payload), nonce: payload.content.nonce };
}

async function save(journal, key, row) {
  await journal.put(key, row);
  if (!same(await journal.get(key), row)) held();
}

// Called only while issuing the original guard. A retry of that step may find its own prepared row.
export async function armPayment(source, store, operation, coords) {
  const { journal } = source;
  if (!registeredJournal(journal) || !registeredJournal(store) || createJournals(store, journal).stores.length !== 1) return {};
  requirePaymentPair(journal);
  const { payload, payloadHash, expectedNonce, from, target, amountOs } = coords;
  const terms = nativeTransferTerms(payload.content), where = paymentLane(source, payload.content);
  const own = binding(operation, payload);
  if (!where || coords.operationId !== own.operationId || own.requestHash !== payloadHash || own.nonce !== expectedNonce
    || expectedNonce !== coords.nonceFence + 1 || terms.payer !== from
    || terms.to !== target || terms.amountOs !== amountOs || operation.state.protocol.nativePaymentLaneIssued) held();
  const prepared = { ...own, stage: 'prepared' };
  await journal.withWalletLock(where.key, async () => {
    const row = await journal.get(where.key);
    if (row == null) await save(journal, where.key, prepared);
    else if (!same(row, prepared)) held();
  });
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

async function owner(source, purchases, payload) {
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

// Both wallet replay and the passive reader require the same closed request under both locks.
async function readClosed(source, payload, key, own, row, retained) {
  if (!causes.has(row?.causeCode) || !same(row, closed(own, row.causeCode))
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
      || !await noCopies(source, payload, own.operationId) || !same(await owner(source, purchases, payload), own)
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

async function take(source, purchases, payload, takeRefusal) {
  const { journal } = source, where = paymentLane(source, payload.content);
  if (!where) return null;
  const { key } = where;
  if (await journal.get(key) == null) {
    const order = (purchases && await lanePurchase(source, purchases, payload))?.operation, protocol = order?.state?.protocol ?? {};
    // A settled or cancelled order keeps only its own payment held. Every other status can still have that payment open.
    if (Object.hasOwn(protocol, 'nativePaymentRequestHash') && (!ENDED.has(order.status)
      || protocol.nativePaymentRequestHash === requestHashOf(payload))) held();
    return null;
  }
  if (!registeredJournal(journal)) held();
  return withLocks(journal, where, async () => {
    const own = await owner(source, purchases, payload);
    const previous = await journal.get(key);
    if (previous?.stage === 'key-closed') {
      return { refusal: await readClosed(source, payload, key, own, previous) };
    }
    if (!same(previous, { ...own, stage: 'prepared' })) held();
    if (checkPaymentEvents(journal, own).shared) {
      if (!await noCopies(source, payload, own.operationId) || !same(await owner(source, purchases, payload), own)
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
  const code = signingReadFailed() && !causes.has(answer.error?.code) ? 'upstream_unavailable' : answer.error?.code;
  if (/nothing was (signed|sent)/i.test(answer.error?.message)) {
    const message = code === 'payment_time_too_short' ? paymentSignTooShortMessage() + ' ' + openOutcome : openOutcome;
    answer.error = { ...answer.error, message };
  }
  if (!attempt || answer.data != null || (!causes.has(code) && !retryable.has(code))) return answer;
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
