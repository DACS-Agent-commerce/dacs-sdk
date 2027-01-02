import { canonicalize } from '@kynesyslabs/dacs';
import { deadlineOf } from '@kynesyslabs/dacs/negotiate';
import { parseTurnPacket } from './order.mjs';
import { isAbortPacket, pendingTurnsOf, waitEnd } from './wait-end.mjs';

/**
 * The seller's receipt for the message with which the buyer ended the talk, a decline or a stop, or null. It is read from
 * the saved talk `row` and lifecycle `record` alone, and its bytes are signed and saved already. No answer ever proves that
 * it arrived, so it is owed for as long as the buyer may wait for it: the buyer sent its message before the seller read it.
 */
export function lastReceipt(row, record, now) {
  if (row.terminalCause === undefined || row.closedAt !== undefined || row.purchase || !['rejected', 'aborted'].includes(record?.session.status)) return null;
  const { lastMessageHash, timeoutMs } = record.session;
  const taken = row.processedMessages?.find(item => item.messageHash === lastMessageHash && item.eligibleReceipt === true);
  const slot = taken && row.signatureSlots[['receipt', row.channelId, taken.sequence, lastMessageHash].join(':')];
  const inTime = now <= Math.min(row.B, row.first?.[lastMessageHash]?.verifiedAt + timeoutMs);
  if (!slot?.signature || !inTime) return null;
  const signature = { signatureVersion: '1', signer: slot.signer, algorithm: 'ed25519', value: slot.signature };
  return { id: lastMessageHash, kind: 'receipt', bytes: Buffer.from(canonicalize({ ...slot.target, signature })) };
}

/**
 * The one stop message after the operator's Stop while it is owed, or null. Until it is signed `bytes` is null, and it may be
 * signed only while the talk's wait still runs. Once signed it is owed for one turn time and never after B, unless the
 * buyer's receipt for it is saved. A talk with an Agreement signature or with another end sends no stop.
 */
export function lastStop(row, record, now) {
  if (row.terminalCause !== 'stopped' || row.stopped !== true || row.closedAt !== undefined || row.purchase || now > row.B
      || row.signatureSlots.agreement || row.agreementApproval || row.heldAbort || row.contradictions?.length
      || !record || record.failure || record.agreement || !['open', 'accepted'].includes(record.session.status)) return null;
  const stop = record.outbox.find(({ packet }) => isAbortPacket(packet));
  if (!stop) {
    if (row.evidence?.some(item => item.kind === 'access-denied')) return null;
    return waitEnd({ row, record, pending: pendingTurnsOf(record), now, deadlineOf }).ended ? null : { id: null, kind: 'turn', bytes: null };
  }
  const { messageHash } = parseTurnPacket(stop.packet), { packetId, message } = stop.packet;
  const received = [row.evidence ?? []].flat().some(item => item.kind === 'receipt' && item.verified?.messageHash === messageHash);
  if (received || !['pending', 'indeterminate'].includes(stop.state) || now > stop.queuedAt + record.session.timeoutMs) return null;
  return { id: packetId, kind: 'turn', messageHash, bytes: Buffer.from(message, 'base64url') };
}
