// The seller's own finish of payments it accepted and that nobody asks about any more. A payment whose work stopped before its last
// record was stored keeps its wire attempt open. A buyer's next command would finish it, but a buyer whose session has ended sends none.
// So the host looks for such payments at its start and with every sweep, and runs each one through the recovery a command uses: the same
// reservation, claim, job lock, approval and journals. The agent decides what is proven (openDeliveryProblem, then again under the lock).
// It never pays, delivers or sends anything again, and a payment that is not clear stays open.
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, resumeAcceptedRequest } from '@kynesyslabs/dacs/wire';
import { readStopPredicate } from '../kill-switch.mjs';
import { refusalIdentity, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

// A run that did not finish its payment is started again after a minute, and after twice as long each time, up to an hour.
const FIRST_WAIT_MS = 60_000, LONGEST_WAIT_MS = 3_600_000;

/**
 * Builds the pass over the open payments of one host. `commands` is its kept payment commands (seller-delegated-command.mjs
 * keptPaymentCommands), `finishAccepted` its handler's, `wire` and `agent` the handler's, and `trackWork(start)` starts the pass as the
 * host's own work, which the host waits for before it closes. `hostClosing()` is true once the host's close began. The returned function starts a pass, unless one runs, and resolves when it
 * has ended; it never rejects. One payment is finished at a time. The host's stop
 * or close ends the pass before its next payment, and inside a payment before its next signature or send.
 */
export function createOpenPaymentPass({ agent, wire, commands, finishAccepted, trackWork, hostClosing = () => false }) {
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
  const finish = async (jobId) => {
    const { state } = inspectWireOperation(wire.journal, { seller: wire.signer.claim, jobId, path: DACS_SELLER_HTTP_PATHS.payments });
    if (state === 'completed') { finished.add(jobId); waits.delete(jobId); }
    if (state === 'completed' || state === 'none' || isWaiting(jobId, wire.now())) return;
    for (const { wireBody, envelope } of commands.ofJob(jobId)) {
      const accepted = resumeAcceptedRequest(wire.journal, JSON.parse(envelope).payload, wire.now());
      if (accepted === null || sha256Hex(wireBody) !== accepted.request.bodyHash) continue;
      // Asked before anything is reserved, so that a payment that cannot be finished yet costs the buyer no attempt.
      if (await agent.openDeliveryProblem(jobId) !== null) return;
      assertRunning();
      waits.set(jobId, { since: wire.now(), ms: Math.min(LONGEST_WAIT_MS, (waits.get(jobId)?.ms ?? FIRST_WAIT_MS / 2) * 2) });
      await finishAccepted({ ...accepted, recover }, Buffer.from(wireBody, 'utf8'), JSON.parse(wireBody));
      return;
    }
  };
  const pass = async () => {
    for (const jobId of commands.jobs()) {
      if (finished.has(jobId)) continue;
      assertRunning();
      try { await finish(jobId); } catch (error) { writeDiagnosticLine(`seller-payment: an open payment was not finished: ${JSON.stringify(refusalIdentity(error))}`); }
    }
  };
  return () => (running ??= Promise.resolve().then(() => trackWork(pass)).catch(() => {}).finally(() => { running = null; }));
}
