// The explicit resume of a seller CREATE whose first broadcast was withheld at its last check, before it could reach the node.
// It is the one path from the artifact anchor to the wallet's withheld-broadcast reopen, and it sends only the retained bytes.
import { canonicalize } from '@kynesyslabs/dacs';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

/**
 * The value only the Listing publication resume passes as `explicit` to the anchor's `resumeRetained`. It grants nothing
 * without the composed anchor, whose resume still checks the retained row, its history and the caller's authorization.
 */
export const LISTING_RESUME_ACTION = Object.freeze({});

const refuse = (code, message, fields = {}, cause = undefined) => { throw Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, ...fields }); };

/**
 * The anchor's `resumeRetained({ logicalAddress, artifactKind, explicit, currentAuthorization })`, over `anchor`, the artifact
 * anchor's own parts: `journal`, `sourceJournal`, `keyFor`, `claim`, `owner`, `pins`, `kinds`, `signRpc`, `underPublicationLocks`,
 * `authorizeRetained`, `retainedValidInVetMode`, `signedNothing`, `retainedHash`, `publicProjection`, `projectionAuthentic`,
 * `createBinding`, `qualify`, `withheldReopen`, `runCreate` and `observe`.
 * Only `explicit === LISTING_RESUME_ACTION` with a Listing is accepted. Under the publication locks it requires the retained row
 * (in scope, signed, not denied, closing or verified), its unique authenticated signed CREATE bound to the row's input, a
 * qualified node, a history the client classifies 'never-transmitted' and `currentAuthorization()` answering true. The signed
 * CREATE is the anchor's own retained one; for a row that kept no signed bytes (a process killed while the node held the first
 * confirmation request) it is the one signed record the client's dispatch history holds for the operation. Then, in one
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
    const scope = { operationId: anchor.keyFor(logicalAddress), lane: nativeWalletLaneKey(anchor.pins, anchor.owner) };
    const { hash, projection } = await signedCreateOf(anchor, retained, scope);
    if (!projection || !anchor.projectionAuthentic(projection, { transactionRef: { value: hash } })) refuse('indeterminate', 'the retained CREATE has no unique authenticated signed projection; nothing was sent');
    if (projection.content.from !== anchor.owner || canonicalize(anchor.createBinding(projection)) !== canonicalize(anchor.createBinding(retained.transaction))
      || canonicalize(projection.content.data?.[1]?.data) !== canonicalize(retained.input.artifact)) refuse('invalid', 'the retained signed CREATE differs from its intent; nothing was sent');
    try { await anchor.qualify({ phase: 'recovery' }); } catch (cause) { refuse('deployment_unqualified', 'the node is not qualified for this resume; nothing was sent', {}, cause); }
    const { status, cause } = await anchor.withheldReopen.eligibility({ ...scope, hash });
    if (status !== 'never-transmitted') refuse('resume_not_eligible', `the retained CREATE is not proven withheld (${status}); nothing was sent`, { eligibility: status }, cause);
    if (currentAuthorization() !== true) refuse('not-authorized', 'the caller withdrew this resume; nothing was sent', { reason: 'authorization-withdrawn' });
    const reopened = await anchor.runCreate({ operationId: scope.operationId, lane: anchor.lane, operationClass: 'job-resume', currentAuthorization }, ({ guardedSigner }) => {
      const capability = anchor.withheldReopen.register({ ...scope, hash, operationClass: 'job-resume', currentAuthorization });
      return anchor.withheldReopen.reopen({ capability, signRpc: guardedSigner(anchor.signRpc) });
    });
    return anchor.observe(structuredClone(retained.input), { ...retained, hash }, reopened?.writeProof, { fresh: true });
  });
}

// The retained row a resume may send, read as the anchor's retained read reads it; a row that is absent, out of scope, kept
// under the other Vet mode, proven unsigned, denied, closing or already verified is refused, and nothing is written. A row
// with an intent only is kept: whether the wallet signed it is read from the client's history by signedCreateOf.
async function resumableRow(anchor, logicalAddress, artifactKind) {
  const retained = await anchor.journal.get(anchor.keyFor(logicalAddress));
  if (!retained) refuse('not_resumable', 'no seller-owned demo CREATE intent');
  if (retained.input?.artifactKind !== artifactKind || retained.input?.writer !== anchor.claim || retained.input?.logicalAddress !== logicalAddress) refuse('rejected', 'retained demo CREATE scope differs');
  anchor.authorizeRetained(retained);
  if (!anchor.retainedValidInVetMode(retained)) refuse('rejected', 'retained demo CREATE is not valid in this anchor\'s Vet mode');
  if (['closing', 'denied', 'unsigned'].includes(retained.stage)) refuse('not_resumable', 'the retained CREATE signed nothing or was refused before signing');
  if (retained.stage === 'verified') refuse('not_resumable', 'the retained CREATE is already verified; nothing was sent', { reason: 'already-verified' });
  return retained;
}

// The signed CREATE `retained` stands for, as `{ hash, projection }`. The anchor's own retained bytes when it holds them. A row
// that kept none was cut between the wallet's signature and its first confirmation: the signature is then only in the client's
// dispatch history of the operation, whose one signed record names the CREATE (a history with none, or with more than one, signed
// nothing resumable). The caller still binds the bytes to the retained intent, and the client's own eligibility read and reopen
// take them from the same record.
async function signedCreateOf(anchor, retained, scope) {
  if (!await anchor.signedNothing(retained.input.logicalAddress, retained)) {
    const hash = await anchor.retainedHash(retained.input, retained);
    return { hash, projection: hash ? await anchor.publicProjection(hash) : null };
  }
  let records;
  try { records = await createEffectHistoryReader(anchor.sourceJournal).readOperation(scope); } catch (cause) { refuse('resume_not_eligible', 'the dispatch history cannot be read; nothing was sent', { eligibility: 'unavailable' }, cause); }
  const signed = records.filter((record) => record.state === 'signed');
  if (signed.length === 0) refuse('not_resumable', 'the retained CREATE signed nothing or was refused before signing');
  if (new Set(signed.map((record) => record.bytes)).size !== 1) refuse('indeterminate', 'the history holds more than one signed CREATE for this operation; nothing was sent');
  let projection;
  try { projection = JSON.parse(Buffer.from(signed[0].bytes, 'base64').toString('utf8')); } catch (cause) { refuse('indeterminate', 'the history\'s signed record is not a transaction; nothing was sent', {}, cause); }
  return { hash: projection?.hash, projection };
}
