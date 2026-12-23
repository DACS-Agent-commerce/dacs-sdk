// The host's one readiness source on its own: the closed causes in their fixed order, frozen answers, and a provider whose answer
// is anything but `false` holding its cause.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostReadiness } from '../src/readiness.mjs';

const CAUSES = ['draining', 'kill_present', 'journal_unavailable', 'kit_admission_cleanup_pending', 'kit_journal_accounting_mismatch', 'kit_capacity_drain',
  'deployment_record_ending', 'kit_operation_guard_off'];

/** Eight providers that answer from `answers`, a cause → answer map the test changes; `reads` counts each provider's calls. */
function providersOver(answers) {
  const reads = Object.fromEntries(CAUSES.map((cause) => [cause, 0]));
  const providers = Object.fromEntries(CAUSES.map((cause) => [cause, () => { reads[cause]++; const answer = answers[cause]; return typeof answer === 'function' ? answer() : answer; }]));
  return { providers, reads };
}

test('readiness freezes its API and snapshots, orders simultaneous causes, and holds every unknown provider answer', () => {
  const answers = Object.fromEntries(CAUSES.map((cause) => [cause, false]));
  const { providers, reads } = providersOver(answers);
  const readiness = createHostReadiness(providers);
  assert.equal(Object.isFrozen(readiness), true, 'the API is frozen');
  assert.deepEqual(Object.keys(readiness), ['current']);

  const open = readiness.current();
  assert.deepEqual(open, { ready: true, causes: [] });
  assert.equal(Object.isFrozen(open), true, 'a snapshot is frozen');
  assert.equal(Object.isFrozen(open.causes), true, 'its causes list is frozen');

  // Turned on in reverse insertion order, the causes still come back in the fixed order.
  const several = ['kit_operation_guard_off', 'kit_capacity_drain', 'journal_unavailable', 'draining'];
  for (const cause of several) answers[cause] = true;
  const held = readiness.current();
  assert.deepEqual(held, { ready: false, causes: ['draining', 'journal_unavailable', 'kit_capacity_drain', 'kit_operation_guard_off'] });
  assert.throws(() => { held.causes.push('kill_present'); }, TypeError);
  assert.throws(() => { held.ready = true; }, TypeError);
  for (const cause of several) answers[cause] = false;
  assert.deepEqual(readiness.current(), { ready: true, causes: [] }, 'a mutation attempt on an earlier snapshot changes no later one');
  assert.deepEqual(open, { ready: true, causes: [] });

  // Each abnormal answer, as the only one, holds exactly its own cause.
  const abnormal = {
    'a throwing provider': () => { throw new Error('TEST the provider failed'); },
    'undefined': () => undefined,
    'a resolved promise': () => Promise.resolve(false),
    'a non-boolean string': () => 'false',
  };
  for (const cause of CAUSES) {
    for (const [label, answer] of Object.entries(abnormal)) {
      answers[cause] = answer;
      assert.deepEqual(readiness.current(), { ready: false, causes: [cause] }, `${label} holds ${cause}`);
      answers[cause] = false;
    }
  }

  // Every call asks every provider again: a provider flipped twice is read afresh each time.
  const before = reads.kit_admission_cleanup_pending;
  answers.kit_admission_cleanup_pending = true;
  assert.deepEqual(readiness.current().causes, ['kit_admission_cleanup_pending']);
  answers.kit_admission_cleanup_pending = false;
  assert.deepEqual(readiness.current().causes, []);
  assert.equal(reads.kit_admission_cleanup_pending, before + 2);
  for (const cause of CAUSES) assert.equal(reads[cause], reads.draining, `${cause} is read on every call`);
});
