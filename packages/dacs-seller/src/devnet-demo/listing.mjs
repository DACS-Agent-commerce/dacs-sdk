import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { isDeepStrictEqual } from 'node:util';
import { assertNewText } from '../util/combining.mjs';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, isAnchorReceipt, isListing, publishListingCore, sameCanonicalClaimIdentity, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { assertListingFitsStorage, logicalListingAddress, verifyComponent } from '../dacs/listing.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { LISTING_RESUME_ACTION } from './artifact-anchor.mjs';
import { isSellerCreatePass } from './create-pass.mjs';
import { stopRequested, stopSignal } from './stop-request.mjs';
import { signRetainedInPass } from './wallet-signature-pass.mjs';

// A local signing request needs the stored draft itself or its canonical copy.
function assertDraftText(draft, saved) {
  try { assertNewText(draft); } catch (error) {
    if (!saved || (!isDeepStrictEqual(draft, saved) && !isDeepStrictEqual(draft, JSON.parse(canonicalize(saved))))) throw error;
  }
}

const NO_FINAL_RECEIPT = 'native Listing publication has no authenticated finalized receipt';
// The operator's stop, with the kit boundary's own stop code.
const assertRunning = () => { if (stopRequested()) throw Object.assign(new Error('the operator is stopping'), { code: 'seller_stopped' }); };
// A new current-authorization check for one Listing write: true until the operator asks to stop. Passes ask it before each
// signature and transmission.
const runningAuthorization = () => () => { assertRunning(); return true; };

const unconfirmed = (detail, cause) => Object.assign(new OperationError('listing_publication_unconfirmed', `the published Listing is not confirmed: ${detail}`),
  cause === undefined ? { detail } : { detail, cause });

/**
 * True when `listing` is a Standard Listing whose seller presents as `writer` and whose component signature is `writer`'s and
 * verifies over its content hash. Pure: it reads nothing and calls no anchor, reader or wallet.
 */
export function signedListingValid(listing, writer) {
  const input = signingBytesFor(listing, 'Listing', isListing);
  if (!input.ok) return false;
  listing = input.value.record;
  return sameCanonicalClaimIdentity(listing.seller?.identity?.presentedBy, writer) && sameCanonicalClaimIdentity(listing.signature?.signer, writer)
    && verifyComponent({ signedBytes: input.value.bytes, signature: listing.signature });
}

// True when the evidence's signed transaction text parses to `signedProjection`, canonically.
function sameSignedTransaction(signedTransaction, signedProjection) {
  try { return typeof signedTransaction === 'string' && canonicalize(JSON.parse(signedTransaction)) === canonicalize(signedProjection); } catch { return false; }
}

/**
 * Reads `listing` back at `logicalAddress` through `reader` (a passive Listing reader) and accepts it only as the same signed
 * Listing in its seller's finalized, established CREATE. `expectedReference` (`{ nativeAddress, transactionRef }`) and
 * `signedProjection`, when not null, must match what the chain holds. Returns `{ reference, receipt, signedProjection }`, with
 * the signed CREATE that proved the Listing when `signedProjection` was null.
 * Throws OperationError `listing_publication_unconfirmed` with `detail` `listing-invalid`, `read-failed` (the read's error as
 * `cause`), `reference-block-unproven` (the same, when the node does not prove the signed CREATE's reference block), `absent`,
 * `not-final`, `mismatch` or `reference-differs`. It writes nothing and never runs recovery.
 */
export async function authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference, signedProjection }) {
  const writer = listing?.seller?.identity?.presentedBy;
  if (!signedListingValid(listing, writer) || logicalAddress !== logicalListingAddress(listing)) throw unconfirmed('listing-invalid');
  let answer;
  try {
    answer = await reader.readPublishedListing({ logicalAddress, writer, signedProjection: signedProjection ?? undefined, nativeAddress: expectedReference?.nativeAddress });
  } catch (cause) { throw unconfirmed(cause?.observation === 'reference-block-unproven' ? cause.observation : 'read-failed', cause); }
  const receipt = answer?.receipt;
  if (answer?.status !== 'present' || !isAnchorReceipt(receipt)) throw unconfirmed('absent');
  if (receipt.state !== 'finalized' || receipt.observationDisposition !== 'established') throw unconfirmed('not-final');
  if (receipt.logicalAddress !== logicalAddress || receipt.writer !== writer || receipt.contentHash !== contentHash(listing)
      || !signedListingValid(answer.listing, writer) || canonicalize(answer.listing) !== canonicalize(listing)) throw unconfirmed('mismatch');
  if (expectedReference !== null && (receipt.nativeAddress !== expectedReference.nativeAddress
      || canonicalize(receipt.transactionRef) !== canonicalize(expectedReference.transactionRef))) throw unconfirmed('reference-differs');
  if (signedProjection !== null && !sameSignedTransaction(answer.demosEvidence?.signedTransaction, signedProjection)) throw unconfirmed('mismatch');
  return { reference: { nativeAddress: receipt.nativeAddress, transactionRef: receipt.transactionRef }, receipt, signedProjection: signedProjection ?? answer.signedProjection };
}

/**
 * True when `result` (an anchor write's answer) carries `listing`'s authenticated receipt: finalized, established, at
 * `logicalAddress`, written by the Listing's seller with its content hash, `listing` is validly signed by that seller, and a fresh
 * `anchor.verifyReceipt` answers `valid`. Resolves false for anything else; rejects only with `verifyReceipt`'s own error.
 */
export async function authenticatedListingReceipt({anchor,logicalAddress,listing,result}) {
  const writer=listing?.seller?.identity?.presentedBy, receipt=result?.receipt;
  if(!isAnchorReceipt(receipt) || receipt.state!=='finalized' || receipt.observationDisposition!=='established' || receipt.logicalAddress!==logicalAddress ||
      receipt.writer!==writer || receipt.contentHash!==contentHash(listing) || !signedListingValid(listing,writer)) return false;
  return await anchor.verifyReceipt({logicalAddress,artifact:listing,artifactKind:'Listing',writer,receipt,signedProjection:result.signedProjection,fresh:true})==='valid';
}

/**
 * Publish a signed Listing only after its signature verifies for the seller and fresh authenticated final readback; sign receives
 * its stop signal. The signature is made in a pass of `runCreate` (the wallet-session port's `runCreate`, or another runCreate
 * createSellerCreatePass issued) and retained on its own effect-history lane, `listing-signature-<sha256 of the signed message>`:
 * publishing the same draft again, also after a restart, reuses the retained signature without calling `sign`. Before a new
 * signature the draft's text must keep the combining-mark limit, unless it is the publication's second argument, the draft the
 * caller stored for it. Looking up a retained signature for an over-limit draft runs the pass's stop checks before sizing.
 * With `reader` (a passive Listing reader) the readback goes through it against the write's reference and signed projection, and the publication
 * resolves with its `readback` (`{ reference, receipt, signedProjection }`); without it, through `anchor.read`.
 * `currentAuthorization` (optional) replaces the operator stop check before the signature and in both passes. `earlyCheck`
 * (optional) replaces it at the checks made outside a pass's synchronous tail: at the start, around the signer call and before
 * the CREATE. Throws a TypeError for a missing option or a runCreate the kit did not issue. The publication rejects
 * `listing_too_large` (assertListingFitsStorage) for a Listing too large to store once signed, before it scans the seller's
 * Listings, signs, or calls the anchor.
 */
export function createDevnetDemoListingPublisher({anchor,sign,scanOwnListings,loadRailResolution,runCreate,reader=null,currentAuthorization:running=null,earlyCheck=null}) {
  const readMethod=reader===null?typeof anchor?.read:typeof reader.readPublishedListing;
  if(typeof sign!=='function' || typeof scanOwnListings!=='function' || typeof loadRailResolution!=='function' || readMethod!=='function' ||
      !['publish','verifyReceipt'].every(method=>typeof anchor?.[method]==='function')) throw new TypeError('listing publication requires signer, history, rail authority, a Listing reader and authenticated native anchor operations');
  if(running!==null && typeof running!=='function') throw new TypeError('currentAuthorization must be a function');
  if(earlyCheck!==null && typeof earlyCheck!=='function') throw new TypeError('earlyCheck must be a function');
  if(!isSellerCreatePass(runCreate)) throw new TypeError('runCreate must be a pass that createSellerCreatePass or the wallet-session port issued');
  return async(callerDraft,savedDraft=null)=>{
    assertKitOperationAdmitted('createDevnetDemoListingPublisher');
    // This one publication's check: the signature's pass and the CREATE's pass ask it last before the signature and each
    // transmission, so a stop requested meanwhile signs and sends nothing more. A Listing has no job; its pass class is job-create.
    const currentAuthorization=running ?? runningAuthorization();
    const checkRunning=earlyCheck ?? running ?? assertRunning;
    checkRunning();
    // The size check awaits, so it and the publication work on one copy that the caller cannot change meanwhile.
    const draft=structuredClone(callerDraft), saved=structuredClone(savedDraft);
    const seller=draft.seller.identity.presentedBy;
    // Only the retained bytes of this exact signing operation can finish a
    // publication without a matching stored draft. The fallback never signs.
    let retained=null;
    try { assertDraftText(draft,saved); } catch (limit) {
      if(limit.code!=='canonical.combining_mark_limit') throw limit;
      const bytes=signedBytes(ARTIFACT_SEPARATORS.Listing,contentHash(draft));
      const operationId=`listing-signature-${sha256Hex(bytes)}`;
      const signature=await signRetainedInPass({runCreate,operationId,lane:operationId,operationClass:'job-create',currentAuthorization},async()=>{throw limit;});
      retained={bytes,signature};
    }
    await assertListingFitsStorage(draft);
    let signedListing=null, readback=null;
    const publication=await publishListingCore(draft,{
      sign:async(bytes)=>{
        if(retained){
          checkRunning();
          if(!Buffer.from(bytes).equals(retained.bytes)) throw new Error('the stored signature names a different Listing');
          return retained.signature;
        }
        // The stop checks and the verification run before the signature is retained.
        const signValue=async()=>{
          checkRunning();
          const signature=await sign(bytes,{signal:stopSignal});
          checkRunning();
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
        checkRunning();
        signedListing=structuredClone(value);
        const input={logicalAddress,artifact:value,artifactKind:'Listing',writer:value.seller.identity.presentedBy};
        // authorize runs before the intent is stored; authorizeSigning runs in the wallet as its approval answer returns.
        const authorize=()=>stopRequested()?'the operator is stopping':true;
        const written=await anchor.publish({...input,authorize,authorizeSigning:authorize,reaskDenied:true,operationClass:'job-create',currentAuthorization});
        if(reader===null) return confirmListingWrite({anchor,input,written});
        readback=await readBackListingWrite({anchor,reader,input,written});
        return {address:readback.reference.nativeAddress,txRef:readback.reference.transactionRef.value};
      },
    });
    return {...publication,listing:signedListing,...(readback===null?{}:{readback})};
  };
}

// The publisher's write check with a passive reader: the answer must be present before `input` is read and carry the Listing's
// authenticated receipt, then the reader must read back the same signed Listing at the write's native address and transaction,
// in the write's signed projection. Resolves the readback; throws the answer's reason or the readback's refusal.
async function readBackListingWrite({anchor,reader,input,written}) {
  if(written?.status!=='present') throw new Error(written?.reason ?? NO_FINAL_RECEIPT);
  if(!await authenticatedListingReceipt({anchor,logicalAddress:input.logicalAddress,listing:input.artifact,result:written})) throw new Error(written.reason ?? NO_FINAL_RECEIPT);
  const {nativeAddress,transactionRef}=written.receipt;
  return authenticatedListingReadback({reader,logicalAddress:input.logicalAddress,listing:input.artifact,expectedReference:{nativeAddress,transactionRef},
    signedProjection:written.signedProjection});
}

// The Listing write's result check, without a passive reader and on the resume: the answer must be present before `input` is
// read, carry an authenticated finalized receipt, and a fresh independent readback must be present, final and the same Listing
// at the same native address and transaction. Resolves `{ address, txRef }`; throws the answer's reason or the plain error of
// the check that failed.
async function confirmListingWrite({anchor,input,written}) {
  if(written?.status!=='present') throw new Error(written?.reason ?? NO_FINAL_RECEIPT);
  const authenticatedFinalReceipt=(result)=>authenticatedListingReceipt({anchor,logicalAddress:input.logicalAddress,listing:input.artifact,result});
  if(!await authenticatedFinalReceipt(written)) throw new Error(written.reason ?? NO_FINAL_RECEIPT);
  const resolved=await anchor.read({...input,fresh:true});
  if(resolved?.status!=='present' || !await authenticatedFinalReceipt(resolved) || canonicalize(resolved.artifact)!==canonicalize(input.artifact) ||
      resolved.receipt.nativeAddress!==written.receipt.nativeAddress || canonicalize(resolved.receipt.transactionRef)!==canonicalize(written.receipt.transactionRef)) throw new Error(resolved?.reason ?? 'native Listing independent readback differs');
  return {address:resolved.receipt.nativeAddress,txRef:resolved.receipt.transactionRef.value};
}

/**
 * Resumes the seller's own Listing publication at `logicalAddress` whose signed CREATE was withheld before its broadcast could
 * reach the node: the composed anchor's `resumeRetained` sends the identical retained transaction once, with no new signature, after a
 * new approval of those exact bytes (refused `approval_required` without one), and then the publisher's own receipt and fresh readback checks apply. Resolves the publisher's `{ address, txRef }`.
 * Rejects with the resume's refusal unchanged (its `code`, `eligibility` and `cause` kept), `seller_stopped` once the operator
 * asked to stop, kit_operation_guard_off, or the publisher's own error; a TypeError for an anchor without `resumeRetained`,
 * `read` and `verifyReceipt`.
 */
export async function resumeDevnetDemoListingPublication({anchor,logicalAddress}) {
  assertKitOperationAdmitted('resumeDevnetDemoListingPublication');
  if(!['resumeRetained','read','verifyReceipt'].every(method=>typeof anchor?.[method]==='function')) throw new TypeError('the Listing resume requires the composed anchor\'s resumeRetained, read and verifyReceipt');
  assertRunning();
  const written=await anchor.resumeRetained({logicalAddress,artifactKind:'Listing',explicit:LISTING_RESUME_ACTION,currentAuthorization:runningAuthorization()});
  // Only a present answer carries the artifact observe bound to the retained input; any other answer's reason is thrown first.
  const input=written?.status==='present'?{logicalAddress,artifact:written.artifact,artifactKind:'Listing',writer:anchor.writer}:null;
  return confirmListingWrite({anchor,input,written});
}
