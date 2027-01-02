import { OperationError } from '../client-errors.mjs';

// The one signal that a refused request never reached its transport. Internal: not exported by the package. The wallet's
// effect gate marks the seller host's local admission refusal, which it throws before it invokes the transport; the effect
// boundary and the native transport read the mark through whatever wrappers the error passed on its way up, so they record that
// stage withheld, not unknown. Every other gate refusal stays unmarked.

// The deepest cause link a reader follows.
const MAX_CAUSE_DEPTH = 8;
const notSent = new WeakSet();

/** Marks `error`, a refusal thrown before the transport was invoked, as not sent, and returns it. */
export function markNotSent(error) {
  if (error !== null && typeof error === 'object') notSent.add(error);
  return error;
}

/** The first marked link of `error` and its `cause` chain, followed for at most eight links, or undefined when none is marked. */
export function notSentRefusal(error) {
  for (let link = error, depth = 0; link !== null && typeof link === 'object' && depth < MAX_CAUSE_DEPTH; link = link.cause, depth++) {
    if (notSent.has(link)) return link;
  }
  return undefined;
}

/** Whether `error` or a link of its `cause` chain (at most eight links) was marked by markNotSent. */
export const wasNotSent = (error) => notSentRefusal(error) !== undefined;

// Only the issued object being saved by this pass can pair a counted intent with its lane.
const reopening = new WeakSet();
export const savingReopen = (value) => reopening.has(value);

export function requirePaymentPair(journal) {
  if (typeof journal.putPaymentPair !== 'function') throw new OperationError('journal_error', 'native payment dispatch requires an atomic journal pair write');
}

// The journal commits the intent and lane together. Both reads must show this write absent.
// A different finished write can still occupy the lane. An unreadable row keeps the pass uncertain.
export async function saveBroadcastRows(journal, intent, lane, issued, expected, beforePublish, renewPair = false) {
  const saved = JSON.stringify(issued);
  try {
    if (issued.signedTransaction.content.type === 'native' || renewPair) {
      requirePaymentPair(journal);
      await journal.putPaymentPair(lane, intent, issued, expected, beforePublish);
    } else {
      if (issued.storageWriteReopened === true) reopening.add(issued);
      try { await journal.put(intent, issued); }
      finally { reopening.delete(issued); }
    }
  } catch (error) {
    // Missing rows after an answer are never evidence that no request went out.
    if (issued.stage !== 'broadcast-started' || issued.closing !== undefined) throw error;
    try {
      if (await journal.get(intent) === undefined) {
        const previous = await journal.get(lane);
        if (previous === undefined || (['observed', 'failed'].includes(previous?.stage)
          && typeof previous.hash === 'string' && previous.hash !== issued.hash)) markNotSent(error);
      }
    } catch { /* The original save error describes the uncertain pass. */ }
    throw error;
  }
  for (const key of [intent, lane]) {
    if (JSON.stringify(await journal.get(key)) !== saved) {
      throw new OperationError('journal_error', 'the wallet did not retain the issued transfer');
    }
  }
}
