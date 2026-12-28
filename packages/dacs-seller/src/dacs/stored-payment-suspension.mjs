// The stored answer and its authenticated lookup request share one synchronous check. It travels only in memory,
// so the answer keeps exactly its two headers, status and text.
import { SellerTransportError } from './seller-transport-auth.mjs';

const checks = new WeakMap();
const uncertain = () => { throw new SellerTransportError('operation_uncertain', 503); };

export function storedPaymentSuspension(row, read, agent) {
  const { status, text, derivedHeader, peerHeader } = row;
  const answer = { status, text, derivedHeader, peerHeader };
  const check = () => {
    const current = read();
    if (current?.state !== 'suspended' || current.revision !== row.revision || current.text !== text || current.scope !== row.scope
      || current.resumedBy !== null || agent.paymentWithheldNeverInvoked?.(row.jobId) !== true) uncertain();
  };
  if (row.state !== 'suspended') uncertain();
  check();
  checks.set(answer, check);
  return answer;
}

// Hand the check to the verified request for a refresh, or run it on the stored answer immediately before returning its bytes.
export function checkStoredSuspension(value, request) {
  const check = checks.get(value);
  if (!check) return false;
  check();
  if (request) checks.set(request, check);
  return true;
}
