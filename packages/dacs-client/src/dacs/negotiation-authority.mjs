import {
  identityBundleHash, buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
  durableRfqLifecycleBindingHash, negotiationChannelId, classifyPurchase, parseRelay,
} from './negotiation-core.mjs';
import { decode } from './negotiation-bytes.mjs';
import { admitRawJson, baseUnits, canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { checkReview } from './negotiation-answer.mjs';
import { startLimits } from './negotiation-buyer-rules.mjs';
import { firstTurnDeadline, invalidTurnOwed, milliseconds, owedStop, talkWindow } from './negotiation-clock.mjs';
import { lastPrice, unconfirmed } from './negotiation-view.mjs';
import { addressForClaim } from './read-only-address.mjs';

export const same = (left, right) => canonicalize(left) === canonicalize(right);
const hash = value => sha256Hex(canonicalize(value));
const text = value => typeof value === 'string' && value.length > 0;
const hex = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const os = value => text(value) && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : null;
const ends = binding => [binding.sessionEnd, binding.approvalEnd, binding.delegationEnd, binding.commandKeyEnd];
const consentInitiator = consent => consent?.oneAgreement === true && Object.hasOwn(consent, 'initiator') &&
  (consent.initiator === 'buyer' || consent.initiator === 'seller') ? consent.initiator : null;

// Only the local authenticated readers supply the binding and the current verdicts.
export function admission(talk, live, { accountId, buyer }, jobId, now) {
  const { binding, limits, terms, operationId } = talk;
  if (talk.consent?.oneAgreement !== true) return 'denied';
  if (!live || live.consent == null || !same(binding, live.binding) || !same(limits, live.limits) || !same(talk.consent, live.consent)) return 'changed';
  const { authority, seller, buyerReceipt, sellerReceipt, versions, relay } = binding;
  if (!binding.session || !authority?.buyer?.identityBundle || !authority?.seller?.identityBundle) return 'denied';
  const { verifiedListing: { listing, pin }, selectedRail, payoutBindings } = authority;
  const choice = classifyPurchase(authority.verifiedListing);
  if (choice.kind !== 'rfq') return choice.code ?? 'invalid';
  const consentedInitiator = consentInitiator(talk.consent);
  if ((choice.initiator !== 'buyer' && choice.initiator !== 'seller') || !consentedInitiator ||
      consentedInitiator !== choice.initiator) return 'changed';
  if (!text(accountId) || !text(operationId) || talk.role !== 'buyer' || talk.accountId !== accountId || talk.jobId !== jobId ||
      binding.jobId !== jobId || binding.operationId !== operationId || binding.role !== talk.role || binding.accountId !== accountId ||
      binding.buyer !== buyer || buyer !== authority.buyer.identityBundle.presentedBy || buyer === seller ||
      seller !== authority.seller.identityBundle.presentedBy || seller !== listing.seller.identity.presentedBy ||
      binding.item !== listing.offering.title || limits.item !== binding.item || !authority.buyer.vetRecordRef || !authority.seller.vetRecordRef ||
      !buyerReceipt || !sellerReceipt || !versions || !binding.requestHash || !binding.policyDigest || !binding.admission ||
      !binding.session || !binding.chain || !parseRelay(relay) ||
      !same(selectedRail, listing.acceptedRails[0]) ||
      !same(payoutBindings, [{ railId: selectedRail.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller) }])) return 'denied';
  const required = ['listingVerified', 'sessionAuthenticated', 'versionsAccepted', 'buyerListed', 'sellerListed',
    'localSigned', 'reverseSigned', 'unpaid', 'soleExecution', 'consented'];
  if (required.some(name => live[name] !== true) || live.local !== 'pass' || live.reverse !== 'pass' ||
      now >= milliseconds(binding.sessionEnd) || now >= milliseconds(binding.localCheckEnd) ||
      now >= milliseconds(binding.reverseCheckEnd) || now < milliseconds(listing.validity.notBefore)) return 'denied';
  const window = talkWindow(terms, limits.until);
  if (terms.timeoutSec !== choice.timeoutSec || terms.deadlineSecAfterCommit !== listing.terms.deadlineSecAfterCommit ||
      (terms.listingEnd ?? null) !== (listing.validity.notAfter ?? null) || now < terms.preparedAt ||
      Object.keys(window).some(field => talk[field] !== window[field]) ||
      ends(binding).some(end => end !== window.sessionEnd)) return 'changed';
  if (!talk.purchase && now > talk.end) return 'late';
  if (talk.purchase && (!Number.isSafeInteger(talk.closedAt) || talk.closedAt < terms.preparedAt ||
      talk.closedAt > Math.min(now, talk.end))) return 'denied';
  // Receipt and closure include B. The signing gate separately checks the earlier turn cutoff.
  if (!startLimits(limits, choice.range, { now: talk.purchase ? terms.preparedAt : now, seller, jobId, listing: pin })) return 'limits';
  const amounts = [binding.anchorFeeCeilingOs, binding.payFeeCeilingOs, binding.capOs, live.availableOs].map(os);
  if (amounts.includes(null)) return 'budget';
  const [, pay, cap, available] = amounts;
  const cost = BigInt(baseUnits(limits.topPrice, 9)) + pay;
  return cost > cap || cost > available ? 'budget' : null;
}

function proof({ talk, socket }, kind, now) {
  const { relay, buyer, seller } = talk.binding;
  const { session, action, timestamp, previousTimestamp, account, peerKey } = socket;
  if (socket.status !== 'ready' || socket.reason !== null || socket.hello !== true || socket.connected !== true ||
      !same(socket.relay, relay) || !hex(session) || kind !== action || timestamp > now ||
      previousTimestamp == null || milliseconds(timestamp) <= milliseconds(previousTimestamp) || account !== addressForClaim(buyer).slice(2) ||
      peerKey !== addressForClaim(seller).slice(2) || socket.registered !== (kind === 'history')) return null;
  const id = [kind, session, timestamp];
  for (const slot of talk.slots ?? []) {
    // The relay keeps one session for its whole run, so a new connection registers again in the same session, later.
    if (slot.id[1] === session && !same(slot.id, id) && slot.id[2] >= timestamp) return null;
  }
  const who = kind === 'register' ? account : peerKey;
  return { id, bytes: 'l2ps-im:v2:' + [kind, '0x' + relay.nodeKey, session, relay.l2psUid, who, timestamp].join(':'),
    approval: { session, action, timestamp } };
}

export const partiesOf = binding => ['buyer', 'seller'].map(role => {
  const { identityBundle, vetRecordRef } = binding.authority[role];
  return { role, primaryClaim: binding[role], bundleHash: identityBundleHash(identityBundle), vetRecordRef };
});

function opening({ binding, entry, opening, end, timeoutMs }, now) {
  const { jobId, buyer, seller, authority, relay } = binding;
  const { entryKey, expiresAt, signature } = entry;
  const value = signature?.value;
  if (!hex(entryKey) || !text(value) || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(value) ||
      now > milliseconds(expiresAt) || expiresAt > end || expiresAt - now > timeoutMs ||
      !same(entry, { entryVersion: '1', jobId, buyer, seller, listingRef: authority.verifiedListing.pin, ...relay,
        entryKey, expiresAt, signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value } })) return null;
  const contextHash = hash({ contextVersion: '1', entryHash: hash(entry), parties: partiesOf(binding) });
  const { fresh, lockKey } = opening;
  if (!hex(fresh) || !hex(lockKey) || lockKey === entryKey ||
      !same(opening, { openVersion: '1', contextHash, role: 'buyer', fresh, lockKey, prior: null })) return null;
  return { id: ['opening', 'buyer'], bytes: 'dacs-x-rfq-open:v1:' + hash(opening), approval: opening };
}

function turn(facts, kind, now) {
  const { talk, lifecycle: { draft, session, numberGiven }, stopped } = facts;
  const { channelId, binding, review, stop } = talk;
  if (draft.type !== kind || draft.sequence !== numberGiven || numberGiven <= session.lastSequence ||
      draft.channelId !== channelId || draft.sender !== binding.buyer || milliseconds(draft.sentAt) > now) return null;
  if (kind === 'abort') {
    const aborts = [];
    for (const entry of facts.lifecycle.outbox ?? []) {
      if (entry.packet?.kind !== 'turn') continue;
      let unsigned;
      try { unsigned = admitRawJson(decode(entry.packet.message), { maxBytes: 4096 }); } catch { return null; }
      if (unsigned?.type === 'abort') aborts.push({ ...entry, sequence: unsigned.sequence, type: unsigned.type, body: unsigned.body });
    }
    if (talk.slots?.some(slot => slot.kind === 'abort' && !same(slot.id, ['turn', numberGiven])) ||
        !owedStop(talk, facts.lifecycle, { now, message: draft, aborts }) ||
        (stop.reason === 'invalid-message' && !invalidTurnOwed(facts.lifecycle, stop, aborts)) ||
        (stop.reason === 'withdrawn' && stopped !== true && stop.personal !== true)) return null;
  } else {
    if ((kind === 'offer' && (session.initiator !== 'buyer' || session.turnCount !== 0)) ||
        (kind !== 'offer' && session.turnCount === 0)) return null;
    const deadline = kind === 'offer' ? firstTurnDeadline(talk, session.startedAt) : milliseconds(session.awaitingSince + session.timeoutMs);
    if (draft.sentAt < session.awaitingSince || now > deadline || !checkReview({ ...facts, now }).ok || !text(review.decisionId) ||
        (review.source === 'person') !== !!review.approval || (kind === 'offer' && review.source === 'suggestion')) return null;
    const { action, amount, reason } = review.answer;
    const reply = session.standingProposal?.sequence ?? session.lastSequence;
    if (kind === 'accept' && !session.standingProposal) return null;
    const body = kind === 'accept' ? { acceptedSequence: reply } : kind === 'reject' ? { reason } : { price: { amount, currency: 'DEM' } };
    if (kind !== (action === 'decline' ? 'reject' : action) || !same(draft.body, { rfqBodyVersion: '1', ...body }) ||
        (kind !== 'offer' && !same(draft.refs, { repliesTo: reply }))) return null;
  }
  return { id: ['turn', numberGiven], bytes: new TextDecoder().decode(buildNegotiationMessage(draft).signedBytes),
    approval: kind === 'abort' ? stop : review };
}

function agreement(facts, now) {
  const { talk, lifecycle: { session, authority, draft } } = facts;
  const { plan, limits, binding } = talk;
  if (session.status !== 'accepted' || draft || unconfirmed(facts) || facts.unclearMessage !== false ||
      talk.slots?.some(slot => slot.kind === 'abort') || now > milliseconds(session.awaitingSince + session.timeoutMs) ||
      now < milliseconds(plan.generatedAt) || now - plan.generatedAt > 600_000) return null;
  const rebuilt = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt: plan.generatedAt }));
  const { agreementHash, signedBytes, draft: { terms: { price, deadline } } } = rebuilt;
  const approval = { generatedAt: plan.generatedAt, agreementHash };
  if (!same(lastPrice(facts.lifecycle, session.standingProposal.proposer === binding.buyer ? 'buyer' : 'seller'), price) ||
      plan.agreementHash !== agreementHash || !same(plan.draft, rebuilt.draft) || price.currency !== 'DEM' ||
      price.amount !== session.agreed.amount || BigInt(baseUnits(price.amount, 9)) > BigInt(baseUnits(limits.topPrice, 9)) ||
      ends(binding).some(end => end >= deadline) || (talk.agreementApproval && !same(talk.agreementApproval, approval)) ||
      (limits.answerMode === 'ask' && plan.approvedAgreementHash !== agreementHash)) return null;
  return { id: ['agreement'], bytes: new TextDecoder().decode(Uint8Array.from(signedBytes)), approval };
}

export function signingTarget(facts, kind, approval, now) {
  const { talk, lifecycle, stopped, end } = facts;
  const { binding, channelId } = talk;
  if (facts.limitsUnchanged !== true || facts.bothChecksPassed !== true || facts.sellerOnOwnList !== true ||
      talk.paused !== false || now > milliseconds(end) || now > talk.end || talk.closedAt != null || talk.purchase) return null;
  if (['register', 'history'].includes(kind)) return proof(facts, kind, now);
  if (!['abort', 'receipt'].includes(kind) && (stopped !== false || talk.stop || talk.heldPeerAbort || talk.terminalCause ||
      lifecycle?.failure || lifecycle?.agreement || facts.unclearMessage !== false)) return null;
  if (kind === 'opening') return channelId == null && !lifecycle ? opening(talk, now) : null;
  // The locked lifecycle reader authenticates saved transcripts. Bind that checkpoint to this purchase.
  const { session, authority, buyerNonce, sellerNonce } = lifecycle;
  const { jobId, buyer, seller } = binding;
  const listingRef = authority.verifiedListing.pin;
  const consentedInitiator = consentInitiator(talk.consent);
  if (now < milliseconds(lifecycle.updatedAt) || lifecycle.role !== 'buyer' || lifecycle.jobId !== talk.jobId || session.jobId !== talk.jobId ||
      lifecycle.channelId !== channelId || session.channelId !== channelId || !same(authority, binding.authority) ||
      !consentedInitiator || session.initiator !== consentedInitiator ||
      session.maxTurns !== authority.verifiedListing.listing.pipeline[0].parameters.maxTurns ||
      session.timeoutMs !== talk.timeoutMs || !same(session.listingPin, listingRef) || !same(session.pricing, authority.verifiedListing.listing.pricing) ||
      !same(partiesOf(binding), [{ ...session.buyer, role: 'buyer' }, { ...session.seller, role: 'seller' }]) ||
      negotiationChannelId({ jobId, listingRef, buyer, seller, buyerNonce, sellerNonce }) !== channelId ||
      durableRfqLifecycleBindingHash('buyer', session, authority) !== lifecycle.bindingHash) return null;
  if (kind === 'receipt') {
    const { sequence, messageHash } = approval;
    if (!talk.receipts.some(row => row.eligible === true && row.channelId === channelId &&
        row.sequence === sequence && row.messageHash === messageHash) || !hex(messageHash) || milliseconds(sequence) === 0) return null;
    const body = { channelReceiptVersion: '1', channelId, sequence, messageHash, receiver: binding.buyer };
    return { id: ['receipt', channelId, sequence, messageHash], bytes: 'dacs-channel-receipt:v1:' + hash(body), approval: body };
  }
  if ((talk.agreementApproval || talk.slots?.some(slot => slot.kind === 'agreement')) && kind !== 'agreement') return null;
  if (['offer', 'counter', 'accept', 'agreement'].includes(kind) && now > talk.signBy) return null;
  if (kind === 'agreement') return agreement(facts, now);
  return ['offer', 'counter', 'accept', 'reject', 'abort'].includes(kind) ? turn(facts, kind, now) : null;
}
