// Keep the transaction local to the observation that authenticated it. Neither the
// wire body nor its signature is part of the purchase record or the public reply.
const transactions = new WeakMap();

export function withTransaction(observation, transaction) {
  const placed = observation.status === 'included' ? observation.execution === 'executed'
    : observation.status === 'failed' || observation.status === 'invalid';
  if (placed && transaction && !Object.hasOwn(transaction, 'response')) {
    transactions.set(Object.freeze(observation), transaction);
  }
  return observation;
}

export function withDisposition(observation, disposition) {
  const copy = { ...observation };
  if (disposition === undefined) delete copy.sourceDisposition;
  else copy.sourceDisposition = disposition;
  return withTransaction(copy, transactions.get(observation));
}

export function observedTransaction(observation) {
  return transactions.get(observation) ?? null;
}

// Read one bounded transaction reply per observation. Give the SDK observer that
// same reply and retain its body only for a result that checked the signature.
export async function observeTransaction(hash, signal, transferObserver, observingFetch, nodePayload) {
  signal?.throwIfAborted();
  let transaction;
  const observer = transferObserver(async (input, init) => {
    const stop = signal ? AbortSignal.any([init.signal, signal]) : init.signal;
    const { message, data } = JSON.parse(init.body).params[0];
    if (message !== 'getTxByHash') return observingFetch(input, { ...init, signal: stop });
    const reply = await nodePayload(message, data, observingFetch, stop);
    transaction = reply !== null && typeof reply === 'object' && !Array.isArray(reply) ? reply.response : undefined;
    return new Response(JSON.stringify(reply, (_, value) => {
      if (Object.is(value, -0)) throw new TypeError('transaction numbers must round-trip exactly');
      return value;
    }));
  });
  const result = await observer.observeDemosTransfer(hash);
  signal?.throwIfAborted();
  return withTransaction(result, transaction);
}
