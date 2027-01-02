// What the seller host hands to a price talk, and the start of its work. An ordinary host calls nothing here.

/**
 * The input of openSellerNegotiation from the seller host's own parts. `custody()` and `capabilityStore()` are read at each use: the
 * host makes them later. `production` is `{ session, anchor }` with the production wallet session, otherwise false.
 */
export const hostTalkParts = ({ lease, config, wire, effectBoundary, capabilities, production, agent, listing, fees, checks, orderReaders,
  custody, capabilityStore, admissionRecord, inspectOperation, ordinary, cleanup }) => ({ lease, config, wire,
  effectBoundary, capabilityOf: capabilityStore, node: capabilities.negotiationNode,
  ...(production && { commitment: { ...production, agent, listing, approver: capabilities.negotiationApprover,
    readCapabilityJob: jobId => (custody() === null ? null : capabilityStore().readCapabilityJob({ jobId, lease: custody().hostLease })) } }),
  openPorts: capabilities.negotiationPorts,
  saved: { agent, readSession: jobId => custody()?.internals.readSession(jobId) ?? null,
    readCommandKey: jobId => capabilityStore()?.readCapabilityJob({ jobId, lease: custody().hostLease }) ?? null,
    lease: () => custody()?.hostLease, admissionRecord,
    facts: checks && { checks: () => checks.agent, agent, listing, fees },
    records: { retainsCommitmentWork: orderReaders.retainsCommitmentWork, retainsPaymentWork: agent.retainsPaymentWork,
      holdsRecordedPayment: agent.holdsRecordedPayment, inspectWireOperation: inspectOperation } },
  ordinary, cleanup });

/** The command rows of a host: the talk host makes the proposal and its signature itself, so a host with one mounts neither row. */
export function hostCommandRows(talkHost, rows) {
  if (!talkHost) return rows;
  const { ...kept } = rows;
  delete kept.proposal;
  delete kept.commitmentSignature;
  return kept;
}

/** Starts the talk's runtime once the host listens, and wakes the saved jobs. */
export function startTalk({ runtime }, lease, jobs) {
  let stopping;
  const stopTalk = () => stopping ??= Promise.resolve().then(() => runtime.stop());
  // Drain starts the stop. Close must still see and await its exact result.
  lease.register(stopTalk, undefined, { stop: stopTalk });
  lease.manualApprovalSignal.addEventListener('abort', () => { void stopTalk().catch(() => {}); }, { once: true });
  try { runtime.start(lease.signal); }
  catch { void stopTalk().catch(() => {}); }
  for (const jobId of jobs) runtime.wake(jobId);
}
