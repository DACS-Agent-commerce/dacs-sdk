import { deriveRfqPriceBand } from '@kynesyslabs/dacs/negotiate';
import { isDeepStrictEqual as same } from 'node:util';
import * as rules from '../negotiation-rules.mjs';
import { checkSellerOpening, isOpenQuestion, offerReview, sentence } from './policy.mjs';
import { SELLER_CUTOFF_MS } from './purchase-checks.mjs';

const messages = {
  opening: 'Opening the private channel.',
  waiting: 'Waiting for the other side.',
  ready: 'Choose an answer.',
  review: 'A person needs to decide.',
  unconfirmed: 'Receipt is missing.',
  accepted: 'Price agreed. Nothing paid.',
  signed: "Waiting for the seller's signature.",
  complete: 'Both signed. Nothing is paid.',
  declined: 'The price was declined.',
  stopped: 'The talk stopped.',
  'max-turns': 'No turns remain.',
  expired: 'Time ran out.',
  held: 'Check the saved job.',
  committed: 'Payment needs your approval.',
  checking: 'Payment is being checked.',
  paid: 'Payment was verified.',
  delivered: 'Delivered and checked here.',
};

function stage(talk, record) {
  const { terminalCause: cause, purchase } = talk;
  if (['committed', 'checking', 'paid', 'delivered'].includes(purchase?.state)) return purchase.state;
  if (talk.closedAt != null) return record?.agreement?.finalized ? 'complete' : 'held';
  if (talk.stopped || talk.heldAbort || record?.session.status === 'aborted') return 'stopped';
  if (['timeout', 'expired', 'timed-out', 'late'].includes(cause)) return 'expired';
  if (cause === 'max-turns') return cause;
  if (cause === 'rejected') return 'declined';
  if (cause) return 'stopped';
  if (record?.failure) return record.failure.class === 'timeout' ? 'expired' : 'stopped';
  if (!record) return 'opening';
  const { session, outbox, agreement, agreementProposal } = record;
  if (session.status === 'rejected') return 'declined';
  if (session.status === 'timed-out') return 'expired';
  if (session.status === 'max-turns') return 'max-turns';
  if (agreement) return 'held';
  if (outbox.some(entry => ['pending', 'indeterminate'].includes(entry.state))) return 'unconfirmed';
  if (record.draft) return 'waiting';
  if (session.status === 'accepted') return agreementProposal ? 'signed' : 'accepted';
  return session.expectedSender === talk.binding.seller ? 'ready' : 'waiting';
}

function currentReview(talk, record, now, state) {
  if (!['ready', 'signed'].includes(state) || talk.paused || talk.purchase || talk.signatureSlots.abort ||
      record.jobId !== talk.jobId || !Number.isSafeInteger(talk.B) || !Number.isSafeInteger(talk.lastClock) ||
      !Number.isSafeInteger(now) || now < talk.lastClock || now > talk.B) return {};
  const sellerOpening = state === 'ready' && !talk.signatureSlots.agreement && !talk.agreementApproval &&
    record.session.initiator === 'seller' && record.session.turnCount === 0;
  const offer = state === 'ready' && !sellerOpening && offerReview(rules, record, talk.settings);
  if (offer && (!offer.input || offer.code === 'ask_input')) return { inputMissing: true };
  const target = talk.reviewTarget;
  if (!target || target.approved ||
      (isOpenQuestion(target) ? !(target.revision <= talk.revision) : target.revision !== talk.revision) || target.lifecycleRevision !== (record?.revision ?? null) ||
      !talk.settingsRevision || target.settingsRevision !== talk.settingsRevision ||
      !Number.isSafeInteger(target.expiresAt) || now > target.expiresAt || target.expiresAt > talk.B) return {};
  const { revision, lifecycleRevision, settingsRevision, sequence, hash, expiresAt, decisionId } = target;
  const binding = { jobId: talk.jobId, revision, lifecycleRevision, settingsRevision, sequence, hash, expiresAt, decisionId };
  const slot = talk.signatureSlots.agreement;
  if (sellerOpening) {
    if (target.code && !target.answer) {
      if (hash !== null || sequence !== 0 || typeof target.question !== 'string') return {};
      let range;
      try {
        const band = deriveRfqPriceBand(record.session.pricing);
        if (band.minimum.currency !== 'DEM' || band.maximum.currency !== 'DEM') return {};
        range = { lower: band.minimum.amount, upper: band.maximum.amount };
      } catch { return {}; }
      const auto = checkSellerOpening(range, talk.settings);
      return !auto.ok && auto.code === 'ask' && same(target.input, { range, settings: talk.settings })
        ? { target, ask: binding } : {};
    }
    return target.answer ? { target } : {};
  }
  if (offer && !slot && !talk.agreementApproval) {
    if (target.code === 'ask_input') return { inputMissing: true };
    if (hash !== offer.hash || sequence !== offer.sequence || !same(target.input, offer.input)) return {};
    if (target.code && !target.answer) return { target, ask: binding };
    if (target.answer) return { target };
  }
  if (state === 'signed' && target.source === 'person') {
    const { packetId, plan: { agreementHash, draft } } = record.agreementProposal.packet;
    const { agreed } = record.session;
    const approval = { agreementHash, generatedAt: draft.generatedAt };
    if ((slot || talk.agreementApproval) && !(same(slot?.target, approval) && same(slot.approval, approval) &&
        same(talk.agreementApproval, approval))) return {};
    if (hash === agreed.messageHash && sequence === agreed.sequence && target.packetId === packetId && same(target.approval, approval)) {
      return { target, ask: { ...binding, packetId, approval } };
    }
  }
  return {};
}

// The request carries the exact saved target, without the private policy inputs.
export function question(talk, record, now) {
  return currentReview(talk, record, now, stage(talk, record)).ask ?? null;
}

function agreementDetails(plan) {
  if (!plan) return null;
  const { agreementHash, draft } = plan;
  const { jobId, listingRef, parties, derivedFromPattern, derivedFromChannel, generatedAt, terms } = draft;
  return { agreementHash, payeeBoundAgreementVersion: draft.payeeBoundAgreementVersion, jobId, listingRef, derivedFromPattern, derivedFromChannel, generatedAt,
    parties: parties.map(({ primaryClaim, vetRecordRef }) => ({ primaryClaim, vetRecordRef })),
    terms: { price: terms.price, rail: terms.rail, payoutBindings: terms.payoutBindings,
      deliverable: terms.deliverable, deadline: terms.deadline } };
}

// Why the place of a signed talk that was never closed stays taken, and when the records can free it. This passive read does not
// check them, so it never says that the place is free.
function placeReason({ signatureSlots, closedAt, purchase, B }, now) {
  if (!signatureSlots?.agreement || closedAt !== undefined || purchase) return null;
  const last = new Date(B + SELLER_CUTOFF_MS).toISOString();
  return 'You signed this Agreement, but the talk was not closed. '
    + (now > B + SELLER_CUTOFF_MS ? 'Its place stays taken until' : `Its place stays taken until ${last}, and after that until`)
    + ' the saved records show no commitment request, no commitment and no payment.';
}

function stopSentence(talk) {
  const stop = talk.terminalCause === 'stopped' && talk.evidence?.findLast(item => ['access-denied', 'operator-stop'].includes(item.kind));
  if (stop?.kind === 'operator-stop') return 'The operator pressed Stop.';
  if (stop?.kind === 'access-denied') return stop.checkEnded === true
    ? 'The buyer check ended or could not be verified.' : 'Buyer access closed.';
  return messages.stopped;
}

export function talkView(talk, record, pending, now) {
  const { jobId, binding, settingsRevision, B } = talk;
  const session = record?.session;
  const item = record?.authority.verifiedListing.listing.offering.title ?? (typeof binding.item === 'string' ? binding.item : null);
  const pin = session?.listingPin ?? binding.pin;
  const fees = binding.feeCeilings ?? binding.receiptFeeCeilings;
  const band = session && deriveRfqPriceBand(session.pricing);
  const turnsLeft = session ? Math.max(0, session.maxTurns - session.turnCount) : null;
  const exchanges = (record?.transcript ?? []).map(({ sequence, message }) => {
    const { sender, type, body } = JSON.parse(Buffer.from(message, 'base64url').toString('utf8'));
    return { sequence, from: sender === binding.seller ? 'seller' : 'buyer', type, amount: body.price?.amount ?? null };
  });
  const price = role => exchanges.findLast(turn => turn.from === role && turn.amount)?.amount ?? null;
  const stopped = pending?.kind === 'stop';
  const saved = stage(talk, record);
  const terminal = ['declined', 'expired', 'stopped', 'max-turns'].includes(saved);
  const { target, ask, inputMissing } = pending ? {} : currentReview(talk, record, now, saved);
  const state = terminal || talk.closedAt != null || talk.purchase ? saved
    : stopped ? 'stopped' : pending ? 'waiting' : ask || inputMissing ? 'review' : saved;
  const reason = inputMissing ? 'ask_input' : ask ? target.refused ?? target.code
    : target?.suggestionRefused ?? (target?.source === 'rules' ? target.answer?.action : null);
  const detail = ask && typeof target?.question === 'string' && !target.refused ? target.question
    : reason && Object.hasOwn(rules.SELLER_SENTENCES, reason) ? sentence(rules, target ?? {}, item, reason) : placeReason(talk, now);
  const beforePayment = talk.purchase === undefined && talk.commitmentRequest === undefined &&
    talk.commitmentIntent === undefined && talk.payment === undefined && talk.paid === undefined;
  const line = !beforePayment && state === 'accepted' ? 'Price agreed.'
    : !beforePayment && state === 'complete' ? 'Both signed.'
    : state === 'expired' && talk.terminalCause === 'late' ? 'Too little time was left to finish the purchase.'
    : state === 'stopped' ? stopSentence(talk)
    : state === 'ready' && turnsLeft === 0 ? 'Accept or decline.' : messages[state];
  return { jobId, buyer: binding.buyer, item,
    pin: pin ? { listingId: pin.listingId, version: pin.version, contentHash: pin.contentHash } : null,
    range: band ? { lower: band.minimum.amount, upper: band.maximum.amount } : null,
    fees: fees ? { payFeeCeilingOs: fees.payFeeCeilingOs, anchorFeeCeilingOs: fees.anchorFeeCeilingOs } : null,
    exchanges, turnsLeft, buyerPrice: price('buyer'), sellerPrice: price('seller'),
    agreedPrice: session?.agreed?.amount ?? null, end: B, expiresAt: target?.expiresAt ?? null,
    draft: record?.draft ? { type: record.draft.type, sequence: record.draft.sequence, amount: record.draft.body.price?.amount ?? null } : null,
    agreement: agreementDetails(record?.agreementProposal?.packet.plan ?? record?.agreement?.plan),
    source: target?.source ?? null, answer: target?.answer?.action ?? null, amount: target?.answer?.amount ?? null,
    settingsRevision, decisionId: ask?.decisionId ?? null, state, sentence: line, detail,
    next: terminal || talk.purchase || stopped ? null : pending ? 'waiting' : ask ? (ask.approval ? 'approveAgreement or decline' : 'answer') : 'stop' };
}
