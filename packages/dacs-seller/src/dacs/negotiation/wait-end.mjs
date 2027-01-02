import { inTime, safeTime, schedule } from './clock.mjs';
import { parseTurnPacket } from './order.mjs';

const ENDED = ['aborted', 'rejected', 'max-turns'];

export const isAbortPacket = packet => parseTurnPacket(packet)?.unsigned.type === 'abort';

// The confirmation limit of one own packet under the shared clock rules, or null while a saved fact is missing.
export function ownTurnLimit(row, record, entry) {
  const parsed = parseTurnPacket(entry?.packet);
  if (!parsed || !safeTime(row?.B) || !safeTime(record?.session?.timeoutMs) || !safeTime(record?.session?.awaitingSince)) return null;
  if (parsed.unsigned.type === 'abort' && parsed.unsigned.body?.reason === 'invalid-message' && !safeTime(row.preStopDeadline)) return null;
  const view = {
    record: { session: record.session, outbox: [{ ...entry, queuedAt: safeTime(entry.queuedAt) ? entry.queuedAt : 0, state: 'indeterminate' }] },
    timeoutMs: record.session.timeoutMs, preStopDeadline: row.preStopDeadline,
    envelope: packet => parseTurnPacket(packet).unsigned, proofFor: () => null, waiting: [],
    firstSubmitted: id => (safeTime(row.submissions?.[id]) ? row.submissions[id] : null),
  };
  const { submitted, end, cutoff } = schedule({ B: row.B }, view).pending[0];
  return { submitted, end, cutoff };
}

// Capture the wait just before an invalid-message stop. Its own queue time never starts a new wait.
export function stopDeadline(row, record) {
  if (row.preStopDeadline !== undefined) return safeTime(row.preStopDeadline) ? row.preStopDeadline : null;
  const { awaitingSince, timeoutMs } = record?.session ?? {};
  if (!safeTime(awaitingSince) || !safeTime(timeoutMs) || !safeTime(awaitingSince + timeoutMs)) return null;
  const answer = pendingTurnsOf(record).find(({ entry }) => !isAbortPacket(entry.packet));
  return answer ? ownTurnLimit(row, record, answer.entry)?.end ?? null : awaitingSince + timeoutMs;
}

const provenAt = (row, proof) => (proof?.disposition === 'acknowledged' ? proof.verifiedAt : row.first?.[parseTurnPacket(proof)?.messageHash]?.verifiedAt);

// A saved proof counts only if its verification finished between the first send and the limit of its own packet.
export function timelyProof(row, record, entry, mayConfirm = hash => typeof hash === 'string') {
  const proof = row?.proofs?.[entry?.packet?.packetId];
  const limit = proof ? ownTurnLimit(row, record, entry) : null;
  const at = limit && safeTime(limit.submitted) ? provenAt(row, proof) : null;
  if (!safeTime(at) || at < limit.submitted || at > limit.cutoff) return null;
  if (proof.disposition === 'acknowledged') return { kind: 'receipt', proof, at };
  const { sequence } = parseTurnPacket(entry.packet).unsigned;
  const { unsigned: reply, messageHash } = parseTurnPacket(proof);
  return row.first[messageHash].verdict === 'pass' && reply.sequence > sequence && reply.refs?.repliesTo === sequence
    && mayConfirm(messageHash) === true ? { kind: 'reply', proof, at, replySeq: reply.sequence, replyHash: messageHash } : null;
}

// Where B cut the entry short, the turn time of the Listing tells its own limit.
function entryLimit({ entry, binding, B }) {
  const { expiresAt } = entry?.unsigned ?? entry ?? {};
  if (!safeTime(expiresAt)) return Infinity;
  if (expiresAt !== B || !safeTime(entry.issuedAt) || !binding?.listingBytes) return expiresAt;
  return entry.issuedAt + JSON.parse(binding.listingBytes).pipeline[0].parameters.timeoutSec * 1000;
}

// The buyer's time to answer. It cannot run out before the timely confirmation that started it.
function answerLimit(row, record, deadlineOf, mayConfirm) {
  if (!record) return entryLimit(row);
  const proven = (record.outbox ?? []).map(entry => timelyProof(row, record, entry, mayConfirm)?.at).filter(safeTime);
  return Math.max(deadlineOf(record), ...proven);
}

// The first checks of the buyer's messages that are saved and still wait to be taken.
const waitingReads = row => [...(row.staged ?? []), row.heldAbort].map(packet => row.first?.[parseTurnPacket(packet)?.messageHash])
  .concat(row.first?.[row.proposalId]);

/**
 * Has this talk's wait ended, at which moment and with which cause? The timer and the worker both ask
 * here. It reads saved state only and the earliest limit that stands wins, equality passes:
 * - every pending own turn without a timely proof, with its own limit;
 * - the buyer's answer while no own turn is pending, until a message that came in time is saved;
 * - the stop after a wrong turn, the time from the first arrival of a proposal, and always B.
 * An end that was saved together with a message stays the end.
 */
export function waitEnd({ row, record, pending, now, deadlineOf, mayConfirm = undefined, rolledBack = false }) {
  const saved = Object.values(row.first ?? {}).find(read => read?.end)?.end;
  if (saved) return { ...saved, ended: true, saved: true, over: false };
  if (!safeTime(row.B)) return { until: Infinity, cause: null, ended: false, saved: false, over: false };
  const { agreementProposal, draft, session, wrongMessage } = record ?? {};
  const own = pending.map(({ seq, entry }) => ({ seq, entry, turn: !isAbortPacket(entry.packet), proof: timelyProof(row, record, entry, mayConfirm) }));
  const unproven = own.filter(item => !item.proof);
  const limits = unproven.map(item => ({ ...item, end: ownTurnLimit(row, record, item.entry)?.end ?? answerLimit(row, record, deadlineOf, mayConfirm) }));
  if (!pending.length && !wrongMessage && !agreementProposal) {
    const end = answerLimit(row, record, deadlineOf, mayConfirm);
    if (!waitingReads(row).some(read => inTime(read, end))) limits.push({ turn: false, end });
  }
  const stopping = wrongMessage || (draft?.type === 'abort' && draft.body?.reason === 'invalid-message');
  if (stopping && safeTime(row.preStopDeadline)) limits.push({ turn: false, end: row.preStopDeadline });
  const arrivedAt = agreementProposal?.arrivedAt ?? row.arrivals?.[row.proposalId];
  if (safeTime(arrivedAt) && safeTime(session?.timeoutMs)) limits.push({ turn: false, end: arrivedAt + session.timeoutMs });
  const reach = limit => Math.min(row.B, limit.end);
  const first = limits.sort((a, b) => reach(a) - reach(b))[0] ?? { turn: false, end: Infinity };
  // A turn of ours that expires while a stop of either side stands ends without naming an actor.
  const waitingStop = !first.turn && first.entry && safeTime(row.submissions?.[first.entry.packet.packetId])
    && first.seq < parseTurnPacket(row.heldAbort)?.unsigned.sequence
    && parseTurnPacket(first.entry.packet).unsigned.body?.reason !== 'invalid-message';
  const crossed = waitingStop || (first.turn && (Boolean(row.heldAbort) || (row.staged ?? []).some(isAbortPacket)
    || own.some(item => item.proof?.at <= reach(first) && item.seq > first.seq && !item.turn)));
  // After a clock that went back every open confirmation counts as passed.
  const passed = rolledBack && unproven.length > 0;
  const cause = crossed || row.contradictions?.length ? 'channel-failure' : (row.B < first.end && !passed ? 'late' : 'timeout');
  // The lifecycle already holds another end, so no answer is awaited any more.
  const over = !pending.length && !(draft && stopping) && ENDED.includes(session?.status);
  return { until: reach(first), cause, ended: (passed || now > reach(first)) && !over, saved: false, over };
}

export function pendingTurnsOf(record, confirmed = null) {
  return (record?.outbox ?? [])
    .filter(entry => entry.packet?.kind === 'turn' && ['pending', 'indeterminate'].includes(entry.state) && !confirmed?.has(entry.packet?.packetId))
    .map(entry => ({ kind: 'own', entry, seq: parseTurnPacket(entry.packet)?.unsigned.sequence ?? null }))
    .filter(item => item.seq !== null)
    .sort((a, b) => a.seq - b.seq);
}

export function owedItems(row, record, confirmed = null) {
  const pendingTurns = pendingTurnsOf(record, confirmed);
  const stagedItems = (row.staged ?? []).filter(p => p?.kind === 'turn')
    .map(packet => ({ kind: 'staged', packet, parsed: parseTurnPacket(packet) }))
    .filter(item => item.parsed).map(item => ({ ...item, seq: item.parsed.unsigned.sequence }));
  const heldParsed = row.heldAbort ? parseTurnPacket(row.heldAbort) : null;
  const heldItem = heldParsed ? { kind: 'heldAbort', packet: row.heldAbort, parsed: heldParsed, seq: heldParsed.unsigned.sequence } : null;
  const rank = { heldAbort: 0, own: 1, staged: 2 };
  const open = [...pendingTurns, ...stagedItems, ...(heldItem ? [heldItem] : [])].sort((a, b) => a.seq - b.seq || rank[a.kind] - rank[b.kind]);
  return { pendingTurns, stagedItems, heldItem, open };
}

// The next thing owed in the order of the numbers: a proof before the message that waits for it,
// a buyer message only if the saved finish of its check was in time, and otherwise the end of the wait.
export function nextStep(row, record, { confirmed = null, ...clock }) {
  const { pendingTurns, stagedItems, heldItem, open } = owedItems(row, record, confirmed);
  const { now, deadlineOf, mayConfirm, rolledBack } = clock;
  const end = waitEnd({ row, record, pending: pendingTurns, now, deadlineOf, mayConfirm, rolledBack });
  const late = ({ parsed }) => !inTime(row.first?.[parsed.messageHash], end.until);
  /** @param {{proof?: ReturnType<typeof timelyProof>, joint?: boolean}} [extra] */
  const step = (act, item = null, extra = {}) => ({ act, item, end, pendingTurns, ...extra });
  const over = end.ended ? 'end' : 'wait';
  const [first] = open;
  if (!first) return step(end.saved ? 'end' : 'idle');
  if (first.kind !== 'own') return step(late(first) ? over : 'take', first);
  const proof = timelyProof(row, record, first.entry, clock.mayConfirm);
  if (proof && end.ended && proof.at > end.until) return step('end');
  if (proof) {
    const joint = proof.kind === 'reply' && !open.some(item => item !== first && item.seq < proof.replySeq)
      ? stagedItems.find(item => item.parsed.messageHash === proof.replyHash && !late(item)) : null;
    return joint ? step('take', joint, { joint: true }) : step('prove', first, { proof });
  }
  if (heldItem && !safeTime(row.submissions?.[first.entry.packet.packetId]) && !late(heldItem)) return step('take', heldItem);
  return step(over);
}
