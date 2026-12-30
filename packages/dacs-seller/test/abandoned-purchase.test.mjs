// The session state the host reads when the operator supplies none: a purchase that retains no commitment work and holds no payment reads as
// aborted by the seller once an hour has passed since its admission and its Agreement's deadline has passed.
// A delivered purchase needs a successful admission and consistent records of its purchase steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { ABANDONED_PURCHASE_MS, createAbandonedPurchaseState, operationStateForAbandonment } from '../src/dacs/abandoned-purchase.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { JOB, buyer, seller } from './helpers/protocol-fixture.mjs';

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

test('a paid order committed on signature can retire with no ordinary commitment attempt', () => {
  const states = { [proposals]: 'completed', [commitmentSignature]: 'completed', [payments]: 'completed' };
  const paid = { states, row: { contextOutcome: 'success' }, retainsCommitmentWork: true, holdsPayment: true };
  assert.equal(read(paid), 'finalised');
  assert.equal(read({ ...paid, holdsPayment: false }), null);
  assert.equal(read({ ...paid, clock: ADMITTED_AT + ABANDONED_PURCHASE_MS - 1 }), null);
  for (const path of [proposals, commitments, commitmentSignature, payments]) {
    for (const state of ['pending', 'ended', 'closed', 'unknown']) {
      assert.equal(read({ ...paid, states: { ...states, [path]: state } }), null);
    }
  }
  assert.equal(read({ ...paid, states: { ...states, [commitments]: 'completed' } }), 'finalised');
});

test('a completed signature route returns the last purchase place only after payment completes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'signature-place-')), path = join(dir, 'transport.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const states = { [proposals]: 'completed', [commitmentSignature]: 'completed', [payments]: 'pending' };
  const { state } = reader({ states, row: { contextOutcome: 'success' }, retainsCommitmentWork: true, holdsPayment: true });
  const now = () => ADMITTED_AT + ABANDONED_PURCHASE_MS;
  const open = () => {
    const store = createSellerTransportStore({ path, now, contextSessionState: state });
    const { transaction, sessionState } = sellerStoreInternals(store);
    const capacity = createPurchaseCapacity({ store, now, sessionState, commitOnSignature: true, maxRecords: 85 });
    return { store, transaction, capacity };
  };
  let w = open();
  t.after(() => w.store.close());
  w.transaction(() => w.capacity.allocateWithin({ jobId: JOB, buyer: buyer.claim, seller: seller.claim,
    listingPin: { listingId: 'test-listing', version: 1, contentHash: '1'.repeat(64) } }));
  w.capacity.releaseTerminalAllocations();
  assert.equal(w.capacity.fitsNewPurchase(), false);
  w.store.close();
  w = open();
  states[payments] = 'completed';
  w.capacity.releaseTerminalAllocations();
  assert.equal(w.capacity.fitsNewPurchase(), true);
  assert.equal(w.transaction(() => w.capacity.allocationWithin(JOB)).state, 'released');
});

test('the default reader waits for a successful admission, a retained order and a final payment step', () => {
  const states = { [proposals]: 'completed', [commitments]: 'completed', [payments]: 'completed' };
  const paid = { states, row: { contextOutcome: 'success' }, retainsCommitmentWork: true, holdsPayment: true, clock: LONG_AFTER };
  assert.equal(read(paid), 'finalised');
  for (const change of [{ row: {} }, { retainsOrder: false }, { holdsPayment: false }, { deadline: null }, { deadline: -1 }]) {
    assert.equal(read({ ...paid, ...change }), null, JSON.stringify(change));
  }
  for (const path of [payments, proposals, commitments, commitmentSignature]) {
    for (const state of ['pending', 'ended', 'unknown', ...(path === commitmentSignature ? [] : ['none'])]) {
      assert.equal(read({ ...paid, states: { ...states, [path]: state } }), null, `${path} ${state}`);
    }
  }
  assert.equal(read({ ...paid, operationState: () => { throw new Error('TEST read unavailable'); } }), null);
});

test('a settled purchase with no later operation reads as aborted by the seller once an hour has passed', () => {
  assert.equal(read({ deadline: null }), 'aborted-by-self');
});

test('a purchase whose proposal was refused and that retains no Agreement reads as aborted an hour after its admission, whatever the operation states', () => {
  for (const states of [{ [proposals]: 'ended' }, { [proposals]: 'completed' }, { [proposals]: 'ended', [commitments]: 'ended' }, { [proposals]: 'ended', [payments]: 'ended' }]) {
    assert.equal(read({ states, deadline: null, clock: ADMITTED_AT + ABANDONED_PURCHASE_MS - 1 }), null, `${Object.entries(states)}: young`);
    assert.equal(read({ states, deadline: null }), 'aborted-by-self', `${Object.entries(states)}`);
    assert.equal(read({ states, deadline: null, clock: LONG_AFTER }), 'aborted-by-self', `${Object.entries(states)}: long after`);
  }
});

test('a purchase with no retained Agreement stays unknown while an attempt is open, and while commitment work or a payment is held', () => {
  for (const path of [proposals, commitments, payments]) {
    assert.equal(read({ states: { [path]: 'pending' }, deadline: null, clock: LONG_AFTER }), null, path);
  }
  assert.equal(read({ states: { [proposals]: 'ended' }, deadline: null, retainsCommitmentWork: true, clock: LONG_AFTER }), null, 'commitment work');
  assert.equal(read({ states: { [proposals]: 'ended' }, deadline: null, holdsPayment: true, clock: LONG_AFTER }), null, 'payment');
});

test('a settled purchase younger than an hour reads as unknown', () => {
  const { state, reads } = reader({ clock: ADMITTED_AT + ABANDONED_PURCHASE_MS - 1 });
  assert.equal(state({ jobId: JOB }), null);
  assert.deepEqual(reads.filter(([kind]) => kind === 'operation'), [], 'no operation is inspected while the purchase is young');
});

test('a purchase whose payment attempt is pending reads as unknown at any age', () => {
  assert.equal(read({ states: { [payments]: 'pending', [proposals]: 'completed', [commitments]: 'completed' }, clock: LONG_AFTER }), null);
  assert.equal(read({ states: { [payments]: 'pending' }, clock: LONG_AFTER }), null);
});

test('a purchase that holds a recorded or retained payment reads as unknown at any age, whatever state its operations are in', () => {
  for (const state of ['pending', 'ended', 'completed']) {
    for (const states of [{}, { [payments]: state }, { [proposals]: 'completed', [payments]: state }, { [proposals]: 'completed', [commitments]: 'completed', [payments]: state }]) {
      assert.equal(read({ states, holdsPayment: true, clock: LONG_AFTER }), null, `${state} ${Object.keys(states)}`);
    }
  }
});

test('a payment refused with no effect on a purchase with no commitment work reads as aborted like one with no payment', () => {
  for (const state of ['ended', 'completed']) {
    const states = { [proposals]: 'completed', [payments]: state };
    assert.equal(read({ states, clock: AGREEMENT_DEADLINE - 1 }), null, `${state}: a commitment may still come before the deadline`);
    assert.equal(read({ states, clock: AGREEMENT_DEADLINE }), 'aborted-by-self', state);
  }
});

test('a purchase with a completed proposal and no commitment reads as aborted at the Agreement deadline, and unknown before', () => {
  const states = { [proposals]: 'completed' };
  assert.equal(read({ states, clock: AGREEMENT_DEADLINE - 1 }), null);
  assert.equal(read({ states, clock: AGREEMENT_DEADLINE }), 'aborted-by-self');
});

test('a purchase is never open to a commitment that could not be paid: no later than its Agreement deadline once an hour has passed since its admission', () => {
  for (const states of [{ [proposals]: 'completed' }, { [proposals]: 'completed', [commitments]: 'ended' }, { [proposals]: 'completed', [payments]: 'completed' }]) {
    for (const deadline of [ADMITTED_AT + ABANDONED_PURCHASE_MS / 2, ADMITTED_AT + ABANDONED_PURCHASE_MS, AGREEMENT_DEADLINE]) {
      const closesAt = Math.max(deadline, ADMITTED_AT + ABANDONED_PURCHASE_MS);
      assert.equal(read({ states, deadline, clock: closesAt - 1 }), null, `${Object.keys(states)} deadline +${deadline - ADMITTED_AT}`);
      assert.equal(read({ states, deadline, clock: closesAt }), 'aborted-by-self', `${Object.keys(states)} deadline +${deadline - ADMITTED_AT}`);
    }
  }
});

test('a commitment attempt that ended with a refusal, or whose order the seller\'s saved proof closed, reads as aborted at the deadline, and unknown before', () => {
  for (const state of ['ended', 'closed']) {
    for (const states of [{ [commitments]: state }, { [proposals]: 'completed', [commitments]: state }, { [proposals]: 'completed', [commitmentSignature]: state }]) {
      assert.equal(read({ states, clock: AGREEMENT_DEADLINE - 1 }), null, `${state}: a commitment may still come before the deadline`);
      assert.equal(read({ states, clock: AGREEMENT_DEADLINE }), 'aborted-by-self', state);
      assert.equal(read({ states, clock: LONG_AFTER }), 'aborted-by-self', state);
    }
  }
});

test('a completed commitment answer without the seller\'s saved proof reads as unknown at any age, though no commitment work is retained', () => {
  for (const path of [commitments, commitmentSignature]) {
    for (const states of [{ [path]: 'completed' }, { [proposals]: 'completed', [path]: 'completed' }]) {
      for (const clock of [AGREEMENT_DEADLINE - 1, AGREEMENT_DEADLINE, LONG_AFTER]) assert.equal(read({ states, clock }), null, `${path} at ${clock - AGREEMENT_DEADLINE}`);
    }
    assert.equal(read({ states: { [path]: 'closed' }, retainsOrder: false, clock: LONG_AFTER }), null, `${path}: closed beside a missing order record`);
  }
  for (const path of [proposals, payments]) assert.equal(read({ states: { [path]: 'closed' }, clock: LONG_AFTER }), null, `${path} has no such proof`);
});

test('a purchase that retains commitment work reads as unknown at any age, since a payment made before the deadline may be claimed late', () => {
  for (const state of ['none', 'pending', 'ended', 'completed']) {
    for (const states of [{ [commitments]: state }, { [proposals]: 'completed', [commitments]: state }]) {
      for (const clock of [AGREEMENT_DEADLINE - 1, AGREEMENT_DEADLINE, AGREEMENT_DEADLINE + ABANDONED_PURCHASE_MS, LONG_AFTER]) {
        assert.equal(read({ states, retainsCommitmentWork: true, clock }), null, `${state} ${Object.keys(states)} at ${clock - AGREEMENT_DEADLINE}`);
      }
      for (const deadline of [null, NaN, ADMITTED_AT - 1]) {
        assert.equal(read({ states, deadline, retainsCommitmentWork: true, clock: LONG_AFTER }), null);
      }
    }
  }
});

test('a purchase with a proposal whose Agreement deadline is already behind its admission is aborted an hour after its admission', () => {
  assert.equal(read({ states: { [proposals]: 'completed' }, deadline: ADMITTED_AT - 1 }), 'aborted-by-self');
});

test('a purchase with proposal or commitment work still open reads as unknown at any age, even when no commitment work is retained yet', () => {
  for (const path of [proposals, commitments]) {
    assert.equal(read({ states: { [path]: 'pending' }, clock: LONG_AFTER }), null, path);
  }
});

test('a purchase whose proposal is still pending reads as unknown from an hour after its admission on, whether or not an Agreement is retained yet', () => {
  for (const deadline of [null, undefined, AGREEMENT_DEADLINE]) {
    for (const after of [0, 30_000, ABANDONED_PURCHASE_MS, LONG_AFTER - ADMITTED_AT]) {
      assert.equal(read({ states: { [proposals]: 'pending' }, deadline, clock: ADMITTED_AT + ABANDONED_PURCHASE_MS + after }), null, `${String(deadline)} +${after}`);
    }
  }
});

test('a purchase whose retained Agreement has no readable deadline reads as unknown', () => {
  for (const deadline of [undefined, NaN, -1, 1.5, '3600']) {
    assert.equal(read({ states: { [proposals]: 'completed' }, readDeadline: () => deadline, clock: LONG_AFTER }), null, String(deadline));
  }
});

test('a job with no admission row, or a row that has not settled, reads as unknown', () => {
  const missing = createAbandonedPurchaseState({ admissionRecord: () => null, operationState: () => 'none', agreementDeadline: () => null, now: () => ADMITTED_AT + ABANDONED_PURCHASE_MS });
  assert.equal(missing({ jobId: JOB }), null);
  for (const state of ['intent', 'admitted', 'running', 'compensating', 'aborted']) {
    assert.equal(reader({ row: { state } }).state({ jobId: JOB }), null, state);
  }
  assert.equal(reader({ row: { admittedAt: null } }).state({ jobId: JOB }), null, 'a row with no admission time');
});

test('a reader that cannot read the row, an operation, the commitment work, the payment or the deadline answers unknown rather than aborted', () => {
  const failing = (changes) => createAbandonedPurchaseState({ admissionRecord: () => ({ state: 'settled', admittedAt: ADMITTED_AT }), operationState: ({ path }) => path === proposals ? 'completed' : 'none',
    retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true, agreementDeadline: () => AGREEMENT_DEADLINE, now: () => LONG_AFTER, ...changes });
  const fails = () => { throw new Error('TEST the read failed'); };
  assert.equal(failing({})({ jobId: JOB }), 'aborted-by-self', 'control: the same reader with every read answering');
  for (const name of ['admissionRecord', 'operationState', 'retainsCommitmentWork', 'holdsPayment', 'agreementDeadline']) {
    assert.equal(failing({ [name]: fails })({ jobId: JOB }), null, name);
  }
  assert.equal(failing({ operationState: () => 'none', retainsCommitmentWork: fails })({ jobId: JOB }), null, 'a purchase with no proposal still asks what commitment work the seller retains');
  assert.equal(failing({ retainsOrder: fails })({ jobId: JOB }), null, 'retainsOrder');
});

test('a purchase whose order record is missing reads as unknown at any age while the journal shows a completed proposal, commitment or payment step', () => {
  for (const path of [proposals, commitments, commitmentSignature, payments]) {
    for (const deadline of [null, AGREEMENT_DEADLINE]) {
      for (const clock of [AGREEMENT_DEADLINE, LONG_AFTER]) {
        assert.equal(read({ states: { [path]: 'completed' }, retainsOrder: false, deadline, clock }), null, `${path} deadline ${deadline} at ${clock}`);
      }
    }
  }
});

test('a purchase whose order record is missing and that never had a completed step reads as aborted an hour after its admission', () => {
  for (const states of [{}, { [proposals]: 'ended' }, { [proposals]: 'ended', [commitments]: 'ended', [commitmentSignature]: 'ended', [payments]: 'ended' }]) {
    const clock = ADMITTED_AT + ABANDONED_PURCHASE_MS;
    assert.equal(read({ states, retainsOrder: false, deadline: null, clock: clock - 1 }), null, `${Object.entries(states)}: young`);
    assert.equal(read({ states, retainsOrder: false, deadline: null, clock }), 'aborted-by-self', `${Object.entries(states)}`);
  }
});

test('a pending commitment signature keeps a known order open past its deadline', () => {
  const states = { [proposals]: 'completed', [commitmentSignature]: 'pending' };
  assert.equal(read({ states, clock: LONG_AFTER }), null);
  states[commitmentSignature] = 'ended';
  assert.equal(read({ states, clock: LONG_AFTER }), 'aborted-by-self');
});

test('a known order stays open when a purchase operation has no recognised state', () => {
  for (const route of [proposals, commitments, commitmentSignature, payments]) {
    for (const state of [undefined, null, 'unknown', '']) {
      const operationState = ({ path }) => (path === route ? state : 'none');
      assert.equal(read({ operationState, clock: LONG_AFTER }), null, `${route} ${String(state)}`);
    }
  }
});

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
