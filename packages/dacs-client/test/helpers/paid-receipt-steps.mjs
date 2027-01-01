// The steps of a paid purchase in the delegated buyer world and what it left behind, for the tests that follow a payment to its receipt.
// Load it after the world, whose fixtures must come before any seller or client source.
import assert from 'node:assert/strict';
import { paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

/** One of every effect of a purchase's payment: what each paid purchase must leave, however often its buyer asked. */
export const ONE_OF_EACH = Object.freeze({ transfers: 1, evidenceSigned: 1, evidenceSent: 1, evidence: 1, deliverable: 1, deliveryEvidence: 1 });

export const protocolOf = (b, p) => b.stored(p.id).state.protocol;
/** The purchase's saved command entries on `route`, oldest first, each `[requestId, entry]`. */
export const entriesOn = (b, p, route = PAYMENTS) => Object.entries(protocolOf(b, p).delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry.route === route)
  .sort(([, older], [, newer]) => older.revision - newer.revision);
/** The exact bytes of each command the front received on `route`, in order. */
export const sentOn = (b, route) => b.sent(DACS_SELLER_SESSION_PATHS.commands).map(({ body }) => body.toString('utf8')).filter((text) => JSON.parse(text).body.route === route);
/** The headers the front received with each payment command, in order. */
export const paymentHeaders = (b) => b.sent(DACS_SELLER_SESSION_PATHS.commands).filter((request) => JSON.parse(request.body.toString('utf8')).body.route === PAYMENTS).map(({ headers }) => headers);

/**
 * A hold of the seller's payment work with no time limit of its own: `capabilities` goes into the world's `paidHost`, and `hold()` keeps the
 * next payment waiting right after its transfer was observed, before anything of its evidence is signed; it returns `{ reached, release() }`.
 */
export function observationHold() {
  let next = null;
  const hold = () => {
    const held = {};
    held.reached = new Promise((resolve) => { held.reach = resolve; });
    held.released = new Promise((resolve) => { held.release = resolve; });
    next = held;
    // End the attempt with a Deliverable awaiting readback, then allow one lookup after the lease.
    function retainForLookup(t, b, p, progressTimer) {
      const submit = t.mock.method(b.host.agent(), 'submitDelegatedPayment');
      const timer = globalThis.setTimeout, lookup = Promise.withResolvers();
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (!progressTimer()) return timer(callback, ms, ...args);
        if (b.relayed(PAYMENTS).length === 2) throw new Error('TEST restart after the lookup');
        return lookup.promise.then(callback);
      });
      return async () => {
        let unread = false;
        b.native.node.script.programRead = (record) => {
          if (record?.metadata.logicalAddress !== 'dacs4:deliverable:' + p.jobId) return record;
          unread = true;
          throw new Error('TEST readback unavailable');
        };
        held.release();
        await submit.mock.calls[0].result.catch(() => {});
        assert.equal(unread, true);
        assert.equal(b.host.agent().retainsPaymentWork(p.jobId), true);
        // Only the wall clock passes the lease. The monotonic clock spends the buyer's 240 s budget, and this lookup is in the same call.
        b.native.setClock(b.now() + 301_000);
        lookup.resolve();
      };
    }
    return { reached: held.reached, release: held.release, retainForLookup };
  };
  const afterPaymentObservation = async () => {
    const held = next;
    next = null;
    held?.reach();
    await held?.released;
  };
  return { hold, capabilities: (built) => ({ ...built, afterPaymentObservation }) };
}

/** The buyer reviewed the open order `earlier` of the same Listing and acknowledges it for purchase `p`. */
export const acknowledgeOpenOrder = (p, earlier) => p.call('acknowledgePaidOrders', { operationIds: [earlier.id] });

/** A purchase taken to its signed plan; `signature` is what `agreementSubmit` takes. An open order `earlier` is acknowledged first. */
export async function plannedPaidPurchase(b, { earlier } = {}) {
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  if (earlier) await acknowledgeOpenOrder(p, earlier);
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  const presentationSignature = b.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature });
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: presentationSignature });
  return { p, signature: { agreementSignature: b.walletSign(request.agreementMessage) } };
}

/** Rechecks the submitted purchase `p` until the seller committed: on a loaded machine a step can outlast its real-time limit. */
export async function untilCommitted(b, p) {
  for (let turn = 0; turn < 10 && b.stored(p.id).status === 'agreement_pending'; turn++) { await new Promise((resolve) => { setTimeout(resolve, 1000); }); await p.call('protocolRecheck'); }
  const { stage, attempts } = protocolOf(b, p);
  assert.deepEqual([b.stored(p.id).status, stage], ['awaiting_approval', 'seller-committed'], `the seller committed (last result was ${attempts.at(-1)?.reason ?? stage})`);
}

/** A committed purchase the buyer approved: it waits for the wallet's payment. */
export async function approvedPaidPurchase(b) {
  const { p, signature } = await plannedPaidPurchase(b);
  await p.call('agreementSubmit', signature);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the seller committed');
  await b.handOff(p);
  return p;
}

/**
 * Asserts that the seller's answer `at` (from the end by default) to purchase `p` on `route` is an undecided one: the seller refused with
 * `base`, a pattern of its status and code, and its key signs no undecided answer, so the buyer got the unsigned 503. The order, what is
 * held for it and the wallet number at the seller are `before` (now, by default), and the buyer keeps its first request open with no
 * refusal saved. For a refusal before signing, pass the recorded Base dispatches. Returns the state of the order.
 */
export function assertUndecidedAnswer(b, p, route, base, { at = -1, before = b.host.order(p.jobId), dispatches = b.host.asked } = {}, label = '') {
  const ask = dispatches.filter(({ request }) => request.route === route).at(at), { host } = b.relayed(route).at(at), [[, first]] = entriesOn(b, p, route);
  assert.match(`${ask.status} ${ask.answer.error}`, base, `${label} the seller's own answer`);
  assert.deepEqual([host.status, JSON.parse(host.body.toString('utf8')).error, host.headers[DACS_SELLER_HTTP_HEADER]], [503, 'operation_uncertain', undefined], `${label} an undecided answer is not signed`);
  assert.deepEqual(ask.state, before, `${label} the order, what is held for it and the wallet number at the seller stay as they are`);
  assert.deepEqual([first.stage, first.refusal, first.answer], ['pending', undefined, undefined], `${label} the buyer keeps its request open and saves no refusal`);
  return before;
}

/** Every effect of purchase `p`'s payment so far: the buyer's transfers, the seller wallet's signatures and sends of the payment evidence, and the CREATEs at the job's three addresses. */
export function effectsOf(b, p) {
  const { railId, phaseIndex } = b.native.agreementOf(p.jobId).terms.payoutBindings[0], { counts, createsAt } = b.native;
  return { transfers: b.host.counts.buyerTransfers, evidenceSigned: counts.walletSignatures, evidenceSent: counts.walletBroadcasts,
    evidence: createsAt(paymentEvidenceAddress(p.jobId, railId, phaseIndex)), deliverable: createsAt(`dacs4:deliverable:${p.jobId}`), deliveryEvidence: createsAt(`dacs4:evidence:${p.jobId}`) };
}

/** Asserts that the buyer holds the verified receipt of purchase `p`, after exactly one of each effect and with the settlement credit held. */
export function assertReceiptHeld(b, p, label = '') {
  const { stage, delivery, nativeEvidence } = protocolOf(b, p);
  assert.deepEqual([b.stored(p.id).status, stage, delivery?.status, nativeEvidence?.nativeReadback], ['settled_verified', 'delivered', 'delivered', 'present'],
    `${label} the report, the payment evidence and the delivery evidence read back from the chain`);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH, label);
  b.host.agent().assertSettlementCredit(p.jobId);
}
