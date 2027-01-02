import { canonicalize } from '@kynesyslabs/dacs/canonical';

// The most digits an exact OS amount read from the node may have (enough for
// 2^256 - 1). Balances are read up to this length.
export const OS_DIGITS_MAX = 78;
// A canonical OS integer of at most OS_DIGITS_MAX digits.
export const OS_INTEGER = new RegExp(`^(?:0|[1-9][0-9]{0,${OS_DIGITS_MAX - 1}})$`);

export class Refusal extends Error {}

export function requireThat(condition, code = 'changed') {
  if (!condition) throw new Refusal(code);
}

export function os(value) {
  requireThat(typeof value === 'string' && OS_INTEGER.test(value), 'payment');
  return BigInt(value);
}

/** True when both values have the same canonical JSON; false when either has none. */
export const same = (a, b) => { try { return canonicalize(a) === canonicalize(b); } catch { return false; } };
