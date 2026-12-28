// The seller's own finish of payments it accepted and that nobody asks about any more. A payment whose work stopped before its last
// record was stored keeps its wire attempt open. A buyer's next command would finish it, but a buyer whose session has ended sends none.
// So the host looks for such payments at its start and with every sweep, and runs each one through the recovery a command uses: the same
// reservation, claim, job lock, approval and journals. The agent decides what is proven (openDeliveryProblem, then again under the lock).
// A delivery replacement needs fresh proof of absence through the signed window. An unanswered approval can wait for the buyer's session to end.
// The end of a session decides who may continue. Only the seller's records and authenticated reads establish what was done.
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, resumeAcceptedRequest } from '@kynesyslabs/dacs/wire';
import { isFinalPaymentAnswer } from './seller-agent.mjs';
import { preparedDelivery } from './prepared-delivery.mjs';
import { sellerPayment } from './seller-payment-continuation.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { refusalIdentity, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { endExitedPaymentAttempt } from './payment-attempts.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

// Recheck a payment held for timing proof or an unfinished run after a minute, doubling up to an hour.
const FIRST_WAIT_MS = 60_000, LONGEST_WAIT_MS = 3_600_000;

/**
 * Builds the pass over the open payments of one host. `commands` is its kept payment commands (seller-delegated-command.mjs
 * keptPaymentCommands), `finishAccepted` its handler's, `wire` and `agent` the handler's, and `trackWork(start)` starts the pass as the
 * host's own work, which the host waits for before it closes. `hostClosing()` is true once the host's close began. The returned function starts a pass, unless one runs, and resolves when it
 * has ended; it never rejects. One payment is finished at a time. The host's stop
 * or close ends the pass before its next payment, and inside a payment before its next signature or send.
 */
export function createOpenPaymentPass({ agent, wire, commands, finishAccepted, trackWork, releaseUnits, hostClosing = () => false }) {
  const finished = new Set(), waits = new Map();
  let running = null;
  const assertRunning = () => {
    const stop = readStopPredicate(wire.stopped);
    if (stop.stopped || hostClosing()) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
  };
  // The agent's recovery with a claim that also ends with the host's stop or close.
  const recover = ({ transport, ...input }) => agent.reconcileTransport({ ...input, ownRun: true, transport: { ...transport, claim: () => {
    const claimed = transport.claim();
    return Object.freeze({ ...claimed, check: () => { assertRunning(); claimed.check(); } });
  } } });
  const isWaiting = (jobId, now) => { const wait = waits.get(jobId); return wait !== undefined && now >= wait.since && now < wait.since + wait.ms; };
  const waitBeforeRetry = (jobId) => waits.set(jobId, { since: wire.now(), ms: Math.min(LONGEST_WAIT_MS, (waits.get(jobId)?.ms ?? FIRST_WAIT_MS / 2) * 2) });
  // One line for each reason a payment is held, however often it is looked at.
  const tellHeld = (jobId, reason) => {
    // The report check itself records the specific reason.
    if (reason === 'the report is not ready for delivery' || reason === 'the service report differs from the retained delivery hash') return;
    if (!agent.firstDiagnostic(jobId, reason)) return;
    writeDiagnosticLine(`seller-payment: an accepted payment stays held: ${JSON.stringify({ jobId, reason })}`);
  };
  const finish = async (jobId) => {
    const target = { seller: wire.signer.claim, jobId, path: DACS_SELLER_HTTP_PATHS.payments };
    const view = inspectWireOperation(wire.journal, target);
    const { state } = view;
    if (state === 'completed') { finished.add(jobId); waits.delete(jobId); }
    if (state === 'completed' || state === 'none' || isWaiting(jobId, wire.now())) return;
    const at = wire.journal.now();
    const pending = state === 'pending' && at < view.leaseUntil;
    for (const { wireBody, envelope, includedBefore } of commands.ofJob(jobId)) {
      const { payload, delegation } = JSON.parse(envelope);
      if (payload.jobId !== jobId || payload.seller !== target.seller || payload.path !== target.path || sha256Hex(wireBody) !== payload.bodyHash) continue;
      const body = JSON.parse(wireBody);
      // Check the command against the journal at the first possible lease recovery time. This read
      // reserves nothing. While the lease runs, publication still needs independent proof of exit.
      const accepted = resumeAcceptedRequest(wire.journal, payload, pending ? view.leaseUntil : at);
      if (accepted === null || sha256Hex(wireBody) !== accepted.request.bodyHash) continue;
      // Automatic completion needs a payment block strictly before the end the buyer signed.
      const work = agent.durableSessionOf(jobId)?.nativeEvidenceWork;
      const includedAt = work?.intake?.settlementIdentity?.includedAt;
      const knownEnd = Number.isSafeInteger(includedBefore) && includedBefore === delegation?.payload?.expiresAt;
      const knownTime = Number.isSafeInteger(includedAt) && includedAt >= 0;
      if (!knownEnd || !knownTime || includedAt >= includedBefore) {
        if (!commands.sessionEnded(jobId, wire.now()) || (state !== 'pending' && !agent.holdsRecordedPayment(jobId))) return;
        assertRunning();
        waitBeforeRetry(jobId);
        if (!work) return tellHeld(jobId, 'no payment work is retained');
        if (!knownEnd) return tellHeld(jobId, 'the payment delegation end could not be verified');
        if (!knownTime) return tellHeld(jobId, 'the payment inclusion time could not be verified');
        return tellHeld(jobId, 'payment at or after the delegation end needs manual review');
      }
      // The first check only decides whether to wait for delivery. Accounting needs fresh proof.
      sellerPayment.prepare(accepted.request, wire, view, commands, () => {
        assertRunning();
        return wire.ready() === true && agent.retainsPaymentClaim(jobId, body) === true;
      });
      const prepare = () => endExitedPaymentAttempt(wire, agent, accepted.request, body);
      if (pending) {
        assertRunning();
        if (!prepare()) continue;
      }
      // Asked before anything is reserved, so that a payment that cannot be finished yet costs the buyer no attempt.
      let problem = await agent.openDeliveryProblem(jobId);
      if (problem !== null) {
        if (!commands.sessionEnded(jobId, wire.now())) return;
        // Only the wait for the buyer changes when its session ends. Every other hold stands for this pass.
        if (problem === 'the buyer can still request payment approval' || problem === preparedDelivery.waiting) problem = await agent.openPaymentProblem(jobId);
        assertRunning(); // A read that the host's stop or close cut says nothing about the payment.
        // An attempt that ended with an answer and recorded no payment was refused: nothing is held.
        if (problem !== null && (state === 'pending' || agent.holdsRecordedPayment(jobId))) tellHeld(jobId, problem);
        if (problem !== null) return;
      }
      assertRunning();
      waitBeforeRetry(jobId);
      const recoverPending = pending ? current => {
        assertRunning();
        return current?.state === 'pending' && current.attempt === view.attempt && current.requestHash === view.requestHash &&
          current.binding === view.binding && current.leaseUntil === view.leaseUntil && prepare();
      } : undefined;
      await finishAccepted({ ...accepted, recover, recoverPending }, Buffer.from(wireBody, 'utf8'), body);
      return;
    }
  };
  const pass = async () => {
    for (const report of agent.latePaymentReports?.() ?? []) {
      const { jobId } = report;
      if (finished.has(jobId) || isWaiting(jobId, wire.now())) continue;
      assertRunning();
      try {
        if (inspectWireOperation(wire.journal, { seller: wire.signer.claim, jobId, path: DACS_SELLER_HTTP_PATHS.payments }).state !== 'none') continue;
        waitBeforeRetry(jobId);
        await preparedDelivery.run(jobId, () => commands.sessionEnded(jobId, wire.now()), async () => {
          const problem = await agent.openPaymentProblem(jobId);
          assertRunning();
          if (problem !== null) return tellHeld(jobId, problem);
          const answer = await agent.submitLatePayment({ ...report, recoverOnly: true, claimable: () => { assertRunning(); return true; } });
          if (isFinalPaymentAnswer(answer)) { releaseUnits(jobId); finished.add(jobId); waits.delete(jobId); }
          else if (answer?.status === 'held' || answer?.delivery?.status === 'held') {
            tellHeld(jobId, answer.delivery?.reason ?? answer.reason ?? 'late payment held');
          }
        });
      } catch (error) {
        assertRunning();
        tellHeld(jobId, JSON.stringify(refusalIdentity(error)));
      }
    }
    for (const jobId of commands.jobs()) {
      if (finished.has(jobId)) continue;
      assertRunning();
      try { await preparedDelivery.run(jobId, () => commands.sessionEnded(jobId, wire.now()), () => finish(jobId)); } catch (error) {
        assertRunning();
        const reason = JSON.stringify(refusalIdentity(error));
        if (agent.firstDiagnostic(jobId, reason)) writeDiagnosticLine(`seller-payment: an open payment was not finished: ${reason}`);
      }
    }
  };
  return () => (running ??= Promise.resolve().then(() => trackWork(pass)).catch(() => {}).finally(() => { running = null; }));
}
