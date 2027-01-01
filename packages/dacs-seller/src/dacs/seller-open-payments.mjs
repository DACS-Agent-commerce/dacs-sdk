// The seller's own finish of payments it accepted and that nobody asks about any more. A payment whose work stopped before its last
// record was stored keeps its wire attempt open. A buyer's next command would finish it, but a buyer whose session has ended sends none.
// So the host looks for such payments at its start and with every sweep, and runs each one through the recovery a command uses: the same
// reservation, claim, job lock, approval and journals. The agent decides what is proven (openDeliveryProblem, then again under the lock).
// A delivery replacement needs fresh proof of absence through the signed window. An unanswered approval can wait for the buyer's session to end.
// The end of a session decides who may continue. Only the seller's records and authenticated reads establish what was done.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, resumeAcceptedRequest } from '@kynesyslabs/dacs/wire';
import { isFinalPaymentAnswer } from './seller-agent.mjs';
import { preparedDelivery } from './prepared-delivery.mjs';
import { sellerPayment } from './seller-payment-continuation.mjs';
import { readStopPredicate } from '../kill-switch.mjs';
import { refusalIdentity, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { endExitedPaymentAttempt } from './payment-attempts.mjs';
import { owesPaymentEvidence } from './payment-phase.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import { matchesProfileMark } from './seller-start.mjs';
import { SellerTransportError, sellerStoreInternals } from './seller-transport-auth.mjs';

// Recheck a payment held for timing proof or an unfinished run after a minute, doubling up to an hour.
// The seller's own run of a two-sided order's payment waits fifteen minutes at most.
const FIRST_WAIT_MS = 60_000, LONGEST_WAIT_MS = 3_600_000, LONGEST_DIRECT_WAIT_MS = 15 * FIRST_WAIT_MS;

/**
 * Builds the pass over the open payments of one host. `commands` is its kept payment commands (seller-delegated-command.mjs
 * keptPaymentCommands), `finishAccepted` its handler's, `wire` and `agent` the handler's, and `trackWork(start)` starts the pass as the
 * host's own work, which the host waits for before it closes. `hostClosing()` is true once the host's close began. The returned function starts a pass, unless one runs, and resolves when it
 * has ended; it never rejects. One payment is finished at a time. The host's stop
 * or close ends the pass before its next payment, and inside a payment before its next signature or send.
 */
export function createOpenPaymentPass({ agent, wire, commands, finishAccepted, trackWork, releaseUnits, direct = true, hostClosing = () => false }) {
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
  const waitBeforeRetry = (jobId, longest = LONGEST_WAIT_MS) => waits.set(jobId, { since: wire.now(), ms: Math.min(longest, (waits.get(jobId)?.ms ?? FIRST_WAIT_MS / 2) * 2) });
  // One line for each reason a payment is held, however often it is looked at.
  const tellHeld = (jobId, reason) => {
    // The report check itself records the specific reason.
    if (reason === 'the report is not ready for delivery' || reason === 'the service report differs from the retained delivery hash') return;
    if (!agent.firstDiagnostic(jobId, reason)) return;
    writeDiagnosticLine(`seller-payment: an accepted payment stays held: ${JSON.stringify({ jobId, reason })}`);
  };
  const finish = async (jobId) => {
    const journal = wire.journal;
    const target = { seller: wire.signer.claim, jobId, path: DACS_SELLER_HTTP_PATHS.payments };
    const view = inspectWireOperation(journal, target);
    const { state } = view;
    // An ordinary order has no such answer; its completed payment ends here as before.
    const hold = state === 'completed' ? agent.completedPaymentHold?.(jobId) : undefined;
    if (hold !== undefined) {
      // Some journals retain the final intake refusal. It needs no settlement,
      // but never let a refusal hide a transfer or work the seller actually kept.
      let answer;
      try { answer = JSON.parse(view.outcome.text); } catch { /* An unreadable answer proves no refusal. */ }
      if (view.outcome.status === 200 && answer?.status === 'rejected' && agent.holdsRecordedPayment(jobId) === false) {
        finished.add(jobId);
        waits.delete(jobId);
        return;
      }
      // A cached wire answer cannot vouch for a two-sided seller's local copy.
      if (hold) tellHeld(jobId, hold);
      return;
    }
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
  // A direct payment has no delegated command to replay. Its saved profile, the
  // authenticated session and (for an open wire attempt) the journal must agree.
  const finishDirect = async (db, jobId, profileText) => {
    const profile = JSON.parse(profileText);
    if (!twoSidedProfile(profile) || canonicalize(profile) !== profileText || isWaiting(jobId, wire.now())) return;
    const session = agent.durableSessionOf(jobId);
    if (session?.jobId !== jobId || !session.nativeEvidenceWork || session.settlementCredit === 'indeterminate') return;
    const mark = Object.hasOwn(session, 'twoSidedProfile') ? session.twoSidedProfile : true;
    if (!matchesProfileMark(profile, mark)) return;
    const check = () => {
      assertRunning();
      if (!wire.ready() || canonicalize(wire.store.challenges.purchaseProfile(jobId)) !== profileText ||
          commands?.jobs().includes(jobId)) throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    };
    const path = DACS_SELLER_HTTP_PATHS.payments, seller = wire.signer.claim;
    const { state } = inspectWireOperation(wire.journal, { jobId, seller, path });
    if (state === 'pending' || state === 'ended') {
      const rows = db.prepare(`SELECT payload, wireBody FROM kit_payment_requests JOIN kit_reservations USING(key)
        WHERE jobId = ? AND route = ? ORDER BY kit_reservations.rowid DESC`).all(jobId, path);
      for (const { payload, wireBody } of rows) {
        const request = JSON.parse(payload);
        if (request.jobId !== jobId || request.seller !== seller || request.path !== path ||
            canonicalize(request.profile) !== profileText || sha256Hex(wireBody) !== request.bodyHash) continue;
        // Never start an independent resume while an accepted attempt owns the payment.
        const accepted = resumeAcceptedRequest(wire.journal, request, wire.journal.now());
        if (!accepted) continue;
        waitBeforeRetry(jobId, LONGEST_DIRECT_WAIT_MS);
        if (await agent.openDeliveryProblem(jobId) !== null) return;
        check();
        await finishAccepted({ ...accepted, recover, reserve: () => { check(); return accepted.reserve(); } },
          Buffer.from(wireBody, 'utf8'), JSON.parse(wireBody));
        return;
      }
      return;
    }
    if (!owesPaymentEvidence(session)) { waits.delete(jobId); return; }
    waitBeforeRetry(jobId, LONGEST_DIRECT_WAIT_MS);
    // The usual review requires delivery publication and a payment receipt before
    // delivery. A saved delivery awaiting that receipt is reviewed under the job lock.
    const problem = await agent.openDeliveryProblem(jobId);
    if (problem !== null && !(session.deliveryReady && !session.nativeEvidenceWork.nativeReceipt &&
        (problem === 'this seller finishes no delivery evidence' || problem === 'the payment evidence is not read back'))) return;
    const checkDirect = () => {
      check();
      if (db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId)?.profile !== profileText ||
          inspectWireOperation(wire.journal, { jobId, seller, path }).state !== state) throw new SellerTransportError('PROFILE-JOB-HELD', 503);
    };
    checkDirect();
    await agent.resume({ jobId }, { transport: { path, check: checkDirect, ownRun: true, owesPaymentEvidence } });
    if (!owesPaymentEvidence(agent.durableSessionOf(jobId))) waits.delete(jobId);
  };
  // Without a wire store no saved profile can select a direct order. Then only a
  // marked purchase can run, and an existing wire attempt owns its own recovery.
  const directWaits = new Map();
  const resumeDirect = async session => {
    const { jobId } = session;
    if (!owesPaymentEvidence(session)) { directWaits.delete(jobId); return; }
    const last = directWaits.get(jobId), now = wire.now();
    if (last && now >= last.since && now < last.since + last.ms) return;
    if (wire.signer) {
      const view = inspectWireOperation(wire.journal, { jobId, seller: wire.signer.claim, path: DACS_SELLER_HTTP_PATHS.payments });
      if (view.state !== 'none') return;
    }
    try {
      if (agent.openDeliveryProblem && await agent.openDeliveryProblem(jobId) !== null) return;
      assertRunning();
      await agent.resume({ jobId }, { transport: { path: DACS_SELLER_HTTP_PATHS.payments, check: assertRunning, ownRun: true, owesPaymentEvidence } });
    } finally {
      if (agent.durableSessionOf && !owesPaymentEvidence(agent.durableSessionOf(jobId))) directWaits.delete(jobId);
      else directWaits.set(jobId, { since: wire.now(), ms: Math.min(LONGEST_DIRECT_WAIT_MS, (last?.ms ?? FIRST_WAIT_MS / 2) * 2) });
    }
  };
  const pass = async () => {
    // With a store, the saved profile of each order decides at the end of this pass.
    const scan = direct && !wire.store;
    let kept = scan ? new Set(commands?.jobs() ?? []) : null;
    for (const session of scan ? agent.durableSessions?.() ?? [] : []) {
      if (kept.has(session.jobId)) continue;
      assertRunning();
      try { await resumeDirect(session); }
      catch (error) {
        assertRunning();
        writeDiagnosticLine(`seller-payment: payment evidence remains open: ${JSON.stringify(refusalIdentity(error))}`);
      }
    }
    for (const report of commands ? agent.latePaymentReports?.() ?? [] : []) {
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
    kept ??= new Set(commands?.jobs() ?? []);
    for (const jobId of kept) {
      if (finished.has(jobId)) continue;
      assertRunning();
      try { await preparedDelivery.run(jobId, () => commands.sessionEnded(jobId, wire.now()), () => finish(jobId)); } catch (error) {
        assertRunning();
        const reason = JSON.stringify(refusalIdentity(error));
        if (agent.firstDiagnostic(jobId, reason)) writeDiagnosticLine(`seller-payment: an open payment was not finished: ${reason}`);
      }
    }
    if (!wire.store) return;
    const { db } = sellerStoreInternals(wire.store);
    // Only a two-sided order's saved profile names its modules. An ordinary or unreadable one gives this pass nothing to do.
    for (const { job, profile } of db.prepare(`SELECT job, profile FROM kit_purchase_profiles
      WHERE CASE WHEN json_valid(profile) THEN json_type(profile, '$.modules') END IS NOT NULL`).all()) {
      if (kept.has(job) || finished.has(job)) continue;
      assertRunning();
      try { await finishDirect(db, job, profile); }
      catch (error) {
        assertRunning();
        writeDiagnosticLine(`seller-payment: an open payment was not finished: ${JSON.stringify(refusalIdentity(error))}`);
      }
    }
  };
  return () => (running ??= Promise.resolve().then(() => trackWork(pass)).catch(() => {}).finally(() => { running = null; }));
}
