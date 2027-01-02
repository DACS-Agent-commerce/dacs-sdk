import { baseUnits } from '@kynesyslabs/dacs/canonical';

const DEM_CURRENCY = 'DEM';
const DEM_DECIMALS = 9;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;
const CLAIM_RE = /^did:demos:agent:[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const LISTING_ID_RE = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
const JOB_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_UNTIL_AHEAD_MS = 24 * 60 * 60 * 1000;

export const REJECT_REASONS = Object.freeze([
  'price',
  'quantity',
  'listing-terms',
  'unspecified',
]);
const REJECT_REASON_SET = new Set(REJECT_REASONS);

export const BUYER_ASK_CODES = Object.freeze({
  input: 'buyer_ask_input',
  mode: 'buyer_ask_mode',
  limits: 'buyer_ask_limits',
});

export const BUYER_RULE_CODES = Object.freeze({
  answer: 'buyer_rule_answer',
  mode: 'buyer_rule_mode',
  limits: 'buyer_rule_limits',
  limitsChanged: 'buyer_rule_limits_changed',
  expired: 'buyer_rule_expired',
  checksFailed: 'buyer_rule_checks_failed',
  sellerNotListed: 'buyer_rule_seller_not_listed',
  stopped: 'buyer_rule_stopped',
  unclearMessage: 'buyer_rule_unclear_message',
  outsideRange: 'buyer_rule_outside_range',
  aboveCeiling: 'buyer_rule_above_ceiling',
  lastTurn: 'buyer_rule_last_turn',
  notBelowSellerPrice: 'buyer_rule_not_below_seller_price',
  notFirstMessage: 'buyer_rule_not_first_message',
  acceptMismatch: 'buyer_rule_accept_mismatch',
});

export const BUYER_SENTENCES = Object.freeze({
  offer: 'Offered [8] DEM for [item] under your rules.',
  accept: 'Accepted [9] DEM for [item], within your limit. Nothing is paid yet.',
  counter: 'Countered at [9] DEM for [item] under your rules.',
  decline: 'Declined for [item] under your rules.',
  buyer_ask_input: "An answer for [item] couldn't be judged by your rules. Please look at it.",
  buyer_ask_mode: 'This negotiation for [item] is waiting for your answer.',
  buyer_ask_limits: "Your limits for [item] are missing or don't fit the Listing. Please look at it.",
  buyer_rule_answer: "This answer isn't valid, so it wasn't sent.",
  buyer_rule_mode: 'Your agent is set to ask you before answering.',
  buyer_rule_limits: "Your limits are missing, don't fit this Listing, or are set too far ahead.",
  buyer_rule_limits_changed: 'Your limits changed after approval, so nothing was sent.',
  buyer_rule_expired: 'The time limit for your approval has passed, so nothing was sent.',
  buyer_rule_checks_failed: 'Both checks of the two sides must pass before answering.',
  buyer_rule_seller_not_listed: 'The seller is not on your list, so nothing was sent.',
  buyer_rule_stopped: 'A stop is set, so nothing was sent.',
  buyer_rule_unclear_message: 'An earlier message is in an unclear state, so nothing was sent.',
  buyer_rule_outside_range: "This price is outside the Listing's range, so it wasn't sent.",
  buyer_rule_above_ceiling: "This price is above your limit, so it wasn't sent.",
  buyer_rule_last_turn: 'This is the last turn. You can only accept or decline.',
  buyer_rule_not_below_seller_price: "A counter must be below the seller's latest price.",
  buyer_rule_not_first_message: 'An offer can only be sent as the first message.',
  buyer_rule_accept_mismatch: "This accept doesn't match the seller's latest saved message.",
});

const INPUT_KEYS = new Set([
  'sellerPrice',
  'ourLastPrice',
  'sellerMessage',
  'range',
  'turnsLeft',
  'limits',
  'suggestion',
  'state',
]);
const CHECK_KEYS = new Set([
  'answer',
  'sellerPrice',
  'ourLastPrice',
  'sellerMessage',
  'range',
  'turnsLeft',
  'limits',
  'state',
  'source',
]);
const PRICE_KEYS = new Set(['amount', 'currency']);
const MESSAGE_KEYS = new Set(['sequence', 'price']);
const RANGE_KEYS = new Set(['lower', 'upper']);
const LISTING_KEYS = new Set(['listingId', 'version', 'contentHash']);
const LIMITS_KEYS = new Set([
  'answerMode',
  'firstOffer',
  'topPrice',
  'until',
  'listing',
  'seller',
  'item',
  'currency',
  'jobId',
]);
const STATE_KEYS = new Set([
  'now',
  'limitsUnchanged',
  'bothChecksPassed',
  'sellerOnOwnList',
  'stopped',
  'unclearMessage',
  'listing',
  'seller',
  'jobId',
]);
const SUGGESTION_KEYS = new Set(['action', 'amount', 'reason']);
const ANSWER_KEYS = new Set(['action', 'amount', 'reason', 'repliesTo']);
const SOURCES = new Set(['rules', 'suggestion', 'person']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readPlainObject(value, allowed) {
  if (!isPlainObject(value)) return null;
  if (Object.getOwnPropertySymbols(value).length > 0) return null;
  const names = Object.getOwnPropertyNames(value);
  const out = Object.create(null);
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i];
    if (!allowed.has(key)) return null;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) return null;
    out[key] = desc.value;
  }
  return out;
}

function parseAmountOs(value) {
  if (typeof value !== 'string' || value === '0' || !AMOUNT_RE.test(value)) return null;
  return BigInt(baseUnits(value, DEM_DECIMALS));
}

function readPrice(value) {
  const obj = readPlainObject(value, PRICE_KEYS);
  if (!obj || obj.currency !== DEM_CURRENCY) return null;
  const amountOs = parseAmountOs(obj.amount);
  if (amountOs === null) return null;
  return { amount: obj.amount, currency: obj.currency, amountOs };
}

function readOptionalPrice(value) {
  if (value === undefined || value === null) return { ok: true, price: null };
  const price = readPrice(value);
  if (!price) return { ok: false, price: null };
  return { ok: true, price };
}

function readOptionalMessage(value) {
  if (value === undefined || value === null) return { ok: true, message: null };
  const obj = readPlainObject(value, MESSAGE_KEYS);
  if (!obj) return { ok: false, message: null };
  if (!Number.isSafeInteger(obj.sequence) || obj.sequence < 1) return { ok: false, message: null };
  const price = readPrice(obj.price);
  if (!price) return { ok: false, message: null };
  return { ok: true, message: { sequence: obj.sequence, price } };
}

function readRange(value) {
  const obj = readPlainObject(value, RANGE_KEYS);
  if (!obj) return null;
  const lowerOs = parseAmountOs(obj.lower);
  const upperOs = parseAmountOs(obj.upper);
  if (lowerOs === null || upperOs === null || lowerOs > upperOs) return null;
  return { lower: obj.lower, upper: obj.upper, lowerOs, upperOs };
}

function readListing(value) {
  const obj = readPlainObject(value, LISTING_KEYS);
  if (!obj) return null;
  if (typeof obj.listingId !== 'string' || !LISTING_ID_RE.test(obj.listingId)) return null;
  if (!Number.isSafeInteger(obj.version) || obj.version < 1) return null;
  if (typeof obj.contentHash !== 'string' || !HASH_RE.test(obj.contentHash)) return null;
  return {
    listingId: obj.listingId,
    version: obj.version,
    contentHash: obj.contentHash,
  };
}

function sameListing(a, b) {
  return a.listingId === b.listingId && a.version === b.version && a.contentHash === b.contentHash;
}

function isNonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidTurnCount(turnsLeft) {
  return Number.isSafeInteger(turnsLeft) && turnsLeft >= 1;
}

function readState(value) {
  const obj = readPlainObject(value, STATE_KEYS);
  if (!obj) return null;
  const listing = readListing(obj.listing);
  if (!isNonNegativeSafeInt(obj.now)) return null;
  if (typeof obj.limitsUnchanged !== 'boolean') return null;
  if (typeof obj.bothChecksPassed !== 'boolean') return null;
  if (typeof obj.sellerOnOwnList !== 'boolean') return null;
  if (typeof obj.stopped !== 'boolean') return null;
  if (typeof obj.unclearMessage !== 'boolean') return null;
  if (!listing) return null;
  if (typeof obj.seller !== 'string' || !CLAIM_RE.test(obj.seller)) return null;
  if (typeof obj.jobId !== 'string' || !JOB_ID_RE.test(obj.jobId)) return null;
  return {
    now: obj.now,
    limitsUnchanged: obj.limitsUnchanged,
    bothChecksPassed: obj.bothChecksPassed,
    sellerOnOwnList: obj.sellerOnOwnList,
    stopped: obj.stopped,
    unclearMessage: obj.unclearMessage,
    listing,
    seller: obj.seller,
    jobId: obj.jobId,
  };
}

function readCheckedLimits(rawLimits, range, state) {
  const firstOfferOs = parseAmountOs(rawLimits.firstOffer);
  const topPriceOs = parseAmountOs(rawLimits.topPrice);
  const listing = readListing(rawLimits.listing);
  if (
    firstOfferOs === null ||
    topPriceOs === null ||
    !isNonNegativeSafeInt(rawLimits.until) ||
    !listing ||
    typeof rawLimits.seller !== 'string' || !CLAIM_RE.test(rawLimits.seller) ||
    typeof rawLimits.item !== 'string' || rawLimits.item.trim().length === 0 ||
    rawLimits.currency !== DEM_CURRENCY ||
    typeof rawLimits.jobId !== 'string' || !JOB_ID_RE.test(rawLimits.jobId)
  ) {
    return { ok: false, code: BUYER_RULE_CODES.limits };
  }
  if (!sameListing(listing, state.listing) || rawLimits.seller !== state.seller || rawLimits.jobId !== state.jobId) {
    return { ok: false, code: BUYER_RULE_CODES.limits };
  }
  if (topPriceOs <= range.lowerOs) {
    return { ok: false, code: BUYER_RULE_CODES.limits };
  }
  const ceilingOs = topPriceOs < range.upperOs ? topPriceOs : range.upperOs;
  const ceiling = topPriceOs < range.upperOs ? rawLimits.topPrice : range.upper;
  if (firstOfferOs < range.lowerOs || firstOfferOs > ceilingOs) {
    return { ok: false, code: BUYER_RULE_CODES.limits };
  }
  if (rawLimits.until - state.now > MAX_UNTIL_AHEAD_MS) {
    return { ok: false, code: BUYER_RULE_CODES.limits };
  }
  return {
    ok: true,
    limits: {
      answerMode: rawLimits.answerMode,
      firstOffer: rawLimits.firstOffer,
      firstOfferOs,
      topPrice: rawLimits.topPrice,
      topPriceOs,
      ceiling,
      ceilingOs,
      until: rawLimits.until,
      listing,
      seller: rawLimits.seller,
      item: rawLimits.item,
      currency: rawLimits.currency,
      jobId: rawLimits.jobId,
    },
  };
}

// Before Vet there is no verdict. Check only the local consent and price band.
export function startLimits(limits, band, state) {
  const raw = readPlainObject(limits, LIMITS_KEYS), range = readRange(band);
  return raw && range && ['ask', 'rules'].includes(raw.answerMode)
    && raw.until >= state.now && readCheckedLimits(raw, range, state).ok;
}

function checkStateGates(state, limits) {
  if (state.limitsUnchanged !== true) return { ok: false, code: BUYER_RULE_CODES.limitsChanged };
  if (state.now >= limits.until) return { ok: false, code: BUYER_RULE_CODES.expired };
  if (state.bothChecksPassed !== true) return { ok: false, code: BUYER_RULE_CODES.checksFailed };
  if (state.sellerOnOwnList !== true) return { ok: false, code: BUYER_RULE_CODES.sellerNotListed };
  if (state.stopped !== false) return { ok: false, code: BUYER_RULE_CODES.stopped };
  if (state.unclearMessage !== false) return { ok: false, code: BUYER_RULE_CODES.unclearMessage };
  return { ok: true };
}

function normalizeAnswer(answer) {
  if (answer.action === 'offer') return { action: 'offer', amount: answer.amount };
  if (answer.action === 'accept') {
    return { action: 'accept', amount: answer.amount, repliesTo: answer.repliesTo };
  }
  if (answer.action === 'counter') return { action: 'counter', amount: answer.amount };
  return { action: 'decline', reason: answer.reason };
}

export function checkBuyerAnswer(input) {
  const obj = readPlainObject(input, CHECK_KEYS);
  if (!obj) return { ok: false, code: BUYER_RULE_CODES.answer };

  const source = obj.source === undefined ? 'rules' : obj.source;
  if (typeof source !== 'string' || !SOURCES.has(source)) {
    return { ok: false, code: BUYER_RULE_CODES.answer };
  }

  const sellerPriceResult = readOptionalPrice(obj.sellerPrice);
  const ourLastResult = readOptionalPrice(obj.ourLastPrice);
  const sellerMessageResult = readOptionalMessage(obj.sellerMessage);
  const range = readRange(obj.range);
  const rawLimits = readPlainObject(obj.limits, LIMITS_KEYS);
  const state = readState(obj.state);
  const answer = readPlainObject(obj.answer, ANSWER_KEYS);
  if (
    !sellerPriceResult.ok ||
    !ourLastResult.ok ||
    !sellerMessageResult.ok ||
    !range ||
    !isValidTurnCount(obj.turnsLeft) ||
    !rawLimits ||
    !state ||
    !answer
  ) {
    return { ok: false, code: BUYER_RULE_CODES.answer };
  }

  const sellerPrice = sellerPriceResult.price;
  const ourLastPrice = ourLastResult.price;
  const sellerMessage = sellerMessageResult.message;
  const turnsLeft = obj.turnsLeft;

  if (source !== 'person' && rawLimits.answerMode !== 'rules') {
    return { ok: false, code: BUYER_RULE_CODES.mode };
  }

  const limitsResult = readCheckedLimits(rawLimits, range, state);
  if (!limitsResult.ok) return limitsResult;
  const limits = limitsResult.limits;

  const gateResult = checkStateGates(state, limits);
  if (!gateResult.ok) return gateResult;

  if (answer.action === 'offer') {
    if (answer.reason !== undefined || answer.repliesTo !== undefined) {
      return { ok: false, code: BUYER_RULE_CODES.answer };
    }
    const offerOs = parseAmountOs(answer.amount);
    if (offerOs === null) return { ok: false, code: BUYER_RULE_CODES.answer };
    if (sellerPrice !== null || ourLastPrice !== null) {
      return { ok: false, code: BUYER_RULE_CODES.notFirstMessage };
    }
    if (offerOs < range.lowerOs || offerOs > range.upperOs) {
      return { ok: false, code: BUYER_RULE_CODES.outsideRange };
    }
    if (offerOs > limits.ceilingOs) return { ok: false, code: BUYER_RULE_CODES.aboveCeiling };
    return { ok: true };
  }

  if (answer.action === 'accept') {
    if (answer.reason !== undefined) return { ok: false, code: BUYER_RULE_CODES.answer };
    if (!sellerPrice || !sellerMessage) {
      return { ok: false, code: BUYER_RULE_CODES.acceptMismatch };
    }
    const acceptOs = parseAmountOs(answer.amount);
    if (
      acceptOs === null ||
      !Number.isSafeInteger(answer.repliesTo) ||
      answer.repliesTo < 1 ||
      answer.repliesTo !== sellerMessage.sequence ||
      acceptOs !== sellerMessage.price.amountOs ||
      sellerMessage.price.amountOs !== sellerPrice.amountOs
    ) {
      return { ok: false, code: BUYER_RULE_CODES.acceptMismatch };
    }
    if (sellerMessage.price.amountOs < range.lowerOs || sellerMessage.price.amountOs > range.upperOs) {
      return { ok: false, code: BUYER_RULE_CODES.outsideRange };
    }
    if (sellerMessage.price.amountOs > limits.ceilingOs) {
      return { ok: false, code: BUYER_RULE_CODES.aboveCeiling };
    }
    return { ok: true };
  }

  if (answer.action === 'counter') {
    if (answer.reason !== undefined) return { ok: false, code: BUYER_RULE_CODES.answer };
    if (answer.repliesTo !== undefined) {
      if (!sellerMessage || !Number.isSafeInteger(answer.repliesTo) || answer.repliesTo !== sellerMessage.sequence) {
        return { ok: false, code: BUYER_RULE_CODES.answer };
      }
    }
    const counterOs = parseAmountOs(answer.amount);
    if (counterOs === null) return { ok: false, code: BUYER_RULE_CODES.answer };
    if (turnsLeft < 2) return { ok: false, code: BUYER_RULE_CODES.lastTurn };
    if (!sellerPrice) return { ok: false, code: BUYER_RULE_CODES.notBelowSellerPrice };
    if (counterOs < range.lowerOs || counterOs > range.upperOs) {
      return { ok: false, code: BUYER_RULE_CODES.outsideRange };
    }
    if (counterOs > limits.ceilingOs) return { ok: false, code: BUYER_RULE_CODES.aboveCeiling };
    if (counterOs >= sellerPrice.amountOs) {
      return { ok: false, code: BUYER_RULE_CODES.notBelowSellerPrice };
    }
    return { ok: true };
  }

  if (answer.action === 'decline') {
    if (answer.amount !== undefined) return { ok: false, code: BUYER_RULE_CODES.answer };
    if (answer.repliesTo !== undefined) {
      if (!sellerMessage || !Number.isSafeInteger(answer.repliesTo) || answer.repliesTo !== sellerMessage.sequence) {
        return { ok: false, code: BUYER_RULE_CODES.answer };
      }
    }
    if (typeof answer.reason !== 'string' || !REJECT_REASON_SET.has(answer.reason)) {
      return { ok: false, code: BUYER_RULE_CODES.answer };
    }
    return { ok: true };
  }

  return { ok: false, code: BUYER_RULE_CODES.answer };
}

function toCandidateAnswer(suggestion, sellerPrice, sellerMessage) {
  if (suggestion.action === 'accept' && suggestion.reason === undefined) {
    return {
      action: 'accept',
      amount: suggestion.amount !== undefined ? suggestion.amount : sellerPrice?.amount,
      repliesTo: sellerMessage?.sequence,
    };
  }
  return suggestion;
}

export function answerSeller(input) {
  const obj = readPlainObject(input, INPUT_KEYS);
  if (!obj) return { action: 'ask', why: BUYER_ASK_CODES.input };

  let suggestion;
  if (obj.suggestion !== undefined) {
    suggestion = readPlainObject(obj.suggestion, SUGGESTION_KEYS);
    if (!suggestion) return { action: 'ask', why: BUYER_ASK_CODES.input };
  }

  const sellerPriceResult = readOptionalPrice(obj.sellerPrice);
  const ourLastResult = readOptionalPrice(obj.ourLastPrice);
  const sellerMessageResult = readOptionalMessage(obj.sellerMessage);
  const range = readRange(obj.range);
  const rawLimits = readPlainObject(obj.limits, LIMITS_KEYS);
  const state = readState(obj.state);
  if (
    !sellerPriceResult.ok ||
    !ourLastResult.ok ||
    !sellerMessageResult.ok ||
    !range ||
    !isValidTurnCount(obj.turnsLeft) ||
    !rawLimits ||
    !state
  ) {
    return { action: 'ask', why: BUYER_ASK_CODES.input };
  }

  const sellerPrice = sellerPriceResult.price;
  const ourLastPrice = ourLastResult.price;
  const sellerMessage = sellerMessageResult.message;
  const turnsLeft = obj.turnsLeft;

  if (sellerPrice !== null) {
    if (!sellerMessage || sellerMessage.price.amountOs !== sellerPrice.amountOs) {
      return { action: 'ask', why: BUYER_ASK_CODES.input };
    }
    if (sellerPrice.amountOs < range.lowerOs || sellerPrice.amountOs > range.upperOs) {
      return { action: 'ask', why: BUYER_ASK_CODES.input };
    }
  } else if (sellerMessage !== null) {
    return { action: 'ask', why: BUYER_ASK_CODES.input };
  }

  if (rawLimits.answerMode !== 'rules') {
    return { action: 'ask', why: BUYER_ASK_CODES.mode };
  }

  const limitsResult = readCheckedLimits(rawLimits, range, state);
  if (!limitsResult.ok) {
    return { action: 'ask', why: BUYER_ASK_CODES.limits };
  }
  const limits = limitsResult.limits;

  let result;
  if (sellerPrice === null) {
    result = { action: 'offer', amount: limits.firstOffer };
  } else if (sellerPrice.amountOs <= limits.ceilingOs) {
    result = { action: 'accept', amount: sellerPrice.amount, repliesTo: sellerMessage.sequence };
  } else if (turnsLeft >= 2 && (ourLastPrice === null || limits.ceilingOs > ourLastPrice.amountOs)) {
    result = { action: 'counter', amount: limits.ceiling };
  } else {
    result = { action: 'decline', reason: 'price' };
  }

  const checkBase = {
    sellerPrice: sellerPrice ? { amount: sellerPrice.amount, currency: sellerPrice.currency } : null,
    ourLastPrice: ourLastPrice ? { amount: ourLastPrice.amount, currency: ourLastPrice.currency } : null,
    sellerMessage: sellerMessage
      ? { sequence: sellerMessage.sequence, price: { amount: sellerMessage.price.amount, currency: sellerMessage.price.currency } }
      : null,
    range: { lower: range.lower, upper: range.upper },
    turnsLeft,
    limits: {
      answerMode: limits.answerMode,
      firstOffer: limits.firstOffer,
      topPrice: limits.topPrice,
      until: limits.until,
      listing: {
        listingId: limits.listing.listingId,
        version: limits.listing.version,
        contentHash: limits.listing.contentHash,
      },
      seller: limits.seller,
      item: limits.item,
      currency: limits.currency,
      jobId: limits.jobId,
    },
    state: {
      now: state.now,
      limitsUnchanged: state.limitsUnchanged,
      bothChecksPassed: state.bothChecksPassed,
      sellerOnOwnList: state.sellerOnOwnList,
      stopped: state.stopped,
      unclearMessage: state.unclearMessage,
      listing: {
        listingId: state.listing.listingId,
        version: state.listing.version,
        contentHash: state.listing.contentHash,
      },
      seller: state.seller,
      jobId: state.jobId,
    },
  };

  let resultSource = 'rules';
  let suggestionRefused;
  if (suggestion !== undefined) {
    const candidate = toCandidateAnswer(suggestion, sellerPrice, sellerMessage);
    const verdict = checkBuyerAnswer({
      ...checkBase,
      answer: candidate,
      source: 'suggestion',
    });
    if (verdict.ok) {
      result = normalizeAnswer(candidate);
      resultSource = 'suggestion';
    } else {
      suggestionRefused = verdict.code;
    }
  }

  const finalCheck = checkBuyerAnswer({
    ...checkBase,
    answer: result,
    source: resultSource,
  });
  if (!finalCheck.ok) {
    return { action: 'ask', why: finalCheck.code };
  }
  return suggestionRefused === undefined ? result : { ...result, suggestionRefused };
}
