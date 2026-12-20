// A submission marker alone cannot identify a transaction. Keep a reference only
// from this issue or a unique signed CREATE belonging to the very same intent.
const hash = /^[0-9a-f]{64}$/;
export function reportSubmissionHold(result, id) {
  const known = typeof id === 'string' && hash.test(id);
  if (Object.hasOwn(result, 'failure')) {
    if (!known) throw result.failure;
    const failure = result.failure;
    throw Object.assign(new Error(failure?.message ?? 'delivery readback failed', { cause: failure }), {
      code: failure?.code, deliveryCause: 'delivery_readback_unavailable', reconciliationId: id,
    });
  }
  return known ? { ...result.answer, reconciliationId: id, reason: 'delivery_inclusion_unverified' } : result.answer;
}
