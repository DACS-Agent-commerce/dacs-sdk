import { isDeepStrictEqual as same } from 'node:util';
import { baseUnits } from '@kynesyslabs/dacs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { deriveRfqPriceBand, validateRfqProposal } from '@kynesyslabs/dacs/negotiate';

const DEM_DECIMALS = 9;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;
const RANGE_KEYS = new Set(['lower', 'upper']);
const SETTINGS_KEYS = new Set(['answerMode', 'lowestPrice', 'aimPrice']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj, allowed) {
  if (Object.getOwnPropertySymbols(obj).length > 0) return false;
  for (const key of Object.keys(obj)) if (!allowed.has(key)) return false;
  return true;
}

function parseDemOs(value) {
  if (typeof value !== 'string' || value === '0' || !AMOUNT_RE.test(value)) return null;
  return BigInt(baseUnits(value, DEM_DECIMALS));
}

// A question that still waits for a person. Saves of the clock change nothing in it, so it keeps its id.
export const isOpenQuestion = target => !target.approved && (target.code ? !target.answer : Boolean(target.approval));

export function checkSellerOpening(range, settings, confirmedAmount) {
  if (!isPlainObject(range) || !hasOnlyKeys(range, RANGE_KEYS)) return { ok: false, code: 'changed' };
  const lowerOs = parseDemOs(range.lower);
  const upperOs = parseDemOs(range.upper);
  if (lowerOs === null || upperOs === null || lowerOs > upperOs) return { ok: false, code: 'changed' };
  if (!isPlainObject(settings) || !hasOnlyKeys(settings, SETTINGS_KEYS)) return { ok: false, code: 'changed' };
  if (settings.answerMode !== 'rules' && settings.answerMode !== 'ask') return { ok: false, code: 'changed' };
  const hasLowest = Object.hasOwn(settings, 'lowestPrice') && settings.lowestPrice !== undefined;
  let lowestOs = null;
  if (hasLowest) {
    lowestOs = parseDemOs(settings.lowestPrice);
    if (lowestOs === null || lowestOs > upperOs) return { ok: false, code: 'changed' };
  }
  const effectiveMinOs = lowestOs !== null && lowestOs > lowerOs ? lowestOs : lowerOs;
  if (confirmedAmount !== undefined) {
    const amountOs = parseDemOs(confirmedAmount);
    if (amountOs === null) return { ok: false, code: 'rule_answer' };
    if (amountOs < lowerOs || amountOs > upperOs) return { ok: false, code: 'rule_outside_range' };
    if (amountOs < effectiveMinOs) return { ok: false, code: 'rule_below_lowest' };
    return { ok: true, value: confirmedAmount };
  }
  if (settings.answerMode === 'ask' || !hasLowest) return { ok: false, code: 'ask' };
  const hasAim = Object.hasOwn(settings, 'aimPrice') && settings.aimPrice !== undefined;
  if (!hasAim) return { ok: false, code: 'ask' };
  const aimOs = parseDemOs(settings.aimPrice);
  if (aimOs === null || aimOs < effectiveMinOs || aimOs > upperOs) return { ok: false, code: 'ask' };
  return { ok: true, value: settings.aimPrice };
}

export function acceptedOpening(record, settings, agreed, saved) {
  const { session, transcript, jobId, channelId } = record;
  const { standingProposal: standing, buyer, seller, pricing, maxTurns, turnCount } = session;
  if (session.jobId !== jobId || session.channelId !== channelId || record.role !== 'seller' ||
      session.initiator !== 'seller' || session.status !== 'accepted' || turnCount !== 1 ||
      session.expectedSender !== buyer.primaryClaim ||
      transcript.length !== 2 || !Number.isSafeInteger(maxTurns) || maxTurns < 2 || maxTurns > 4 ||
      standing?.proposer !== seller.primaryClaim || !saved || saved.sequence !== 0 || saved.hash !== null ||
      saved.answer?.action !== 'offer') return null;
  let proposal;
  let accept;
  try {
    proposal = turn(record, -2);
    accept = turn(record, -1);
  } catch { return null; }
  const price = proposal.body?.price;
  if (proposal.type !== 'offer' || proposal.sender !== seller.primaryClaim ||
      proposal.refs !== undefined ||
      proposal.sequence !== standing.sequence || price?.currency !== 'DEM' ||
      price.amount !== saved.answer.amount || !same(standing.price, price) ||
      accept.type !== 'accept' || accept.sender !== buyer.primaryClaim ||
      accept.refs?.repliesTo !== standing.sequence ||
      accept.body?.acceptedSequence !== standing.sequence ||
      transcript.at(-1).sequence !== accept.sequence ||
      transcript.at(-1).messageHash !== session.lastMessageHash ||
      !same(agreed, session.agreed) ||
      !same(agreed, { ...price, sequence: accept.sequence, messageHash: session.lastMessageHash })) return null;
  try { validateRfqProposal({ rfqProposalVersion: '1', price }, pricing); } catch { return null; }
  const { minimum, maximum } = deriveRfqPriceBand(pricing);
  const range = { lower: minimum.amount, upper: maximum.amount };
  return { range, price, auto: checkSellerOpening(range, settings), manual: checkSellerOpening(range, settings, price.amount),
    proposalSentAt: proposal.sentAt, acceptSentAt: accept.sentAt };
}

// The lifecycle authenticates the transcript. Rebuild the unsigned hashes of the turns used for a decision.
function turn(record, index) {
  const entry = record.transcript.at(index);
  const { signature, ...message } = JSON.parse(Buffer.from(entry.message, 'base64url').toString('utf8'));
  const messageHash = sha256Hex(canonicalize(message));
  if (message.channelId !== record.channelId || signature.signer !== message.sender ||
      entry.sequence !== message.sequence || entry.messageHash !== messageHash) throw new Error('Invalid turn');
  return message;
}

function buyerOffer(record, settings, counters = 0, accepted = false) {
  const { session, transcript, jobId, channelId } = record;
  const { maxTurns, turnCount, pricing, standingProposal, buyer, seller } = session;
  const index = accepted ? -2 - counters : -1;
  const message = turn(record, index);
  const { sequence, sender, type, body } = message;
  const offer = body.price;
  const proposal = { rfqProposalVersion: '1', price: offer };
  const last = transcript.at(-1);
  if (session.jobId !== jobId || session.channelId !== channelId || record.role !== 'seller' ||
      session.status !== (accepted ? 'accepted' : 'open') || last.sequence !== session.lastSequence ||
      last.messageHash !== session.lastMessageHash || transcript.length !== turnCount + Number(accepted) ||
      !Number.isSafeInteger(maxTurns) || maxTurns < 2 || maxTurns > 4 || turnCount > maxTurns ||
      sender !== buyer.primaryClaim || !['offer', 'counter'].includes(type) || offer.currency !== 'DEM' ||
      session.expectedSender !== (counters ? buyer.primaryClaim : seller.primaryClaim) ||
      (!counters && !same(standingProposal, { ...proposal, sequence, proposer: sender }))) {
    throw new Error('Invalid proposal');
  }
  validateRfqProposal(proposal, pricing);
  const { minimum, maximum } = deriveRfqPriceBand(pricing);
  const range = { lower: minimum.amount, upper: maximum.amount };
  const turnsLeft = Math.max(0, maxTurns - (turnCount - counters));
  return { sequence, hash: transcript.at(index).messageHash, turnsLeft, input: { offer, range, turnsLeft: turnsLeft + 1, settings } };
}

function decide(rules, input, suggestion) {
  const base = rules.answerOffer(input);
  if (base.action === 'ask') return { code: base.why };
  if (suggestion === undefined) return { answer: base, source: 'rules' };
  const { suggestionRefused, ...answer } = rules.answerOffer({ ...input, suggestion });
  if (suggestionRefused || answer.action === 'ask') {
    return { answer: base, source: 'rules', suggestionRefused: suggestionRefused ?? 'rule_answer' };
  }
  return { answer, source: 'suggestion' };
}

export function offerReview(rules, record, settings, suggestion) {
  let offer;
  try {
    offer = buyerOffer(record, settings);
  } catch {
    return { code: 'ask_input' };
  }
  return { ...offer, ...(suggestion === undefined ? {} : { suggestion }), ...decide(rules, offer.input, suggestion) };
}

function matches(rules, offer, saved) {
  if (offer.sequence !== saved.sequence || offer.hash !== saved.hash || !same(offer.input, saved.input)) return false;
  const choice = decide(rules, offer.input, saved.suggestion);
  if (saved.source === 'person') return saved.requiresPerson === true || Boolean(choice.code && choice.code !== 'ask_input');
  return choice.source === saved.source && same(choice.answer, saved.answer);
}

export function checkTurn(rules, record, settings, saved) {
  const offer = buyerOffer(record, settings);
  if (!matches(rules, offer, saved)) return { ok: false, code: 'changed' };
  return rules.checkAnswer({ ...offer.input, answer: saved.answer, source: saved.source });
}

export function acceptedOffer(rules, record, agreed, saved) {
  const { session } = record;
  const { standingProposal: standing, buyer, seller } = session;
  const counter = standing.proposer === seller.primaryClaim;
  const offer = buyerOffer(record, saved.input.settings, Number(counter), true);
  const proposal = turn(record, -2);
  const accept = turn(record, -1);
  const price = counter ? { amount: saved.answer.amount, currency: 'DEM' } : offer.input.offer;
  if (counter && proposal.refs?.repliesTo !== offer.sequence) return null;
  if (accept.refs?.repliesTo !== standing.sequence) return null;
  if (!matches(rules, offer, saved) || saved.answer.action !== (counter ? 'counter' : 'accept') ||
      rules.checkAnswer({ ...offer.input, answer: saved.answer, source: saved.source }).ok !== true ||
      (counter && proposal.type !== 'counter') || proposal.sender !== standing.proposer ||
      proposal.sequence !== standing.sequence || !same(proposal.body.price, price) || !same(standing.price, price) ||
      accept.type !== 'accept' || accept.sender !== (counter ? buyer : seller).primaryClaim ||
      accept.body.acceptedSequence !== standing.sequence || !same(agreed, session.agreed) ||
      !same(agreed, { ...price, sequence: accept.sequence, messageHash: session.lastMessageHash })) return null;
  return { ...offer.input, offer: price, turnsLeft: Math.max(0, session.maxTurns - session.turnCount) + 1,
    proposalSentAt: proposal.sentAt, acceptSentAt: accept.sentAt };
}

export function sentence(rules, review, item, code = review.code ?? review.answer.action) {
  const amount = review.input?.offer?.amount;
  const values = { item, 8: amount, 9: review.answer?.amount ?? amount };
  return rules.SELLER_SENTENCES[code].replace(/\[(item|8|9)\]/g, (_, field) =>
    JSON.stringify(values[field] ?? '').slice(1, -1).replace(/[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
      character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')));
}
