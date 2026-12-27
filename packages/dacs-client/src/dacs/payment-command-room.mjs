// Earlier buyers kept a separate entry for each answered progress check.
// Keep the original, the latest report and every command named by another step.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { assertResumeRoom, delegatedCommandBody, pendingHandoffEntry, routeEntries } from './delegated-commands.mjs';
import { resumeHead } from './delegated-payment-resume.mjs';
import { SELLER_ANSWER_CLASS } from './seller-response-class.mjs';
import { admitNewSessionRequest, sessionRequestKey } from './seller-session-records.mjs';

const payments = DACS_SELLER_HTTP_PATHS.payments;
const progress = canonicalize({ status: 'held', reason: 'payment_in_progress' });

function answeredProgress(p, id, entry, payload) {
  if (entry.stage !== 'answered' || entry.refusal || entry.resumeOf || entry.retryOf || entry.inFlight || !entry.reaskOf) return false;
  if (canonicalize(entry.answer?.result?.answer ?? null) !== progress || entry.request?.requestId !== id) return false;
  const record = p.sellerRequests?.[sessionRequestKey(id)];
  if (record?.path !== DACS_SELLER_SESSION_PATHS.commands || record.bodyB64 !== entry.bodyB64) return false;
  if (record.lastClass === SELLER_ANSWER_CLASS.SUSPENDED || record.undecided) return false;
  const first = p.delegatedCommandHandoffs[entry.reaskOf];
  if (first?.bodyHash !== delegatedCommandBody(p, entry.reaskOf, payments, payload).bodyHash) return false;
  const expected = delegatedCommandBody(p, id, payments, payload), text = canonicalize(expected);
  return entry.request.bodyHash === expected.bodyHash && entry.bodyHash === expected.bodyHash
    && record.bodyHash === sha256Hex(text) && entry.bodyB64 === Buffer.from(text).toString('base64url');
}

// The state read of an explicit act serves only that act's resume, which keeps the scope it named. Once the seller has
// answered the resume without a refusal its suspension cannot return, and the next report may take the slot of the read.
function finishedStateRead(p, id, entry, resume) {
  if (resume?.stage !== 'answered' || resume.refusal || resume.refusedUnsent || resume.inFlight) return false;
  if (!entry.resumeOf || entry.resumeOf !== resume.resumeSuspension?.id || entry.stage !== 'answered' || entry.refusal) return false;
  const record = p.sellerRequests?.[sessionRequestKey(id)];
  return record?.path === DACS_SELLER_SESSION_PATHS.commands && record.bodyB64 === entry.bodyB64
    && record.lastClass !== SELLER_ANSWER_CLASS.SUSPENDED && !record.undecided;
}

// An ordinary report needs one slot. An explicit act also reserves its state read
// unless that read is already saved (null). Both passes use the usual byte and count limits.
export function paymentCommandRoom(p, body, stateBody) {
  const check = (row) => stateBody === undefined
    ? admitNewSessionRequest(row, pendingHandoffEntry(row, body).bodyB64)
    : assertResumeRoom(row, stateBody, body);
  try { check(p); return; } catch (error) {
    if (error?.code !== 'seller_request_limit') throw error;
    if (!p.sessionBegin?.scope || !p.sessionDelegation?.payload || !p.sessionDelegation.signature || !p.sessionCommandCapability?.token) throw error;
    const [latest, ...earlier] = routeEntries(p, payments);
    const keep = new Set([latest?.[0], p.paymentProgress?.requestId, p.sellerSuspension?.id]);
    const paths = new Set([p.sellerSuspension?.path]);
    for (const entry of Object.values(p.delegatedCommandHandoffs ?? {})) {
      keep.add(entry.reaskOf);
      keep.add(entry.resumeOf);
      keep.add(entry.retryOf);
      paths.add(entry.resumeSuspension?.path);
    }
    const sellerRequests = { ...p.sellerRequests }, delegatedCommandHandoffs = { ...p.delegatedCommandHandoffs };
    const [, resume] = resumeHead(p) ?? [], reads = p.sellerSuspension ? [] : routeEntries(p, DACS_SELLER_HTTP_PATHS.state);
    const spare = [...earlier.filter(([id, entry]) => answeredProgress(p, id, entry, body.body.payload)),
      ...reads.filter(([id, entry]) => finishedStateRead(p, id, entry, resume))];
    for (const [id] of spare) {
      if (keep.has(id) || paths.has(sessionRequestKey(id))) continue;
      delete sellerRequests[sessionRequestKey(id)];
      delete delegatedCommandHandoffs[id];
    }
    const patch = { sellerRequests, delegatedCommandHandoffs };
    check({ ...p, ...patch });
    return patch;
  }
}
