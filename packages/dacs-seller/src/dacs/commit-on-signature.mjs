import { canonicalize, contentHash, finalizeFixedPriceAgreementContributions, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { capture } from '@kynesyslabs/dacs/ingress/v1';
import { addressForClaim } from './demos-claims.mjs';
import { assertNoCallerSignatureDomain } from './signature-domain.mjs';
import { verifyTransactionSignature } from './transaction-signature.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { deriveStorageAddress } from './wallet-transactions.mjs';
import { sameSharedTuple } from './sr2-live-identity.mjs';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
const plainJson = value => JSON.parse(canonicalize(value));

/**
 * The buyer's signed CREATE a signature commitment carries as `signedProjectionText`, the JSON text of the CREATE as the wallet
 * built it. It is parsed with its key order kept, because the CREATE's hash covers that order. For a two-sided order (`twoSided`)
 * the exact bytes are admitted first, so a repeated member name or an inexact number is refused. Returns the plain object, or
 * undefined when `text` is not a string, is refused or holds anything else.
 */
export function signedProjectionOfText(text, twoSided = false) {
  if (typeof text !== 'string') return undefined;
  let value;
  if (twoSided) {
    const taken = capture(Buffer.from(text, 'utf8'));
    if (taken.ok) value = taken.value.value;
  } else try { value = JSON.parse(text); } catch { return undefined; }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

/**
 * A commitment route's body as the agent takes it. A body with `signedProjectionText` (the buyer's signed CREATE as the JSON text
 * its wallet built, as a delegated command carries it) has the text parsed into `signedProjection` with its key order kept; any
 * other body is returned unchanged. `twoSided` is the kind of the order. Refuses bad_request (400) for a body with both members or a
 * text that is not a plain object's.
 */
export function commitmentBody(body, twoSided = false) {
  if (body === null || typeof body !== 'object' || !Object.hasOwn(body, 'signedProjectionText')) return body;
  const { signedProjectionText, ...rest } = body, signedProjection = signedProjectionOfText(signedProjectionText, twoSided);
  if (Object.hasOwn(rest, 'signedProjection') || signedProjection === undefined) throw new SellerTransportError('bad_request', 400);
  return { ...rest, signedProjection };
}

/** Validates the commitOnSignature switch; returns it unchanged. */
export function commitOnSignatureConfig(value = false) {
  if (typeof value !== 'boolean') throw new TypeError('commitOnSignature must be boolean');
  return value;
}

// Rebuilds the Agreement from the retained plan contributions and returns its
// plain JSON; throws when the signed bytes differ from the retained parties,
// terms, job or Listing.
export async function verifySignatureAgreement(agreement, session, verify) {
  if (!session.proposal || !session.sellerContribution) throw new Error('no retained Agreement proposal');
  const expected = await finalizeFixedPriceAgreementContributions(session.proposal.plan,
    [session.proposal.buyerContribution, session.sellerContribution], verify);
  if (contentHash(agreement) !== session.agreementHash || canonicalize(agreement) !== canonicalize(expected)) throw new Error('signed Agreement differs from the retained parties, terms, job or Listing');
  return plainJson(expected);
}

// Public signed CREATE evidence authorizes exact bytes, not broadcast or inclusion.
// Returns undefined on success and throws unless the buyer's signature covers
// the exact canonical Agreement CREATE at the logical address. A network or chain the CREATE names must be the
// approved one too, unless the saved order is known to be ordinary (`options.ordinary`): it may name its own session's, as in Phase 0.
export function verifyAgreementCreateAuthorization(signed, agreement, logicalAddress, writer, options = {}) {
  assertNoCallerSignatureDomain(options);
  const domain = Object.hasOwn(options, 'domain') ? options.domain : undefined;
  const c = signed?.content, op = c?.data?.[1], owner = addressForClaim(writer);
  const programName = logicalToStorageProgramName(logicalAddress), ordinary = options.ordinary === true;
  if (!c || !/^[0-9a-f]{64}$/.test(signed.hash) || sha256Hex(JSON.stringify(c)) !== signed.hash
    || signed.signature?.type !== 'ed25519' || !verifyTransactionSignature({ address: owner, hash: signed.hash, signature: signed.signature.data, domain })
    || (activeRig() && !sameSharedTuple(op?.metadata?.networkBinding, networkIdentityRecord()))
    || ((activeRig() || (!ordinary && Object.hasOwn(c, 'network'))) && c.network !== networkIdentityRecord().network)
    || ((activeRig() || (!ordinary && Object.hasOwn(c, 'chainIdentity'))) && c.chainIdentity !== networkIdentityRecord().chainIdentity)
    || c.from !== owner || c.from_ed25519_address !== owner || c.type !== 'storageProgram'
    || !Number.isSafeInteger(c.nonce) || c.nonce < 1 || ![0, '0'].includes(c.amount)
    || c.data.length !== 2 || c.data[0] !== 'storageProgram' || op?.operation !== 'CREATE_STORAGE_PROGRAM'
    || op.programName !== programName || op.salt !== '' || op.encoding !== 'json' || op.storageLocation !== 'onchain'
    || op.acl?.mode !== 'public' || op.storageAddress !== deriveStorageAddress(owner, programName, c.nonce, '') || c.to !== op.storageAddress
    || canonicalize(op.data) !== canonicalize(agreement) || op.metadata?.logicalAddress !== logicalAddress
    || op.metadata?.artifactKind !== 'Agreement' || op.metadata?.contentHash !== contentHash(agreement)
    || op.metadata?.envelopeHash !== sha256Hex(canonicalize(agreement))) throw new Error('buyer has not authorized the exact Agreement CREATE');
}

// Returns the anchor unchanged unless enabled with an onCreateAuthorized hook;
// otherwise wraps anchorAgreement so the retained signed CREATE triggers the
// seller commitment asynchronously without delaying or failing the anchor call.
export function signatureCommitmentAnchor(anchor, seller, enabled) {
  if (!enabled || typeof anchor.onCreateAuthorized !== 'function') return anchor;
  const { onCreateAuthorized, ...sdkAnchor } = anchor;
  return { ...sdkAnchor, async anchorAgreement(input) {
    assertKitOperationAdmitted('signatureCommitmentAnchor');
    // The broker invokes this only after retaining the approved signed CREATE.
    // It returns immediately so the buyer remains the sole broadcaster.
    onCreateAuthorized(input, signedProjection => {
      void Promise.resolve().then(() => seller.commitOnSignature(input.artifact.jobId, plainJson(input.artifact), structuredClone(signedProjection))).catch(() => null);
    });
    return anchor.anchorAgreement(input);
  } };
}
