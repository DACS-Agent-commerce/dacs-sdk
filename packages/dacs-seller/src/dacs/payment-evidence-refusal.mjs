// The seller keeps the blocking hash in the existing evidence checkpoint. A buyer sees only its own order.
const temporaryWaits = new Set(['sign-authorization-open', 'hourly-write-limit', 'hourly-dem-limit', 'operator-fee-budget', 'job-write-limit', 'write-fee-cap']);
const BUSY = 'signer_lane_busy', APPROVAL_WAITS = 'approval_required', MAX_CAUSES = 4;

// The reason of the seller's own approval under approval_required, or null: the limit or the wallet number the write waits for.
function approvalWait(error) {
  let link = error?.cause;
  for (let depth = 0; link && depth < MAX_CAUSES; depth += 1, link = link.cause) {
    if (link.code === 'approval_refused') return temporaryWaits.has(link.reason) ? link.reason : null;
  }
  return null;
}

export function paymentAnchorError(error) {
  const code = String(error?.code ?? 'unknown').slice(0, 64), hash = error?.details?.hash;
  if (code === BUSY && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) {
    return { code, message: BUSY, blockingHash: hash };
  }
  const wait = code === APPROVAL_WAITS ? approvalWait(error) : null;
  return { code, message: String(error?.message ?? error).slice(0, 240), ...(wait === null ? {} : { approvalWait: wait }) };
}

// Also project saved refusals whose message names the write, and those that keep what the seller's approval waits for.
const buyerError = error => error.code === BUSY ? { code: BUSY, message: BUSY }
  : error.approvalWait === undefined ? error : { code: error.code, message: error.message };

export function heldNativeEvidence(work, read) {
  // Payment is verified and saved. A contradictory read blocks delivery while the buyer can still ask again.
  return { status: 'held', reason: read.reason ?? 'native-evidence-readback-incomplete',
    ...(work.anchorError ? { anchorError: buyerError(work.anchorRetryError ?? work.anchorError) } : {}),
    ...(work.anchorRetryError ? { anchorRefusal: buyerError(work.anchorError) } : {}), ...(work.reconcileError ? { reconcileError: buyerError(work.reconcileError) } : {}),
    evidenceAddress: work.address, evidenceHash: work.intake.evidenceHash, intake: 'pinned-SDK-verified-on-owned-fixture', readback: read.disposition,
    ...(read.nativeReadStatus ? { nativeReadStatus:read.nativeReadStatus } : {}), ...(read.code ? { nativeReadCode:read.code } : {}), anchorAttempt: work.anchorAttempt, anchorAttempts: work.anchorAttempts,
    anchorOutcome: work.anchorOutcome ?? 'unknown',
    limits: 'fixture Listing admission/rail/commitment; SDK one-node included view, not independent finality; delivery/Vet/ST11/completion held' };
}
