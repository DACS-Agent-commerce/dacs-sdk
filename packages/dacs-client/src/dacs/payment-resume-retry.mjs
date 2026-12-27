// A buyer act can repeat the saved command or link one successor. Only the seller can admit a send.
import { randomUUID } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { answeredHandoffEntry, assertResumeRoom, commandExpectation, delegatedCommandBody, mayHaveReachedSeller, pendingHandoffEntry, requestOutlived, savedCommandBody, stillUndecided } from './delegated-commands.mjs';
import { resumeHead, sendingAt, unanswered } from './delegated-payment-resume.mjs';
import { EXPLICIT_RESUME_REQUIRED } from './seller-http.mjs';

// A refusal of the resume's scope leaves its original unanswered payment open for a late report.
export function refusedResumeScope(p, entry) {
  const report = p.delegatedCommandHandoffs[entry.resumeOf];
  return entry.refusal?.status === 403 && entry.refusal.error === 'session_scope_refused' && report && unanswered(report);
}
const payments = DACS_SELLER_HTTP_PATHS.payments;

// Only the temporary suspension of an unanswered report can give way to a late report.
// A signed suspension, a host stop and a different purchase action keep their own gates.
export function pendingResume(p, time) {
  const suspension = p?.sellerSuspension;
  if (suspension?.cause !== EXPLICIT_RESUME_REQUIRED || suspension.path !== payments) return;
  const [id, head] = resumeHead(p) ?? [];
  if (!head || head.resumeSuspension.id !== suspension.id || !unanswered(head) || sendingAt(head, time)) return;
  const report = p.delegatedCommandHandoffs[head.resumeOf];
  if (report && unanswered(report)) return [id, head];
}

export function resumeGuidance(p, time, ended) {
  const [, head] = pendingResume(p, time) ?? [];
  if (!head) return;
  if (ended(p) <= time) return 'The approval window has closed. Call protocolRecheck without an id to check delivery. The seller may accept a late report for a prepared delivery. If delivery was withheld, contact the seller. Do not pay again.';
  const action = head.resumeReadback === 'included' ? 'ask for the receipt' : 'check the saved request and retry delivery if the seller allows it';
  return `Call protocolRecheck with resumeSuspensionId set to sellerSuspension.id to ${action}. A check without an id only reads back the delivery. Do not pay again.`;
}

/** Whether the command `body` is, by its hash, an unanswered resume that `p` keeps. */
export function savedResume(p, body) {
  const entry = p.delegatedCommandHandoffs?.[body.requestId];
  return Boolean(entry?.resumeOf) && unanswered(entry) && entry.bodyHash === body.bodyHash;
}

/** Whether the new command `body` repeats the payment report of the last resume `p` keeps, which is still unanswered. */
export function repeatsResume(p, body) {
  const [, head] = resumeHead(p) ?? [];
  return Boolean(head) && unanswered(head) && canonicalize(savedCommandBody(head).body) === canonicalize(body.body);
}

// The buyer still holds the same act and uses the same authenticated CREATE scope. The admission
// transaction consumes the restored suspension and reserves the command with its in-flight mark.
function linkResume(holder, records, priorId, prior, inFlight) {
  const p = holder.get().state.protocol, { resumeOf, explicitResumeScope, resumeSuspension } = prior;
  const body = delegatedCommandBody(p, randomUUID(), payments, savedCommandBody(prior).body.payload);
  assertResumeRoom(p, null, body);
  records.resume(resumeSuspension.id, { path: DACS_SELLER_SESSION_PATHS.commands, body,
    entry: (row) => ({ ...pendingHandoffEntry(row.state.protocol, body), resumeOf, explicitResumeScope, resumeSuspension, retryOf: priorId, inFlight }) });
  return [body.requestId, holder.get().state.protocol.delegatedCommandHandoffs[body.requestId]];
}

// A pending report's resume is looked up first. A missing command can still be sent under its
// saved ID. A lookup alone can never cause a new admission. Share one deadline across the act.
async function exchangeResume({ holder, failures, client }, requestId, entry, retry, timeout, minimum) {
  const p = holder.get().state.protocol, end = performance.now() + timeout;
  let first = true;
  const send = (target, lookup = false) => {
    const body = savedCommandBody(target), timeoutMs = first ? timeout : Math.floor(end - performance.now());
    if (timeoutMs < minimum) throw stillUndecided();
    first = false;
    return failures.send(() => client.command({ body, expected: commandExpectation(p, body), timeoutMs,
      ...(lookup ? { replayOnly: true } : { explicitResumeScope: target.explicitResumeScope }) }));
  };
  if (!mayHaveReachedSeller(p, requestId)) return send(entry);
  const pending = unanswered(p.delegatedCommandHandoffs[entry.resumeOf]);
  if (pending) {
    try { return await send(entry, true); } catch (error) {
      if (error?.details?.unsignedStatus !== 503) throw error;
    }
  }
  try { return await send(entry); } catch (error) {
    if (!requestOutlived(error)) throw error;
    if (!pending) {
      try { return await send(entry, true); } catch (lookup) {
        if (lookup?.details?.unsignedStatus !== 503) throw lookup;
      }
    }
    if (!error.details?.peerExpired || end - performance.now() < minimum) throw error;
    return send(retry());
  }
}

// An act keeps its original deadline and in-flight mark across a linked admission.
// Save the unresolved predecessor first so a stop between writes leaves the buyer a suspension.
export async function sendPaymentResume(pipe, requestId, entry, { saveEntry, finishAnswer, timeout, minimum, closed }) {
  const { holder, requestRecords } = pipe;
  let restored = false;
  function restore() {
    if (!restored) saveEntry(requestId, { unresolved: true }, true, 'protocol_seller_resume_unresolved');
    restored = true;
  }
  function retry() {
    const refusal = closed(entry);
    if (refusal) throw refusal;
    restore();
    [requestId, entry] = linkResume(holder, requestRecords, requestId, entry, entry.inFlight);
    restored = false;
    return entry;
  }
  let sent, change, withheld;
  try {
    const ended = closed(entry);
    if (ended) throw ended;
    sent = await exchangeResume(pipe, requestId, entry, retry, timeout, minimum);
    const { request, wireBodyHash, answer, refusal } = answeredHandoffEntry(entry, sent.request, sent.bodyBytes, sent.status);
    withheld = refusal?.cause === EXPLICIT_RESUME_REQUIRED;
    if (refusal && !withheld && !['session_scope_refused', 'seller_session_request_conflict'].includes(refusal.error)) {
      throw new OperationError(refusal.error, refusal.message, { status: refusal.status });
    }
    change = { request, wireBodyHash, answer, ...(refusal ? { refusal } : {}), ...(withheld ? { refusedUnsent: true } : {}), stage: 'answered' };
  } catch (error) {
    restore();
    throw closed(entry) || error;
  }
  return finishAnswer(sent, requestRecords, saveEntry(requestId, change, withheld));
}
