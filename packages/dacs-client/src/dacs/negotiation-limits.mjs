import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import {
  buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
  deriveRfqPriceBand, durableRfqLifecycleBindingHash, durableRfqLifecycleRecordViolation,
} from '@kynesyslabs/dacs/negotiate';
import { BUYER_RULE_CODES as rules, checkBuyerAnswer } from './negotiation-buyer-rules.mjs';

const copy = value => JSON.parse(canonicalize(value));
const digest = value => sha256Hex(canonicalize(value));
const same = (a, b) => canonicalize(a) === canonicalize(b);
const ask = code => ({ ok: false, code });
const unknown = () => ask('buyer_sign_indeterminate');
const time = value => Number.isSafeInteger(value) && value >= 0;
const validSignature = value => typeof value === 'string' && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(value);

function seal(record) {
  const body = { ...record };
  delete body.hash;
  return { ...body, hash: digest(body) };
}

function checkRecord(saved, active, allowStop = false) {
  if (!saved) return ask('buyer_sign_no_approval');
  const { hash, ...body } = saved;
  if (hash !== digest(body)) return ask('buyer_sign_damaged');
  if (digest(body.approval) !== body.limitsHash || (active && active !== body.limitsHash)) {
    return ask(rules.limitsChanged);
  }
  if (!active && !allowStop) return ask('buyer_sign_resume');
  return null;
}

// The authenticated lifecycle store has already checked the channel signatures.
// Tie the price to the actual proposal and, for an Agreement, its saved accept.
function savedMessage(talk, index) {
  const entry = talk.transcript.at(index);
  const bytes = Buffer.from(entry.message, 'base64url');
  const { signature, ...fields } = JSON.parse(bytes.toString('utf8'));
  const { message, messageHash } = buildNegotiationMessage(fields);
  if (signature.signer !== message.sender || message.channelId !== talk.channelId ||
      entry.sequence !== message.sequence || entry.messageHash !== messageHash) return null;
  return message;
}

function matchesProposal(talk, accepted) {
  const { standingProposal: offer, agreed, lastSequence, lastMessageHash, turnCount } = talk.session;
  if (talk.transcript.length !== turnCount + (accepted ? 1 : 0)) return false;
  if (!offer) return !accepted && turnCount === 0;
  const proposal = savedMessage(talk, accepted ? -2 : -1);
  if (!proposal || !['offer', 'counter'].includes(proposal.type) ||
      proposal.sequence !== offer.sequence || proposal.sender !== offer.proposer ||
      !same(proposal.body.price, offer.price) || talk.transcript.at(-1).messageHash !== lastMessageHash) return false;
  if (!accepted) return proposal.sequence === lastSequence;
  const accept = savedMessage(talk, -1);
  return accept?.type === 'accept' && accept.sequence === agreed.sequence &&
    accept.sender === talk.session.expectedSender && accept.sender !== proposal.sender &&
    accept.body.acceptedSequence === proposal.sequence && accept.refs.repliesTo === proposal.sequence &&
    agreed.amount === offer.price.amount && agreed.currency === offer.price.currency;
}

function authorityHash({ session, authority }) {
  const { buyer, seller, initiator, startedAt, maxTurns, timeoutMs } = session;
  return digest({ authority, buyer, seller, initiator, startedAt, maxTurns, timeoutMs });
}

function checkScope(view, approval, buyer, now, abort = false) {
  const { limits, channelId, approvedAt } = approval;
  const { talk, listing, seller } = view;
  const { session, authority } = talk;
  // The saved lifecycle decides whether the talk is still open for a stop.
  if (!abort && (!time(now) || !time(approvedAt) || now < approvedAt || now < session.awaitingSince ||
      now > session.awaitingSince + session.timeoutMs || now >= limits.until)) return ask(rules.expired);
  if (limits.answerMode !== 'rules') return ask(rules.mode);
  if (session.seller.primaryClaim !== limits.seller || (!abort && seller !== limits.seller)) return ask('buyer_sign_seller');
  if (!same(session.listingPin, limits.listing) || (!abort && !same(listing, limits.listing)) ||
      limits.item !== authority.verifiedListing.listing.offering.title) return ask('buyer_sign_listing');
  if (talk.role !== 'buyer' || buyer !== approval.buyer || buyer !== session.buyer.primaryClaim ||
      talk.jobId !== limits.jobId || session.jobId !== limits.jobId ||
      talk.channelId !== channelId || session.channelId !== channelId ||
      authorityHash(talk) !== approval.authorityHash ||
      durableRfqLifecycleBindingHash('buyer', session, authority) !== talk.bindingHash ||
      !same(session.pricing, authority.verifiedListing.listing.pricing)) return ask('buyer_sign_talk');
  if (talk.failure || talk.agreement || !['open', 'accepted'].includes(session.status)) return ask('buyer_sign_ended');
  if (!abort && (view.unclearMessage !== false ||
      talk.outbox.some(entry => !['acknowledged', 'rejected'].includes(entry.state)))) return ask(rules.unclearMessage);
  return null;
}

function checkAnswer(view, limits, now, answer, turnsLeft) {
  const { session } = view.talk;
  const { minimum, maximum } = deriveRfqPriceBand(session.pricing);
  if (minimum.currency !== limits.currency || maximum.currency !== limits.currency) return ask(rules.limits);
  const offer = session.standingProposal;
  return checkBuyerAnswer({
    answer, limits, turnsLeft,
    range: { lower: minimum.amount, upper: maximum.amount },
    sellerPrice: offer?.price,
    sellerMessage: offer && { sequence: offer.sequence, price: offer.price },
    state: {
      now, limitsUnchanged: true, bothChecksPassed: view.bothChecksPassed,
      sellerOnOwnList: view.sellerOnOwnList, stopped: view.stopped,
      unclearMessage: view.unclearMessage, listing: view.listing, seller: view.seller, jobId: session.jobId,
    },
  });
}

function checkTurn(view, limits, now, draft) {
  const { talk } = view;
  const { session, numberGiven } = talk;
  const { message } = draft;
  if (!talk.draft || !same(talk.draft, message) || message.channelId !== talk.channelId ||
      message.sender !== session.buyer.primaryClaim || message.sequence !== numberGiven ||
      numberGiven <= session.lastSequence) return ask('buyer_sign_turn');
  if (message.type === 'abort') return { ok: true };
  if (message.type === 'accept' && message.body.acceptedSequence !== session.standingProposal?.sequence) {
    return ask(rules.acceptMismatch);
  }
  if (session.status !== 'open' || session.expectedSender !== message.sender ||
      (message.type === 'offer') !== (session.turnCount === 0) ||
      (message.refs && message.refs.repliesTo !== session.lastSequence) ||
      !matchesProposal(talk, false)) return ask('buyer_sign_turn');
  const { type, amount, reason, repliesTo } = draft.summary;
  const answer = type === 'reject' ? { action: 'decline', reason, repliesTo }
    : { action: type, amount: type === 'accept' ? session.standingProposal.price.amount : amount, repliesTo };
  return checkAnswer(view, limits, now, answer, session.maxTurns - session.turnCount + 1);
}

function agreementFor(view, limits, now, saved) {
  const { talk } = view;
  const { session, authority } = talk;
  if (session.status !== 'accepted' || talk.draft || !matchesProposal(talk, true)) return ask('buyer_sign_agreement');
  const { amount } = session.agreed;
  const answer = { action: 'accept', amount, repliesTo: session.standingProposal.sequence };
  const verdict = checkAnswer(view, limits, now, answer, session.maxTurns - session.turnCount + 1);
  if (!verdict.ok) return verdict;
  if (view.fundsCheckedFor !== amount) return ask('buyer_sign_funds');
  const generatedAt = saved ? saved.generatedAt : now;
  if (!time(generatedAt) || generatedAt < session.awaitingSince ||
      Math.abs(now - generatedAt) > 600_000) return ask(rules.expired);
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...authority, session, generatedAt }));
  const agreement = { generatedAt, approvedAgreementHash: plan.agreementHash, bytes: plan.signedBytes };
  if (saved && !same(agreement, saved)) return ask('buyer_sign_agreement');
  return { ok: true, agreement };
}

// The wallet supplies one atomic local snapshot including its verified RFQ record
// (talk), live checks, fundsCheckedFor (DEM including the fee and budget checks)
// and saved, initially null. replace compares the entire old saved value and
// returns true only after a durable swap. Only the local UI calls approve/goOn.
export function createBuyerSigningGate({ buyer, store, nowMs, sign }) {
  let active;
  function pause() { active = undefined; }

  function currentTime(talk) {
    const now = nowMs();
    return time(now) ? Math.max(now, talk.updatedAt) : now;
  }

  async function read() {
    const view = copy(await store.read());
    if (view.unlocked !== true) pause();
    return view;
  }

  async function approve(input) {
    try {
      const limits = copy(input);
      const view = await read();
      const { talk } = view;
      if (view.unlocked !== true || view.saved !== null || talk.numberGiven !== 0 ||
          talk.session.turnCount !== 0 || talk.session.initiator !== 'buyer' ||
          durableRfqLifecycleRecordViolation(talk) !== null) return ask('buyer_sign_open');
      const approvedAt = currentTime(talk);
      const approval = { buyer, limits, approvedAt, channelId: talk.channelId, authorityHash: authorityHash(talk) };
      const refused = checkScope(view, approval, buyer, approvedAt);
      if (refused) return refused;
      const verdict = checkAnswer(view, limits, approvedAt, { action: 'offer', amount: limits.firstOffer }, talk.session.maxTurns);
      if (!verdict.ok) return verdict;
      if (view.fundsCheckedFor !== limits.topPrice) return ask('buyer_sign_funds');
      const limitsHash = digest(approval);
      const saved = seal({ approval, limitsHash, turns: {}, agreement: null });
      if (await store.replace(null, copy(saved)) !== true) return unknown();
      active = limitsHash;
      return { ok: true };
    } catch { return unknown(); }
  }

  async function goOn() {
    try {
      const view = await read();
      if (view.unlocked !== true) return ask('buyer_sign_resume');
      const refused = checkRecord(view.saved, view.saved?.limitsHash);
      if (refused) return refused;
      const scope = checkScope(view, view.saved.approval, buyer, currentTime(view.talk));
      if (scope) return scope;
      active = view.saved.limitsHash;
      return { ok: true };
    } catch { return unknown(); }
  }

  function evaluate(view, request, claimed = false) {
    const { saved } = view;
    const { draft } = request;
    const abort = draft?.message.type === 'abort';
    const refused = checkRecord(saved, active, abort && view.stopped === true && view.unlocked === true);
    if (refused) return refused;
    const now = currentTime(view.talk);
    const scope = checkScope(view, saved.approval, buyer, now, abort);
    if (scope) return scope;
    const { limits } = saved.approval;
    const slot = draft ? saved.turns[draft.message.sequence] : saved.agreement;
    const turns = abort ? [slot] : Object.values(saved.turns);
    const pending = [...turns, saved.agreement].find(entry => entry?.state === 'signing');
    if (claimed ? !pending || pending !== slot : pending) return unknown();
    if (Object.values(saved.turns).some(entry => entry.type === 'abort' && entry !== slot)) {
      return ask('buyer_sign_ended');
    }
    if (draft) {
      if (saved.agreement && (saved.agreement.state !== 'ready' || !abort)) {
        return ask('buyer_sign_ended');
      }
      const verdict = checkTurn(view, limits, now, draft);
      if (!verdict.ok) return verdict;
      if (slot && slot.messageHash !== draft.messageHash) return ask('buyer_sign_turn');
      // A signed draft beyond the transcript may still be waiting for its outbox save.
      if (!abort && !slot) {
        const { session, outbox } = view.talk;
        for (const [number, prior] of Object.entries(saved.turns)) {
          if (Number(number) <= session.lastSequence) continue;
          if (!outbox.some(({ state, packet }) => {
            if (state !== 'rejected' || packet.kind !== 'turn') return false;
            const { signature, ...fields } = JSON.parse(Buffer.from(packet.message, 'base64url'));
            return signature.signer === buyer && signature.value === prior.signature && digest(fields) === prior.messageHash;
          })) return unknown();
        }
      }
    } else {
      const verdict = agreementFor(view, limits, now, slot?.plan);
      if (!verdict.ok) return verdict;
      if (request.prepare) return verdict;
      if (!slot || !same(request.bytes, slot.plan.bytes)) return ask('buyer_sign_agreement');
    }
    return { ok: true, slot };
  }

  async function prepareAgreement() {
    try {
      const view = await read();
      const { saved } = view;
      const request = { prepare: true };
      const verdict = evaluate(view, request);
      if (!verdict.ok) return verdict;
      const { agreement: plan } = verdict;
      if (!saved.agreement) {
        const next = seal({ ...saved, agreement: { state: 'ready', plan } });
        if (await store.replace(saved, copy(next)) !== true) return unknown();
        const current = await read();
        if (!same(current.saved, next)) return unknown();
        const checked = evaluate(current, request);
        if (!checked.ok) return checked;
      }
      return { ok: true, approval: { generatedAt: plan.generatedAt, approvedAgreementHash: plan.approvedAgreementHash } };
    } catch { return unknown(); }
  }

  function update(saved, draft, entry) {
    const body = copy(saved);
    if (draft) body.turns[draft.message.sequence] = entry;
    else body.agreement = entry;
    return seal(body);
  }

  // The lifecycle supplies its unsigned turn or the exact bytes passed to
  // AgreementSigner.sign. Only a locally rebuilt domain can reach the key.
  async function mayBuyerSign(input) {
    let request;
    try {
      request = input instanceof Uint8Array
        ? { bytes: [...input] }
        : { draft: buildNegotiationMessage(input) };
    } catch { return ask('buyer_sign_input'); }
    try {
      const view = await read();
      const verdict = evaluate(view, request);
      if (!verdict.ok) return verdict;
      const { slot } = verdict;
      if (slot?.state === 'signed') {
        return validSignature(slot.signature) ? { ok: true, signature: slot.signature } : unknown();
      }
      const { draft } = request;
      const entry = draft ? { type: draft.message.type, messageHash: draft.messageHash } : { plan: slot.plan };
      const claimed = update(view.saved, draft, { ...entry, state: 'signing' });
      if (await store.replace(view.saved, copy(claimed)) !== true) return unknown();

      // An interrupted key call stays indeterminate. Never retry a claim.
      const current = await read();
      if (!same(current.saved, claimed)) return unknown();
      const checked = evaluate(current, request, true);
      if (!checked.ok) return checked;
      const bytes = draft ? draft.signedBytes : Uint8Array.from(checked.slot.plan.bytes);
      const signature = await sign(bytes);
      if (!validSignature(signature)) return unknown();
      const signed = update(claimed, draft, { ...entry, state: 'signed', signature });
      if (await store.replace(claimed, copy(signed)) !== true) return unknown();
      const after = await read();
      if (!same(after.saved, signed)) return unknown();
      const final = evaluate(after, request);
      return final.ok ? { ok: true, signature } : final;
    } catch { return unknown(); }
  }

  return { approve, pause, goOn, prepareAgreement, mayBuyerSign };
}
