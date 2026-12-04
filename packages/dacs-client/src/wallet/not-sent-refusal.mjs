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
