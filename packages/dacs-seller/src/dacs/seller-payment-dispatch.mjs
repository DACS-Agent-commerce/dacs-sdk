// How a dispatched payment command is answered while its payment runs. The evidence and the Deliverable each wait for blocks, so a
// payment can outlast the signed request that brought it. The command is therefore answered inside that request's life: with the
// payment's own answer when it is ready in time, else with the signed answer that the payment is in progress. The payment itself goes
// on in this host, under the agent's job lock and its own wire attempt, and stores its outcome there; a later command reads it back.
// A command that comes while its own payment runs waits for it within the same limit, before its request is opened: every check of
// that request is made after the wait. It then only reads what the payment stored; it never starts or recovers the work.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation } from '@kynesyslabs/dacs/wire';
import { refusalIdentity, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { watchDelivery, pendingDelivery } from './payment-phase.mjs';
import { paymentTxHash } from './seller-agent.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

/** The longest a payment command waits for its payment's own answer; it never waits longer than half of what its request has left. */
export const PAYMENT_ANSWER_WAIT_MS = 10000;
/** How many commands of one host may wait for a payment another command brought. One more is answered at once. */
export const SELLER_WAITING_COMMANDS_MAX = 4;
/** How often a command that has waited looks at the wire's clock again, when that clock is behind. */
const CLOCK_CHECK_MS = 250;
/** How many payments of one host may go on after their command was answered. One more keeps its command waiting instead. */
export const SELLER_BACKGROUND_PAYMENTS_MAX = 8;
/** The answer of a payment that is still running: a held payment answer, so the buyer asks again. */
export const PAYMENT_IN_PROGRESS = Object.freeze({ status: 'held', reason: 'payment_in_progress' });
// Progress is a projection of the durable job for this exact payment. No route or journal is opened.
export function paymentProgress(agent, jobId, body) {
  const session = agent?.durableSessionOf?.(jobId), work = session?.nativeEvidenceWork;
  if (!work || work.txHash !== paymentTxHash(body.txHash) || work.payerPayingKey !== body.payerPayingKey) return PAYMENT_IN_PROGRESS;
  if (work.deliveryFirst === true && work.evidenceDiffers) return { status: 'held', reason: 'payment_evidence_differs', evidenceAddress: work.address, evidenceHash: work.intake.evidenceHash };
  return pendingDelivery(session) ?? PAYMENT_IN_PROGRESS;
}
// A sweep can finish a saved delivery after its wire attempt ended. The lookup verifies all its sources before use.
export function savedPaymentOutcome(agent, jobId) {
  const session = agent.durableSessionOf?.(jobId), work = session?.nativeEvidenceWork, ready = session?.deliveryReady;
  if (!work?.deliveryFirst || !work.nativeReceipt || !ready?.anchorReceipt || work.evidenceDiffers || !work.publicSignedProjectionJson) return null;
  const evidence = session.deliveryEvidenceWork;
  if ((work.deliveryEvidenceRequired || evidence) && !evidence?.receipt) return null;
  const { fulfilmentId, logicalAddress, contentHash, anchorReceipt, evidenceHash, deliveryBinding, substrate } = ready;
  const delivery = { fulfilmentId, logicalAddress, contentHash, anchorReceipt, evidenceHash, deliveryBinding, substrate,
    ...(evidence ? { status: 'delivered', evidencePublication: 'native-read-back', evidenceReceipt: evidence.receipt,
      evidenceRef: { anchor: { kind: 'storage-program', locator: evidence.address }, contentHash: evidenceHash, signer: agent.claim } }
      : { status: 'delivery-ready', evidencePublication: 'deferred-to-explicit-sdk-finaliser' }) };
  return { status: 200, text: JSON.stringify({ status: 'payment-evidenced', settlementId: work.intake.settlementId,
    evidenceAddress: work.address, evidenceHash: work.intake.evidenceHash, anchorReceipt: work.nativeReceipt,
    signedProjection: JSON.parse(work.publicSignedProjectionJson), anchorAttempts: work.anchorAttempts,
    finality: 'one-node-included-view-not-independent', delivery }) };
}
/** The early answer as its saved payment and delivery give it now. It stays true while only the delivery's evidence is awaited. */
export function rebuiltEarlyAnswer(agent, jobId, body) {
  const session = agent.durableSessionOf(jobId), work = session?.nativeEvidenceWork;
  return paymentProgress({ durableSessionOf: () => work && { ...session, nativeEvidenceWork: { ...work, nativeReceipt: undefined } } }, jobId, body);
}
/** Whether two early answers name the same payment and delivery. The signed CREATE is only a hint: either may lack it, but two must be equal. */
export function sameEarlyAnswer(saved, rebuilt) {
  const [a, b] = [saved, rebuilt].map(({ publicSignedCreates: texts, ...answer }) => ({ answer: canonicalize(answer),
    creates: texts && canonicalize(Object.fromEntries(Object.entries(texts).map(([address, text]) => [address, JSON.parse(text)]))) }));
  return a.answer === b.answer && (!a.creates || !b.creates || a.creates === b.creates);
}
/** Whether a payment answer is the one above. */
export const isPaymentInProgress = (answer) => answer?.status === PAYMENT_IN_PROGRESS.status && answer.reason === PAYMENT_IN_PROGRESS.reason;

/**
 * The answer a dispatched command's Base route writes in place of an HTTP response: unsigned and undecorated (the command signs
 * it), with whether a 200's credit check passed and the co-signature pass the answer carries, which the command mount runs.
 */
export class DispatchedAnswer {
  destroyed = false; writableEnded = false; headersSent = false; status = null; text = null; creditOk = false; pass = null;
  writeHead(status) { this.status = status; this.headersSent = true; }
  end(text) { this.text = text; this.writableEnded = true; }
}

/**
 * The payment dispatch of one handler: resolves a payment command's `options` with the answer to sign, the payment's own or the one that
 * it is in progress. The later answer of a payment that goes on after its command was answered is read and signed by nobody; only its
 * attempt keeps the outcome. `runRoute(answer, options)` runs the Base payment route and writes its answer to `answer`;
 * `send(answer, status, value, request)` writes one after the credit check a 200 needs, and when that check fails for the early answer,
 * the answer is 503 `uncertain`; `now()` is the wire's clock; `trackWork(start)` starts the payment as the host's own work, which the
 * host waits for before it closes; `stopped()` says whether the host was stopped or is closing, which ends a command's wait for a running payment;
 * `journal` is the wire journal, read only for whether a payment's finished outcome is stored.
 * `options.request` is the signed request's payload, read only for its job and expiry. Rejects as `trackWork` does, before anything ran.
 */
export function createPaymentDispatch({ agent, now, journal, trackWork, runRoute, send, uncertain, stopped }) {
  // The claim of each payment running in this host, by job, with the promise `ended` of its work.
  const running = new Map();
  let detached = 0, waiting = 0;
  const claimOf = ({ txHash, payerPayingKey }) => ({ txHash: paymentTxHash(txHash), payerPayingKey });
  const completed = ({ seller, jobId }) => inspectWireOperation(journal, { seller, jobId, path: DACS_SELLER_HTTP_PATHS.payments }).state === 'completed';
  const sameClaim = (live, claim) => live.txHash === claim.txHash && live.payerPayingKey === claim.payerPayingKey;
  const answerWait = (from, expiresAt) => Math.max(0, Math.min(PAYMENT_ANSWER_WAIT_MS, Math.floor((expiresAt - from) / 2)));
  // Whether `body` names the job's own payment: the one running here, else the one the agent retains, else there is none to differ from.
  const ownsPayment = (jobId, body) => {
    const claim = claimOf(body), live = running.get(jobId);
    return live !== undefined ? sameClaim(live, claim)
      : !agent.retainsPaymentWork(jobId) || agent.retainsPaymentClaim(jobId, body);
  };

  // The answer to sign for `own`, a route's finished answer. A buyer that has paid keeps a signed refusal for good, and two of them only
  // say that it must ask again: the command met the job's live attempt (nothing of its own was reserved), or the seller could not read
  // the finished payment's sources just then, which goes to the operator's log. Both are answered that the payment is in progress, and
  // another transaction or payer is refused by name. The route's refusal stays when the credit check fails.
  const answerOf = async (own, { opened, reserved, body }) => {
    if (opened === null || own.status !== 503) return own;
    const { error } = JSON.parse(own.text), unread = error === 'seller_source_unavailable';
    if (!unread && !(error === 'seller_effect_pending' && reserved === null)) return own;
    const later = new DispatchedAnswer();
    try {
      if (ownsPayment(opened.jobId, body)) await send(later, 200, paymentProgress(agent, opened.jobId, body), opened);
      else await send(later, 409, { error: 'payment_already_recorded', message: 'payment_already_recorded' }, opened);
    } catch { return own; }
    if (unread) writeDiagnosticLine(`seller-payment: a payment's sources could not be read again: ${error}`);
    return later;
  };

  // Waits while the payment `claim` names runs for its job in this host, until it ends, the host is stopped or the limit has passed in
  // real time or on the wire's clock, whichever comes first: the answer that it is in progress is never too early. Resolves with whether
  // it waited: not without such a payment, beyond the waiting maximum, or under a stop that was there before.
  const runningPayment = async ({ jobId, expiresAt }, claim) => {
    const live = running.get(jobId);
    if (live === undefined || !sameClaim(live, claim) || waiting >= SELLER_WAITING_COMMANDS_MAX || stopped()) return false;
    const from = now(), started = performance.now(), wait = answerWait(from, expiresAt);
    let timer = null;
    waiting++;
    try {
      await Promise.race([live.ended, live.delivered, new Promise((resolve) => {
        const look = () => { if (stopped() || performance.now() - started >= wait || now() >= from + wait) resolve(); else timer = setTimeout(look, Math.min(CLOCK_CHECK_MS, Math.ceil(wait - (performance.now() - started)))); };
        look();
      })]);
    } finally { clearTimeout(timer); waiting--; }
    return true;
  };

  return async (options) => {
    const claim = claimOf(options.body), own = new DispatchedAnswer(), waitedFor = await runningPayment(options.request, claim);
    // The stop or close that ended the wait is answered unsigned, as to the command whose payment runs: the buyer asks again.
    if (waitedFor && stopped()) {
      await send(own, 503, { error: 'seller_stopped', message: 'seller_stopped' }, null);
      return own;
    }
    // A command that waited is answered from the stored outcome, or that the payment is in progress.
    const beforeReserve = (request) => { if (waitedFor && !completed(request)) throw new SellerTransportError('seller_effect_pending', 503); };
    let end;
    claim.ended = new Promise((resolve) => { end = resolve; });
    const met = { opened: null, reserved: null, body: options.body };
    let timer = null, due;
    const waited = new Promise((resolve) => { due = resolve; });
    let delivered;
    claim.delivered = new Promise((resolve) => { delivered = resolve; });
    const onOpened = (request) => { met.opened = request; options.onOpened(request); };
    const onReserved = (request) => {
      met.reserved = request;
      running.set(request.jobId, claim);
      // The wait ends once it has passed both in real time and on the wire's clock, which decides the request's age.
      const from = now(), wait = answerWait(from, request.expiresAt);
      const look = () => { if (now() >= from + wait) due(); else timer = setTimeout(look, CLOCK_CHECK_MS); };
      timer = setTimeout(look, wait);
    };
    const notify = () => { delivered(); due(); };
    const work = trackWork(() => watchDelivery(notify, () => runRoute(own, { ...options, onOpened, beforeReserve, onReserved })).finally(() => {
      clearTimeout(timer);
      if (met.reserved !== null && running.get(met.reserved.jobId) === claim) running.delete(met.reserved.jobId);
      end();
    }));
    const finished = work.then(() => true);
    if (await Promise.race([finished, waited.then(() => false)]) || own.headersSent || detached >= SELLER_BACKGROUND_PAYMENTS_MAX) {
      await finished;
      return answerOf(own, met);
    }
    detached++;
    // The work's own refusals are answers it writes; one that escapes it is reported here, since no command waits for it any more.
    void work.catch((error) => { writeDiagnosticLine(`seller-payment: a running payment stopped: ${JSON.stringify(refusalIdentity(error))}`); })
      .finally(() => { detached--; });
    const early = new DispatchedAnswer();
    try { await send(early, 200, paymentProgress(agent, met.reserved.jobId, options.body), met.reserved); } catch { if (!early.headersSent) await send(early, 503, uncertain, met.reserved); }
    return own.headersSent ? answerOf(own, met) : early;
  };
}
