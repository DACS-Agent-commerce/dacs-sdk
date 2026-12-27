// Look up open payments first. A paused lookup can finish its late report
// across a restart. Starting that report consumes the saved lookup.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { answeredHandoffEntry, commandExpectation, reaskHeldBack, REASK_GAP_MS, refusedWithoutResult, routeEntries, savedAnswer, savedCommandBody, stillUndecided } from './delegated-commands.mjs';
import { refusedResumeScope } from './payment-resume-retry.mjs';
import { SellerHttpsConnectorError } from './seller-https-connector.mjs';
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

// A verified delivery has its own retained answer for readback. Otherwise only
// a lost exchange or an undecided payment can leave the ready pointer in use.
export function mayUseReadyAnswer(protocol, error) {
  if (protocol.delivery) return false;
  if (error instanceof SellerHttpsConnectorError) return ['network', 'timeout', 'tls'].includes(error.causeCode);
  if (!(error instanceof OperationError)) return false;
  const { status, unsignedStatus, undecided } = error.details ?? {};
  if (status !== undefined) return status === 503 && error.code === 'operation_uncertain';
  return error.code === 'seller_command_answer_invalid' && ([500, 502, 504].includes(unsignedStatus)
    || (unsignedStatus === 503 && undecided === true));
}

export async function reportLate(pipe, payload, timeoutMs, selected, { now, minimum, admit, remember, rebase, paymentOpen }) {
  const { holder, client, failures } = pipe, p = holder.get().state.protocol;
  const deadline = performance.now() + timeoutMs;
  let firstAsk = true;
  const exhausted = stillUndecided();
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
    const answer = answeredHandoffEntry({ ...entry, refusal: undefined }, sent.request, sent.bodyBytes, sent.status);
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
  if (held && heldEvidence(held)) return savedAnswer(held);
  assertLatePaymentDue(p, payload, time);
  let found;
  if (selected !== null) {
    if (held) return savedAnswer(held);
    if (!(p.paymentProgress?.lateAfterLookup && p.paymentProgress.requestId === selected)) {
      found = await readPaymentBack(p, payload, ask, exhausted);
      if (found && !paymentOpen(found)) return found;
    }
  } else selected = admit();
  const entry = holder.get().state.protocol.delegatedCommandHandoffs[selected];
  try { return savedAnswer(await ask(entry, savedCommandBody(entry), false)); }
  catch (error) {
    if (mayUseReadyAnswer(p, error) && found?.delivery?.status === 'delivery-ready' && found.delivery.evidencePublication === 'held-readback-only'
      && found.signedProjection) return found;
    throw error;
  }
}

// A signed 409 for a replay or a closed payment context gives the lookup no payment result.
const lookupWithoutResult = (error) => error?.code === 'peer_request_replayed'
  || (error?.details?.status === 409 && refusedWithoutResult(payments, { status: 409, error: error.code }));

// Missing commands and refusals without a result leave the search open. Invalid proofs fail it.
async function readPaymentBack(p, payload, ask, exhausted) {
  let unknown;
  for (const { entry, body } of matching(p, payload)) {
    try {
      const read = await ask(entry, body, true);
      if (!refusedResumeScope(p, read)) return savedAnswer(read);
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
