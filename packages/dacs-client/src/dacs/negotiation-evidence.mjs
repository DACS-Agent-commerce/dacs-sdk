import { canonicalDemosAgentPublicKey, negotiationChannelId, readNegotiationEnvelope, rfqLifecyclePacketId } from './negotiation-core.mjs';
import { encode } from './negotiation-bytes.mjs';
import { admitRawJson, canonicalize } from '@kynesyslabs/dacs/canonical';
import { same } from './negotiation-authority.mjs';
import { confirmationState, milliseconds } from './negotiation-clock.mjs';
import { contradiction, digest, history } from './negotiation-order.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const refused = decision => ({ decision });
const reasons = {
  reject: ['price', 'quantity', 'listing-terms', 'unspecified'],
  abort: ['withdrawn', 'timeout', 'channel-failure', 'invalid-message', 'unspecified'],
};

function bounded(value, depth = 0) {
  return !value || typeof value !== 'object' ||
    (depth < 16 && Object.values(value).every(child => bounded(child, depth + 1)));
}

function ending({ type, body }) {
  if (type !== 'abort' && type !== 'reject') return true;
  return reasons[type].includes(body?.reason) && same(body, { rfqBodyVersion: '1', reason: body.reason });
}

export function clearlyComplete(value) {
  return value?.kind === 'complete' && value.directVersion === '1' &&
    !['canonicalChannelMessageVersion', 'openVersion', 'channelReceiptVersion'].some(name => Object.hasOwn(value, name));
}

export function inspect({ talk, peer }, input, read = readNegotiationEnvelope) {
  const { bytes, label, observedAt, kind } = input;
  const { channelId, binding: { buyer, seller }, jobId } = talk;
  if (!(bytes instanceof Uint8Array) || bytes.length > (kind === 'turn' ? 4096 : 16380)) return refused('size');
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) return refused('error');
  let value;
  try { value = admitRawJson(bytes); } catch { return refused('error'); }
  if (!bounded(value)) return refused('error');
  const canonical = new TextEncoder().encode(canonicalize(value));
  if (bytes.length !== canonical.length || !bytes.every((byte, i) => byte === canonical[i])) return refused('error');
  const message = encode(bytes);
  const base = { label, kind, message, observedAt };
  if (kind === 'complete') return clearlyComplete(value) ? { ...base, packetId: digest(value) } : refused('error');
  const key = canonicalDemosAgentPublicKey(seller);
  if (!key || !peer) return refused('indeterminate');
  if (!same(peer, talk.peer) || peer.algorithm !== 'ed25519' || !same(peer.publicKey, [...key])) return refused('fail');
  if (kind === 'turn') {
    const readout = read(bytes, channelId, [{ claim: seller, keyType: peer.algorithm, publicKey: key }]);
    if (readout.decision !== 'pass') return refused(readout.decision);
    const { unsigned, messageHash } = readout;
    const { sequence, type, refs, sender } = unsigned;
    if (sender !== seller || unsigned.channelId !== channelId || digest(unsigned) !== messageHash) return refused('fail');
    const packet = { packetVersion: '1', jobId, channelId, sender, recipient: buyer, kind, message };
    const packetId = rfqLifecyclePacketId(packet);
    return { ...base, type, sequence, messageHash, packetId, packet: { ...packet, packetId },
      reply: refs?.repliesTo ?? null, eligible: ending(unsigned) };
  }
  if (kind !== 'receipt' || !value?.signature) return refused('error');
  const { signature, ...body } = value;
  const { sequence, messageHash, receiver } = body;
  if (!Number.isSafeInteger(sequence) || !validHash(messageHash) || typeof receiver !== 'string' ||
      !same(body, { channelReceiptVersion: '1', channelId, sequence, messageHash, receiver }) ||
      sequence < 1 ||
      signature.signatureVersion !== '1' || Object.keys(signature).length !== 4 ||
      !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature.value)) return refused('error');
  if (receiver !== seller || signature.signer !== seller || signature.algorithm !== peer.algorithm) return refused('fail');
  return { ...base, sequence, messageHash, packetId: digest(value),
    check: [key, new TextEncoder().encode('dacs-channel-receipt:v1:' + digest(body)), signature.value] };
}

// Mutate only the caller's private copy. First verdict and proof share a write.
export function stage(talk, life, row) {
  const { queue, sent, pending, processed, high } = history(talk, life);
  const incoming = talk.incoming ??= [];
  const prior = incoming.find(item => item.packetId === row.packetId ||
    (row.kind === 'turn' && item.kind === 'turn' && item.messageHash === row.messageHash));
  if (prior) {
    const receipt = row.kind === 'turn' && talk.receipts?.find(item => item.messageHash === prior.messageHash);
    if (receipt) delete receipt.label;
    return 'duplicate';
  }
  // The first seller completion decides the result. Leave later boxes with the wire until then.
  if (row.kind === 'complete' && incoming.some(item => item.kind === 'complete' && !item.done)) return 'deferred';
  // The other side's first stop is kept even when no place is left.
  if (incoming.filter(item => !item.done).length >= 16 &&
      (row.type !== 'abort' || incoming.some(item => item.type === 'abort'))) return 'size';
  const receipt = row.kind === 'receipt';
  if (receipt && !sent.some(item => item.sequence === row.sequence)) return 'error';
  if (milliseconds(row.observedAt) > talk.lastClock) return 'error';
  const verifiedAt = talk.lastClock;
  const firstPass = !contradiction(row, { queue, sent, processed, high });
  incoming.push({ ...row, verifiedAt, firstPass });
  if (talk.closedAt != null || (talk.terminalCause && !(receipt && talk.stop && !talk.stop.displaced))) return 'saved';
  if (row.type === 'abort' && !life.failure && ['open', 'accepted'].includes(life.session.status)) talk.heldPeerAbort ??= row.packetId;
  const entry = pending.find(item => item.sequence === (receipt ? row.sequence : row.reply));
  if (!entry || !firstPass || (!receipt && row.sequence <= entry.sequence)) return 'saved';
  const item = talk.submissions.find(s => s.packetId === entry.packet.packetId);
  if (item && !item.proof && !item.expired && verifiedAt >= item.firstSubmitted &&
      (entry.type !== 'abort' || (!talk.stop?.displaced && verifiedAt <= talk.stop?.cutoff))) {
    const proof = { verifiedAt, [receipt ? 'receipt' : 'reply']: row.packetId };
    if (confirmationState(talk, { ...item, proof }, verifiedAt, false) === 'proven') item.proof = proof;
  }
  return 'saved';
}

export function restore(talk, life) {
  const state = history(talk, life);
  talk.processed = state.processed;
  talk.processedHigh = state.high;
  talk.numberFloor = state.floor;
  talk.receipts ??= [];
  for (const row of talk.incoming ?? []) {
    const consumed = life.inboxPacketIds.includes(row.packetId);
    if (!row.done && !consumed) continue;
    if (talk.heldPeerAbort === row.packetId) delete talk.heldPeerAbort;
    if (row.done) continue;
    row.done = true;
    if (row.eligible && !row.conflict) {
      talk.receipts.push({ channelId: talk.channelId, sequence: row.sequence, messageHash: row.messageHash, eligible: true });
    }
  }
  return state;
}

export function opening(talk, result) {
  const { jobId, opening: first, sellerOpening: reply, binding: { authority, seller, buyer } } = talk;
  const { buyerNonce, sellerNonce, channelId } = result;
  const slot = talk.slots.find(item => item.kind === 'opening');
  const signature = { signatureVersion: '1', signer: buyer, algorithm: 'ed25519', value: encode(slot.signature) };
  if (!same(slot.approval, first) || first.prior !== null || first.role !== 'buyer' || buyerNonce !== digest({ ...first, signature }) ||
      sellerNonce !== digest(reply) || reply.prior !== buyerNonce || reply.contextHash !== first.contextHash ||
      reply.role !== 'seller' || reply.lockKey !== talk.peerLockKey || reply.signature.signer !== seller ||
      reply.signature.algorithm !== 'ed25519' || talk.peer.algorithm !== 'ed25519' ||
      !same(talk.peer.publicKey, [...canonicalDemosAgentPublicKey(seller)]) ||
      channelId !== negotiationChannelId({ jobId, listingRef: authority.verifiedListing.pin, seller, buyer, buyerNonce, sellerNonce })) {
    throw new Error('Different opening');
  }
  const { signature: stamp, ...unsigned } = reply;
  return { input: { jobId, ...authority, buyerNonce, sellerNonce },
    check: [Uint8Array.from(talk.peer.publicKey), new TextEncoder().encode('dacs-x-rfq-open:v1:' + digest(unsigned)), stamp.value] };
}
