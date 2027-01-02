import { baseUnits } from '@kynesyslabs/dacs';

const DEM_CURRENCY = 'DEM';
const DEM_DECIMALS = 9;
const AMOUNT_RE = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;

export const REJECT_REASONS = Object.freeze([
  'price',
  'quantity',
  'listing-terms',
  'unspecified',
]);
const REJECT_REASON_SET = new Set(REJECT_REASONS);

export const ASK_CODES = Object.freeze({
  mode: 'ask_mode',
  noLowest: 'ask_no_lowest',
  settingMissing: 'ask_setting_missing',
  settingsWrong: 'ask_settings_wrong',
  input: 'ask_input',
});

export const RULE_CODES = Object.freeze({
  belowLowest: 'rule_below_lowest',
  noLowest: 'rule_no_lowest',
  outsideRange: 'rule_outside_range',
  lastTurn: 'rule_last_turn',
  notAboveOffer: 'rule_not_above_offer',
  answer: 'rule_answer',
});

export const SELLER_SENTENCES = Object.freeze({
  // [9] stands for the accepted offer amount in DEM; [item] stands for the Listing title.
  accept: 'Offer [9] DEM for [item]. Accepted by your rules. The buyer still has to sign the Agreement.',
  // [8] stands for the buyer's offered amount in DEM; [9] stands for the counter amount.
  counter: 'Offer [8] DEM for [item]. Answered [9] by your rules.',
  decline: 'Offer [8] DEM for [item]. Declined by your rules.',
  ask_mode: 'Offer [8] DEM for [item] is waiting for your answer.',
  ask_no_lowest: 'Offer [8] DEM for [item] is waiting for your answer. No lowest price is set.',
  ask_setting_missing: 'Offer [8] DEM for [item] is waiting for your answer. The setting `aimPrice` is missing.',
  ask_settings_wrong: "Offer [8] DEM for [item] is waiting for your answer. Your price settings don't fit together or don't fit the Listing.",
  ask_input: "An offer for [item] couldn't be judged by your rules. Please look at it.",
  rule_below_lowest: "This answer is below your lowest price, so it wasn't sent. To go lower, change your lowest price first.",
  rule_no_lowest: 'No lowest price is set, so only you can answer.',
  rule_outside_range: "This price is outside the range in your Listing, so it wasn't sent.",
  rule_last_turn: 'This is the last turn. You can only accept or decline.',
  rule_not_above_offer: 'The buyer already offers this price or more. Accept it instead.',
  rule_answer: "This answer isn't valid, so it wasn't sent.",
  changed: "What you answered has changed since you saw it, so your answer wasn't sent. Please look at the talk again.",
});

const INPUT_KEYS = new Set(['offer', 'range', 'turnsLeft', 'settings', 'suggestion']);
const CHECK_KEYS = new Set(['answer', 'offer', 'range', 'turnsLeft', 'settings', 'source']);
const OFFER_KEYS = new Set(['amount', 'currency']);
const RANGE_KEYS = new Set(['lower', 'upper']);
const SETTINGS_KEYS = new Set(['answerMode', 'lowestPrice', 'aimPrice']);
const ANSWER_KEYS = new Set(['action', 'amount', 'reason']);
const SOURCES = new Set(['rules', 'suggestion', 'person']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj, allowed) {
  if (Object.getOwnPropertySymbols(obj).length > 0) return false;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    if (!allowed.has(keys[i])) return false;
  }
  return true;
}

function parseAmountOs(value) {
  if (typeof value !== 'string' || value === '0' || !AMOUNT_RE.test(value)) return null;
  return BigInt(baseUnits(value, DEM_DECIMALS));
}

function readOffer(offer) {
  if (!isPlainObject(offer) || !hasOnlyKeys(offer, OFFER_KEYS)) return null;
  const amount = offer.amount;
  const currency = offer.currency;
  if (currency !== DEM_CURRENCY) return null;
  const amountOs = parseAmountOs(amount);
  if (amountOs === null) return null;
  return { amount, currency, amountOs };
}

function readRange(range) {
  if (!isPlainObject(range) || !hasOnlyKeys(range, RANGE_KEYS)) return null;
  const lower = range.lower;
  const upper = range.upper;
  const lowerOs = parseAmountOs(lower);
  const upperOs = parseAmountOs(upper);
  if (lowerOs === null || upperOs === null || lowerOs > upperOs) return null;
  return { lower, upper, lowerOs, upperOs };
}

function readSettings(settings) {
  if (!isPlainObject(settings) || !hasOnlyKeys(settings, SETTINGS_KEYS)) return null;
  return {
    answerMode: settings.answerMode,
    lowestPrice: settings.lowestPrice,
    aimPrice: settings.aimPrice,
  };
}

function readAnswer(answer) {
  if (!isPlainObject(answer) || !hasOnlyKeys(answer, ANSWER_KEYS)) return null;
  return {
    action: answer.action,
    amount: answer.amount,
    reason: answer.reason,
  };
}

function isValidTurnCount(turnsLeft) {
  return Number.isSafeInteger(turnsLeft) && turnsLeft >= 1;
}

function normalizeAnswer(answer) {
  if (answer.action === 'accept') return { action: 'accept' };
  if (answer.action === 'counter') return { action: 'counter', amount: answer.amount };
  return { action: 'decline', reason: answer.reason };
}

export function checkAnswer(input) {
  if (!isPlainObject(input) || !hasOnlyKeys(input, CHECK_KEYS)) {
    return { ok: false, code: RULE_CODES.answer };
  }
  const source = input.source === undefined ? 'rules' : input.source;
  if (typeof source !== 'string' || !SOURCES.has(source)) {
    return { ok: false, code: RULE_CODES.answer };
  }
  const offer = readOffer(input.offer);
  const range = readRange(input.range);
  const turnsLeft = input.turnsLeft;
  const settings = readSettings(input.settings);
  const answer = readAnswer(input.answer);
  if (!offer || !range || !isValidTurnCount(turnsLeft) || !settings || !answer) {
    return { ok: false, code: RULE_CODES.answer };
  }

  let floorOs;
  if (settings.lowestPrice === undefined || settings.lowestPrice === null) {
    if (source !== 'person') return { ok: false, code: RULE_CODES.noLowest };
    floorOs = range.lowerOs;
  } else {
    const lowestOs = parseAmountOs(settings.lowestPrice);
    if (lowestOs === null) return { ok: false, code: RULE_CODES.noLowest };
    floorOs = lowestOs > range.lowerOs ? lowestOs : range.lowerOs;
  }

  if (answer.action === 'accept') {
    if (answer.reason !== undefined) return { ok: false, code: RULE_CODES.answer };
    if (answer.amount !== undefined) {
      const acceptOs = parseAmountOs(answer.amount);
      if (acceptOs === null || acceptOs !== offer.amountOs) {
        return { ok: false, code: RULE_CODES.answer };
      }
    }
    if (offer.amountOs < range.lowerOs || offer.amountOs > range.upperOs) {
      return { ok: false, code: RULE_CODES.outsideRange };
    }
    if (offer.amountOs < floorOs) return { ok: false, code: RULE_CODES.belowLowest };
    return { ok: true };
  }

  if (answer.action === 'counter') {
    if (answer.reason !== undefined) return { ok: false, code: RULE_CODES.answer };
    const counterOs = parseAmountOs(answer.amount);
    if (counterOs === null) return { ok: false, code: RULE_CODES.answer };
    if (turnsLeft < 2) return { ok: false, code: RULE_CODES.lastTurn };
    if (counterOs < range.lowerOs || counterOs > range.upperOs) {
      return { ok: false, code: RULE_CODES.outsideRange };
    }
    if (counterOs < floorOs) return { ok: false, code: RULE_CODES.belowLowest };
    if (counterOs <= offer.amountOs) return { ok: false, code: RULE_CODES.notAboveOffer };
    return { ok: true };
  }

  if (answer.action === 'decline') {
    if (answer.amount !== undefined) return { ok: false, code: RULE_CODES.answer };
    if (typeof answer.reason !== 'string' || !REJECT_REASON_SET.has(answer.reason)) {
      return { ok: false, code: RULE_CODES.answer };
    }
    return { ok: true };
  }

  return { ok: false, code: RULE_CODES.answer };
}

export function answerOffer(input) {
  if (!isPlainObject(input) || !hasOnlyKeys(input, INPUT_KEYS)) {
    return { action: 'ask', why: ASK_CODES.input };
  }
  const offer = readOffer(input.offer);
  const range = readRange(input.range);
  const turnsLeft = input.turnsLeft;
  const settings = readSettings(input.settings);
  const rawSuggestion = input.suggestion;
  let suggestion;
  // A malformed suggestion (not a plain answer object or with extra fields) asks the person.
  if (rawSuggestion !== undefined) {
    suggestion = readAnswer(rawSuggestion);
    if (!suggestion) return { action: 'ask', why: ASK_CODES.input };
  }
  if (!offer || !range || !isValidTurnCount(turnsLeft) || !settings) {
    return { action: 'ask', why: ASK_CODES.input };
  }
  if (offer.amountOs < range.lowerOs || offer.amountOs > range.upperOs) {
    return { action: 'ask', why: ASK_CODES.input };
  }

  if (settings.answerMode !== 'rules') {
    return { action: 'ask', why: ASK_CODES.mode };
  }

  if (settings.lowestPrice === undefined || settings.lowestPrice === null) {
    return { action: 'ask', why: ASK_CODES.noLowest };
  }
  const lowestOs = parseAmountOs(settings.lowestPrice);
  if (lowestOs === null) {
    return { action: 'ask', why: ASK_CODES.settingsWrong };
  }

  if (settings.aimPrice === undefined || settings.aimPrice === null) {
    return { action: 'ask', why: ASK_CODES.settingMissing };
  }
  const aimOs = parseAmountOs(settings.aimPrice);
  const floorOs = lowestOs > range.lowerOs ? lowestOs : range.lowerOs;
  if (aimOs === null || aimOs < floorOs || aimOs > range.upperOs) {
    return { action: 'ask', why: ASK_CODES.settingsWrong };
  }

  let result;
  if (offer.amountOs >= aimOs) {
    result = { action: 'accept' };
  } else if (turnsLeft === 1) {
    result = offer.amountOs >= floorOs
      ? { action: 'accept' }
      : { action: 'decline', reason: 'price' };
  } else {
    result = { action: 'counter', amount: settings.aimPrice };
  }

  const cleanOffer = { amount: offer.amount, currency: offer.currency };
  const cleanRange = { lower: range.lower, upper: range.upper };
  let resultSource = 'rules';
  let suggestionRefused;
  if (suggestion !== undefined) {
    const verdict = checkAnswer({
      answer: suggestion,
      offer: cleanOffer,
      range: cleanRange,
      turnsLeft,
      settings,
      source: 'suggestion',
    });
    if (verdict.ok) {
      result = normalizeAnswer(suggestion);
      resultSource = 'suggestion';
    } else {
      suggestionRefused = verdict.code;
    }
  }

  const finalCheck = checkAnswer({
    answer: result,
    offer: cleanOffer,
    range: cleanRange,
    turnsLeft,
    settings,
    source: resultSource,
  });
  if (!finalCheck.ok) {
    return { action: 'ask', why: ASK_CODES.settingsWrong };
  }
  return suggestionRefused === undefined ? result : { ...result, suggestionRefused };
}
