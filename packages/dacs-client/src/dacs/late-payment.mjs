// Look up open payments first. A paused lookup can finish its late report
// across a restart. Starting that report consumes the saved lookup.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { answeredHandoffEntry, commandExpectation, reaskHeldBack, REASK_GAP_MS, routeEntries, savedAnswer, savedCommandBody, stillUndecided } from './delegated-commands.mjs';
import { refusedResumeScope } from './payment-resume-retry.mjs';
import { sessionRequestKey } from './seller-session-records.mjs';

const payments = DACS_SELLER_HTTP_PATHS.payments;

function* matching(p, payload) {
  const text = canonicalize(payload);
  for (const [id, entry] of routeEntries(p, payments)) {
    const body = savedCommandBody(entry);
    if (canonicalize(body.body.payload) === text) yield { id, entry, body };
  }
}

// Check every ask of these bytes, including resumes and earlier request IDs.
// Check again on the current row in the transaction recording the late send.
export function assertLatePaymentDue(p, payload, time) {
  const pause = p.paymentProgress;
  for (const { id, entry } of matching(p, payload)) {
    const record = p.sellerRequests?.[sessionRequestKey(id)];
    if (pause?.requestId === id && pause.pause >= REASK_GAP_MS && time < pause.received + pause.pause) throw stillUndecided();
    if ((record?.undecided || entry.refusal?.status === 429) && time >= record?.sentAt && time - record.sentAt < REASK_GAP_MS) throw stillUndecided();
  }
}

export async function reportLate(pipe, payload, timeoutMs, selected, { now, minimum, admit, remember, paymentOpen }) {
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
    if (answer.refusal?.status === 429) pause(lookup);
    return answer;
  }

  assertLatePaymentDue(p, payload, now());
  if (selected !== null) {
    const first = p.delegatedCommandHandoffs[selected].reaskOf ?? selected, held = reaskHeldBack(p, first, now());
    if (held) return savedAnswer(held);
    if (!(p.paymentProgress?.lateAfterLookup && p.paymentProgress.requestId === selected)) {
      const found = await readPaymentBack(p, payload, ask, exhausted);
      if (found && !paymentOpen(found)) return found;
    }
  } else selected = admit();
  const entry = holder.get().state.protocol.delegatedCommandHandoffs[selected];
  return savedAnswer(await ask(entry, savedCommandBody(entry), false));
}

// Missing commands and replay refusals leave the search open. Invalid proofs fail it.
async function readPaymentBack(p, payload, ask, exhausted) {
  let unknown;
  for (const { entry, body } of matching(p, payload)) {
    try {
      const read = await ask(entry, body, true);
      if (!refusedResumeScope(p, read)) return savedAnswer(read);
    } catch (error) {
      if (error === exhausted) throw error;
      if (error?.code !== 'seller_command_answer_invalid' && error?.code !== 'peer_request_replayed') throw error;
      if (error.details?.undecided || error.details?.unsignedStatus === 429) throw error;
      unknown = error;
    }
  }
  if (unknown?.code === 'seller_command_answer_invalid' && unknown.details?.unsignedStatus === undefined) throw unknown;
  return null;
}
