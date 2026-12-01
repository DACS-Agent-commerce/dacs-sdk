// The explicit resume of a seller CREATE whose first broadcast was withheld at its last check, before it could reach the node.
// It is the one path from the artifact anchor to the wallet's withheld-broadcast reopen, and it sends only the retained bytes.
import { canonicalize } from '@kynesyslabs/dacs';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

/**
 * The value only the Listing publication resume passes as `explicit` to the anchor's `resumeRetained`. It grants nothing
 * without the composed anchor, whose resume still checks the retained row, its history and the caller's authorization.
 */
export const LISTING_RESUME_ACTION = Object.freeze({});

const refuse = (code, message, fields = {}, cause = undefined) => { throw Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, ...fields }); };

/**
 * The anchor's `resumeRetained({ logicalAddress, artifactKind, explicit, currentAuthorization })`, over `anchor`, the artifact
 * anchor's own parts: `journal`, `keyFor`, `claim`, `owner`, `pins`, `kinds`, `signRpc`, `underPublicationLocks`,
 * `authorizeRetained`, `signedNothing`, `retainedHash`, `publicProjection`, `projectionAuthentic`, `createBinding`, `qualify`,
 * `withheldReopen`, `runCreate` and `observe`.
 * Only `explicit === LISTING_RESUME_ACTION` with a Listing is accepted. Under the publication locks it requires the retained row
 * (in scope, signed, not denied, closing or verified), its unique authenticated projection bound to the row's input, a
 * qualified node, a history the client classifies 'never-transmitted' and `currentAuthorization()` answering true. Then, in one
 * runCreate pass ('job-resume', no approval), the wallet's reopen sends the identical retained transaction once.
 * Resolves what the passive readback (`observe`) resolves. Every refusal before the pass is thrown with its `code`
 * (kit_operation_guard_off, invalid, not-authorized, not_resumable, rejected, indeterminate, deployment_unqualified,
 * resume_not_eligible with `eligibility`) and writes nothing; the eligibility read's own rejection, the lock's, the pass's and
 * the reopen's errors pass through unchanged.
 */
export async function resumeRetainedCreate(anchor, { logicalAddress, artifactKind, explicit, currentAuthorization } = {}) {
  assertKitOperationAdmitted('resumeRetained');
  if (!anchor.kinds.has(artifactKind) || typeof currentAuthorization !== 'function' || !anchor.signRpc) refuse('invalid', 'a resume needs a published kind, the caller\'s current-authorization check and an RPC signer; nothing was read or sent');
  if (explicit !== LISTING_RESUME_ACTION || artifactKind !== 'Listing') refuse('not-authorized', 'only the explicit Listing resume may send a retained CREATE again; nothing was read or sent');
  return anchor.underPublicationLocks(logicalAddress, async () => {
    const retained = await resumableRow(anchor, logicalAddress, artifactKind);
    const hash = await anchor.retainedHash(retained.input, retained), projection = hash ? await anchor.publicProjection(hash) : null;
    if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })) refuse('indeterminate', 'the retained CREATE has no unique authenticated signed projection; nothing was sent');
    if (projection.content.from !== anchor.owner || canonicalize(anchor.createBinding(projection)) !== canonicalize(anchor.createBinding(retained.transaction))
      || canonicalize(projection.content.data?.[1]?.data) !== canonicalize(retained.input.artifact)) refuse('invalid', 'the retained signed CREATE differs from its intent; nothing was sent');
    try { await anchor.qualify({ phase: 'recovery' }); } catch (cause) { refuse('deployment_unqualified', 'the node is not qualified for this resume; nothing was sent', {}, cause); }
    const scope = { operationId: anchor.keyFor(logicalAddress), lane: nativeWalletLaneKey(anchor.pins, anchor.owner), hash };
    const { status, cause } = await anchor.withheldReopen.eligibility(scope);
    if (status !== 'never-transmitted') refuse('resume_not_eligible', `the retained CREATE is not proven withheld (${status}); nothing was sent`, { eligibility: status }, cause);
    if (currentAuthorization() !== true) refuse('not-authorized', 'the caller withdrew this resume; nothing was sent', { reason: 'authorization-withdrawn' });
    const reopened = await anchor.runCreate({ operationId: scope.operationId, lane: anchor.lane, operationClass: 'job-resume', currentAuthorization }, ({ guardedSigner }) => {
      const capability = anchor.withheldReopen.register({ ...scope, operationClass: 'job-resume', currentAuthorization });
      return anchor.withheldReopen.reopen({ capability, signRpc: guardedSigner(anchor.signRpc) });
    });
    return anchor.observe(structuredClone(retained.input), { ...retained, hash }, reopened?.writeProof, { fresh: true });
  });
}

// The retained row a resume may send, read as the anchor's retained read reads it; a row that is absent, out of scope, proven
// unsigned, denied, closing or already verified is refused, and nothing is written.
async function resumableRow(anchor, logicalAddress, artifactKind) {
  const retained = await anchor.journal.get(anchor.keyFor(logicalAddress));
  if (!retained) refuse('not_resumable', 'no seller-owned demo CREATE intent');
  if (retained.input?.artifactKind !== artifactKind || retained.input?.writer !== anchor.claim || retained.input?.logicalAddress !== logicalAddress) refuse('rejected', 'retained demo CREATE scope differs');
  anchor.authorizeRetained(retained);
  if (await anchor.signedNothing(logicalAddress, retained) || ['closing', 'denied', 'unsigned'].includes(retained.stage)) refuse('not_resumable', 'the retained CREATE signed nothing or was refused before signing');
  if (retained.stage === 'verified') refuse('not_resumable', 'the retained CREATE is already verified; nothing was sent', { reason: 'already-verified' });
  return retained;
}
