import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerSeller,
  checkBuyerAnswer,
  BUYER_ASK_CODES,
  BUYER_RULE_CODES,
  BUYER_SENTENCES,
  REJECT_REASONS,
} from '../src/dacs/negotiation-buyer-rules.mjs';

const SELLER = `did:demos:agent:${'a'.repeat(64)}`;
const OTHER_SELLER = `did:demos:agent:${'b'.repeat(64)}`;
const LISTING_HASH = 'c'.repeat(64);
const OTHER_HASH = 'd'.repeat(64);
const JOB_ID = '01KD9Q0V3M0000000000000001';
const OTHER_JOB_ID = '01KD9Q0V3M0000000000000002';
const NOW = 1_798_243_200_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const LISTING = Object.freeze({
  listingId: 'example-item',
  version: 3,
  contentHash: LISTING_HASH,
});

const RANGE = Object.freeze({ lower: '7', upper: '11' });

function makeLimits(overrides = {}) {
  return {
    answerMode: 'rules',
    firstOffer: '8',
    topPrice: '9.5',
    until: NOW + 60 * 60 * 1000,
    listing: { ...LISTING },
    seller: SELLER,
    item: 'Sample Report',
    currency: 'DEM',
    jobId: JOB_ID,
    ...overrides,
  };
}

function makeState(overrides = {}) {
  return {
    now: NOW,
    limitsUnchanged: true,
    bothChecksPassed: true,
    sellerOnOwnList: true,
    stopped: false,
    unclearMessage: false,
    listing: { ...LISTING },
    seller: SELLER,
    jobId: JOB_ID,
    ...overrides,
  };
}

function price(amount, currency = 'DEM') {
  return { amount, currency };
}

function message(sequence, amount, currency = 'DEM') {
  return { sequence, price: price(amount, currency) };
}

function baseInput(overrides = {}) {
  return {
    sellerPrice: null,
    ourLastPrice: null,
    sellerMessage: null,
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits(),
    state: makeState(),
    ...overrides,
  };
}

// Independent whole-unit conversion for test verification (does not call baseUnits).
const TEN_POW_9 = 1_000_000_000n;
const TEST_AMOUNT_RE = /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/;

function toWholeUnits(amount) {
  if (typeof amount !== 'string' || amount === '0' || !TEST_AMOUNT_RE.test(amount)) return null;
  const dot = amount.indexOf('.');
  if (dot === -1) return BigInt(amount) * TEN_POW_9;
  const whole = amount.slice(0, dot);
  const frac = amount.slice(dot + 1).padEnd(9, '0');
  return BigInt(whole) * TEN_POW_9 + BigInt(frac);
}

function fromWholeUnits(units) {
  const whole = units / TEN_POW_9;
  const frac = units % TEN_POW_9;
  if (frac === 0n) return whole.toString();
  return `${whole.toString()}.${frac.toString().padStart(9, '0').replace(/0+$/, '')}`;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('last answer uses the four decline reasons and reserves one turn for acceptance', () => {
  const reasons = ['price', 'quantity', 'listing-terms', 'unspecified'];
  assert.deepEqual(REJECT_REASONS, reasons);
  const input = baseInput({
    sellerPrice: price('9'), ourLastPrice: price('8'), sellerMessage: message(2, '9'), turnsLeft: 1,
  });
  const check = (answer, turnsLeft = 1) => checkBuyerAnswer({ ...input, answer, turnsLeft });
  const counter = { action: 'counter', amount: '8.5' };
  const accept = { action: 'accept', amount: '9', repliesTo: 2 };
  assert.deepEqual(answerSeller(input), accept);
  assert.deepEqual(check(accept), { ok: true });
  assert.deepEqual(check(counter, 2), { ok: true });
  assert.deepEqual(check(counter), { ok: false, code: BUYER_RULE_CODES.lastTurn });
  for (const reason of reasons) assert.deepEqual(check({ action: 'decline', reason }), { ok: true });
  for (const reason of ['price-not-accepted', 'item-unavailable', 'not-now', 'other']) {
    assert.deepEqual(check({ action: 'decline', reason }), { ok: false, code: BUYER_RULE_CODES.answer });
  }
});

test('opening turn offers firstOffer, and firstOffer above ceiling asks with buyer_ask_limits', () => {
  const opened = answerSeller(baseInput());
  assert.deepEqual(opened, { action: 'offer', amount: '8' });

  const tooHigh = answerSeller(baseInput({
    limits: makeLimits({ firstOffer: '9.6' }),
  }));
  assert.deepEqual(tooHigh, { action: 'ask', why: 'buyer_ask_limits' });

  const atLower = answerSeller(baseInput({
    limits: makeLimits({ firstOffer: '7' }),
  }));
  assert.deepEqual(atLower, { action: 'offer', amount: '7' });

  const atCeiling = answerSeller(baseInput({
    limits: makeLimits({ firstOffer: '9.5' }),
  }));
  assert.deepEqual(atCeiling, { action: 'offer', amount: '9.5' });

  const belowLower = answerSeller(baseInput({
    limits: makeLimits({ firstOffer: '6.999999999' }),
  }));
  assert.deepEqual(belowLower, { action: 'ask', why: 'buyer_ask_limits' });

  const topAtLower = answerSeller(baseInput({
    limits: makeLimits({ firstOffer: '7', topPrice: '7' }),
  }));
  assert.deepEqual(topAtLower, { action: 'ask', why: 'buyer_ask_limits' });
});

test('seller price at ceiling accepts and one smallest unit above ceiling counters at ceiling', () => {
  const atCeiling = answerSeller(baseInput({
    sellerPrice: price('9.5'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9.5'),
  }));
  assert.deepEqual(atCeiling, { action: 'accept', amount: '9.5', repliesTo: 2 });

  const oneUnitAbove = answerSeller(baseInput({
    sellerPrice: price('9.500000001'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9.500000001'),
  }));
  assert.deepEqual(oneUnitAbove, { action: 'counter', amount: '9.5' });

  const oneUnitBelow = answerSeller(baseInput({
    sellerPrice: price('9.499999999'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9.499999999'),
  }));
  assert.deepEqual(oneUnitBelow, { action: 'accept', amount: '9.499999999', repliesTo: 2 });
});

test('seller price above ceiling on last turn declines with price', () => {
  const res = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('8'),
    sellerMessage: message(4, '10'),
    turnsLeft: 1,
  }));
  assert.deepEqual(res, { action: 'decline', reason: 'price' });
});

test('seller price above ceiling when our last price is already ceiling declines', () => {
  const res = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('9.5'),
    sellerMessage: message(4, '10'),
    turnsLeft: 3,
  }));
  assert.deepEqual(res, { action: 'decline', reason: 'price' });

  const oneBelow = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('9.499999999'),
    sellerMessage: message(2, '10'),
    turnsLeft: 2,
  }));
  assert.deepEqual(oneBelow, { action: 'counter', amount: '9.5' });

  const aboveCeiling = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('9.6'),
    sellerMessage: message(2, '10'),
    turnsLeft: 3,
  }));
  assert.deepEqual(aboveCeiling, { action: 'decline', reason: 'price' });
});

test('topPrice above range upper caps ceiling at range upper and asks for out-of-range seller price', () => {
  const outOfRange = answerSeller(baseInput({
    sellerPrice: price('11.5'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '11.5'),
    limits: makeLimits({ topPrice: '20' }),
  }));
  assert.deepEqual(outOfRange, { action: 'ask', why: 'buyer_ask_input' });

  const atRangeUpper = answerSeller(baseInput({
    sellerPrice: price('11'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '11'),
    limits: makeLimits({ topPrice: '20' }),
  }));
  assert.deepEqual(atRangeUpper, { action: 'accept', amount: '11', repliesTo: 2 });

  const checkOutOfRange = checkBuyerAnswer({
    answer: { action: 'accept', amount: '11.5', repliesTo: 2 },
    sellerPrice: price('11.5'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '11.5'),
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits({ topPrice: '20' }),
    state: makeState(),
    source: 'person',
  });
  assert.deepEqual(checkOutOfRange, { ok: false, code: 'buyer_rule_outside_range' });
});

test('valid lower counter suggestion is used and invalid suggestions are refused', () => {
  const acceptedSuggestion = answerSeller(baseInput({
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    suggestion: { action: 'counter', amount: '8.5' },
  }));
  assert.deepEqual(acceptedSuggestion, { action: 'counter', amount: '8.5' });

  const acceptTooHigh = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '10'),
    suggestion: { action: 'accept' },
  }));
  assert.deepEqual(acceptTooHigh, {
    action: 'counter',
    amount: '9.5',
    suggestionRefused: 'buyer_rule_above_ceiling',
  });

  const counterTooHigh = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '10'),
    suggestion: { action: 'counter', amount: '9.6' },
  }));
  assert.deepEqual(counterTooHigh, {
    action: 'counter',
    amount: '9.5',
    suggestionRefused: 'buyer_rule_above_ceiling',
  });

  const counterNotBelowSeller = answerSeller(baseInput({
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    suggestion: { action: 'counter', amount: '9' },
  }));
  assert.deepEqual(counterNotBelowSeller, {
    action: 'accept',
    amount: '9',
    repliesTo: 2,
    suggestionRefused: 'buyer_rule_not_below_seller_price',
  });

  const counterOnLastTurn = answerSeller(baseInput({
    sellerPrice: price('10'),
    ourLastPrice: price('8'),
    sellerMessage: message(4, '10'),
    turnsLeft: 1,
    suggestion: { action: 'counter', amount: '9' },
  }));
  assert.deepEqual(counterOnLastTurn, {
    action: 'decline',
    reason: 'price',
    suggestionRefused: 'buyer_rule_last_turn',
  });

  const wrongAcceptAmount = answerSeller(baseInput({
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    suggestion: { action: 'accept', amount: '8.5' },
  }));
  assert.deepEqual(wrongAcceptAmount, {
    action: 'accept',
    amount: '9',
    repliesTo: 2,
    suggestionRefused: 'buyer_rule_accept_mismatch',
  });

  const malformedSuggestion = answerSeller(baseInput({
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    suggestion: { action: 'counter', amount: '8.5', extra: true },
  }));
  assert.deepEqual(malformedSuggestion, { action: 'ask', why: 'buyer_ask_input' });
});

test('20000 seeded random cases match independent whole-unit oracle and stay within ceiling and range', () => {
  const rng = mulberry32(0x5b1e_c0de);
  const pickInt = (min, max) => min + Math.floor(rng() * (max - min + 1));
  const pickLargeUnits = (min, max) => {
    const span = max - min + 1n;
    const high = BigInt(Math.floor(rng() * 1_000_000)) * 1_000_000n + BigInt(Math.floor(rng() * 1_000_000));
    return min + (high % span);
  };
  const validReasons = ['price', 'quantity', 'listing-terms', 'unspecified'];
  const violations = [];

  for (let i = 0; i < 20_000; i += 1) {
    const lowerUnits = pickLargeUnits(1_000_000_000n, 10_000_000_000n);
    const upperUnits = lowerUnits + pickLargeUnits(1n, 20_000_000_000n);
    const topUnits = pickLargeUnits(lowerUnits - 500_000_000n, upperUnits + 10_000_000_000n);
    const safeTopUnits = topUnits <= 0n ? 1n : topUnits;
    const ceilingUnits = safeTopUnits < upperUnits ? safeTopUnits : upperUnits;
    const firstOfferMin = lowerUnits - 200_000_000n > 1n ? lowerUnits - 200_000_000n : 1n;
    const firstOfferMax = upperUnits + 200_000_000n;
    const firstOfferUnits = rng() < 0.85 && ceilingUnits >= lowerUnits
      ? pickLargeUnits(lowerUnits, ceilingUnits)
      : pickLargeUnits(firstOfferMin, firstOfferMax);

    const hasSeller = rng() < 0.85;
    const sellerUnits = hasSeller
      ? (rng() < 0.88
          ? pickLargeUnits(lowerUnits, upperUnits)
          : pickLargeUnits(
              lowerUnits - 1_000_000_000n > 1n ? lowerUnits - 1_000_000_000n : 1n,
              upperUnits + 1_000_000_000n,
            ))
      : null;
    const hasOurLast = hasSeller && rng() < 0.7;
    const ourLastUnits = hasOurLast
      ? (rng() < 0.25 ? ceilingUnits : pickLargeUnits(lowerUnits, upperUnits))
      : null;
    const turnsLeft = pickInt(1, 4);
    const seq = hasSeller ? pickInt(2, 6) : null;
    const modeRoll = rng();
    const answerMode = modeRoll < 0.9 ? 'rules' : (modeRoll < 0.95 ? 'ask' : 'auto');
    const untilOffset = rng() < 0.93
      ? pickInt(0, DAY_MS)
      : (rng() < 0.5 ? -1 : DAY_MS + 1);
    const limitsUnchanged = rng() < 0.97;
    const bothChecksPassed = rng() < 0.97;
    const sellerOnOwnList = rng() < 0.97;
    const stopped = rng() >= 0.97;
    const unclearMessage = rng() >= 0.97;

    let suggestion;
    const sugRoll = rng();
    if (sugRoll < 0.15) {
      suggestion = { action: 'accept' };
    } else if (sugRoll < 0.35) {
      const sugUnits = pickLargeUnits(
        lowerUnits - 500_000_000n > 1n ? lowerUnits - 500_000_000n : 1n,
        upperUnits + 1_000_000_000n,
      );
      suggestion = { action: 'counter', amount: fromWholeUnits(sugUnits) };
    } else if (sugRoll < 0.45) {
      const sugUnits = pickLargeUnits(lowerUnits, upperUnits);
      suggestion = { action: 'offer', amount: fromWholeUnits(sugUnits) };
    } else if (sugRoll < 0.55) {
      suggestion = {
        action: 'decline',
        reason: rng() < 0.8 ? validReasons[pickInt(0, validReasons.length - 1)] : 'too-high',
      };
    }

    const input = {
      sellerPrice: sellerUnits === null ? null : price(fromWholeUnits(sellerUnits)),
      ourLastPrice: ourLastUnits === null ? null : price(fromWholeUnits(ourLastUnits)),
      sellerMessage: sellerUnits === null ? null : message(seq, fromWholeUnits(sellerUnits)),
      range: { lower: fromWholeUnits(lowerUnits), upper: fromWholeUnits(upperUnits) },
      turnsLeft,
      limits: makeLimits({
        answerMode,
        firstOffer: fromWholeUnits(firstOfferUnits),
        topPrice: fromWholeUnits(safeTopUnits),
        until: NOW + untilOffset,
      }),
      state: makeState({
        limitsUnchanged,
        bothChecksPassed,
        sellerOnOwnList,
        stopped,
        unclearMessage,
      }),
      ...(suggestion === undefined ? {} : { suggestion }),
    };

    const res = answerSeller(input);
    const repeat = answerSeller(input);
    assert.deepEqual(res, repeat, `case ${i} not deterministic`);

    // Independent oracle check.
    const stateOk = limitsUnchanged && untilOffset > 0 && untilOffset <= DAY_MS &&
      bothChecksPassed && sellerOnOwnList && !stopped && !unclearMessage;
    const sellerInRange = sellerUnits === null || (sellerUnits >= lowerUnits && sellerUnits <= upperUnits);
    const limitsValid = safeTopUnits > lowerUnits &&
      firstOfferUnits >= lowerUnits && firstOfferUnits <= ceilingUnits &&
      untilOffset <= DAY_MS;

    if (res.action === 'offer') {
      const amt = toWholeUnits(res.amount);
      if (
        !sellerInRange || answerMode !== 'rules' || !limitsValid || !stateOk ||
        sellerUnits !== null || ourLastUnits !== null ||
        amt === null || amt < lowerUnits || amt > upperUnits || amt > ceilingUnits
      ) {
        violations.push({ i, kind: 'bad-offer', res, input });
      }
    } else if (res.action === 'accept') {
      const amt = toWholeUnits(res.amount);
      if (
        !sellerInRange || answerMode !== 'rules' || !limitsValid || !stateOk ||
        sellerUnits === null || res.repliesTo !== seq ||
        amt === null || amt !== sellerUnits || amt < lowerUnits || amt > upperUnits || amt > ceilingUnits
      ) {
        violations.push({ i, kind: 'bad-accept', res, input });
      }
    } else if (res.action === 'counter') {
      const amt = toWholeUnits(res.amount);
      if (
        !sellerInRange || answerMode !== 'rules' || !limitsValid || !stateOk ||
        sellerUnits === null || turnsLeft < 2 ||
        amt === null || amt < lowerUnits || amt > upperUnits || amt > ceilingUnits || amt >= sellerUnits
      ) {
        violations.push({ i, kind: 'bad-counter', res, input });
      }
    } else if (res.action === 'decline') {
      if (
        !sellerInRange || answerMode !== 'rules' || !limitsValid || !stateOk ||
        !validReasons.includes(res.reason)
      ) {
        violations.push({ i, kind: 'bad-decline', res, input });
      }
    } else if (res.action === 'ask') {
      if (sellerInRange && answerMode === 'rules' && limitsValid && stateOk) {
        violations.push({ i, kind: 'unexpected-ask', res, input });
      }
    } else {
      violations.push({ i, kind: 'unknown-action', res, input });
    }
  }

  assert.equal(violations.length, 0, `found ${violations.length} violations: ${JSON.stringify(violations[0])}`);
});

test('answerMode missing, ask, or unknown asks with buyer_ask_mode and refuses non-person check', () => {
  for (const badMode of [undefined, null, 'ask', 'auto', 1, true]) {
    const res = answerSeller(baseInput({
      limits: makeLimits({ answerMode: badMode }),
    }));
    assert.deepEqual(res, { action: 'ask', why: BUYER_ASK_CODES.mode });

    const checked = checkBuyerAnswer({
      answer: { action: 'offer', amount: '8' },
      sellerPrice: null,
      ourLastPrice: null,
      sellerMessage: null,
      range: { ...RANGE },
      turnsLeft: 3,
      limits: makeLimits({ answerMode: badMode }),
      state: makeState(),
    });
    assert.deepEqual(checked, { ok: false, code: BUYER_RULE_CODES.mode });
  }

  const personAllowed = checkBuyerAnswer({
    answer: { action: 'offer', amount: '8' },
    sellerPrice: null,
    ourLastPrice: null,
    sellerMessage: null,
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits({ answerMode: 'ask' }),
    state: makeState(),
    source: 'person',
  });
  assert.deepEqual(personAllowed, { ok: true });
});

test('getters, inherited members, hidden members, symbol keys, and unknown fields fail closed without invoking getters', () => {
  let getterCalled = 0;
  const withGetter = baseInput();
  Object.defineProperty(withGetter, 'turnsLeft', {
    enumerable: true,
    get() {
      getterCalled += 1;
      return 3;
    },
  });
  assert.deepEqual(answerSeller(withGetter), { action: 'ask', why: BUYER_ASK_CODES.input });
  assert.equal(getterCalled, 0);

  const limitsGetter = makeLimits();
  Object.defineProperty(limitsGetter, 'topPrice', {
    enumerable: true,
    get() {
      getterCalled += 1;
      return '9.5';
    },
  });
  assert.deepEqual(answerSeller(baseInput({ limits: limitsGetter })), { action: 'ask', why: BUYER_ASK_CODES.input });
  assert.equal(getterCalled, 0);

  const stateGetter = makeState();
  Object.defineProperty(stateGetter, 'stopped', {
    enumerable: true,
    get() {
      getterCalled += 1;
      return false;
    },
  });
  assert.deepEqual(answerSeller(baseInput({ state: stateGetter })), { action: 'ask', why: BUYER_ASK_CODES.input });
  assert.equal(getterCalled, 0);

  const hidden = baseInput();
  Object.defineProperty(hidden, 'extra', { value: 1, enumerable: false });
  assert.deepEqual(answerSeller(hidden), { action: 'ask', why: BUYER_ASK_CODES.input });

  const hiddenAllowed = makeState();
  Object.defineProperty(hiddenAllowed, 'stopped', { value: false, enumerable: false });
  assert.deepEqual(answerSeller(baseInput({ state: hiddenAllowed })), { action: 'ask', why: BUYER_ASK_CODES.input });

  const proto = { extra: 1 };
  const inherited = Object.create(proto);
  Object.assign(inherited, baseInput());
  assert.deepEqual(answerSeller(inherited), { action: 'ask', why: BUYER_ASK_CODES.input });

  const withSymbol = baseInput();
  withSymbol[Symbol('x')] = 1;
  assert.deepEqual(answerSeller(withSymbol), { action: 'ask', why: BUYER_ASK_CODES.input });

  const withUnknown = { ...baseInput(), extra: 'nope' };
  assert.deepEqual(answerSeller(withUnknown), { action: 'ask', why: BUYER_ASK_CODES.input });

  const checkHidden = {
    answer: { action: 'offer', amount: '8' },
    sellerPrice: null,
    ourLastPrice: null,
    sellerMessage: null,
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits(),
    state: makeState(),
  };
  Object.defineProperty(checkHidden.state, 'unclearMessage', { value: false, enumerable: false });
  assert.deepEqual(checkBuyerAnswer(checkHidden), { ok: false, code: BUYER_RULE_CODES.answer });
});

test('every state gate, limit mismatch, until bound, and accept check fails with its own code', () => {
  const checkBase = (overrides = {}) => ({
    answer: { action: 'accept', amount: '9', repliesTo: 2 },
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits(),
    state: makeState(),
    ...overrides,
  });

  // Approval expires at until and may extend at most 24 hours ahead.
  assert.deepEqual(checkBuyerAnswer(checkBase({ limits: makeLimits({ until: NOW + 1 }) })), { ok: true });
  assert.deepEqual(checkBuyerAnswer(checkBase({ limits: makeLimits({ until: NOW }) })), { ok: false, code: 'buyer_rule_expired' });
  assert.deepEqual(answerSeller(baseInput({ limits: makeLimits({ until: NOW }) })), { action: 'ask', why: 'buyer_rule_expired' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ limits: makeLimits({ until: NOW - 1 }) })), { ok: false, code: 'buyer_rule_expired' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ limits: makeLimits({ until: NOW + DAY_MS }) })), { ok: true });
  assert.deepEqual(checkBuyerAnswer(checkBase({ limits: makeLimits({ until: NOW + DAY_MS + 1 }) })), { ok: false, code: 'buyer_rule_limits' });

  // State flags.
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ limitsUnchanged: false }) })), { ok: false, code: 'buyer_rule_limits_changed' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ bothChecksPassed: false }) })), { ok: false, code: 'buyer_rule_checks_failed' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ sellerOnOwnList: false }) })), { ok: false, code: 'buyer_rule_seller_not_listed' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ stopped: true }) })), { ok: false, code: 'buyer_rule_stopped' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ unclearMessage: true }) })), { ok: false, code: 'buyer_rule_unclear_message' });

  // Missing state fields never count as passed.
  const missingFlag = makeState();
  delete missingFlag.sellerOnOwnList;
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: missingFlag })), { ok: false, code: 'buyer_rule_answer' });

  // Binding mismatches: listing version/id/hash, seller, jobId.
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ listing: { ...LISTING, version: 4 } }) })), { ok: false, code: 'buyer_rule_limits' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ listing: { ...LISTING, listingId: 'other-item' } }) })), { ok: false, code: 'buyer_rule_limits' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ listing: { ...LISTING, contentHash: OTHER_HASH } }) })), { ok: false, code: 'buyer_rule_limits' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ seller: OTHER_SELLER }) })), { ok: false, code: 'buyer_rule_limits' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ state: makeState({ jobId: OTHER_JOB_ID }) })), { ok: false, code: 'buyer_rule_limits' });

  // Accept message mismatch checks.
  assert.deepEqual(checkBuyerAnswer(checkBase({ answer: { action: 'accept', amount: '9', repliesTo: 1 } })), { ok: false, code: 'buyer_rule_accept_mismatch' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ answer: { action: 'accept', amount: '8.5', repliesTo: 2 } })), { ok: false, code: 'buyer_rule_accept_mismatch' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ sellerMessage: message(2, '9.5') })), { ok: false, code: 'buyer_rule_accept_mismatch' });
  assert.deepEqual(checkBuyerAnswer(checkBase({
    answer: { action: 'accept', amount: '9.5', repliesTo: 2 },
    sellerMessage: message(2, '9.5'),
    sellerPrice: price('9'),
  })), { ok: false, code: 'buyer_rule_accept_mismatch' });
  assert.deepEqual(checkBuyerAnswer(checkBase({ sellerMessage: null })), { ok: false, code: 'buyer_rule_accept_mismatch' });

  // Offer only as first message.
  assert.deepEqual(checkBuyerAnswer(checkBase({ answer: { action: 'offer', amount: '8' } })), { ok: false, code: 'buyer_rule_not_first_message' });
  assert.deepEqual(checkBuyerAnswer(checkBase({
    answer: { action: 'offer', amount: '8' },
    sellerPrice: null,
    sellerMessage: null,
    ourLastPrice: price('8'),
  })), { ok: false, code: 'buyer_rule_not_first_message' });

  // answerSeller also asks when state gates fail.
  assert.deepEqual(answerSeller(baseInput({ state: makeState({ stopped: true }) })), { action: 'ask', why: 'buyer_rule_stopped' });
  assert.deepEqual(answerSeller(baseInput({ state: makeState({ unclearMessage: true }) })), { action: 'ask', why: 'buyer_rule_unclear_message' });
  assert.deepEqual(answerSeller(baseInput({ limits: makeLimits({ until: NOW - 1 }) })), { action: 'ask', why: 'buyer_rule_expired' });
});

test('amounts require minimal canonical DEM strings and work beyond Number precision', () => {
  for (const bad of ['0', '0.0', '9.50', '09.5', '.5', '9.5000000001', '9.5 ', '-1', '1e1', 9.5, null]) {
    const res = answerSeller(baseInput({
      sellerPrice: price(bad),
      sellerMessage: message(2, bad),
    }));
    assert.deepEqual(res, { action: 'ask', why: BUYER_ASK_CODES.input });
  }

  assert.deepEqual(answerSeller(baseInput({
    sellerPrice: price('9', 'USD'),
    sellerMessage: message(2, '9', 'USD'),
  })), { action: 'ask', why: BUYER_ASK_CODES.input });

  assert.deepEqual(answerSeller(baseInput({
    limits: makeLimits({ currency: 'USDC' }),
  })), { action: 'ask', why: BUYER_ASK_CODES.limits });

  const largeRange = { lower: '999999999999999990', upper: '999999999999999999.999999999' };
  const largeLimits = makeLimits({
    firstOffer: '999999999999999991',
    topPrice: '999999999999999995.500000001',
  });
  assert.deepEqual(answerSeller(baseInput({
    range: largeRange,
    limits: largeLimits,
    sellerPrice: price('999999999999999995.500000001'),
    ourLastPrice: price('999999999999999991'),
    sellerMessage: message(2, '999999999999999995.500000001'),
  })), { action: 'accept', amount: '999999999999999995.500000001', repliesTo: 2 });

  assert.deepEqual(answerSeller(baseInput({
    range: largeRange,
    limits: largeLimits,
    sellerPrice: price('999999999999999995.500000002'),
    ourLastPrice: price('999999999999999991'),
    sellerMessage: message(2, '999999999999999995.500000002'),
  })), { action: 'counter', amount: '999999999999999995.500000001' });
});

test('answerSeller and checkBuyerAnswer never read the clock or Math.random and sentences cover every code', (t) => {
  const realNow = Date.now;
  const realRandom = Math.random;
  Date.now = () => { throw new Error('unexpected Date.now'); };
  Math.random = () => { throw new Error('unexpected Math.random'); };
  t.after(() => {
    Date.now = realNow;
    Math.random = realRandom;
  });

  assert.deepEqual(answerSeller(baseInput()), { action: 'offer', amount: '8' });
  assert.deepEqual(checkBuyerAnswer({
    answer: { action: 'offer', amount: '8' },
    sellerPrice: null,
    ourLastPrice: null,
    sellerMessage: null,
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits(),
    state: makeState(),
  }), { ok: true });

  for (const key of ['offer', 'accept', 'counter', 'decline', ...Object.values(BUYER_ASK_CODES), ...Object.values(BUYER_RULE_CODES)]) {
    assert.equal(typeof BUYER_SENTENCES[key], 'string', `missing sentence for ${key}`);
    assert.ok(BUYER_SENTENCES[key].length > 0, `empty sentence for ${key}`);
  }
  assert.equal(BUYER_SENTENCES.decline, 'Declined for [item] under your rules.');
  assert.doesNotMatch(BUYER_SENTENCES.buyer_ask_input, /\[[0-9]/);
  assert.equal(BUYER_SENTENCES.decline, 'Declined for [item] under your rules.');
  assert.equal(REJECT_REASONS.some((reason) => /limit|ceiling|top|above|below/i.test(reason)), false);
});

test('answer shape checks refuse bad sources, extra fields on actions, invalid ranges, and mutating proxies', () => {
  const baseCheck = (overrides = {}) => ({
    answer: { action: 'counter', amount: '8.5' },
    sellerPrice: price('9'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9'),
    range: { ...RANGE },
    turnsLeft: 3,
    limits: makeLimits(),
    state: makeState(),
    ...overrides,
  });

  assert.deepEqual(checkBuyerAnswer(baseCheck({ source: 'other' })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'counter', amount: '8.5', reason: 'unspecified' } })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'counter', amount: '8.5', repliesTo: 99 } })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'decline', reason: 'too-high' } })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'decline', reason: 'unspecified', amount: '8' } })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'offer', amount: '8', repliesTo: 2 }, sellerPrice: null, sellerMessage: null })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(checkBuyerAnswer(baseCheck({ answer: { action: 'unknown' } })), { ok: false, code: BUYER_RULE_CODES.answer });
  assert.deepEqual(answerSeller(baseInput({ range: { lower: '11', upper: '7' } })), { action: 'ask', why: BUYER_ASK_CODES.input });

  // Single-read check: changing a property on a second read must not bypass step 3 or step 9.
  let reads = 0;
  const unstableLimits = new Proxy(makeLimits(), {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'topPrice') {
        reads += 1;
        return { value: reads === 1 ? '9.5' : '1', writable: true, enumerable: true, configurable: true };
      }
      return Object.getOwnPropertyDescriptor(target, prop);
    },
  });
  const res = answerSeller(baseInput({
    sellerPrice: price('9.5'),
    ourLastPrice: price('8'),
    sellerMessage: message(2, '9.5'),
    limits: unstableLimits,
  }));
  assert.deepEqual(res, { action: 'accept', amount: '9.5', repliesTo: 2 });
  assert.equal(reads, 1);
});
