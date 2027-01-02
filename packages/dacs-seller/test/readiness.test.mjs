// The host's one readiness source on its own: the closed causes in their fixed order, frozen answers, and a provider whose answer
// is anything but `false` holding its cause.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { privateModule } from './helpers/private-module.mjs';
import { importQualificationWith } from './helpers/qualified-builds-fixture.mjs';
import { onWindowDeployment } from './helpers/order-deployment.mjs';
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

test('the verified deployment controls new orders independently of the clock limit and the node response', async () => {
  const { lastOrderFor, refuseUnprovenWindow } = await privateModule(new URL('../src/host.mjs', import.meta.url),
    ['lastOrderFor', 'refuseUnprovenWindow']);
  const listing = { pricing: { price: { currency: 'DEM' } }, terms: { deadlineSecAfterCommit: 3600 } };
  const qualification = await import('../src/devnet-demo/deployment-qualification.mjs');
  const { build, limit } = await qualification.readOrderDeployment(listing.terms);
  assert.equal(build.reportedVersion, '0.9.8');
  assert.ok(limit > 0);
  assert.deepEqual(await lastOrderFor(listing, Number.MAX_SAFE_INTEGER), { newOrdersUntil: limit, windowProven: false });
  assert.throws(refuseUnprovenWindow, { code: 'seller_not_ready', status: 503, message: /no proven execution window/ });
  assert.deepEqual(await onWindowDeployment(lastOrderFor, listing, limit - 1), { newOrdersUntil: limit - 1, windowProven: true });
  assert.deepEqual(await lastOrderFor(listing), { newOrdersUntil: limit, windowProven: false });
});

test('a verified record with no matching reviewed build gives no order authority', async () => {
  const qualification = await importQualificationWith({ builds: [] });
  const { build, limit } = await qualification.readOrderDeployment({ deadlineSecAfterCommit: 3600 });
  assert.ok(limit > 0);
  assert.equal(build, undefined);
});

test('before a purchase tuple exists only the held session can continue its own context while work is ready', async () => {
  const { hasRetainedWork } = await privateModule(new URL('../src/dacs/seller-endpoint-proof.mjs', import.meta.url), ['hasRetainedWork']);
  const wire = { tuple: () => null, ready: () => true };
  const lease = {};
  const request = { seller: 'TEST-seller', jobId: 'TEST-begun', path: PATHS.context };
  const sessions = {
    readFrozenBegin(input) {
      assert.equal(input.lease, lease);
      return input.seller === request.seller && input.jobId === request.jobId && input.claim === 'TEST-live' ? { challengeScope: {} } : null;
    },
  };
  const retained = (change = {}, claim = 'TEST-live') => hasRetainedWork(wire, sessions, lease, { ...request, ...change }, claim);
  assert.equal(retained(), true);
  assert.equal(retained({ jobId: 'TEST-new' }), false);
  assert.equal(retained({ seller: 'TEST-other' }), false);
  assert.equal(retained({}, 'TEST-stale'), false);
  assert.equal(hasRetainedWork(wire, null, lease, request, 'TEST-live'), false);
  for (const path of [PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature, PATHS.payments]) assert.equal(retained({ path }), false);
  wire.ready = () => false;
  assert.equal(retained(), false, 'a drain still holds the context');
  wire.tuple = () => ({});
  assert.equal(retained({ path: PATHS.proposals }), true, 'an accepted purchase retains its stage work');
});
