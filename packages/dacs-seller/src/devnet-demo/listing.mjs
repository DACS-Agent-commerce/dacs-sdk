import { ARTIFACT_SEPARATORS, canonicalize, contentHash, isAnchorReceipt, isListing, publishListingCore, sameCanonicalClaimIdentity, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { logicalListingAddress, verifyComponent } from '../dacs/listing.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { isSellerCreatePass } from './create-pass.mjs';
import { stopRequested, stopSignal } from './stop-request.mjs';
import { signRetainedInPass } from './wallet-signature-pass.mjs';

const unconfirmed = (detail, cause) => Object.assign(new OperationError('listing_publication_unconfirmed', `the published Listing is not confirmed: ${detail}`),
  cause === undefined ? { detail } : { detail, cause });

/**
 * True when `listing` is a Standard Listing whose seller presents as `writer` and whose component signature is `writer`'s and
 * verifies over its content hash. Pure: it reads nothing and calls no anchor, reader or wallet.
 */
export function signedListingValid(listing, writer) {
  return isListing(listing) && sameCanonicalClaimIdentity(listing.seller?.identity?.presentedBy, writer) && sameCanonicalClaimIdentity(listing.signature?.signer, writer)
    && verifyComponent({ signedBytes: signedBytes(ARTIFACT_SEPARATORS.Listing, contentHash(listing)), signature: listing.signature });
}

// True when the evidence's signed transaction text parses to `signedProjection`, canonically.
function sameSignedTransaction(signedTransaction, signedProjection) {
  try { return typeof signedTransaction === 'string' && canonicalize(JSON.parse(signedTransaction)) === canonicalize(signedProjection); } catch { return false; }
}

/**
 * Reads `listing` back at `logicalAddress` through `reader` (a passive Listing reader) and accepts it only as the same signed
 * Listing in its seller's finalized, established CREATE. `expectedReference` (`{ nativeAddress, transactionRef }`) and
 * `signedProjection`, when not null, must match what the chain holds. Returns `{ reference, receipt, signedProjection }`.
 * Throws OperationError `listing_publication_unconfirmed` with `detail` `listing-invalid`, `read-failed` (the read's error as
 * `cause`), `absent`, `not-final`, `mismatch` or `reference-differs`. It writes nothing and never runs recovery.
 */
export async function authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference, signedProjection }) {
  const writer = listing?.seller?.identity?.presentedBy;
  if (!signedListingValid(listing, writer) || logicalAddress !== logicalListingAddress(listing)) throw unconfirmed('listing-invalid');
  let answer;
  try {
    answer = await reader.readPublishedListing({ logicalAddress, writer, signedProjection: signedProjection ?? undefined, nativeAddress: expectedReference?.nativeAddress });
  } catch (cause) { throw unconfirmed('read-failed', cause); }
  const receipt = answer?.receipt;
  if (answer?.status !== 'present' || !isAnchorReceipt(receipt)) throw unconfirmed('absent');
  if (receipt.state !== 'finalized' || receipt.observationDisposition !== 'established') throw unconfirmed('not-final');
  if (receipt.logicalAddress !== logicalAddress || receipt.writer !== writer || receipt.contentHash !== contentHash(listing)
      || !signedListingValid(answer.listing, writer) || canonicalize(answer.listing) !== canonicalize(listing)) throw unconfirmed('mismatch');
  if (expectedReference !== null && (receipt.nativeAddress !== expectedReference.nativeAddress
      || canonicalize(receipt.transactionRef) !== canonicalize(expectedReference.transactionRef))) throw unconfirmed('reference-differs');
  if (signedProjection !== null && !sameSignedTransaction(answer.demosEvidence?.signedTransaction, signedProjection)) throw unconfirmed('mismatch');
  return { reference: { nativeAddress: receipt.nativeAddress, transactionRef: receipt.transactionRef }, receipt, signedProjection };
}

/**
 * Publish a signed Listing only after its signature verifies for the seller and fresh authenticated final readback; sign receives
 * its stop signal. The signature is made in a pass of `runCreate` (the wallet-session port's `runCreate`, or another runCreate
 * createSellerCreatePass issued) and retained on its own effect-history lane, `listing-signature-<sha256 of the signed message>`:
 * publishing the same draft again, also after a restart, reuses the retained signature without calling `sign`. Throws a
 * TypeError for a missing option or a runCreate the kit did not issue.
 */
export function createDevnetDemoListingPublisher({anchor,sign,scanOwnListings,loadRailResolution,runCreate}) {
  if(typeof sign!=='function' || typeof scanOwnListings!=='function' || typeof loadRailResolution!=='function' ||
      !['publish','read','verifyReceipt'].every(method=>typeof anchor?.[method]==='function')) throw new TypeError('listing publication requires signer, history, rail authority and authenticated native anchor operations');
  if(!isSellerCreatePass(runCreate)) throw new TypeError('runCreate must be a pass that createSellerCreatePass or the wallet-session port issued');
  const assertRunning=()=>{if(stopRequested()) throw new Error('the operator is stopping');};
  return async(draft)=>{
    assertKitOperationAdmitted('createDevnetDemoListingPublisher');
    assertRunning();
    const seller=draft.seller.identity.presentedBy;
    // This one publication's check: the signature's pass and the CREATE's pass ask it last before the signature and each
    // transmission, so a stop requested meanwhile signs and sends nothing more. A Listing has no job; its pass class is job-create.
    const currentAuthorization=()=>{assertRunning();return true;};
    let signedListing=null;
    const publication=await publishListingCore(draft,{
      sign:async(bytes)=>{
        // The stop checks and the verification run before the signature is retained.
        const signValue=async()=>{
          assertRunning();
          const signature=await sign(bytes,{signal:stopSignal});
          assertRunning();
          const value=typeof signature==='string'?signature:Buffer.from(signature).toString('base64url');
          if(!verifyComponent({signedBytes:bytes,signature:{algorithm:'ed25519',signer:seller,value}})) throw new Error('the wallet signature does not verify for the Listing seller');
          return value;
        };
        const operationId=`listing-signature-${sha256Hex(bytes)}`;
        return signRetainedInPass({runCreate,operationId,lane:operationId,operationClass:'job-create',currentAuthorization},signValue);
      },
      scanOwnAnchorsByNamePrefix:scanOwnListings,
      loadRailResolution,
      resolvePayloadVerificationCapability:async()=>({disposition:'not-applicable',reason:'storage-program delivery has no attested-payload method'}),
      writeArtifact:async(logicalAddress,value)=>{
        assertRunning();
        signedListing=structuredClone(value);
        const input={logicalAddress,artifact:value,artifactKind:'Listing',writer:value.seller.identity.presentedBy};
        const hash=contentHash(value);
        const authenticatedFinalReceipt=async(result)=>isAnchorReceipt(result?.receipt) && result.receipt.state==='finalized' &&
          result.receipt.observationDisposition==='established' && result.receipt.logicalAddress===logicalAddress &&
          result.receipt.writer===input.writer && result.receipt.contentHash===hash &&
          await anchor.verifyReceipt({...input,receipt:result.receipt,signedProjection:result.signedProjection,fresh:true})==='valid';
        // authorize runs before the intent is stored; authorizeSigning runs in the wallet as its approval answer returns.
        const running=()=>stopRequested()?'the operator is stopping':true;
        const written=await anchor.publish({...input,authorize:running,authorizeSigning:running,reaskDenied:true,operationClass:'job-create',currentAuthorization});
        if(written?.status!=='present' || !await authenticatedFinalReceipt(written)) throw new Error(written?.reason ?? 'native Listing publication has no authenticated finalized receipt');
        const resolved=await anchor.read({...input,fresh:true});
        if(resolved?.status!=='present' || !await authenticatedFinalReceipt(resolved) || canonicalize(resolved.artifact)!==canonicalize(value) ||
            resolved.receipt.nativeAddress!==written.receipt.nativeAddress || canonicalize(resolved.receipt.transactionRef)!==canonicalize(written.receipt.transactionRef)) throw new Error(resolved?.reason ?? 'native Listing independent readback differs');
        return {address:resolved.receipt.nativeAddress,txRef:resolved.receipt.transactionRef.value};
      },
    });
    return {...publication,listing:signedListing};
  };
}
