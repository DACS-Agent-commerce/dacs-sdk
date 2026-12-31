// Look up open payments first. A paused lookup can finish its late report
// across a restart. Starting that report consumes the saved lookup.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError, SellerHttpsConnectorError } from '../client-errors.mjs';
import { answeredHandoffEntry, commandExpectation, reaskHeldBack, REASK_GAP_MS, refusedWithoutResult, routeEntries, savedAnswer, savedCommandBody, selectedEffectEntry, stillUndecided } from './delegated-commands.mjs';
import { refusedResumeScope } from './payment-resume-retry.mjs';
import { sessionRequestKey } from './seller-session-records.mjs';

const payments = DACS_SELLER_HTTP_PATHS.payments;
// A saved progress pause from an earlier buyer also has a thirty-second ceiling.
const latePause = (mark) => Math.min(mark.pause, 30_000);

function* matching(p, payload) {
  const text = canonicalize(payload);
  for (const [id, entry] of routeEntries(p, payments)) {
    const body = savedCommandBody(entry);
    if (canonicalize(body.body.payload) === text) yield { id, entry, body };
  }
}

// A clock set back restarts the wait from now, never drops it to zero or extends it past its length.
function remainingWait(start, duration, time) {
  if (!Number.isSafeInteger(start)) return 0;
  return time < start ? duration : Math.max(0, duration - (time - start));
}

// Returns the rebased pause and send times when the clock moved behind a saved wait, else null.
export function rebaseLatePayment(p, payload, time) {
  const pause = p.paymentProgress;
  let paymentProgress, sellerRequests, first;
  for (const { id, entry } of matching(p, payload)) {
    if (!entry.refusedUnsent) first ??= entry.reaskOf ?? id;
    if (pause?.requestId === id && pause.pause >= REASK_GAP_MS && Number.isSafeInteger(pause.received) && time < pause.received) {
      paymentProgress = { ...pause, pause: latePause(pause), received: time };
    }
    const key = sessionRequestKey(id), record = p.sellerRequests?.[key];
    if ((record?.undecided || entry.refusal?.status === 429 || heldEvidence(entry)) && Number.isSafeInteger(record?.sentAt) && time < record.sentAt) {
      sellerRequests ??= { ...p.sellerRequests };
      sellerRequests[key] = { ...record, sentAt: time };
    }
  }
  // Keep the same gap for all linked sends after a signed answer without a result.
  if (first) reaskHeldBack(sellerRequests ? { ...p, sellerRequests } : p, first, time, (records) => { sellerRequests = records; });
  if (!paymentProgress && !sellerRequests) return null;
  return { ...(paymentProgress ? { paymentProgress } : {}), ...(sellerRequests ? { sellerRequests } : {}) };
}

const heldEvidence = entry => entry.answer?.result.answer?.delivery?.status === 'delivery-ready'
  && entry.answer.result.answer.delivery.evidencePublication === 'held-readback-only';

// Check every ask of these bytes, including resumes and earlier request IDs.
// Check again on the current row in the transaction recording the late send.
export function assertLatePaymentDue(p, payload, time) {
  const pause = p.paymentProgress;
  for (const { id, entry } of matching(p, payload)) {
    const record = p.sellerRequests?.[sessionRequestKey(id)];
    if (pause?.requestId === id && pause.pause >= REASK_GAP_MS && remainingWait(pause.received, latePause(pause), time) > 0) throw stillUndecided();
    if ((record?.undecided || entry.refusal?.status === 429 || heldEvidence(entry)) && remainingWait(record?.sentAt, REASK_GAP_MS, time) > 0) throw stillUndecided();
  }
}

// A verified delivery has its own retained answer for readback.
// A local wait also carries an unsigned 503 even though nothing was sent.
export function mayUseReadyAnswer(protocol, error) {
  if (protocol.delivery) return false;
  if (error instanceof SellerHttpsConnectorError) return ['network', 'timeout', 'tls'].includes(error.causeCode);
  // Keep the review hint even when a lookup offered an unfinished delivery for readback.
  if (!(error instanceof OperationError) || error.retryLateReport === 'seller-review') return false;
  const { status, unsignedStatus, withheldLookup } = error.details ?? {};
  if (status !== undefined) return status === 503 && error.code === 'operation_uncertain';
  return error.code === 'seller_command_answer_invalid' && Number.isFinite(unsignedStatus)
    && !error.localWait && !withheldLookup;
}

export async function reportLate(pipe, payload, timeoutMs, selected, options, retry) {
  const { now, minimum, admit, remember, rebase, paymentOpen } = options;
  const { holder, client, failures } = pipe, operation = holder.get(), p = operation.state.protocol;
  const deadline = retry?.deadline ?? performance.now() + timeoutMs;
  let firstAsk = !retry;
  const exhausted = retry?.error ?? stillUndecided();
  const pause = (lookup) => remember({ requestId: selected, received: now(), pause: REASK_GAP_MS, lookup, ...(lookup ? { lateAfterLookup: true } : {}) });
  async function ask(entry, body, lookup) {
    const remaining = firstAsk ? timeoutMs : Math.floor(deadline - performance.now());
    if (remaining < minimum) throw exhausted;
    firstAsk = false;
    let sent;
    try {
      sent = await failures.send(() => client.command({ body, expected: commandExpectation(holder.get().state.protocol, body), timeoutMs: remaining,
        ...(lookup ? { replayOnly: true } : { late: true }) }));
    } catch (error) {
      if (error?.details?.undecided || error?.details?.unsignedStatus === 429) pause(lookup);
      throw error;
    }
    const answer = answeredHandoffEntry({ ...entry, refusal: undefined }, sent.request, sent.bodyBytes, sent.status, operation);
    // A late answer may be the first evidence hold. Its command keeps the original handoff.
    if (answer.refusal?.status === 429 || (!lookup && heldEvidence(answer) && !heldEvidence(entry))) pause(lookup);
    return answer;
  }

  const time = now(), rebased = rebaseLatePayment(p, payload, time);
  if (rebased) {
    rebase?.(rebased, time);
    throw stillUndecided();
  }
  const first = selected === null ? null : p.delegatedCommandHandoffs[selected].reaskOf ?? selected;
  const held = first && reaskHeldBack(p, first, time);
  if (held && heldEvidence(held)) return savedAnswer(held, operation);
  assertLatePaymentDue(p, payload, time);
  let found;
  if (selected !== null) {
    if (held) return savedAnswer(held, operation);
    if (!(p.paymentProgress?.lateAfterLookup && p.paymentProgress.requestId === selected)) {
      found = await readPaymentBack(p, payload, ask, exhausted, operation);
      if (found && !paymentOpen(found)) return found;
    }
  } else selected = admit();
  const entry = holder.get().state.protocol.delegatedCommandHandoffs[selected];
  try { return savedAnswer(await ask(entry, savedCommandBody(entry), false), operation); }
  catch (error) {
    if (mayUseReadyAnswer(p, error) && found?.delivery?.status === 'delivery-ready' && found.delivery.evidencePublication === 'held-readback-only'
      && found.signedProjection) return found;
    // Only the report itself can invite another lookup and send. Keep the original refusal if time runs out.
    if (!mayUseReadyAnswer(p, error) || error.code !== 'seller_command_answer_invalid' || error.details?.unsignedStatus !== 408 || error.dispatched === false
      || p.sellerSuspension || entry.stage !== 'pending') throw error;
    error.retryLateReport = 'unsigned-408';
    pipe.lateRetries ??= 0;
    if (pipe.lateRetries >= 4 || deadline - performance.now() < REASK_GAP_MS + minimum) throw error;
    pipe.lateRetries++;
    await new Promise((resolve) => { setTimeout(resolve, REASK_GAP_MS); });
    if (deadline - performance.now() < minimum) throw error;
    await options.reload();
    const current = holder.get().state.protocol, saved = current.delegatedCommandHandoffs?.[selected];
    if (current.sellerSuspension || current.delivery || saved?.stage !== 'pending' || saved.bodyB64 !== entry.bodyB64
      || selectedEffectEntry(current, payments, payload) !== selected) throw error;
    return reportLate(pipe, payload, timeoutMs, selected, options, { deadline, error });
  }
}

// A signed 409 for a replay or a closed payment context gives the lookup no payment result.
const lookupWithoutResult = (error) => error?.code === 'peer_request_replayed'
  || (error?.details?.status === 409 && refusedWithoutResult(payments, { status: 409, error: error.code }));

// Missing commands and refusals without a result leave the search open. Invalid proofs fail it.
async function readPaymentBack(p, payload, ask, exhausted, operation) {
  let unknown;
  for (const { entry, body } of matching(p, payload)) {
    try {
      const read = await ask(entry, body, true);
      if (!refusedResumeScope(p, read)) return savedAnswer(read, operation);
    } catch (error) {
      if (error === exhausted) throw error;
      if (error?.code !== 'seller_command_answer_invalid' && !lookupWithoutResult(error)) throw error;
      if (error.details?.undecided || error.details?.unsignedStatus === 429 || error.details?.status === 429) throw error;
      unknown = error;
    }
  }
  if (unknown?.code === 'seller_command_answer_invalid' && unknown.details?.unsignedStatus === undefined) throw unknown;
  return null;
}
