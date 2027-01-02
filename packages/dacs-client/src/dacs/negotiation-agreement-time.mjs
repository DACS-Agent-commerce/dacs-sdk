import { milliseconds } from './negotiation-clock.mjs';

export function rangeDeadline(role, binding, generatedAt, deadlineSecAfterCommit) {
  const deadline = milliseconds(milliseconds(generatedAt) + milliseconds(deadlineSecAfterCommit) * 1000);
  const ends = [binding.sessionEnd, binding.delegationEnd, binding.commandKeyEnd];
  if (role === 'buyer') ends.push(binding.approvalEnd);
  else if (role !== 'seller') throw new TypeError('Unknown Agreement role');
  return ends.every(end => milliseconds(end) < deadline) ? deadline : null;
}

export function finalWait(role, talk, since) {
  if (role !== 'buyer' && role !== 'seller') throw new TypeError('Unknown Agreement role');
  const ordinary = milliseconds(milliseconds(since) + milliseconds(talk.timeoutMs));
  const limit = milliseconds(ordinary + (role === 'buyer' ? 30_000 : 0));
  const end = milliseconds(talk.end);
  return { limit: Math.min(end, limit), cause: role === 'seller' && end < limit ? 'late' : 'timeout' };
}

export function proposal(life) {
  return life.outbox.find(entry => entry.packet.kind === 'agreement-proposal');
}

export function buyerWait(talk, life) {
  const saved = proposal(life);
  if (saved) return finalWait('buyer', talk, saved.queuedAt);
  const accepted = milliseconds(milliseconds(life.session.awaitingSince) + milliseconds(talk.timeoutMs));
  const skew = talk.plan ? milliseconds(milliseconds(talk.plan.generatedAt) + 600_000) : Infinity;
  return { limit: Math.min(accepted, milliseconds(talk.signBy), skew), cause: 'late' };
}
