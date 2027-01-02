import { canonicalize, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveProposedRfqAgreement } from '@kynesyslabs/dacs/negotiate';
import { parseRelay } from '@kynesyslabs/dacs/wire';
import { isHex64 } from '../seller-saved-request.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const hash = body => sha256Hex(canonicalize(body));
const time = n => Number.isSafeInteger(n) && n >= 0;

function proofFor({ account, buyer }, socket, now) {
  if (!socket) return null;
  const { action, nodeKey, session, l2psUid, peerKey, timestamp } = socket;
  if (socket.live !== true || !isHex64(session) || !isHex64(nodeKey) || !isHex64(account)
      || l2psUid !== 'dacs-p2-testnet' || !time(timestamp) || timestamp > now) return null;
  if (!['register', 'history'].includes(action) || buyer !== 'did:demos:agent:' + peerKey) return null;
  const domain = 'l2ps-im:v2:' + action + ':';
  const subject = action === 'register' ? account : peerKey;
  const bytes = domain + ['0x' + nodeKey, session, l2psUid, subject, timestamp].join(':');
  return { id: 'proof:' + session + ':' + action + ':' + timestamp, domain, bytes,
    target: { action, nodeKey, session, l2psUid, subject, timestamp } };
}

function message(id, domain, target) {
  return { id, domain, target, bytes: Buffer.from(signedBytes(domain, hash(target))).toString() };
}

function turnFor(row, life, approval, now) {
  const { message: target, signedBytes: bytes } = buildNegotiationMessage(life.draft);
  const { type, sequence, sender, channelId } = target;
  if (!['offer', 'counter', 'accept', 'reject', 'abort'].includes(type)) return null;
  if (sender !== row.binding.seller || channelId !== life.channelId || sequence !== life.numberGiven) return null;
  if (type !== 'offer' && type !== 'abort' &&
      target.refs?.repliesTo !== (life.session.standingProposal?.sequence ?? life.session.lastSequence)) return null;
  if (approval.action !== type || approval.sequence !== sequence) return null;
  if (type === 'accept' && (life.session.standingProposal?.proposer !== row.binding.buyer
      || target.body.acceptedSequence !== life.session.standingProposal.sequence
      || !same(approval.price, life.session.standingProposal.price))) return null;
  if (target.body.price && !same(approval.price, target.body.price)) return null;
  if (target.body.reason && approval.reason !== target.body.reason) return null;
  if (life.failure && type !== 'abort') return null;
  if (type === 'offer' && (life.session.initiator !== 'seller' || life.session.turnCount !== 0
      || life.session.status !== 'open' || life.session.expectedSender !== row.binding.seller || target.refs !== undefined)) return null;
  if (type === 'counter' && life.session.turnCount === 0) return null;
  if (row.signatureSlots.agreement || row.agreementApproval || life.agreement) return null;
  if (type !== 'abort' && type !== 'reject') {
    const F = row.B - life.session.timeoutMs - 30_000;
    if (!time(life.session.timeoutMs) || !(now <= F) || !time(target.sentAt) || target.sentAt > F || target.sentAt > now) return null;
  }
  return { id: 'turn:' + sequence, domain: 'dacs-canonical-channel-message:v1:', target, bytes: Buffer.from(bytes).toString() };
}

// The converter and the decision reader must independently approve this saved buyer proposal.
function agreementFor(row, life, approval, now) {
  if (!life.agreementProposal?.packet?.plan?.draft || !life.agreementProposal.packet.buyerContribution || !life.authority) return null;
  const { packet, arrivedAt } = life.agreementProposal;
  const { draft, agreementHash } = packet.plan;
  const { generatedAt } = draft;
  const { timeoutMs } = life.session;
  if (!time(timeoutMs) || !time(arrivedAt) || !time(generatedAt) || arrivedAt > now || now > arrivedAt + timeoutMs
      || generatedAt > row.B - timeoutMs - 30_000 || generatedAt > now || hash(draft) !== agreementHash
      || draft.jobId !== row.jobId || draft.derivedFromChannel?.subnet !== life.channelId
      || Math.abs(generatedAt - arrivedAt) > 600_000 || life.draft || life.agreement || life.session.status !== 'accepted'
      || approval.agreementHash !== agreementHash || approval.generatedAt !== generatedAt
      || packet.buyerContribution.party !== row.binding.buyer || packet.buyerContribution.planHash !== packet.plan.planHash
      || !(row.binding.session.expiresAt < draft.terms.deadline) || !same(draft.listingRef, row.binding.listingPin)) return null;
  if (!same(life.authority.selectedRail, row.binding.rail) || !same(life.authority.payoutBindings,
    [{ railId: row.binding.rail.railId, phaseIndex: 2, payeeAddress: row.binding.payee }])) return null;
  // The buyer may date its proposal before the seller has the receipt for its own accept.
  const rebuilt = deriveProposedRfqAgreement({ ...life.authority, session: life.session, generatedAt });
  if (!same(packet.plan, createFixedPriceAgreementSigningPlan(rebuilt))) return null;
  const target = { generatedAt, agreementHash };
  const domain = 'dacs-payee-bound-agreement:v1:';
  return { id: 'agreement', domain, target, bytes: domain + agreementHash };
}

function rebuild(row, life, kind, approval, socket, now) {
  const { jobId, binding: { buyer, seller, listingPin } } = row;
  if (kind === 'proof') return proofFor(row.binding, socket, now);
  if (kind === 'entry') {
    const target = row.entry.unsigned;
    const { origin, nodeKey, l2psUid } = target;
    if (life || approval.entryHash !== hash(target) || Object.keys(target).length !== 10 || !parseRelay({ origin, nodeKey, l2psUid })
        || target.jobId !== jobId || target.buyer !== buyer || target.seller !== seller
        || !same(target.listingRef, listingPin) || target.entryVersion !== '1' || !isHex64(target.entryKey)
        || !time(target.expiresAt) || now > target.expiresAt || target.expiresAt > row.B) return null;
    return message('entry', 'dacs-x-rfq-entry:v1:', target);
  }
  if (kind === 'opening') {
    const target = row.openings.seller.unsigned;
    const buyerOpen = row.openings?.buyer;
    const buyerProof = buyerOpen?.signature?.value ?? buyerOpen?.signature;
    if (life || buyerOpen?.role !== 'buyer' || typeof buyerProof !== 'string' || !buyerProof
        || Object.keys(target).length !== 6 || target.openVersion !== '1' || target.role !== 'seller' || !isHex64(target.contextHash)
        || !isHex64(target.lockKey) || !isHex64(target.fresh) || target.prior !== hash(buyerOpen)
        || !time(row.entry?.unsigned?.expiresAt) || row.entry.unsigned.expiresAt > row.B || !(now <= row.entry.unsigned.expiresAt)) return null;
    return message('opening:seller', 'dacs-x-rfq-open:v1:', target);
  }
  if (!life || life.jobId !== jobId || life.role !== 'seller' || !isHex64(life.channelId)) return null;
  if (kind === 'turn') return turnFor(row, life, approval, now);
  if (kind === 'agreement') return agreementFor(row, life, approval, now);
  if (kind !== 'receipt') return null;
  const { channelId, sequence, messageHash } = approval;
  if (channelId !== life.channelId || !time(sequence) || !sequence || !isHex64(messageHash)
      || !row.processedMessages.some(m => m.sequence === sequence && m.messageHash === messageHash)) return null;
  return message(['receipt', channelId, sequence, messageHash].join(':'), 'dacs-channel-receipt:v1:',
    { channelReceiptVersion: '1', channelId, sequence, messageHash, receiver: seller });
}

export function signingTarget(row, life, kind, approval, socket, now) {
  if (!time(now) || !time(row.B) || now > row.B || row.purchase || (row.closedAt !== undefined && kind !== 'proof')) return null;
  const result = rebuild(row, life, kind, approval, socket, now);
  if (!result) return null;
  const { id, ...fields } = result;
  const abort = fields.target.type === 'abort';
  const slots = row.signatureSlots;
  if (row.terminalCause !== undefined && kind === 'turn' && !slots[id]) {
    const r = fields.target.body.reason;
    const okEnd = abort && ((row.terminalCause === 'stopped' && r === 'withdrawn')
      || (row.terminalCause === 'channel-failure' && r === 'channel-failure')
      || (row.terminalCause === 'aborted' && life.failure && r === 'invalid-message'));
    if (!okEnd) return null;
  }
  if (kind === 'agreement' || kind === 'turn') {
    if (Object.entries(slots).some(([name, slot]) => name !== id && slot.target.type === 'abort')) return null;
    if (kind === 'agreement' && (slots.agreement ? !same(row.agreementApproval, fields.target) : row.agreementApproval !== undefined)) return null;
  }
  if (row.stopped && kind !== 'receipt' && kind !== 'proof' && !(abort && fields.target.body.reason === 'withdrawn')) return null;
  return { id, slot: { ...fields, signer: row.binding.seller, approval } };
}
