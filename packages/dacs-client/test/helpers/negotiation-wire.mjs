import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { canonicalDemosAgentPublicKey } from '@kynesyslabs/dacs/identity';
import { rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { talkWindow } from '../../src/dacs/negotiation-clock.mjs';
import { hash, jobId, savedJob } from './negotiation-gate.mjs';
import { buyer, now, seller, signature } from './negotiation-limits.mjs';

export const bytes = value => new TextEncoder().encode(canonicalize(value));
export const sign = signer => ({ signatureVersion: '1', signer, algorithm: 'ed25519', value: signature });
export const price = { rfqBodyVersion: '1', price: { amount: '8', currency: 'DEM' } };
export const withdrawal = { rfqBodyVersion: '1', reason: 'withdrawn' };

export function envelope(data, channelId, [peer]) {
  const { signature: stamp, ...unsigned } = JSON.parse(new TextDecoder().decode(data));
  if (stamp?.value !== signature || unsigned.sender !== peer.claim || channelId !== unsigned.channelId) return { decision: 'fail' };
  return { decision: 'pass', signature: stamp, unsigned, messageHash: hash(unsigned) };
}

export async function scene(seconds, maxTurns) {
  const { facts, live } = await savedJob(seconds, maxTurns);
  const { talk, lifecycle: life } = facts;
  const { channelId } = life;
  life.processedMessages = [];
  talk.limits.until = now + 4_000_000;
  Object.assign(talk, talkWindow(talk.terms, talk.limits.until));
  talk.peer = { algorithm: 'ed25519', publicKey: [...canonicalDemosAgentPublicKey(seller)] };
  facts.peer = structuredClone(talk.peer);
  const input = (kind, value) => ({ kind, label: hash(value), bytes: bytes(value), observedAt: now });
  function message(sequence, type = 'counter', reply, body = price, sender = seller) {
    return { canonicalChannelMessageVersion: '1', channelId, sender, sequence, type, sentAt: now, body,
      ...(reply ? { refs: { repliesTo: reply } } : {}) };
  }
  function turn(...args) {
    return input('turn', { ...message(...args), signature: sign(seller) });
  }
  function receipt(sequence, messageHash) {
    return input('receipt', { channelReceiptVersion: '1', channelId, sequence, messageHash, receiver: seller, signature: sign(seller) });
  }
  function own(sequence = 1, type = 'offer', attempt = true, reply = null) {
    const unsigned = message(sequence, type, reply,type === 'abort' ? withdrawal : price, buyer);
    const encoded = Buffer.from(bytes({ ...unsigned, signature: sign(buyer) })).toString('base64url');
    const base = { packetVersion: '1', jobId, channelId, sender: buyer, recipient: seller, kind: 'turn', message: encoded };
    const packetId = rfqLifecyclePacketId(base);
    const entry = { packet: { ...base, packetId }, state: 'pending', attempts: Number(attempt), queuedAt: now, updatedAt: now };
    life.outbox.push(entry);
    life.numberGiven = sequence;
    talk.boxes[packetId] = 'sealed-' + sequence;
    if (attempt) talk.submissions.push({ packetId, firstSubmitted: now, boxHash: sha256Hex(talk.boxes[packetId]) });
    return { entry, sequence, messageHash: hash(unsigned), packetId };
  }
  return { facts, live, talk, life, turn, receipt, own, input };
}
