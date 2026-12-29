// A delegated payment can resume from a signed refusal or a signed state hint for a pending report.
// Each explicit buyer act admits at most one payment command with the original payload and retained-CREATE scope.
// Its entry keeps `resumeOf` (the payment request ID), `explicitResumeScope`, `resumeSuspension` (the suspension to
// restore), `retryOf` on each linked request, and while an act sends it, `inFlight: {act, until}`.
// The resume entries of one withheld entry form a chain; its head is the one no other entry names in `retryOf`.
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { isRecord } from './chain.mjs';
import { routeEntries } from './delegated-commands.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from './demos-sr2-adapter.mjs';
import { EXPLICIT_RESUME_REQUIRED } from './seller-http.mjs';

/** The deadline of one outcome read of a sent resume: the node read and the SR-2 read together. */
const OUTCOME_READ_TIMEOUT_MS = 10000;
const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;

/** The original payment named by a signed refusal or by a resume admitted from signed state. */
export function withheldEntry(p) {
  if (!p?.sessionBegin || !p.delegatedCommandHandoffs) return;
  const entries = routeEntries(p, PAYMENTS), resumed = new Set(entries.map(([, entry]) => entry.resumeOf));
  return entries.find(([id, entry]) => !entry.resumeOf && (entry.refusal?.cause === EXPLICIT_RESUME_REQUIRED || resumed.has(id)));
}

/** The head `[requestId, entry]` of the resume chain of protocol state `p`'s withheld payment, or undefined when it has none. */
export function resumeHead(p) {
  const [withheldId] = withheldEntry(p) ?? [], chain = withheldId ? routeEntries(p, PAYMENTS).filter(([, entry]) => entry.resumeOf === withheldId) : [];
  return chain.find(([requestId]) => !chain.some(([, entry]) => entry.retryOf === requestId));
}

/** Whether a buyer act is sending resume entry `entry` at time `now`: its in-flight mark has not passed. */
export const sendingAt = (entry, now) => entry.inFlight?.until > now;
/** Whether resume entry `entry` is unanswered: saved for sending, with no authenticated answer. */
export const unanswered = (entry) => entry.stage === 'pending' && entry.answer === undefined;

/**
 * Whether a recheck of suspended purchase `row` at time `now` reads its sent resume back from the chain: the stored suspension is
 * the withheld payment's, and the chain head standing for it is unanswered, not being sent and awaits readback or a late report.
 */
export function resumeReadbackDue(row, now) {
  const p = row?.state?.protocol, suspension = p?.sellerSuspension, [, head] = resumeHead(p) ?? [];
  return suspension?.cause === EXPLICIT_RESUME_REQUIRED && head?.resumeSuspension.id === suspension.id && unanswered(head) && !head.lateReported
    && (head.resumeReadback === undefined || unanswered(p.delegatedCommandHandoffs[head.resumeOf])) && !sendingAt(head, now);
}

/**
 * The suspension to write back on purchase `row` at time `now`, or null: with no suspension stored, a chain head that stands for
 * its suspension (unanswered, or refused by the seller before broadcast) and that no act is sending gives the one it cleared. An
 * unanswered one read back as broadcast stands for none: that readback was saved together with the suspension, so a buyer act
 * cleared it since, and the payment's answer is only asked for.
 */
export function suspensionToRestore(row, now) {
  const p = row.state.protocol, [, head] = resumeHead(p) ?? [];
  const standsFor = head && !head.lateReported && (head.refusedUnsent || (unanswered(head) && head.resumeReadback !== 'included'));
  return !p.sellerSuspension && standsFor && !sendingAt(head, now) ? head.resumeSuspension : null;
}

/**
 * Reads back from the chain, without the seller, whether resume entry `entry` of purchase `row` was broadcast: `'included'` only
 * when the seller's retained CREATE its scope names authenticates at the scope's lane under the seller's claim, through the
 * read-only SR-2 adapter over `sourceCapability`, else `'unknown'`. The node returns the transaction in its own form, so the signed
 * CREATE is first rebuilt from that answer under the source's network and chain identity; only content with exactly the scope's
 * hash is checked further. One deadline bounds both reads. Never throws, writes or signs.
 */
export async function readResumeOutcome({ sourceCapability, now }, row, entry) {
  if (!sourceCapability) return 'unknown';
  const { lane, hash } = entry.explicitResumeScope, writer = row.terms.seller.claim, signal = AbortSignal.timeout(OUTCOME_READ_TIMEOUT_MS);
  try {
    const answer = await sourceCapability.readRpc('/', { method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash } }] }, { signal });
    if (answer?.result !== 200 || !isRecord(answer.response) || answer.response.hash !== hash) return 'unknown';
    const { network, chainIdentity } = sourceCapability.pins, signedProjection = rebuildDemosSignedTransaction({ hash, transaction: answer.response, network, chainIdentity });
    if (!isRecord(signedProjection?.signature)) return 'unknown';
    const reader = createDemosSr2Adapter({ rpcUrl: sourceCapability.pins.endpoint, sourceCapability, now, signal,
      journal: { ...createInMemoryDemosSr2Journal(), put: async () => { throw new Error('the resume outcome reader is read-only'); } } });
    const { status, receipt } = await reader.read(lane, { expectedWriter: writer, signedProjection });
    return status === 'present' && receipt?.transactionRef?.value === hash && receipt.writer === writer && receipt.logicalAddress === lane ? 'included' : 'unknown';
  } catch {
    return 'unknown';
  }
}
