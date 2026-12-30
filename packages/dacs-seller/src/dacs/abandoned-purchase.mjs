import { types } from "node:util";
// Without an operator session reader, the host can reclaim a purchase an hour after admission
// and after any Agreement deadline for an unpaid purchase. A paid order needs a final answer or saved proof of delivery.
// A lapsed commitment or signature attempt counts as ended only with proof that the commitment ended.
// A closed commitment proven absent or a verified commitment proven unpaid can pass this check. An answered commitment passes it
// only with one of those saved proofs: beside a record that merely shows no commitment it is a contradiction, which keeps the order.
// A payment included before the deadline can be claimed however late the claim arrives.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

/** How long a purchase that retains no commitment work and holds no payment may go past its admission before it reads as abandoned. */
export const ABANDONED_PURCHASE_MS = 3_600_000;

const ABANDONED_STATE = 'aborted-by-self';
const { proposals, commitments, commitmentSignature, payments } = DACS_SELLER_HTTP_PATHS;
// The states of a step that show it stored no answer.
const NO_ANSWER = new Set(['none', 'ended']);

const purchaseRoutes = [proposals, commitments, commitmentSignature, payments];
// The state of an answered step that lets a known order end. An answered commitment step says that a commitment exists, so it counts
// only as `closed`: the seller's own saved proof ends that commitment, which is proven closed, or verified and proven unpaid.
const answeredState = (path) => ([commitments, commitmentSignature].includes(path) ? 'closed' : 'completed');

/**
 * Whether the four purchase steps prove nonpayment. None of their attempts may be open, and both
 * `retainsCommitmentWork(jobId)` and `holdsPayment(jobId)` answer exactly false. When `retainsOrder(jobId)` does not answer true the
 * seller's record of the order is missing; that proves something only for a job whose four purchase steps (proposal, commitment, its
 * co-signature and payment) are all known to have stored no answer. An answered commitment step counts only as `'closed'`, never as
 * `'completed'`. Synchronous and read only; an error of a reader is thrown, and it proves nothing.
 */
export function operationStateForAbandonment(path, operation) {
  if (operation.closed === true) return 'closed';
  if (path === payments && operation.state === 'completed') return null;
  return operation.state;
}

/** A stored answer needs an order whose commitment and payment records can be checked. */
export function purchaseStepsEnded(operationState, jobId, known) {
  return [proposals, commitments, commitmentSignature, payments].every(path => {
    const state = operationState({ jobId, path });
    return state === 'none' || state === 'ended' || (known === true && state === answeredState(path));
  });
}

function paymentFlags(state) {
  if (types.isProxy(state)) return null;
  if (types.isPromise(state)) { void state.catch(() => {}); return null; }
  if (state === null || typeof state !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(state)) || Reflect.ownKeys(state).length !== 2) return null;
  const flags = Object.getOwnPropertyDescriptors(state);
  return ['started', 'paid'].every(name => flags[name]?.enumerable === true && typeof flags[name].value === 'boolean') ? flags : null;
}

/** Only two explicit false flags prove absence of payment work. */
export function statesUnpaid(state) {
  const flags = paymentFlags(state);
  return flags?.started.value === false && flags.paid.value === false;
}

/** Keep delivery, nonpayment and unfinished work distinct. An unreadable or outstanding payment blocks both returns. */
export function createOrderProof({ sellerOf, hasPurchaseEffect, ledgerEnded, wireOperationView, retainsCommitmentWork, holdsPayment, retainsOrder, readPaymentState }) {
  return (jobId, mayBeUnpaid, { requireJournal = false } = {}) => {
    try {
      const flags = readPaymentState && paymentFlags(readPaymentState(jobId));
      if (readPaymentState && !flags) return null;
      const seller = sellerOf(jobId);
      const view = path => wireOperationView({ jobId, seller, path });
      const payment = view(payments);
      if (payment?.state === 'completed') return payment.delivered === true ? { payment } : null;
      if (payment !== null && !['none', 'ended'].includes(payment?.state)) return null;
      if (payment?.delivered === true) return { payment };
      if (!mayBeUnpaid || flags?.paid.value || (payment?.delivered !== undefined && payment.delivered !== false)) return null;
      const held = holdsPayment ? holdsPayment(jobId) : flags?.paid.value;
      // Finalisation can return units even when commitment work keeps the order open.
      // Without either payment reader, an ended attempt says nothing about payment.
      if (held !== false) return null;
      if (flags?.started.value || hasPurchaseEffect(jobId)) return { unpaid: false };
      const known = retainsOrder?.(jobId) === true;
      const readers = {
        retainsCommitmentWork: retainsCommitmentWork ?? (() => flags?.started.value),
        holdsPayment: () => held,
        retainsOrder: () => known,
      };
      if (payment === null) {
        if (requireJournal) return null;
        if (![proposals, commitments, commitmentSignature].every(path => view(path) === null)) return null;
        return { unpaid: ledgerEnded(jobId, known) && readers.retainsCommitmentWork(jobId) === false && readers.holdsPayment(jobId) === false };
      }
      return { unpaid: provenUnpaid(jobId, { ...readers, operationState: ({ path }) => (path === payments ? payment : view(path))?.state }) };
    } catch { return null; }
  };
}


export function provenUnpaid(jobId, { operationState, retainsCommitmentWork, holdsPayment, retainsOrder }) {
  if (retainsCommitmentWork(jobId) !== false || holdsPayment(jobId) !== false) return false;
  const known = retainsOrder(jobId) === true;
  return purchaseRoutes.every((path) => {
    const state = operationState({ jobId, path });
    return NO_ANSWER.has(state) || (known && state === answeredState(path));
  });
}

/**
 * Builds the synchronous `({ jobId }) => state` reader. `admissionRecord(jobId)` is the job's admission row or null,
 * `operationState({ jobId, path })` the wire journal's state of that route's operation, or `'closed'` for a completed commitment step
 * whose commitment the seller's saved proof ends, `retainsCommitmentWork(jobId)` whether the
 * seller retains commitment work for the job, `holdsPayment(jobId)` whether it retains or recorded a payment for the job,
 * `agreementDeadline(jobId)` the deadline in milliseconds of the Agreement the seller retains for the job, or null when it retains no
 * Agreement, and `now()` the host clock. The reader answers `'aborted-by-self'` for a settled row that retains no commitment work and
 * holds no payment, once `ABANDONED_PURCHASE_MS` has passed since its admission and its Agreement's deadline has passed (a purchase
 * that retains no Agreement has no deadline to wait for). `retainsOrder(jobId)` says whether the seller has a record of the order at all.
 * After the same hour a successful admission with a retained order, commitment work and payment reads as `finalised` when the
 * purchase steps agree on a completed payment. The host counts a final payment answer or a verified delivery
 * with no open payment attempt as a completed payment step here. Replay reads the original wire state.
 * A held payment awaiting delivery, an open purchase step or an unreadable record gives `null` (unknown).
 * The transport store separately checks open bundle requests and countersignatures before retiring the job.
 */
export function createAbandonedPurchaseState({ admissionRecord, operationState, retainsCommitmentWork, holdsPayment, retainsOrder, agreementDeadline, now }) {
  return ({ jobId }) => {
    try {
      const row = admissionRecord(jobId);
      if (row?.state !== 'settled' || !Number.isSafeInteger(row.admittedAt) || row.admittedAt < 0) return null;
      const time = now();
      if (!Number.isSafeInteger(time) || time - row.admittedAt < ABANDONED_PURCHASE_MS) return null;
      const committed = retainsCommitmentWork(jobId);
      if (committed === true) {
        if (row.contextOutcome !== 'success' || holdsPayment(jobId) !== true || retainsOrder(jobId) !== true) return null;
        const state = path => operationState({ jobId, path });
        const deadline = agreementDeadline(jobId);
        if (!Number.isSafeInteger(deadline) || deadline < 0 || state(payments) !== 'completed' || state(proposals) !== 'completed') return null;
        // Either route can establish the commitment. Every route used must have completed.
        const routes = [state(commitments), state(commitmentSignature)];
        if (!routes.includes('completed') || !routes.every(value => value === 'completed' || value === 'none')) return null;
        return 'finalised';
      }
      if (!provenUnpaid(jobId, { operationState, retainsCommitmentWork: () => committed, holdsPayment, retainsOrder })) return null;
      const deadline = agreementDeadline(jobId);
      if (deadline === null) return ABANDONED_STATE;
      if (!Number.isSafeInteger(deadline) || deadline < 0) return null;
      return time >= deadline ? ABANDONED_STATE : null;
    } catch { return null; }
  };
}
