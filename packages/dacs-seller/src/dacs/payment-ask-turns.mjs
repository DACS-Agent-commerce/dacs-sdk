// The turns in which paid orders ask the operator. An ask made in a payment claim ends in time for the claim to answer `held`, which
// spends no attempt. One payment claim at a time may ask, and while orders wait only the one that has waited longest may. The queue is
// in memory only: after a restart the orders enter it again with their next claims.
import { AsyncLocalStorage } from 'node:async_hooks';
import { APPROVAL_POLL_INTERVAL_MS, SYSTEM_CLOCK } from '../cli/approval-files.mjs';
import { runWithAskLimit } from '../devnet-demo/create-operation.mjs';
import { operatorClosingError } from '../devnet-demo/operator-approval.mjs';

// Time left in the payment lease after the operator's answer.
export const ASK_LEASE_MARGIN_MS = 90_000;

// The payment claim that runs in the current async scope.
const claims = new AsyncLocalStorage();

/**
 * Returns `runPaymentClaim({ jobId, asks, windowMs }, work)`, which runs `work()` as a payment claim of the order `jobId` and returns
 * what `work()` returns. `asks` is whether this claim may ask the operator, and `windowMs()` the milliseconds an ask of it may still
 * stay open. The claim takes the turn when its first ask opens and keeps it until `work()` settles; work that outlives it gets no ask.
 * An order that must wait enters the queue and keeps its place while it claims again within `keepMs`. It leaves the queue when its
 * ask opens, when a write of it is approved, or when its claim has no time left to ask, so it never holds up the others.
 * `monotonic()` is a clock in milliseconds that never steps back.
 */
export function createPaymentAskTurns({ keepMs, monotonic = SYSTEM_CLOCK.monotonic }) {
  // jobId -> { seen, needsOperator }, the order that has waited longest first. Setting a waiting order again keeps its place.
  const waiting = new Map();
  // The claim that has the turn, or null.
  let asking = null;
  const wait = (jobId, needsOperator) => waiting.set(jobId, { seen: monotonic(), needsOperator: needsOperator || waiting.get(jobId)?.needsOperator === true });
  const longestWaiting = () => {
    for (const [jobId, { seen }] of waiting) {
      if (monotonic() - seen < keepMs) return jobId;
      waiting.delete(jobId);
    }
    return null;
  };

  return function runPaymentClaim({ jobId, asks, windowMs }, work) {
    let ended = false;
    const mayAsk = () => {
      if (asking !== null) return asking === claim;
      return [null, jobId].includes(longestWaiting());
    };
    // The turn is taken only for an ask that really opens: the approval channel refuses a window of one poll or less.
    const openAsk = () => {
      const left = asks && !ended ? windowMs() : 0;
      if (left > APPROVAL_POLL_INTERVAL_MS) asking ??= claim;
      return left;
    };
    const askWindowMs = () => {
      if (!asks || ended) return 0;
      if (!mayAsk()) { wait(jobId, true); return 0; }
      waiting.delete(jobId);
      return openAsk();
    };
    const claim = {
      // Only an order known to need the operator is refused before its ask: a policy may approve any other one alone.
      mustWait() {
        if (!asks || waiting.get(jobId)?.needsOperator !== true || mayAsk()) return false;
        wait(jobId, true);
        return true;
      },
      signerBusy() { if (asks) wait(jobId, false); },
      approved() { waiting.delete(jobId); },
      keptBytesWindowMs: openAsk,
    };
    return claims.run(claim, () => runWithAskLimit(askWindowMs, async () => {
      try { return await work(); } finally {
        ended = true;
        if (asking === claim) asking = null;
      }
    }));
  };
}

/**
 * Runs `ask()`, the approval of a new payment evidence CREATE, in the turn of the payment claim around it, and returns its answer. An
 * order that must wait is refused operatorClosingError `approval_ask_expired` before `ask()` runs, so it never holds the signer while
 * it waits; one refused `signer_lane_busy` enters the queue. Outside a payment claim `ask()` only runs.
 */
export async function askInTurn(ask) {
  const claim = claims.getStore();
  if (claim?.mustWait()) throw operatorClosingError('approval_ask_expired');
  try {
    const answer = await ask();
    claim?.approved();
    return answer;
  } catch (error) {
    if (error?.code === 'signer_lane_busy') claim?.signerBusy();
    throw error;
  }
}

/**
 * The window of the ask that sends payment evidence bytes which are already signed, or undefined outside a payment claim. Those bytes
 * hold the signer until they execute, so this ask waits for no turn.
 */
export const keptBytesAskWindow = () => claims.getStore()?.keptBytesWindowMs;
