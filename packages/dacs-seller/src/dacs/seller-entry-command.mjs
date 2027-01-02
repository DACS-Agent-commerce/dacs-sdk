import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { commandNonce } from './final-command-refusal.mjs';
import { exactKeys, refuse, scopeRefused } from './seller-delegated-payment-rows.mjs';

/**
 * Refuses a saved entry command that is not exactly the one its live capability would make now: its job, route, generation, body,
 * nonce and end, and for a signed one its saved envelope and derived header. `requestOf(row)` and `derivedOf(row, envelope)` are the
 * command path's own request and header of `row`. A completed row may be past its end; any other is refused `peer_expired`.
 */
export function assertEntryRow(row, { gate, route, wireBody, sessionEnd, now, delegation, requestOf, derivedOf }) {
  if (!Number.isSafeInteger(row.expiresAt) || row.expiresAt > sessionEnd) scopeRefused();
  if (row.state !== 'completed' && row.expiresAt <= now()) refuse('peer_expired', 408);
  if (row.jobId !== gate.jobId || row.route !== route || row.generation !== gate.generation
    || row.wireBody !== canonicalize(wireBody) || row.wireBodyHash !== sha256Hex(row.wireBody)) scopeRefused();
  if (!['prepared', 'pending', 'completed'].includes(row.state) || row.nonce !== commandNonce(row)
    || (row.state === 'prepared') !== (row.envelope === null) || (row.state === 'completed') !== (row.text !== null)) scopeRefused();
  if (row.envelope === null) return;
  let saved;
  try { saved = JSON.parse(row.envelope); } catch { scopeRefused(); }
  if (!exactKeys(saved, ['delegation', 'payload', 'signature']) || typeof saved.signature !== 'string' || !saved.signature) scopeRefused();
  if (canonicalize(saved.payload) !== canonicalize(requestOf(row)) || canonicalize(saved.delegation) !== canonicalize(delegation)) scopeRefused();
  if (row.state === 'completed' && (!row.peerHeader || row.derivedHeader !== derivedOf(row, saved))) scopeRefused();
}

/** Answers a completed entry command again, checked before and after. A retry can find the completion before or after the endpoint check. */
export async function replayEntry(replayCompleted, agent, row, live, checkEntry) {
  checkEntry(row);
  const answer = await replayCompleted(agent, row, live);
  checkEntry(row);
  return answer;
}
