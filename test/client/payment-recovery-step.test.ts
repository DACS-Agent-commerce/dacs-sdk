import { expect, test } from 'vitest';
// @ts-expect-error The internal client module has no declaration file.
import { paymentRecoveryStep, RECOVERY_REFUSALS } from '../../packages/dacs-client/src/dacs/purchase-completion.mjs';

const A = 'a1'.repeat(32), B = 'b2'.repeat(32);
const portal = { type: 'broadcast_reported', data: { txHash: A, source: 'portal' } };
const rejected = { type: 'pointer_rejected', data: { txHash: A } };
const journal = { status: 'issued', hash: A };
const issued = { journal, sameTransferElsewhere: false };
const none = { status: 'none' };
const unreadable = { step: 'refuse', reason: RECOVERY_REFUSALS.unreadable };

function decide(facts: object) {
  const result = paymentRecoveryStep(Object.freeze(facts));
  expect(Object.isFrozen(result)).toBe(true);
  return result;
}

test('a saved hash with a stored source is verified before journal recovery', () => {
  const saved = { savedHash: A, history: [portal] };
  expect(decide(saved)).toStrictEqual({ step: 'verify', txHash: A });
  expect(decide({ ...saved, journal, sameTransferElsewhere: true })).toStrictEqual({ step: 'verify', txHash: A });
});

test('a missing source or pointer calls for the journal first', () => {
  for (const savedHash of [A, null, 'bad']) {
    expect(decide({ savedHash, history: [] })).toStrictEqual({ step: 'read-journal' });
  }
});

test('a matching journal transfer completes the saved pointer', () => {
  expect(decide({ savedHash: A, ...issued })).toStrictEqual({ step: 'complete-saved', txHash: A });
});

test('a different transfer leaves the saved pointer unresolved', () => {
  for (const savedHash of [B, 'bad']) {
    expect(decide({ savedHash, ...issued })).toStrictEqual({ step: 'refuse', reason: RECOVERY_REFUSALS.mismatch });
  }
});

test('a direct answer of none cannot complete a saved pointer', () => {
  expect(decide({ savedHash: A, journal: none })).toStrictEqual({ step: 'refuse', reason: RECOVERY_REFUSALS.mismatch });
});

test.each([A, null])('an uncertain answer preserves its reason and error with saved hash %s', (savedHash) => {
  const error = new Error('journal unavailable');
  const answer = { status: 'uncertain', reason: error.message, error };
  const result = decide({ savedHash, journal: answer });
  expect(result).toStrictEqual({ step: 'refuse', reason: error.message, error });
  expect(result.error).toBe(error);
});

test('an empty journal with no saved pointer reports no transaction', () => {
  expect(decide({ journal: none })).toStrictEqual({ step: 'nothing', reason: 'no-transaction-reported' });
});

test('a transfer with no saved pointer can be attached', () => {
  expect(decide(issued)).toStrictEqual({ step: 'attach', txHash: A });
});

test('a rejected transfer stays detached', () => {
  expect(decide({ history: [rejected], ...issued })).toStrictEqual({ step: 'refuse', reason: RECOVERY_REFUSALS.rejected });
});

test('a verified purchase needs no recovery with or without a pointer', () => {
  for (const savedHash of [A, null]) {
    expect(decide({ verified: true, savedHash, history: [portal] })).toStrictEqual({ step: 'nothing', reason: 'already-verified' });
  }
});

test('a possible second owner takes precedence over matching, conflicting and rejected pointers', () => {
  for (const savedHash of [A, B, null]) {
    expect(decide({ savedHash, journal, sameTransferElsewhere: true, history: [rejected] }))
      .toStrictEqual({ step: 'refuse', reason: RECOVERY_REFUSALS.shared });
  }
});

test('the ownership check must give a boolean for an issued transfer', () => {
  for (const savedHash of [A, null]) {
    expect(decide({ savedHash, journal })).toStrictEqual(unreadable);
    for (const sameTransferElsewhere of [null, 0, 'false', {}]) {
      expect(decide({ savedHash, journal, sameTransferElsewhere })).toStrictEqual(unreadable);
    }
  }
});

test('invalid verification or history is refused', () => {
  expect(decide({ verified: 'yes' })).toStrictEqual(unreadable);
  expect(decide({ history: null })).toStrictEqual(unreadable);
});

test('missing or unknown journal answers are refused', () => {
  expect(decide({ journal: null })).toStrictEqual(unreadable);
  expect(decide({ journal: { status: 'unknown' } })).toStrictEqual(unreadable);
});

test('a saved pointer requires a readable journal answer before comparison', () => {
  for (const journal of [{ status: 'unknown' }, { status: 'issued', hash: 'bad' }]) {
    expect(decide({ savedHash: A, journal, sameTransferElsewhere: false })).toStrictEqual(unreadable);
  }
});

test('issued transfers require a canonical hash', () => {
  for (const hash of ['bad', A.toUpperCase(), [A], `0x${A}`]) {
    expect(decide({ journal: { status: 'issued', hash }, sameTransferElsewhere: false })).toStrictEqual(unreadable);
  }
});
