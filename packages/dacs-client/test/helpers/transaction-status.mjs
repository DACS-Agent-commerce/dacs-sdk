// Status RPC envelopes, separate from HTTP errors.
export const miss = checkedThroughBlock => ({ result: 404, require_reply: false,
  response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
export const statusOk = response => ({ result: 200, response, extra: '', require_reply: false });
const base = miss(9);
export const invalidStatuses = [
  { ...base, result: 503, extra: { reason: 'node_not_synced' } }, { ...base, result: 500, extra: { reason: 'lookup_failed' } },
  { ...base, result: 503 }, { ...base, result: 200 }, { ...base, result: '404' }, { ...base, require_reply: true },
  { ...base, extra: {} }, { ...base, extra: { reason: 'other' } }, { ...base, extra: { ...base.extra, detail: 1 } },
  { ...base, response: { ...base.response, detail: 1 } }, { ...base, detail: 1 }, { ...base, response: { state: 'unknown' } },
  { result: 404 }, { result: 200, response: { state: 'unknown' } }, { ...base, response: null },
  statusOk(base.response), ...[null, '9', -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(miss),
];
