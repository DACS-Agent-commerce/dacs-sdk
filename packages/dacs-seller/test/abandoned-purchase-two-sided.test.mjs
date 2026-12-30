// The session state the host reads when the operator supplies none: a purchase that retains no commitment work and holds no payment reads as
// aborted by the seller once an hour has passed since its admission and its Agreement's deadline has passed.
// A delivered purchase needs a successful admission and consistent records of its purchase steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { ABANDONED_PURCHASE_MS, createAbandonedPurchaseState, operationStateForAbandonment } from '../src/dacs/abandoned-purchase.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';

const ADMITTED_AT = 1_000_000;
const AGREEMENT_DEADLINE = ADMITTED_AT + 2 * ABANDONED_PURCHASE_MS;
const { proposals, commitments, commitmentSignature, payments } = DACS_SELLER_HTTP_PATHS;
const LONG_AFTER = AGREEMENT_DEADLINE + 100 * ABANDONED_PURCHASE_MS;

/**
 * A reader over a settled row admitted at `ADMITTED_AT`. `states` maps a later route to its journal state (a route not named has no operation),
 * `deadline` is the Agreement's deadline the agent retains (`readDeadline` replaces the read itself), `retainsCommitmentWork` and `holdsPayment` are what the agent answers (neither by
 * default), `retainsOrder` whether it has a record of the order (it does by default), and `row`, `clock` and `operationState` replace the
 * defaults.
 */
function reader({ states = {}, deadline = AGREEMENT_DEADLINE, readDeadline = () => deadline, retainsCommitmentWork = false, holdsPayment = false, retainsOrder = true, row = {}, clock = ADMITTED_AT + ABANDONED_PURCHASE_MS, operationState } = {}) {
  const reads = [];
  const state = createAbandonedPurchaseState({
    admissionRecord: (jobId) => { reads.push(['row', jobId]); return { jobId, state: 'settled', admittedAt: ADMITTED_AT, ...row }; },
    operationState: operationState ?? (({ path }) => { reads.push(['operation', path]); return states[path] ?? 'none'; }),
    retainsCommitmentWork: (jobId) => (typeof retainsCommitmentWork === 'function' ? retainsCommitmentWork(jobId) : retainsCommitmentWork),
    holdsPayment: (jobId) => (typeof holdsPayment === 'function' ? holdsPayment(jobId) : holdsPayment),
    retainsOrder: () => retainsOrder,
    agreementDeadline: (jobId) => { reads.push(['deadline', jobId]); return readDeadline(); },
    now: () => clock,
  });
  return { state, reads };
}
const read = (options) => reader(options).state({ jobId: JOB });

test('a final wire payment blocks abandonment even if the known order lost its payment record', () => {
  for (const clock of [AGREEMENT_DEADLINE, LONG_AFTER]) {
    for (const state of ['ended', 'completed']) {
      const view = saved => ({ path }) => operationStateForAbandonment(path, {
        state: path === payments ? state : 'completed',
        closed: saved && [commitments, commitmentSignature].includes(path),
      });
      assert.equal(read({ operationState: view(false), clock }), null, 'neither commitment has saved closure');
      const operationState = view(true);
      assert.equal(read({ operationState, clock }), state === 'ended' ? 'aborted-by-self' : null, state);
    }
  }
});
