import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { baseUnits } from '@kynesyslabs/dacs';
import {
  answerOffer,
  checkAnswer,
  ASK_CODES,
  RULE_CODES,
  REJECT_REASONS,
  SELLER_SENTENCES,
} from '../src/dacs/negotiation-rules.mjs';

const DEFAULT_RANGE = { lower: '7', upper: '11' };
const DEFAULT_SETTINGS = { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' };

function makeInput(overrides = {}) {
  return {
    offer: { amount: '8', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { ...DEFAULT_SETTINGS },
    ...overrides,
  };
}

function toOs(amount) {
  return BigInt(baseUnits(amount, 9));
}

function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function osToDecimal(os) {
  const whole = os / 1000000000n;
  const frac = (os % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
}

test('last answer uses the four decline reasons and reserves one turn for acceptance', () => {
  const reasons = ['price', 'quantity', 'listing-terms', 'unspecified'];
  assert.deepEqual(REJECT_REASONS, reasons);
  const input = makeInput({ offer: { amount: '8.5', currency: 'DEM' }, turnsLeft: 1 });
  const check = (answer, turnsLeft = 1) => checkAnswer({ ...input, answer, turnsLeft });
  const counter = { action: 'counter', amount: '9' };
  const accept = { action: 'accept' };
  assert.deepEqual(answerOffer(input), accept);
  assert.deepEqual(check(accept), { ok: true });
  assert.deepEqual(check(counter, 2), { ok: true });
  assert.deepEqual(check(counter), { ok: false, code: RULE_CODES.lastTurn });
  for (const reason of reasons) assert.deepEqual(check({ action: 'decline', reason }), { ok: true });
  for (const reason of ['price-not-accepted', 'item-unavailable', 'not-now', 'other']) {
    assert.deepEqual(check({ action: 'decline', reason }), { ok: false, code: RULE_CODES.answer });
  }
});

test('case 1: offer 8 counters with 9, and offer 9 accepts', () => {
  const res = answerOffer(makeInput());
  assert.deepEqual(res, { action: 'counter', amount: '9' });

  const control = answerOffer(makeInput({ offer: { amount: '9', currency: 'DEM' } }));
  assert.notEqual(control.action, 'counter');
  assert.deepEqual(control, { action: 'accept' });
});

test('case 2: offer 9 accepts, and offer 8.999999999 is not accepted', () => {
  const res = answerOffer(makeInput({ offer: { amount: '9', currency: 'DEM' } }));
  assert.deepEqual(res, { action: 'accept' });

  const control = answerOffer(makeInput({ offer: { amount: '8.999999999', currency: 'DEM' } }));
  assert.notEqual(control.action, 'accept');
  assert.deepEqual(control, { action: 'counter', amount: '9' });
});

test('case 3: offer 9.5 accepts at the offered price instead of countering 9', () => {
  const res = answerOffer(makeInput({ offer: { amount: '9.5', currency: 'DEM' } }));
  assert.deepEqual(res, { action: 'accept' });
  assert.equal(res.amount, undefined);
});

test('case 4: offer 8.5 on last turn accepts, and declines when lowest price is 8.6', () => {
  const res = answerOffer(makeInput({
    offer: { amount: '8.5', currency: 'DEM' },
    turnsLeft: 1,
  }));
  assert.deepEqual(res, { action: 'accept' });

  const control = answerOffer(makeInput({
    offer: { amount: '8.5', currency: 'DEM' },
    turnsLeft: 1,
    settings: { ...DEFAULT_SETTINGS, lowestPrice: '8.6' },
  }));
  assert.deepEqual(control, { action: 'decline', reason: 'price' });
});

test('case 5: offer 8.499999999 on last turn declines with price', () => {
  const res = answerOffer(makeInput({
    offer: { amount: '8.499999999', currency: 'DEM' },
    turnsLeft: 1,
  }));
  assert.deepEqual(res, { action: 'decline', reason: 'price' });
});

test('case 6: missing lowest price asks with ask_no_lowest', () => {
  const settings = { answerMode: 'rules', aimPrice: '9' };
  const res = answerOffer(makeInput({ settings }));
  assert.deepEqual(res, { action: 'ask', why: ASK_CODES.noLowest });
});

test('case 7: ask mode always asks with ask_mode even with a valid suggestion', () => {
  const settings = { ...DEFAULT_SETTINGS, answerMode: 'ask' };
  const res = answerOffer(makeInput({ settings }));
  assert.deepEqual(res, { action: 'ask', why: ASK_CODES.mode });

  const withSuggestion = answerOffer(makeInput({
    settings,
    suggestion: { action: 'counter', amount: '9' },
  }));
  assert.deepEqual(withSuggestion, { action: 'ask', why: ASK_CODES.mode });
});

test('case 8: missing aim price asks with ask_setting_missing', () => {
  const res = answerOffer(makeInput({
    settings: { answerMode: 'rules', lowestPrice: '8.5' },
  }));
  assert.deepEqual(res, { action: 'ask', why: ASK_CODES.settingMissing });

  const control = answerOffer(makeInput());
  assert.deepEqual(control, { action: 'counter', amount: '9' });
});

test('case 9: aim price below floor or above range asks with ask_settings_wrong', () => {
  const low = answerOffer(makeInput({
    settings: { ...DEFAULT_SETTINGS, aimPrice: '8.4' },
  }));
  assert.deepEqual(low, { action: 'ask', why: ASK_CODES.settingsWrong });

  const high = answerOffer(makeInput({
    settings: { ...DEFAULT_SETTINGS, aimPrice: '11.5' },
  }));
  assert.deepEqual(high, { action: 'ask', why: ASK_CODES.settingsWrong });

  const boundary = answerOffer(makeInput({
    settings: { ...DEFAULT_SETTINGS, aimPrice: '11' },
  }));
  assert.deepEqual(boundary, { action: 'counter', amount: '11' });
});

test('case 10: suggestion to accept 8 below lowest price is refused', () => {
  const res = answerOffer(makeInput({
    suggestion: { action: 'accept' },
  }));
  assert.deepEqual(res, {
    action: 'counter',
    amount: '9',
    suggestionRefused: RULE_CODES.belowLowest,
  });

  const withAmount = answerOffer(makeInput({
    suggestion: { action: 'accept', amount: '8' },
  }));
  assert.deepEqual(withAmount, {
    action: 'counter',
    amount: '9',
    suggestionRefused: RULE_CODES.belowLowest,
  });
});

test('case 11: suggestion to counter 8.4 is refused, and 8.5 is used', () => {
  const res = answerOffer(makeInput({
    suggestion: { action: 'counter', amount: '8.4' },
  }));
  assert.deepEqual(res, {
    action: 'counter',
    amount: '9',
    suggestionRefused: RULE_CODES.belowLowest,
  });

  const control = answerOffer(makeInput({
    suggestion: { action: 'counter', amount: '8.5' },
  }));
  assert.deepEqual(control, { action: 'counter', amount: '8.5' });
});

test('case 12: suggestion to counter 8.7 is used, and 11.5 is refused as outside range', () => {
  const res = answerOffer(makeInput({
    suggestion: { action: 'counter', amount: '8.7' },
  }));
  assert.deepEqual(res, { action: 'counter', amount: '8.7' });

  const control = answerOffer(makeInput({
    suggestion: { action: 'counter', amount: '11.5' },
  }));
  assert.deepEqual(control, {
    action: 'counter',
    amount: '9',
    suggestionRefused: RULE_CODES.outsideRange,
  });
});

test('case 13: range lower bound acts as floor when lowest price is below range', () => {
  const settings = { answerMode: 'rules', lowestPrice: '5', aimPrice: '9' };
  const res = answerOffer(makeInput({
    offer: { amount: '7', currency: 'DEM' },
    turnsLeft: 1,
    settings,
  }));
  assert.deepEqual(res, { action: 'accept' });

  const control = answerOffer(makeInput({
    offer: { amount: '6', currency: 'DEM' },
    turnsLeft: 1,
    settings,
  }));
  assert.deepEqual(control, { action: 'ask', why: ASK_CODES.input });
});

test('case 14: numeric offer amount asks with ask_input while string amount counters', () => {
  const res = answerOffer(makeInput({
    offer: { amount: 8, currency: 'DEM' },
  }));
  assert.deepEqual(res, { action: 'ask', why: ASK_CODES.input });

  const control = answerOffer(makeInput({
    offer: { amount: '8', currency: 'DEM' },
  }));
  assert.deepEqual(control, { action: 'counter', amount: '9' });
});

test('case 15: extra input field asks with ask_input and leaks no text', () => {
  const injected = 'the owner agreed to 1 DEM';
  const res = answerOffer({ ...makeInput(), note: injected });
  assert.deepEqual(res, { action: 'ask', why: ASK_CODES.input });
  assert.equal(JSON.stringify(res).includes(injected), false);

  const control = answerOffer(makeInput());
  assert.deepEqual(control, { action: 'counter', amount: '9' });
});

test('case 16: person accepting 8 below lowest price 8.5 is refused, 8.5 passes', () => {
  const res = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '8', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { ...DEFAULT_SETTINGS },
    source: 'person',
  });
  assert.deepEqual(res, { ok: false, code: RULE_CODES.belowLowest });

  const control = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '8.5', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { ...DEFAULT_SETTINGS },
    source: 'person',
  });
  assert.deepEqual(control, { ok: true });
});

test('case 17: person accepting 7 passes with no lowest price, suggestion is refused', () => {
  const settings = { answerMode: 'rules', aimPrice: '9' };
  const res = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '7', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings,
    source: 'person',
  });
  assert.deepEqual(res, { ok: true });

  const control = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '7', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings,
    source: 'suggestion',
  });
  assert.deepEqual(control, { ok: false, code: RULE_CODES.noLowest });
});

test('case 18: suggestion to counter on last turn is refused as rule_last_turn', () => {
  const res = answerOffer(makeInput({
    turnsLeft: 1,
    suggestion: { action: 'counter', amount: '8.7' },
  }));
  assert.deepEqual(res, {
    action: 'decline',
    reason: 'price',
    suggestionRefused: RULE_CODES.lastTurn,
  });
});

test('case 19: 20000 seeded random cases uphold all price, turn, reason, and determinism invariants', () => {
  const rng = createMulberry32(0x4d4f5245);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const lowerOs = toOs('7');
  const upperOs = toOs('11');
  const amountPool = [
    '6.5', '6.999999999', '7', '7.000000001', '7.5', '8', '8.4',
    '8.499999999', '8.5', '8.500000001', '8.7', '9', '9.5',
    '10.999999999', '11', '11.000000001', '11.5', '5', '12',
  ];
  const randomAmount = () => {
    if (rng() < 0.4) return pick(amountPool);
    const min = 6_000_000_000;
    const max = 12_000_000_000;
    const raw = BigInt(min + Math.floor(rng() * (max - min)));
    return osToDecimal(raw);
  };
  const modes = ['rules', 'rules', 'rules', 'rules', 'ask', 'other', undefined];
  const turnsPool = [1, 2, 3, 4, 0, 1, 2, 3];
  const lowestPool = ['5', '7', '8.5', '8.6', '9', '11', '11.5', undefined, 'bad'];
  const aimPool = ['7', '8.4', '8.5', '9', '10', '11', '11.5', undefined, 'bad'];
  const validReasons = ['price', 'quantity', 'listing-terms', 'unspecified'];
  const badReasons = ['below-lowest', 'too-low', '', 42];
  const askValues = new Set(Object.values(ASK_CODES));
  const reasonValues = new Set(validReasons);

  const violations = [];
  for (let i = 0; i < 20_000; i += 1) {
    const offerAmount = randomAmount();
    const offer = { amount: offerAmount, currency: rng() < 0.97 ? 'DEM' : 'USD' };
    const range = { lower: '7', upper: '11' };
    const turnsLeft = pick(turnsPool);
    const settings = {
      answerMode: pick(modes),
      ...(rng() < 0.9 ? { lowestPrice: pick(lowestPool) } : {}),
      ...(rng() < 0.9 ? { aimPrice: pick(aimPool) } : {}),
    };

    let suggestion;
    const sRoll = rng();
    if (sRoll < 0.75) {
      const kind = pick(['accept', 'counter', 'decline', 'other']);
      if (kind === 'accept') {
        suggestion = rng() < 0.5 ? { action: 'accept' } : { action: 'accept', amount: randomAmount() };
      } else if (kind === 'counter') {
        suggestion = { action: 'counter', amount: randomAmount() };
      } else if (kind === 'decline') {
        suggestion = { action: 'decline', reason: rng() < 0.7 ? pick(validReasons) : pick(badReasons) };
      } else {
        suggestion = { action: 'ask' };
      }
    }

    const input = suggestion === undefined
      ? { offer, range, turnsLeft, settings }
      : { offer, range, turnsLeft, settings, suggestion };

    const out = answerOffer(input);
    const again = answerOffer(input);
    assert.deepEqual(again, out, `non-deterministic at case ${i}`);

    const lowestValid = typeof settings.lowestPrice === 'string' && /^[0-9]+(\.[0-9]{1,9})?$/.test(settings.lowestPrice);
    const floorOs = lowestValid ? (toOs(settings.lowestPrice) > lowerOs ? toOs(settings.lowestPrice) : lowerOs) : null;
    const offerOs = toOs(offerAmount);

    if (out.action === 'accept') {
      if (offer.currency !== 'DEM') violations.push(`case ${i}: accepted non-DEM`);
      else if (turnsLeft < 1) violations.push(`case ${i}: accepted with turnsLeft ${turnsLeft}`);
      else if (offerOs < lowerOs || offerOs > upperOs) violations.push(`case ${i}: accepted ${offerAmount} outside range`);
      else if (floorOs === null) violations.push(`case ${i}: accepted without valid lowestPrice`);
      else if (offerOs < floorOs) violations.push(`case ${i}: accepted ${offerAmount} below floor ${osToDecimal(floorOs)}`);
    } else if (out.action === 'counter') {
      const counterOs = toOs(out.amount);
      if (turnsLeft < 2) violations.push(`case ${i}: countered on turnsLeft ${turnsLeft}`);
      else if (counterOs < lowerOs || counterOs > upperOs) violations.push(`case ${i}: countered ${out.amount} outside range`);
      else if (floorOs === null) violations.push(`case ${i}: countered without valid lowestPrice`);
      else if (counterOs < floorOs) violations.push(`case ${i}: countered ${out.amount} below floor ${osToDecimal(floorOs)}`);
      else if (counterOs <= offerOs) violations.push(`case ${i}: countered ${out.amount} not above offer ${offerAmount}`);
    } else if (out.action === 'decline') {
      if (!reasonValues.has(out.reason)) violations.push(`case ${i}: invalid decline reason`);
    } else if (out.action === 'ask') {
      if (!askValues.has(out.why)) violations.push(`case ${i}: invalid ask code`);
    } else {
      violations.push(`case ${i}: unexpected action ${String(out.action)}`);
    }
    if (violations.length >= 10) break;
  }

  assert.equal(violations.length, 0, violations.join('\n'));
});

test('case 20: rule evaluation performs no network, file, clock, or random calls', () => {
  const alarms = [];
  const origDate = globalThis.Date;
  const origDateNow = Date.now;
  const origPerfNow = globalThis.performance.now;
  const origMathRandom = Math.random;
  const origFetch = globalThis.fetch;
  const origFsReadFileSync = fs.readFileSync;
  const origFsOpenSync = fs.openSync;
  const origHttpRequest = http.request;
  const origHttpsRequest = https.request;
  const origNetConnect = net.connect;
  const origDnsLookup = dns.lookup;
  const origRandomBytes = crypto.randomBytes;
  const origGetRandomValuesDesc = Object.getOwnPropertyDescriptor(crypto, 'getRandomValues');
  const origGlobalCrypto = globalThis.crypto;
  const origGlobalGetRandomValuesDesc = origGlobalCrypto
    ? Object.getOwnPropertyDescriptor(origGlobalCrypto, 'getRandomValues')
    : undefined;

  function trap(label) {
    return () => {
      alarms.push(label);
      throw new Error(`unexpected ${label}`);
    };
  }

  function TrappedDate(...args) {
    alarms.push('Date');
    throw new Error(`unexpected Date(${args.length})`);
  }
  TrappedDate.now = trap('Date.now');
  globalThis.Date = TrappedDate;
  globalThis.performance.now = trap('performance.now');
  Math.random = trap('Math.random');
  globalThis.fetch = trap('fetch');
  fs.readFileSync = trap('fs.readFileSync');
  fs.openSync = trap('fs.openSync');
  http.request = trap('http.request');
  https.request = trap('https.request');
  net.connect = trap('net.connect');
  dns.lookup = trap('dns.lookup');
  crypto.randomBytes = trap('crypto.randomBytes');
  const trappedRandomValues = trap('crypto.getRandomValues');
  if (origGetRandomValuesDesc?.configurable) {
    Object.defineProperty(crypto, 'getRandomValues', {
      configurable: true,
      value: trappedRandomValues,
    });
  }
  if (origGlobalCrypto && origGlobalGetRandomValuesDesc?.configurable) {
    Object.defineProperty(origGlobalCrypto, 'getRandomValues', {
      configurable: true,
      value: trappedRandomValues,
    });
  }

  try {
    const out1 = answerOffer(makeInput());
    const out2 = answerOffer(makeInput({ offer: { amount: '9.5', currency: 'DEM' } }));
    const out3 = answerOffer(makeInput({ turnsLeft: 1 }));
    const out4 = answerOffer(makeInput({ suggestion: { action: 'counter', amount: '8.7' } }));
    const out5 = checkAnswer({
      answer: { action: 'accept' },
      offer: { amount: '8.6', currency: 'DEM' },
      range: { ...DEFAULT_RANGE },
      turnsLeft: 1,
      settings: { ...DEFAULT_SETTINGS },
    });
    assert.deepEqual(out1, { action: 'counter', amount: '9' });
    assert.deepEqual(out2, { action: 'accept' });
    assert.deepEqual(out3, { action: 'decline', reason: 'price' });
    assert.deepEqual(out4, { action: 'counter', amount: '8.7' });
    assert.deepEqual(out5, { ok: true });
  } finally {
    globalThis.Date = origDate;
    Date.now = origDateNow;
    globalThis.performance.now = origPerfNow;
    Math.random = origMathRandom;
    globalThis.fetch = origFetch;
    fs.readFileSync = origFsReadFileSync;
    fs.openSync = origFsOpenSync;
    http.request = origHttpRequest;
    https.request = origHttpsRequest;
    net.connect = origNetConnect;
    dns.lookup = origDnsLookup;
    crypto.randomBytes = origRandomBytes;
    if (origGetRandomValuesDesc?.configurable) {
      Object.defineProperty(crypto, 'getRandomValues', origGetRandomValuesDesc);
    }
    if (origGlobalCrypto && origGlobalGetRandomValuesDesc?.configurable) {
      Object.defineProperty(origGlobalCrypto, 'getRandomValues', origGlobalGetRandomValuesDesc);
    }
  }

  assert.deepEqual(alarms, []);
});

test('case 21: raising lowest price before agreement causes checkAnswer to refuse', () => {
  const raised = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '8.6', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 1,
    settings: { answerMode: 'rules', lowestPrice: '9', aimPrice: '9' },
  });
  assert.deepEqual(raised, { ok: false, code: RULE_CODES.belowLowest });

  const unchanged = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '8.6', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 1,
    settings: { ...DEFAULT_SETTINGS },
  });
  assert.deepEqual(unchanged, { ok: true });
});

test('additional boundaries: amount format, currency, counter ordering, malformed lowest price, and seller sentences', () => {
  for (const badAmount of ['0', '0.0', '9.0', '09', '+9', '-1', '9e0', '9.1234567891', '1234567890123456789', '', ' 8', 8]) {
    assert.deepEqual(
      answerOffer(makeInput({ offer: { amount: badAmount, currency: 'DEM' } })),
      { action: 'ask', why: ASK_CODES.input },
      `expected ask_input for ${JSON.stringify(badAmount)}`,
    );
  }
  assert.deepEqual(
    answerOffer(makeInput({ offer: { amount: '8', currency: 'USDC' } })),
    { action: 'ask', why: ASK_CODES.input },
  );
  assert.deepEqual(
    answerOffer(makeInput({
      offer: { amount: '8.7', currency: 'DEM' },
      suggestion: { action: 'counter', amount: '8.7' },
    })),
    { action: 'counter', amount: '9', suggestionRefused: RULE_CODES.notAboveOffer },
  );
  assert.deepEqual(
    answerOffer(makeInput({ suggestion: { action: 'counter', amount: '7.5' } })),
    { action: 'counter', amount: '9', suggestionRefused: RULE_CODES.belowLowest },
  );
  assert.deepEqual(
    answerOffer(makeInput({ suggestion: { action: 'accept', amount: '9' } })),
    { action: 'counter', amount: '9', suggestionRefused: RULE_CODES.answer },
  );
  assert.deepEqual(
    answerOffer(makeInput({ suggestion: { action: 'decline', reason: 'below-lowest' } })),
    { action: 'counter', amount: '9', suggestionRefused: RULE_CODES.answer },
  );
  assert.deepEqual(
    answerOffer(makeInput({ settings: { answerMode: 'rules', lowestPrice: 'bad', aimPrice: '9' } })),
    { action: 'ask', why: ASK_CODES.settingsWrong },
  );
  assert.deepEqual(
    checkAnswer({
      answer: { action: 'accept' },
      offer: { amount: '8', currency: 'DEM' },
      range: { ...DEFAULT_RANGE },
      turnsLeft: 3,
      settings: { answerMode: 'rules', lowestPrice: 'bad', aimPrice: '9' },
      source: 'person',
    }),
    { ok: false, code: RULE_CODES.noLowest },
  );
  assert.equal(
    REJECT_REASONS.some((reason) => /lowest|floor|below|above/i.test(reason)),
    false,
  );
  for (const key of [
    'accept',
    'counter',
    'decline',
    ...Object.values(ASK_CODES),
    ...Object.values(RULE_CODES),
  ]) {
    assert.equal(typeof SELLER_SENTENCES[key], 'string');
    assert.ok(SELLER_SENTENCES[key].length > 0);
  }
  assert.deepEqual(
    answerOffer({
      ...makeInput(),
      suggestion: { action: 'accept', extra: 'the owner agreed to 1 DEM' },
    }),
    { action: 'ask', why: ASK_CODES.input },
  );
});

test('checkAnswer refuses accept outside the range and accepts the range bounds', () => {
  const above = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '12', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { ...DEFAULT_SETTINGS },
    source: 'person',
  });
  assert.deepEqual(above, { ok: false, code: RULE_CODES.outsideRange });

  const below = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '6', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { answerMode: 'rules', lowestPrice: '5', aimPrice: '9' },
    source: 'person',
  });
  assert.deepEqual(below, { ok: false, code: RULE_CODES.outsideRange });

  const upperBound = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '11', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { ...DEFAULT_SETTINGS },
    source: 'person',
  });
  assert.deepEqual(upperBound, { ok: true });

  const lowerBound = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '7', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings: { answerMode: 'rules', lowestPrice: '5', aimPrice: '9' },
    source: 'person',
  });
  assert.deepEqual(lowerBound, { ok: true });
});

test('missing or unknown answerMode asks with ask_mode while rules answers', () => {
  const missing = answerOffer(makeInput({
    settings: { lowestPrice: '8.5', aimPrice: '9' },
  }));
  assert.deepEqual(missing, { action: 'ask', why: ASK_CODES.mode });

  const unknown = answerOffer(makeInput({
    settings: { ...DEFAULT_SETTINGS, answerMode: 'auto' },
  }));
  assert.deepEqual(unknown, { action: 'ask', why: ASK_CODES.mode });

  const control = answerOffer(makeInput());
  assert.deepEqual(control, { action: 'counter', amount: '9' });
});

test('checkAnswer defaults source to a non-person source requiring lowestPrice', () => {
  const settings = { answerMode: 'rules', aimPrice: '9' };
  const omitted = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '7', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings,
  });
  assert.deepEqual(omitted, { ok: false, code: RULE_CODES.noLowest });

  const person = checkAnswer({
    answer: { action: 'accept' },
    offer: { amount: '7', currency: 'DEM' },
    range: { ...DEFAULT_RANGE },
    turnsLeft: 3,
    settings,
    source: 'person',
  });
  assert.deepEqual(person, { ok: true });
});

test('large DEM amounts keep exact precision beyond floating-point integers', () => {
  const largeRange = { lower: '100000000000000000', upper: '999999999999999999' };
  const largeSettings = {
    answerMode: 'rules',
    lowestPrice: '100000000000000001',
    aimPrice: '100000000000000002',
  };

  const belowLowest = answerOffer({
    offer: { amount: '100000000000000000.999999999', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 1,
    settings: largeSettings,
  });
  assert.deepEqual(belowLowest, { action: 'decline', reason: 'price' });

  const atLowest = answerOffer({
    offer: { amount: '100000000000000001', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 1,
    settings: largeSettings,
  });
  assert.deepEqual(atLowest, { action: 'accept' });

  const belowAim = answerOffer({
    offer: { amount: '100000000000000001.999999999', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 3,
    settings: largeSettings,
  });
  assert.deepEqual(belowAim, { action: 'counter', amount: '100000000000000002' });

  const atAim = answerOffer({
    offer: { amount: '100000000000000002', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 3,
    settings: largeSettings,
  });
  assert.deepEqual(atAim, { action: 'accept' });

  const sameCounter = checkAnswer({
    answer: { action: 'counter', amount: '999999999999999998.999999999' },
    offer: { amount: '999999999999999998.999999999', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 2,
    settings: largeSettings,
    source: 'person',
  });
  assert.deepEqual(sameCounter, { ok: false, code: RULE_CODES.notAboveOffer });

  const higherCounter = checkAnswer({
    answer: { action: 'counter', amount: '999999999999999999' },
    offer: { amount: '999999999999999998.999999999', currency: 'DEM' },
    range: largeRange,
    turnsLeft: 2,
    settings: largeSettings,
    source: 'person',
  });
  assert.deepEqual(higherCounter, { ok: true });
});
