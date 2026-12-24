import { verifyComponent } from '../dacs/listing.mjs';
import { isDevnetPurchasedReport } from './deliverable.mjs';
import { signedListingValid } from './listing.mjs';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { createImmutableReadbacks } from '../util/immutable-readbacks.mjs';
import { reportNativeRefusal } from '../dacs/native-observation-evidence.mjs';
import { lateWriteWatchOpen, watchLateWrite } from './late-write-watch.mjs';
import { createWriteExclusionRule } from './write-exclusion.mjs';
// Application-owned native publication for the real demo composition. Every
// CREATE is produced by the packaged seller wallet and then accepted only
// after an independent source read, original signed projection, and SDK
// portable receipt verification. A retained intent never reissues a wallet
// request, except one that provably signed nothing (a shutdown ended its
// approval: stage 'closing'; the wallet answered without signing: 'unsigned';
// the process died while the wallet was asked: 'intent'), and only while no
// signed CREATE for its address is retained by the source or the seller's
// wallet; an accepted, absent operator CREATE may resend its original bytes,
// but only when the caller asks for it and its own authorization check, asked
// again right before the send, says yes. Reads never resend by default.
// So may a node-refused one while its nonce is free; once the account nonce has
// passed it and a complete readback finds it absent, publish replaces it once
// (the new intent's `supersedes`) and asks the wallet for one new signature. Such
// a read answers `rejected`, marked dead (deadRefusedCreate), so a caller with the
// authority to write publishes it again; if its bytes were sent again first, the
// absence must also be complete through the nonce snapshot's block height.
import { isNativeDeliveryEvidence } from '../dacs/delivery-evidence.mjs';
import { deadRefusedCreate, provenUnsignedAbsence } from '../dacs/native-dem-delivery-consumer.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteRpcSigner } from './storage-write-recovery.mjs';
import { operatorBuyerAccessConfig } from './buyer-access.mjs';
import { OPERATOR_CLOSING } from './operator-approval.mjs';
import { runAheadOperation } from './create-operation.mjs';
import {
  ARTIFACT_SEPARATORS, FINALITY_COMMITMENT_SEPARATOR, signedBytes, canonicalize, sameCanonicalClaimIdentity,
  contentHash,
  isCompositeVerificationRecord,
  isFinalityCommitmentRecord,
  isCanonicalJobId,
  logicalToStorageProgramName,
  sha256Hex,
  sellerFulfilmentVetModeOf,
  SELLER_FULFILMENT_VET_MODES,
} from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2TxRef } from '../dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress, MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { addressForClaim, verifyDemosSignature } from '../dacs/demos-claims.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { retainedApprovalIncluded, resumeRetainedCreate, withheldCreatesOf } from './retained-resume.mjs';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { selectedTransactionMessage } from '../dacs/signature-domain.mjs';
import { resumeRouteKinds } from '../dacs/explicit-resume.mjs';
export { LISTING_RESUME_ACTION, refusedBeforeRegister } from './retained-resume.mjs';
import { UNSENT_RECOVERY_STAGE, createRetainedCreateRecovery, recoveryKeyOf } from './retained-create-recovery.mjs';
import {
  DEVNET_AGREEMENT_PROFILE,
  DEVNET_DEMO_ARTIFACT_KIND,
  DEVNET_DEMO_ARTIFACT_POLICY,
  DEVNET_DEMO_ARTIFACT_TYPES,
  isDevnetDemoTransport,
} from '../dacs/devnet-source.mjs';

const clone=(v)=>JSON.parse(canonicalize(v));
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const exactHash=(v)=>sha256Hex(canonicalize(v));
// A retained intent names one publication target. A retry that provably signed
// nothing may re-stamp the artifact's provisional time, but the address, kind,
// writer, verifier and delivery binding stay immutable.
const publicationScope=(input)=>canonicalize({logicalAddress:input?.logicalAddress??null,artifactKind:input?.artifactKind??null,writer:input?.writer??null,verifier:input?.verifier??null,deliveryBinding:input?.deliveryBinding??null});
// The fields the seller stamps again on each attempt, with the signature over them. Only these may differ when a dead
// refused CREATE is replaced; every other artifact field, and every other kind, must match the refused intent exactly.
const RESTAMPED_FIELDS=Object.freeze({FinalityCommitmentRecord:Object.freeze(['createdAt','signature'])});
const restampedOnly=(retainedInput,input)=>{
  const fields=RESTAMPED_FIELDS[input?.artifactKind];
  if(!fields || retainedInput?.artifactKind!==input.artifactKind) return false;
  const stable=(value)=>{const kept={...value,artifact:{...value.artifact}};delete kept.receiptContentHash;for(const field of fields)delete kept.artifact[field];return canonicalize(kept);};
  return stable(retainedInput)===stable(input);
};
// The durable wallet outcome is independent of readback stage. Older readers
// could promote a rejected row to 'issued' while keeping this error marker.
const broadcastRejected=(row)=>row?.error==='broadcast_rejected';
const HASH=/^[0-9a-f]{64}$/;
// A retained intent that provably signed nothing (see signedNothing) reads as
// a proven absence, so callers publish it again, which asks the wallet again;
// a 'closing' row with a signed CREATE reads as plain absence.
const NO_INTENT_ABSENT='no seller-owned demo CREATE intent';
const UNSIGNED_ABSENT='the wallet never signed this CREATE (no signed transaction is retained for it); publishing it asks again';
const CLOSING_ABSENT='a shutdown ended this CREATE\'s approval before anything was signed; publishing it asks again';
const RESEND_OPTION_REFUSED=Object.freeze({status:'rejected',reason:'the resend option must be a boolean'});
const RESEND_UNAUTHORIZED=Object.freeze({status:'rejected',reason:'a resend needs the caller\'s authorization check (authorizeResend)'});
/** The kit effect boundary's lane of every wallet CREATE and resend this anchor runs through runCreate. */
export const SELLER_WALLET_LANE='seller-wallet';
// The refusal of a read's resend options, or null when they are usable.
const resendOptionsRefusal=({resend,authorizeResend})=>typeof resend!=='boolean'?RESEND_OPTION_REFUSED:resend&&typeof authorizeResend!=='function'?RESEND_UNAUTHORIZED:null;
// The nonce reply has a byte cap before decoding in the source, and a
// deadline and strict decoded JSON budgets enforced at this boundary.
const NONCE_READ_LIMITS=Object.freeze({maxBytes:4096,timeoutMs:10_000});
// The node answers a bare nonce, or exactly {nonce, blockHeight}: the nonce with the block height it was read at.
const nonceAnswer=(value)=>{
  if(value===null || typeof value!=='object' || Array.isArray(value)) return {nonce:storageWriteAccountNonce(value),blockHeight:null};
  // The nonce with a block height is a safe integer, as the wallet journal's fate() requires; a numeric string is not accepted here.
  const exact=Object.keys(value).length===2 && Number.isSafeInteger(value.nonce) && value.nonce>=0 && Number.isSafeInteger(value.blockHeight) && value.blockHeight>=0;
  return {nonce:exact?value.nonce:null,blockHeight:exact?value.blockHeight:null};
};
// A refused CREATE's fate once the account nonce has passed it: its readback is absent and the bytes can no longer be included
// (dead), or they were sent again and the index is not proven complete past the nonce (incomplete), so the resend may be what took it.
const REFUSED_DEAD='dead', REFUSED_INCOMPLETE='incomplete';
// A signed CREATE carries one artifact of at most MAX_STORAGE_ARTIFACT_BYTES
// plus its fixed CREATE fields and bindings; a caller's projection larger than
// this is refused before it is hashed.
const SIGNED_CREATE_MAX_BYTES=4*MAX_STORAGE_ARTIFACT_BYTES;
const SIGNED_PROJECTION_MAX_BYTES=SIGNED_CREATE_MAX_BYTES+1024; // Authentication envelope above the signed-content budget.

// The caller authenticates expectedSigner: the Vet verifier or commitment
// orchestrator, which may differ from the native storage owner. In the
// counterparty Vet mode the seller's own record is signed by the buyer; in the
// orchestrator mode the writer signs both records, so only the writer is
// accepted as signer. The anchor's own mode is passed, never a caller's.
function artifactValid(kind,value,writer,expectedSigner=writer,vetMode=SELLER_FULFILMENT_VET_MODES.counterparty) {
  if(kind!=='Listing' && !isCanonicalJobId(value?.jobId)) return false;
  const signed=(separator,signer)=>sameCanonicalClaimIdentity(value?.signature?.signer,signer)
    && verifyComponent({signedBytes:signedBytes(separator,contentHash(value)),signature:value.signature});
  if(kind==='Listing') return signedListingValid(value,writer);
  if(kind==='CompositeVerificationRecord') return isCompositeVerificationRecord(value)
    && (vetMode===SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator||!sameCanonicalClaimIdentity(value.evaluatedParty,writer)
      ? sameCanonicalClaimIdentity(expectedSigner,writer) : !sameCanonicalClaimIdentity(expectedSigner,writer))
    && signed(ARTIFACT_SEPARATORS.CompositeVerificationRecord,expectedSigner);
  if(kind==='FinalityCommitmentRecord') return isFinalityCommitmentRecord(value) && signed(FINALITY_COMMITMENT_SEPARATOR,expectedSigner);
  if(kind==='SettlementEvidence')return isNativeDeliveryEvidence(value,writer,`dacs4:evidence:${value.jobId}`);
  return kind==='Deliverable' && isDevnetPurchasedReport(value,{producer:writer});
}
// One successfully read snapshot supplies unsignedness, projection identity and
// nonce reservations. Index historical evidence once, never inside a row loop.
function publicationSnapshot(sourceRows,walletRows) {
  const addresses=new Set(), projections=new Map(), addressHashes=new Map();
  const lane=tx=>JSON.stringify([tx?.content?.from,tx?.content?.nonce,tx?.content?.data?.[1]?.metadata?.logicalAddress]);
  // A replacement intent names the dead CREATE it supersedes: that CREATE no
  // longer counts for its address and its lane is released like a refused one.
  const superseded=new Map(walletRows.filter(([,row])=>HASH.test(row?.supersedes?.hash ?? '')).map(([,row])=>[row.supersedes.hash,row.supersedes.transaction]));
  const rejected=new Set([...walletRows.filter(([,row])=>broadcastRejected(row)).map(([,row])=>lane(row.transaction)),...[...superseded.values()].map(lane)]);
  for(const [key,row] of [...sourceRows,...walletRows.filter(([key])=>key.startsWith('demo/wallet/'))]) {
    if(superseded.has(row?.hash)) continue;
    const tx=row?.signedTransaction, address=tx?.content?.data?.[1]?.metadata?.logicalAddress;
    if(address) addresses.add(address);
    if(address && typeof row.hash==='string') {
      if(!addressHashes.has(address)) addressHashes.set(address,new Set());
      addressHashes.get(address).add(row.hash);
    }
  }
  for(const [,row] of [...sourceRows,...walletRows]) {
    if(!row?.signedTransaction || typeof row.hash!=='string') continue;
    const prior=projections.get(row.hash), text=JSON.stringify(row.signedTransaction);
    projections.set(row.hash,prior===undefined?text:prior===text?prior:null);
  }
  const classify=(address,row,{reaskDenied=false}={})=>{
    if(broadcastRejected(row)) return 'rejected';
    if(row?.error==='user_rejected'&&!reaskDenied) return 'denied';
    const unsigned=row && !Object.hasOwn(row,'hash') && !Object.hasOwn(row,'signedTransaction')
      && row.transaction?.content?.data?.[1]?.metadata?.logicalAddress===address
      && (['intent','unsigned'].includes(row.stage) || row.stage==='closing'&&row.error===OPERATOR_CLOSING || reaskDenied&&row.stage==='denied');
    return !addresses.has(address)&&(!row||unsigned)?'unsigned':'signed';
  };
  const live=rows=>rows.filter(([,row])=>{
    const address=row?.transaction?.content?.data?.[1]?.metadata?.logicalAddress;
    return row?.signedTransaction || row?.hash || classify(address,row)!=='unsigned' && row?.error!=='user_rejected' && !['closing','unsigned','rejected'].includes(row?.stage);
  });
  return {classify,live,addresses,addressHashes,sourceRows,walletRows,superseded:new Set(superseded.keys()),rejected:row=>row.included!==true&&row.stage!=='observed'&&row.stage!=='verified'&&rejected.has(lane(row.signedTransaction ?? row.transaction)),projection:hash=>{const text=projections.get(hash);return text?JSON.parse(text):null;}};
}
function deliveryBindingValid(value,artifact,logicalAddress,hash) {
  return value?.version==='1' && value.profile==='dacs-native-delivery-publication/v1' && value.jobId===artifact.jobId
    && value.phase==='deliver-storage-program' && Number.isSafeInteger(value.phaseIndex) && value.phaseIndex>=0
    && value.listing?.listingId===artifact.listing?.listingId && value.listing?.version===artifact.listing?.version
    && value.listing?.contentHash===artifact.listing?.contentHash && value.agreementHash===artifact.agreementHash
    && typeof value.fulfilmentId==='string' && value.fulfilmentId.length>0 && value.fulfilmentId.length<=128
    && value.purchaseAmount?.currency==='DEM' && typeof value.purchaseAmount.amount==='string'
    && value.payloadHash===hash && logicalAddress===`dacs4:deliverable:${artifact.jobId}`;
}

export function createDevnetDemoArtifactAnchor(options) {
  if(!isDevnetDemoTransport(options.sourceCapability)) throw new TypeError('the explicit devnet demo source capability is required');
  return assembleArtifactAnchor(options);
}
// options.vetMode: the Vet mode this anchor is composed in, `counterparty` when
// absent. It decides who may sign the seller's own composite record; nothing
// read or requested later can change it. Any other value throws a TypeError
// before the wallet factory or the journal is touched.
// options.binding and options.observeIdentity: the host's bindTp1Profile binding
// and its connection decision on the chain identity. The anchor's readback takes
// its expected chain identity from them (see createDemosSr2Adapter).
// options.runCreate: createSellerCreatePass's runCreate. Every wallet CREATE and the
// one resend of a retained CREATE run inside it; a TypeError without it. A read that
// could resend and sees a stop, or the guard switched off, calls its
// recordStoppedBeforePass for the recovery id; a runCreate without it makes that read reject.
// options.stopped: the host's synchronous stop check (shutdown or KILL). While it
// answers stopped, a read stays readback only and starts no resend; a TypeError without it.
// options.qualify: node qualification ({phase}) before publish and recovery; the effect gate checks again inside each pass.
// options.passiveSource: { fetchImpl, currentLocal, observeIdentity } of the session's own connection, all three free of its fence and
// its journal lock. With it, verifyReceipt({ passive: true }) reads the node through them; without it such a check reads as any other.
// options.reconcileApprovals: the policy ledger reconciler, given a read-only inclusion check for each retained CREATE request.
// options.journalRoom: the wallet journals' room (createWalletJournalRoom), asked before a publication's intent is stored and its approval asked; none when absent.
// options.withheldReopen: the wallet's {register, reopen, eligibility}, reached only by resumeRetained; a TypeError without them. options.approvedCreateRequests: () => the recorded approved CREATE requests, without which a job's resume refuses; a job's resume asks the wallet view's approveRecorded for a new approval of the matching one.
function assembleArtifactAnchor({sourceCapability,journal,walletFactory,network,signer,buyerAccess=null,now=()=>Date.now(),vetMode:vetModeOption,binding,observeIdentity,runCreate,stopped,qualify,withheldReopen,approvedCreateRequests=null,reconcileApprovals=null,journalRoom=null,passiveSource=null},ports={}) {
  const vetMode=sellerFulfilmentVetModeOf(vetModeOption);
  if(vetMode===null) throw new TypeError('unsupported Vet mode');
  if(typeof runCreate!=='function') throw new TypeError('runCreate from createSellerCreatePass is required');
  if(typeof qualify!=='function') throw new TypeError('qualify from the seller composition is required');
  if(typeof stopped!=='function') throw new TypeError('stopped, the host\'s stop check, is required');
  if(!['register','reopen','eligibility'].every((name)=>typeof withheldReopen?.[name]==='function')) throw new TypeError('withheldReopen from the seller wallet is required');
  // Only the seller's own Listing has no purchase. Every other write, new or
  // retained, belongs to a job whose current buyer must be admitted first.
  const access=operatorBuyerAccessConfig(buyerAccess);
  const authorizeJob=(artifactKind,jobId)=>{
    if(artifactKind==='Listing') return;
    if(!isCanonicalJobId(jobId)) fail('invalid','jobId must be a canonical uppercase ULID');
    if(!access) fail('buyer_access_closed','non-Listing demo writes require the operator buyerAccess capability; nothing was read, signed or sent');
    access.assertSellerJob(jobId);
  };
  // A retained intent is authorized by its own signed binding, never the caller's.
  const createBinding=(transaction)=>{const data=transaction?.content?.data?.[1];return{artifactKind:data?.metadata?.artifactKind,jobId:data?.metadata?.artifactBinding?.jobId ?? data?.data?.jobId};};
  const authorizeRetained=(retained)=>{const binding=createBinding(retained?.transaction);authorizeJob(binding.artifactKind,binding.jobId);};
  if(!journal || !['get','put','entries','withWalletLock'].every((key)=>typeof journal[key]==='function')) throw new TypeError('a durable public demo journal is required');
  if(typeof walletFactory!=='function') throw new TypeError('the packaged seller wallet factory is required');
  if(network!==sourceCapability.pins.network) throw new TypeError('demo wallet network differs from the source pin');
  // Verified immutable readbacks are reused only briefly (the short TTL in
  // createImmutableReadbacks), keyed by locator, content hash and the whole
  // signed scope. Vet and commitment entries are also scoped to their job; a
  // Listing has no purchase, so its entry is keyed by locator and content hash
  // alone and lives only for the TTL, never for the whole process. `fresh`
  // reads skip reuse, and a fresh read that does not verify evicts the entry.
  const immutable=createImmutableReadbacks();
  const cachedKinds=new Set(['Listing','CompositeVerificationRecord','FinalityCommitmentRecord']);
  const cacheScope=(input,projection,receipt)=>({purchaseId:input.artifact.jobId ?? null,locator:input.logicalAddress,contentHash:input.receiptContentHash,scope:{input,projection,receipt,binding:sourceCapability.transportBinding}});
  const networkGuard=rememberNetwork();
  const kinds=new Set(sourceCapability.demoArtifactPublication.artifactKinds);
  let delegate;
  const wallet=walletFactory({anchorJournal:{get:(key)=>delegate.get(key),put:(key,value)=>delegate.put(key,value),withWalletLock:(key,work)=>delegate.withWalletLock(key,work)}});
  // Preserve the packaged wallet's exact insertion-ordered public projection;
  // its own journal readback intentionally uses byte-for-byte JSON.stringify.
  delegate={get:(key)=>journal.get(`demo/wallet/${key}`),put:(key,value)=>journal.put(`demo/wallet/${key}`,structuredClone(value)),withWalletLock:(key,work)=>journal.withWalletLock(`demo/wallet/${key}`,work)};
  if(!wallet || typeof wallet.request!=='function' || typeof wallet.getPublicAccount!=='function' || typeof wallet.getWriteProfile!=='function') throw new TypeError('the packaged seller wallet contract is unavailable');
  const owner=wallet.getPublicAccount()?.address;
  const claim=owner ? `did:demos:agent:${owner.slice(2)}` : null;
  const reader=ports.reader ?? createDemosSr2Adapter({rpcUrl:sourceCapability.pins.endpoint,journal:createInMemoryDemosSr2Journal(),sourceCapability,binding,observeIdentity,ownWriter:claim,now});
  // The same node and connection read without the source's lock and fence, which a CREATE holds until it is in a block.
  const boundChain=async limits=>{const seen=await passiveSource.observeIdentity(limits);if(seen!==sourceCapability.transportBinding.chainIdentity) throw new Error('the observed chain identity is not the bound one');return seen;};
  const passiveReader=passiveSource===null?null:createDemosSr2Adapter({rpcUrl:sourceCapability.pins.endpoint,journal:createInMemoryDemosSr2Journal(),identityRecord:networkIdentityRecord(),
    fetchImpl:passiveSource.fetchImpl,observeIdentity:boundChain,now});
  // The passive reader accepts any writer's record, so this checks that it names the exact binding, as the source does for the seller's own CREATE. A verdict
  // counts only when the connection is that binding's and the chain the bound one, before and after the read. Else it throws why: the check stays open.
  async function passiveVerdict(request,options) {
    const declared=sourceCapability.transportBinding,connection=()=>{const local=passiveSource.currentLocal();return local.endpoint===declared.endpoint&&local.transportAuthority===declared.transportAuthority?canonicalize(local):fail('connection_changed','the connection is not the bound one');};
    if(canonicalize(request.signedProjection.content.data?.[1]?.metadata?.networkBinding ?? null)!==canonicalize(declared)) return 'invalid';
    const held=connection(),verdict=await passiveReader.verifyReceipt(request,options);
    return verdict==='indeterminate'||(await boundChain(),connection())===held?verdict:fail('connection_changed','the connection changed during the check');
  }
  const signRpc=Object.hasOwn(ports,'signRpc')?ports.signRpc:storageWriteRpcSigner(signer,claim);
  const sleep=ports.sleep ?? (ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  if(!owner || wallet.getWriteProfile()?.demoArtifactPublication?.policy!==DEVNET_DEMO_ARTIFACT_POLICY) throw new TypeError('the packaged seller wallet does not carry the demo artifact publication policy');
  const keyFor=(logicalAddress)=>{
    const jobPrefix=/^(?:dacs2:composite:|dacs3:commit:|dacs4:deliverable:|dacs4:evidence:)/.exec(logicalAddress);
    if(jobPrefix && !isCanonicalJobId(logicalAddress.slice(jobPrefix[0].length).split(':')[0])) fail('invalid','job address must contain a canonical uppercase ULID');
    return `demo/artifact/${exactHash([network,sourceCapability.pins.chainIdentity,claim,logicalAddress])}`;
  };

  // A refusal this anchor proves from its own retained intent or from an authenticated readback is reported, before
  // the coarse status or error below replaces it, to the collector of the call that is running (if any).
  const refusalProof=(kind,address,retainedHash,observedHash=null)=>reportNativeRefusal({kind,address,retainedHash,observedHash});
  const scopeConflict=(address,retained,input)=>{refusalProof('immutable-scope-conflict',address,retained.inputHash,exactHash(input));fail('conflict','immutable demo artifact intent differs');};
  const snapshot=async()=>publicationSnapshot(await sourceCapability.journal.entries(),await journal.entries());
  const signedNothing=async(address,row)=>(await snapshot()).classify(address,row)==='unsigned';
  const retainedValidInVetMode=(retained)=>retained.input.artifactKind!=='CompositeVerificationRecord'||artifactValid(retained.input.artifactKind,retained.input.artifact,claim,retained.input.verifier??claim,vetMode);

  async function accountNonceSnapshot() {
    let response;
    try {
      response=boundedResolutionValue(await resolveWithDeadline(limits=>sourceCapability.readRpc('/',{method:'nodeCall',params:[{message:'getAddressNonce',data:{address:owner}}]},limits),NONCE_READ_LIMITS),
        {...NONCE_READ_LIMITS,maxValues:64,maxDepth:8,maxListEntries:16});
    } catch(cause) {
      throw Object.assign(new Error(`seller nonce read failed or exceeded its deadline: ${cause.message}`,{cause}),{code:'indeterminate'});
    }
    const snapshot=nonceAnswer(response?.response);
    if(!rpcEnvelope(response,200,extra=>extra===null || extra==='') || snapshot.nonce===null) fail('indeterminate','seller nonce is unavailable');
    return snapshot;
  }
  const accountNonce=async()=>(await accountNonceSnapshot()).nonce;
  // Rig nodes bind reference_block inside signed content; freeze the observed head before approval.
  async function createReferenceBlock() {
    const body={method:'nodeCall',params:[{message:'getLastBlockNumber',data:{}}]};
    let answer;
    try { answer=await resolveWithDeadline(limits=>sourceCapability.readRpc('/',body,limits),NONCE_READ_LIMITS); }
    catch(cause) { throw Object.assign(new Error('seller CREATE reference block read failed',{cause}),{code:'indeterminate'}); }
    if(!rpcEnvelope(answer,200,extra=>extra===null || extra==='') || !Number.isSafeInteger(answer.response) || answer.response<0)
      fail('indeterminate','seller CREATE reference block is unavailable');
    return answer.response;
  }
  async function liveSourceRows() {
    const sourceRows=await sourceCapability.journal.entries();
    const state=publicationSnapshot(sourceRows,await journal.entries());
    return state.live(sourceRows).filter(([,row])=>!state.rejected(row));
  }

  // refused: the CREATE was refused by the node, so an absent readback (not only a
  // pending one) leaves its original bytes eligible for the one resend.
  // A resend is off unless asked for, and then only after authorizeResend (the
  // caller's own check, asked under the recovery lock right before the resend is
  // recorded) answers exactly true. Anything else sends nothing and records nothing;
  // a throw from it reaches the caller with its cause. While the host's stop check
  // answers stopped, or the kit's guard is off, the read answers its readback and
  // resends nothing, and the resend's recovery id is queued as suspended
  // (retained-create-recovery.mjs).
  async function observeSource(hash,projection,writeProof,{resend=false,refused=false,authorizeResend,currentAuthorization=authorizeResend}={}) {
    if(resend&&typeof authorizeResend!=='function')fail('invalid','a resend needs the caller\'s authorization check');
    const observed=await sourceCapability.binding({phase:'readback',address:owner,hash,...(writeProof?{writeProof}:{})});
    if(!await recovery.resendIfEligible(hash,projection,observed,{resend,refused,authorizeResend,currentAuthorization})) return observed;
    return sourceCapability.binding({phase:'readback',address:owner,hash});
  }
  // The one place a retained accepted CREATE is sent again: its exact stored bytes, at most once, only from an active read.
  const recovery=createRetainedCreateRecovery({journal,sourceCapability,runCreate,stopped,qualify,signRpc,claim,keyFor,lane:SELLER_WALLET_LANE,
    projectionAuthentic:(projection,receipt)=>projectionAuthentic(projection,receipt)});

  // The lane reconcilers' own resend of another job's accepted-but-missing write
  // (named exception closed-access-19-resend, below): no caller check applies.
  const laneResend={resend:true,authorizeResend:()=>true};
  async function reconcilePriorSourceLane(resend) {
    const pending=(await liveSourceRows()).map(([,value])=>value).filter((value)=>value?.signedTransaction?.content?.from===owner&&value.stage!=='observed');
    const hashes=new Set(pending.map((value)=>value.hash).filter((value)=>typeof value==='string'&&value.length>0));
    if(hashes.size>1) fail('indeterminate','more than one retained seller source transaction requires readback');
    if(hashes.size===1){
      // Named exception (closed-access-19-resend): #19's one unchanged resend
      // may finish another job's accepted-but-missing write after access closed.
      // It adds no transaction signature, approval or nonce; refusing it would
      // fence this lane. The source reports it (operator.mjs logs it).
      const hash=[...hashes][0],observed=await observeSource(hash,await publicProjection(hash),undefined,{...laneResend,resend});
      if(observed.disposition!=='included') fail('indeterminate',`the retained seller source transaction requires readback (${observed.disposition})`);
    }
  }

  // The wallet overwrites its accepted row: keep every signed CREATE in its
  // artifact intent before another request. Only started rows need readback
  // before releasing the lane; accepted rows are never resent here. A superseded
  // CREATE, and the dead one this publish is replacing (its artifact lock is
  // held), are skipped: their lane is already released.
  async function reconcilePriorWalletLane(deadHash,resend) {
    const state=await snapshot();
    for(const [key,value] of state.walletRows.filter(([key,value])=>key.startsWith('demo/wallet/')&&value?.signedTransaction?.content?.from===owner&&!(deadHash&&value.hash===deadHash)&&!state.superseded.has(value.hash))){
      const projection=state.projection(value.hash),address=projection?.content?.data?.[1]?.metadata?.logicalAddress;
      if(!projection||!projectionAuthentic(projection,{transactionRef:{value:value.hash}})||canonicalize(projection)!==canonicalize(value.signedTransaction)) fail('indeterminate','the retained seller wallet CREATE differs from its original public projection');
      const artifactKey=keyFor(address);
      await journal.withWalletLock(artifactKey,async()=>{
        const retained=await journal.get(artifactKey);
        if(!retained||canonicalize(retained.transaction.content.data)!==canonicalize(projection.content.data)) fail('indeterminate','the retained wallet CREATE has no matching artifact intent');
        if(retained.hash&&retained.hash!==value.hash) fail('indeterminate','the retained artifact intent names another signed CREATE');
        if(!retained.signedTransaction) await journal.put(artifactKey,{...retained,hash:value.hash,signedTransaction:projection});
      });
      if(value.stage!=='broadcast-started') continue;
      const observed=await observeSource(value.hash,projection,undefined,{...laneResend,resend:resend&&!state.rejected(value)});
      if(observed.disposition!=='included'&&!(state.rejected(value)&&observed.disposition==='absent')) fail('indeterminate',`the retained seller wallet CREATE requires readback (${observed.disposition})`);
      await journal.withWalletLock(key,async()=>{
        const current=await journal.get(key);
        if(current?.stage==='broadcast-started'&&current.hash===value.hash&&canonicalize(current.signedTransaction)===canonicalize(value.signedTransaction)) await journal.put(key,{...current,stage:'broadcast-accepted',included:observed.disposition==='included'});
      });
    }
  }

  async function publicProjection(hash) {
    return (await snapshot()).projection(hash);
  }
  // The retained CREATE's hash, or null when none or more than one is retained for the address.
  async function retainedHash(input,retained) {
    if(retained.hash) return retained.hash;
    const hashes=(await snapshot()).addressHashes.get(input.logicalAddress);
    return hashes?.size===1?[...hashes][0]:null;
  }
  // A refused CREATE is sent again only while its nonce is still free: the
  // account has not passed it and no other live signed CREATE holds it.
  async function refusedCreateMayResend(hash,projection) {
    const nonce=projection.content.nonce;
    if(!Number.isSafeInteger(nonce) || await accountNonce()>=nonce) return false;
    const state=await snapshot();
    return !state.live([...state.sourceRows,...state.walletRows]).some(([,row])=>row?.hash!==hash && !state.rejected(row) && row?.signedTransaction?.content?.from===owner && row.signedTransaction.content.nonce>=nonce);
  }
  // The refused bytes went out again: the one authorized resend ran or may have run (an unsent one did not).
  async function refusedCreateResent(hash) {
    const recovery=await journal.get(recoveryKeyOf(hash));
    return Boolean(recovery) && recovery.stage!==UNSENT_RECOVERY_STAGE;
  }
  // The fate of a refused CREATE whose readback is absent, or null while its nonce is free or the readback is not absent. The nonce
  // is read before the index. Before any resend, a passed nonce means another transaction took it. After a resend the resend may have
  // taken it, so the index must be complete as the evidence journal's fate() requires: the absence is checked through at least the
  // block height of the nonce snapshot.
  async function refusedCreateFate(hash,projection) {
    const snapshot=await accountNonceSnapshot();
    if(snapshot.nonce<projection.content.nonce) return null;
    const observed=await observeSource(hash,projection,undefined,{resend:false});
    if(observed.disposition!=='absent') return null;
    const complete=snapshot.blockHeight!==null && Number.isSafeInteger(observed.checkedThroughBlock) && observed.checkedThroughBlock>=snapshot.blockHeight;
    return complete || !await refusedCreateResent(hash) ? REFUSED_DEAD : REFUSED_INCOMPLETE;
  }
  // A replacement is never replaced again: the re-ask is once. Returns the dead CREATE's hash, or null.
  async function deadRefusedCreateHash(input,retained) {
    if(!broadcastRejected(retained) || retained.supersedes) return null;
    const hash=await retainedHash(input,retained), projection=hash?await publicProjection(hash):null;
    if(!projection || !projectionAuthentic(projection,{transactionRef:{value:hash}}) || !Number.isSafeInteger(projection.content.nonce)) return null;
    return await refusedCreateFate(hash,projection)===REFUSED_DEAD?hash:null;
  }
  // The answer for a refused CREATE whose readback is absent. A nonce that cannot be read keeps the plain refusal.
  async function refusedAbsence(hash,projection,retained) {
    const refusal='broadcast_rejected: the original demo CREATE is absent';
    if(retained.supersedes || !Number.isSafeInteger(projection.content.nonce)) return {status:'rejected',reason:refusal,noResend:true};
    let fate;
    try { fate=await refusedCreateFate(hash,projection); } catch(error) { if(error?.code!=='indeterminate') throw error; }
    if(fate===REFUSED_DEAD) return deadRefusedCreate(`${refusal}, its nonce has passed and it can no longer be included`);
    if(fate===REFUSED_INCOMPLETE) return {status:'indeterminate',reason:'broadcast_rejected: the original demo CREATE was sent again and the index is not complete past its nonce',noResend:true};
    return {status:'rejected',reason:refusal,noResend:true};
  }
  // watch (optional): the late-write wait of a CREATE publish sent (awaitInclusion). It gets the first readback and
  // reads again passively (never a resend) while that is pending; its answer replaces the readback.
  async function observe(input,retained,writeProof,{fresh=false,resend=false,authorizeResend,currentAuthorization,watch}={}) {
    let hash=retained.hash;
    if(!hash) {
      const hashes=(await snapshot()).addressHashes.get(input.logicalAddress);
      if(!hashes?.size&&retained.error==='user_rejected'){refusalProof('operator-denied',input.logicalAddress,retained.inputHash);return {status:'rejected',reason:'user_rejected: the operator refused this CREATE',noResend:true};}
      if(hashes?.size!==1) return {status:'indeterminate',reason:'the original demo CREATE hash is not uniquely retained',noResend:true};
      hash=[...hashes][0];
      // Every caller holds the artifact lock from intent lookup through save,
      // so an observation cannot overwrite a newer wallet outcome.
      retained={...retained,hash};
    }
    const projection=await publicProjection(hash);
    if(!projection) return {status:broadcastRejected(retained)?'rejected':'indeterminate',reason:broadcastRejected(retained)?'broadcast_rejected: no original signed CREATE retained':'the original public signed CREATE projection is unavailable',noResend:true};
    if(!projectionAuthentic(projection,{transactionRef:{value:hash}})) return {status:'indeterminate',reason:'the original public signed CREATE does not authenticate',noResend:true};
    // The adopted hash and bytes are saved before an active read may send them again. A passive read keeps them local until the
    // authenticated inclusion below saves them, so a pending or failed read leaves the journal as it was.
    if(!retained.signedTransaction) {retained={...retained,hash,signedTransaction:projection};if(resend)await journal.put(keyFor(input.logicalAddress),retained);}
    const cacheable=cachedKinds.has(input.artifactKind),cacheKey=cacheScope(input,projection,retained.receipt ?? null);
    const cached=cacheable&&!fresh?immutable.get(cacheKey):null;
    if(cached){await sourceCapability.observeBinding();return cached;}
    const refused=broadcastRejected(retained);
    let included=await observeSource(hash,projection,writeProof,{resend:resend&&(!refused||await refusedCreateMayResend(hash,projection)),refused,authorizeResend,currentAuthorization});
    if(watch) included=await watch(included,hash,projection,()=>observeSource(hash,projection,writeProof,{resend:false}));
    if(refused&&included.disposition==='absent') return refusedAbsence(hash,projection,retained);
    if(included.disposition!=='included') return {status:'indeterminate',reason:`the original demo CREATE has no authenticated inclusion readback (${included.disposition}: ${included.reason ?? included.error ?? 'no reason'})`,noResend:true};
    const record=await reader.read(input.logicalAddress,{expectedWriter:claim,expectedArtifactKind:input.artifactKind,...(input.deliveryBinding?{expectedDeliveryBinding:input.deliveryBinding}:{}),signedProjection:projection});
    if(record.status!=='present' || canonicalize(record.artifact)!==canonicalize(input.artifact) || record.receipt.contentHash!==input.receiptContentHash) {
      if(cacheable) immutable.delete(cacheKey);
      if(record.status==='present') refusalProof('authenticated-contradiction',input.logicalAddress,input.receiptContentHash,contentHash(record.artifact));
      fail('invalid','native demo artifact readback differs from the retained intent');
    }
    const verdict=await reader.verifyReceipt({receipt:record.receipt,logicalAddress:input.logicalAddress,artifact:input.artifact,expectedWriter:claim,artifactKind:input.artifactKind,receiptContentHash:input.receiptContentHash,signedProjection:projection});
    if(verdict!=='valid') {
      if(cacheable&&verdict==='invalid') immutable.delete(cacheKey);
      return {status:verdict==='indeterminate'?'indeterminate':'rejected',reason:`native demo receipt is ${verdict}`,noResend:true};
    }
    const complete={...retained,stage:'verified',hash,receipt:clone(record.receipt),signedProjection:projection};
    await journal.put(keyFor(input.logicalAddress),complete);
    const result={status:'present',artifact:clone(record.artifact),receipt:clone(record.receipt),signedProjection:projection,demosEvidence:clone(record.demosEvidence),
      ref:{anchor:{kind:'storage-program',locator:input.logicalAddress},contentHash:input.receiptContentHash,signer:claim},txRef:demosSr2TxRef(record.receipt),noResend:true};
    if(cachedKinds.has(input.artifactKind))immutable.put(cacheScope(input,projection,record.receipt),result);
    return result;
  }
  // The three publication locks in their one order. The source owns the atomic wallet nonce lane used by ALL its CREATE
  // writers, including writers using other journals; an artifact-local lock cannot establish that guarantee. Then this
  // anchor's nonce key, then the address's lock. Unintegrated hosts may still read retained data.
  function underPublicationLocks(logicalAddress,work) {
    if(typeof sourceCapability.withWalletNonceLock!=='function') fail('nonce_lane_unavailable','the source must provide a shared atomic wallet nonce lane');
    return sourceCapability.withWalletNonceLock({owner,network,chainIdentity:sourceCapability.pins.chainIdentity},()=>journal.withWalletLock(`demo/nonce/${exactHash([network,sourceCapability.pins.chainIdentity,owner])}`,()=>journal.withWalletLock(keyFor(logicalAddress),work)));
  }
  // The next CREATE nonce of the seller wallet: the account nonce plus one. Retained signed or reserved bytes fence a nonce
  // even after inclusion, so it fails indeterminate until the RPC catches up instead of preparing a duplicate CREATE. A
  // refused signed CREATE keeps its nonce unless every signed CREATE it stands for reads back absent now; one with no
  // signed bytes reserves nothing.
  async function nextCreateNonce() {
    const current=await accountNonce();
    const prior=await snapshot();
    const owned=prior.live([...prior.sourceRows,...prior.walletRows]).map(([,row])=>[row,[row?.transaction,row?.signedTransaction].filter(tx=>tx?.content?.from===owner).map(tx=>tx.content.nonce)]);
    if(owned.some(([,nonces])=>nonces.some(n=>!Number.isSafeInteger(n)||n<0))) fail('indeterminate','retained seller nonce is invalid');
    const ahead=owned.filter(([,nonces])=>nonces.some(n=>n>current)).map(([row])=>row);
    if(current===Number.MAX_SAFE_INTEGER||ahead.some(row=>!prior.rejected(row))) fail('indeterminate','seller nonce RPC has not caught up with retained CREATEs');
    const refused=new Set(ahead.flatMap(row=>[row.hash,...(prior.addressHashes.get((row.signedTransaction ?? row.transaction)?.content?.data?.[1]?.metadata?.logicalAddress) ?? [])]).filter(hash=>typeof hash==='string'&&hash));
    for(const hash of refused) {
      const {disposition}=await observeSource(hash,prior.projection(hash),undefined,{resend:false});
      if(disposition==='included') fail('indeterminate','seller nonce RPC has not caught up with retained CREATEs');
      if(disposition!=='absent') fail('indeterminate',`a refused seller CREATE requires readback (${disposition})`);
    }
    return current+1;
  }
  // True when the source journal retains a signed CREATE of this wallet at `nonce` or later: another writer took the lane.
  async function nonceTakenBySource(nonce) {
    return (await liveSourceRows()).some(([,row])=>row?.signedTransaction?.content?.from===owner && row.signedTransaction.content.nonce>=nonce);
  }
  // publish takes the operator's approval before the create pass (wallet.approveAhead, on the exact request the wallet
  // presents), with no lane or fence held; the pass uses it once, only for the same bytes. Its rejections (guard off, a
  // stop, a stop check that is not synchronous) reject publish with the intent askable; a policy refusal for another
  // write's open sign line on the nonce (sign-authorization-open) keeps it askable as unsigned, never a denial. One
  // wallet's publications are prepared and issued one at a time under this queue, but it is not held while the operator
  // decides: another publication is prepared and asked meanwhile, and only one of them is signed at a nonce.
  const approvalQueueKey=`demo/approval/${exactHash([network,sourceCapability.pins.chainIdentity,owner])}`;
  // authorize (optional): the caller's own check, called under this address's
  // lock and awaited immediately before storing the intent. Anything but true refuses:
  // no intent is stored and nothing is sent. Without it, publish is unchanged.
  // It is asked again after the approval, as the last await before the pass.
  // authorizeSigning (optional): the caller's check that the wallet runs after
  // its approval answer, right before it signs. It needs a wallet that says it
  // runs it (guardsSigning); with any other wallet nothing is stored or sent.
  // reaskDenied (optional, a Listing only): a retained intent the packaged
  // wallet refused at its approval (denied: user_rejected, before it signed
  // anything) is replaced under this lock by a fresh intent and asked again.
  // Every other retained intent is only read back, as without it, apart from
  // a 'closing' one (a shutdown ended its approval), which is always asked again.
  // A retained CREATE is sent again (its original bytes) only through authorize,
  // which is asked once more right before the resend; without authorize, or when
  // it answers anything but true, the retained intent is only read back. With resend: false this call sends no retained CREATE again, of any address.
  // awaitInclusion (optional, needs authorize): a CREATE this call sends that reads back pending is read back
  // again, never sent again, every five seconds (late-write-watch.mjs) until it is no longer pending, its
  // exclusion is proven (write-exclusion.mjs), authorize no longer answers true, or 30 minutes have passed since
  // the wallet's answer (which itself comes after the transport's inclusion wait). The issued intent keeps that
  // time, so a publish after a restart inside those 30 minutes resumes the wait with passive reads only. Any
  // other retained intent is read back once, as without it. Like the transport's own inclusion wait, this keeps
  // the seller's nonce lane, so no other seller CREATE is prepared meanwhile.
  // operationClass and currentAuthorization (required for every kind): the job class of the CREATE's
  // pass ('job-create' for a Listing too) and its synchronous current-authorization check, which runCreate
  // asks last before the signature and each transmission. Without them nothing is read, stored or sent.
  async function publish({logicalAddress,artifact,artifactKind,writer=claim,verifier=writer,deliveryBinding,authorize,authorizeSigning,reaskDenied=false,awaitInclusion=false,resend=true,operationClass,currentAuthorization}) {
    networkGuard.assertWrite();
    assertKitOperationAdmitted('publish');
    if(typeof operationClass!=='string'||typeof currentAuthorization!=='function') fail('invalid','publish needs the pass\'s operationClass and currentAuthorization check; nothing was read, stored or sent');
    if(typeof wallet.approveAhead!=='function') fail('not-authorized','the wallet cannot take the operator approval before the create pass; nothing was read, stored or sent');
    if(authorize!==undefined&&typeof authorize!=='function') fail('invalid','publish authorization must be a function');
    if(awaitInclusion&&!authorize) fail('invalid','awaiting inclusion needs the caller\'s authorization check');
    if(authorizeSigning!==undefined&&(typeof authorizeSigning!=='function'||wallet.guardsSigning!==true)) fail('not-authorized','the wallet cannot check this write right before it signs; no intent was stored and nothing was sent');
    if(writer!==claim || !kinds.has(artifactKind) || !artifactValid(artifactKind,artifact,writer,verifier,vetMode)) fail('invalid','demo artifact kind, producer, or signed shape differs');
    if(artifactKind==='SettlementEvidence'&&logicalAddress!==`dacs4:evidence:${artifact.jobId}`)fail('invalid','delivery evidence address differs from its job');
    const value=clone(artifact), jobId=value.jobId ?? `listing:${value.listingId}`, receiptContentHash=contentHash(value);
    if((artifactKind==='Deliverable')!==Boolean(deliveryBinding) || (deliveryBinding && !deliveryBindingValid(deliveryBinding,value,logicalAddress,receiptContentHash))) fail('invalid','demo Deliverable is not bound to the exact Agreement, Listing, fulfilment, amount and payload');
    const input={logicalAddress,artifact:value,artifactKind,writer,receiptContentHash,...(verifier!==writer?{verifier}:{}),...(deliveryBinding?{deliveryBinding:clone(deliveryBinding)}:{})};
    const resendOptions={resend:resend&&authorize!==undefined,authorizeResend:authorize,currentAuthorization};
    // The wallet's request for the prepared CREATE: a new copy for the approval and for the pass.
    const createWalletRequest=(transaction)=>({method:'sendTransaction',params:[{kind:DEVNET_DEMO_ARTIFACT_KIND,profile:DEVNET_AGREEMENT_PROFILE,network,owner:writer,
      artifactKind,jobId,logicalAddress,contentHash:receiptContentHash,envelopeHash:exactHash(value),transaction:structuredClone(transaction)}]});
    // Phase 1, under the publication locks: the retained publication's answer ({ answer }), or the prepared CREATE
    // ({ intent, transaction, nonce }) with its intent stored.
    const prepare=async()=>{
      const retained=await journal.get(keyFor(logicalAddress));
      let supersedes=retained?.supersedes;
      if(retained) {
        authorizeRetained(retained);
        // Nothing was signed (a shutdown ended its approval, the wallet answered
        // without signing, or the process died while it was asked, with no
        // signed CREATE retained for the address): ask again below, from a
        // fresh nonce, as for a new intent. Only the operator's refusal of a
        // Listing is also asked again, when the caller says so, on the same
        // proof: its row is unsigned and neither journal retains a signed CREATE.
        const deniedListing=reaskDenied===true&&artifactKind==='Listing'&&retained.stage==='denied'&&retained.error==='user_rejected';
        const unsigned=(await snapshot()).classify(logicalAddress,retained,{reaskDenied:deniedListing})==='unsigned';
        const sameInput=retained.inputHash===exactHash(input);
        // A retry may carry a new provisional time, which the caller stamps again on each attempt. Only a new publication may
        // carry it, and only within the same scope: a proven unsigned attempt signed nothing, and a dead refused CREATE can
        // never be included, so no immutable intent is left to contradict. A dead refused CREATE's replacement may differ only
        // in the re-stamped fields (RESTAMPED_FIELDS). Any other change stays a conflict.
        if(!sameInput&&publicationScope(retained.input)!==publicationScope(input)) scopeConflict(logicalAddress,retained,input);
        if(!unsigned) {
          if(!sameInput&&!restampedOnly(retained.input,input)) scopeConflict(logicalAddress,retained,input);
          const deadHash=await deadRefusedCreateHash(input,retained);
          if(deadHash) supersedes={hash:deadHash,transaction:clone(retained.transaction)};
          else if(sameInput) return {answer:await observe(input,retained,undefined,awaitInclusion&&retained.stage==='issued'&&lateWriteWatchOpen(retained.issuedAt,now())?{watch:lateWriteWatch(retained.issuedAt,authorize)}:resendOptions)};
          else scopeConflict(logicalAddress,retained,input);
        }
      }
      if(!retained&&(await snapshot()).addresses.has(logicalAddress)) return {answer:{status:'indeterminate',reason:'signed CREATE retained without an intent',noResend:true}};
      authorizeJob(artifactKind,jobId);
      await qualify({phase:'publish'});
      // Another application seam (for example native SettlementEvidence)
      // may have used this same seller/source nonce lane immediately before
      // delivery. Authenticate and release that exact retained transaction;
      // only retained accepted storage bytes can qualify for recovery.
      await reconcilePriorSourceLane(resend);
      await reconcilePriorWalletLane(supersedes?.hash,resend);
      const nonce=await nextCreateNonce(), programName=logicalToStorageProgramName(logicalAddress), storageAddress=deriveStorageAddress(owner,programName,nonce,'');
      const transaction=buildStorageProgramCreatePayload({from:owner,storageAddress,programName,logicalAddress,signedListing:value,nonce,timestamp:now()});
      transaction.content.from_ed25519_address=owner;
      transaction.content.network=network;
      transaction.content.chainIdentity=sourceCapability.pins.chainIdentity;
      if(activeRig()) transaction.content.reference_block=await createReferenceBlock();
      const metadata=transaction.content.data[1].metadata;
      metadata.contentHash=receiptContentHash;
      metadata.envelopeHash=exactHash(value);
      metadata.artifactKind=artifactKind;
      metadata.networkBinding=clone(sourceCapability.transportBinding);
      metadata.artifactBinding={version:'1',policy:DEVNET_DEMO_ARTIFACT_POLICY,authority:sourceCapability.demoArtifactPublication.authority,artifactKind,jobId,logicalAddress,writer};
      if(deliveryBinding) metadata.deliveryBinding=clone(deliveryBinding);
      // Include the SDK's execution edits before persisting or requesting a signature.
      if(!projectionShapeAdmitted(sdkSignedCandidate(transaction))) fail('invalid','demo CREATE exceeds signed projection limits');
      const intent={stage:'intent',inputHash:exactHash(input),input:clone(input),transaction:clone(transaction),...(supersedes?{supersedes}:{})};
      if(authorize){
        const allowed=await authorize();
        if(allowed!==true) fail('not-authorized',`the caller withdrew this write (${typeof allowed==='string'?allowed.slice(0,160):'no answer'}); no intent was stored and nothing was sent`);
      }
      // Asked with nothing awaited before the intent is stored, so the room it found is still there.
      journalRoom?.checkPublication({operationId:keyFor(logicalAddress),artifactKind,jobId});
      await journal.put(keyFor(logicalAddress),intent);
      // Recheck after durable intent publication too: an older host writer
      // bypassing the shared-lane contract must not race a known reservation.
      if(await nonceTakenBySource(nonce)){
        await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'nonce-lane-changed'});
        fail('indeterminate','source wallet nonce lane changed during CREATE reservation');
      }
      return {intent,transaction,nonce};
    };
    // Phase 2, under the publication locks again once the approval is decided: the stored intent and the nonce must not
    // have moved, the caller's check is asked last, and only then does the create pass open, with the approval hold as
    // its approvalRef. An approval that gave no hold is answered as the same refusal from the wallet would be.
    const issue=async(ahead,{intent,transaction,nonce})=>{
      const stored=await journal.get(keyFor(logicalAddress));
      if(!stored||canonicalize(stored)!==canonicalize(intent)) fail('approval_request_changed','the publication changed while its approval was asked; nothing was signed');
      let answer=ahead.answer;
      if(answer?.error?.code==='sign-authorization-open') {
        await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'sign-authorization-open'});
        return {status:'indeterminate',reason:`sign-authorization-open: ${answer.error.message ?? 'another write holds this wallet nonce'}`.slice(0,240),noResend:true};
      }
      if(ahead.approval) {
        // The pass opens only while the approval hold is current. A hold that a stop ended is left to the pass, whose own stop
        // check refuses it as seller_stopped and records the suspension. The wallet answers its signing hook only for the exact
        // approved bytes, the stored intent was compared above, and the pass checks the operation's authorization last before it signs.
        if(ahead.approval.revision()===null&&stopped()!==true) fail('approval_ask_expired','the approval is no longer current; nothing was signed');
        if(await nonceTakenBySource(nonce)||await nextCreateNonce()!==nonce) {
          await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'nonce-lane-changed'});
          fail('indeterminate','source wallet nonce lane changed during CREATE reservation');
        }
        if(authorize){
          const allowed=await authorize();
          if(allowed!==true) fail('not-authorized',`the caller withdrew this write (${typeof allowed==='string'?allowed.slice(0,160):'no answer'}) after its approval; the intent stays askable and nothing was signed or sent`);
        }
        // The job's own check, as the pass asks it last: a job that ended while the operator answered never opens a pass.
        // A check that throws is refused under its own code, as a check that answers anything but true is.
        let current;
        try { current=currentAuthorization(); }
        catch(error) { throw Object.assign(new Error(`the job's authorization check failed after its approval (${String(error?.message??error).slice(0,160)}); the intent stays askable and nothing was signed or sent`,{cause:error}),{code:typeof error?.code==='string'?error.code:'not-authorized'}); }
        if(current!==true) fail('not-authorized','the job is no longer authorized for this write after its approval; the intent stays askable and nothing was signed or sent');
        // A stop before the first signature of a paid order's Deliverable or delivery evidence does not end the order: with no signature
        // the wallet kept under this operation, the pass clears the suspension that says the same. Any other CREATE, and one that was
        // signed, stays suspended.
        const operationId=keyFor(logicalAddress), resumesUnsigned=resumeRouteKinds(DACS_SELLER_HTTP_PATHS.payments).includes(artifactKind)
          &&!(await sourceCapability.journal.entries()).some(([key,row])=>key.startsWith('eb/')&&row?.operationId===operationId);
        networkGuard.assertWrite();
        answer=await runCreate({operationId,lane:SELLER_WALLET_LANE,operationClass,currentAuthorization,approvalRef:ahead.approval,resumesUnsigned},
          ()=>{networkGuard.assertWrite();return wallet.request(createWalletRequest(transaction),{approval:ahead.approval});});
      }
      if(answer?.error?.code===OPERATOR_CLOSING) {
        // Not a decision: the custody reports it only when the approval was
        // cut before signing. The intent stays askable (never denied).
        await journal.put(keyFor(logicalAddress),{...intent,stage:'closing',error:OPERATOR_CLOSING});
        return {status:'indeterminate',reason:`${OPERATOR_CLOSING}: ${answer.error.message ?? 'the operator is closing'}`.slice(0,240),noResend:true};
      }
      if(!answer?.success) {
        // The packaged wallet journals signed bytes before submission. Only a
        // completed failure with no signed transaction in either durable journal
        // proves an unsigned attempt. Ambiguous signed outcomes keep the floor.
        const state=await snapshot();
        const signed=state.live([...state.sourceRows,...state.walletRows]).some(([,row])=>!state.rejected(row) && row?.signedTransaction?.content?.from===owner && row.signedTransaction.content.nonce===nonce);
        const code=answer?.error?.code;
        if(code==='user_rejected') refusalProof('operator-denied',logicalAddress,intent.inputHash);
        const stage=code==='user_rejected'?'denied':code==='broadcast_rejected'?'rejected':answer?.success===false&&!signed?'unsigned':'issued';
        await journal.put(keyFor(logicalAddress),{...intent,stage,error:code ?? 'wallet-response-missing'});
        if(signed&&code==='user_rejected') return observe(input,{...intent,stage,error:code},undefined,resendOptions);
        return {status:answer?.error?.code==='user_rejected'?'rejected':'indeterminate',reason:`${answer?.error?.code ?? 'wallet-response-missing'}: ${answer?.error?.message ?? 'wallet response missing'}`.slice(0,240),noResend:true};
      }
      const hash=answer?.data?.hash;
      const projection=(await snapshot()).projection(hash);
      if(!HASH.test(hash ?? '') || !projection || !projectionAuthentic(projection,{transactionRef:{value:hash}}) || projection.content.from!==owner || canonicalize(projection.content.data?.[1]?.data)!==canonicalize(value)) {
        await journal.put(keyFor(logicalAddress),{...intent,stage:'issued',error:'wallet-answer-unbound'});
        return {status:'indeterminate',reason:'wallet answer has no matching retained signed CREATE',noResend:true};
      }
      const issued={...intent,stage:'issued',hash,issuedAt:now()};
      await journal.put(keyFor(logicalAddress),issued);
      return observe(input,issued,answer.data.writeProof,{...resendOptions,...(awaitInclusion?{watch:lateWriteWatch(issued.issuedAt,authorize)}:{})});
    };
    // The operator may take minutes to answer, so no lock is held while the approval is asked: the intent is prepared and
    // stored under the locks, which are taken again for the issue, whose checks find any change made meanwhile.
    const prepared=await journal.withWalletLock(approvalQueueKey,()=>underPublicationLocks(logicalAddress,prepare));
    if(Object.hasOwn(prepared,'answer')) return prepared.answer;
    const ahead=await runAheadOperation({operationId:keyFor(logicalAddress),operationClass,currentAuthorization},
      ()=>wallet.approveAhead(createWalletRequest(prepared.transaction),authorizeSigning?{authorize:authorizeSigning}:undefined));
    try { return await journal.withWalletLock(approvalQueueKey,()=>underPublicationLocks(logicalAddress,()=>issue(ahead,prepared))); }
    finally { await ahead.approval?.release(); }
  }
  // observe's watch for a CREATE the wallet answered for at issuedAt: its late-write wait, judged by the exclusion rule
  // of that exact signed CREATE.
  function lateWriteWatch(issuedAt,authorize) {
    return (first,hash,projection,readBack)=>watchLateWrite({first,readBack,issuedAt,now,sleep,authorize,
      excluded:createWriteExclusionRule({hash,nonce:projection.content.nonce,readRpc:(path,body,limits)=>sourceCapability.readRpc(path,body,limits),readAccountNonce:accountNonceSnapshot})});
  }
  // options.resend (default false): a read is passive. It reads the chain back and
  // never rebroadcasts the retained CREATE or records a resend. true sends the
  // retained CREATE's original bytes again, once, and only with
  // options.authorizeResend: the caller's own check (a function), asked right
  // before the send, that must answer exactly true. A non-boolean resend, or a
  // resend with no check, is refused before anything is read.
  async function read({logicalAddress,artifact,artifactKind,writer=claim,verifier=writer,deliveryBinding,fresh=false},{resend=false,authorizeResend}={}) {
    const refusal=resendOptionsRefusal({resend,authorizeResend});
    if(refusal) return refusal;
    if(writer!==claim || !artifactValid(artifactKind,artifact,writer,verifier,vetMode)) return {status:'rejected',reason:'demo read scope differs'};
    authorizeJob(artifactKind,artifact?.jobId);
    return journal.withWalletLock(keyFor(logicalAddress),async()=>{
      const retained=await journal.get(keyFor(logicalAddress));
      if(!retained) return noIntentAbsence(logicalAddress);
      const input={logicalAddress,artifact:clone(artifact),artifactKind,writer,receiptContentHash:contentHash(artifact),...(verifier!==writer?{verifier}:{}),...(deliveryBinding?{deliveryBinding:clone(deliveryBinding)}:{})};
      if(retained.inputHash!==exactHash(input)){refusalProof('immutable-scope-conflict',logicalAddress,retained.inputHash,exactHash(input));return {status:'rejected',reason:'retained demo CREATE scope differs'};}
      authorizeRetained(retained);
      if(await signedNothing(logicalAddress,retained)) return provenUnsignedAbsence(retained.stage==='closing'?CLOSING_ABSENT:UNSIGNED_ABSENT);
      if(retained.stage==='closing') return {status:'absent',reason:CLOSING_ABSENT};
      return observe(input,retained,undefined,{fresh,resend,authorizeResend});
    });
  }
  // publish stores its intent before it asks the wallet to sign anything, and
  // this read holds the address's lock, so an address with no intent row (and
  // no signed CREATE retained anywhere for it) was never asked of the wallet:
  // the proven absence a held native Deliverable needs to be asked again.
  async function noIntentAbsence(logicalAddress) {
    return (await snapshot()).addresses.has(logicalAddress) ? {status:'absent',reason:NO_INTENT_ABSENT} : provenUnsignedAbsence(NO_INTENT_ABSENT);
  }
  // Passive: whether this seller's journal retains a CREATE intent for the
  // address. No readback, resend or write, and nothing is authorized by it.
  async function hasIntent(logicalAddress) {
    return Boolean(await journal.get(keyFor(logicalAddress)));
  }
  // options.resend and options.authorizeResend as for read: by default a passive
  // readback, no rebroadcast.
  async function readRetained({logicalAddress,artifactKind,writer=claim,fresh=false,proofOfNoIntent=false},{resend=false,authorizeResend}={}) {
    const refusal=resendOptionsRefusal({resend,authorizeResend});
    if(refusal) return refusal;
    if(writer!==claim || !kinds.has(artifactKind) || typeof proofOfNoIntent!=='boolean') return {status:'rejected',reason:'demo retained read scope differs'};
    authorizeJob(artifactKind,logicalAddress.split(':')[2]);
    return journal.withWalletLock(keyFor(logicalAddress),async()=>{
      const retained=await journal.get(keyFor(logicalAddress));
      if(!retained) return proofOfNoIntent?noIntentAbsence(logicalAddress):{status:'absent',reason:'no seller-owned demo CREATE intent'};
      if(retained.input?.artifactKind!==artifactKind || retained.input?.writer!==writer || retained.input?.logicalAddress!==logicalAddress){refusalProof('immutable-scope-conflict',logicalAddress,retained.inputHash);return {status:'rejected',reason:'retained demo CREATE scope differs'};}
      authorizeRetained(retained);
      // After the access check, before any proof, readback or send: a Vet intent kept under the other mode is refused, never read, resent, resumed or proven unsigned.
      if(!retainedValidInVetMode(retained)) return {status:'rejected',reason:'retained demo CREATE is not valid in this anchor\'s Vet mode'};
      // As read: only an exact 'closing' row reads as the proven absence (the
      // context route resumes a step a shutdown cut only from that proof).
      if(await signedNothing(logicalAddress,retained)) return provenUnsignedAbsence(retained.stage==='closing'?CLOSING_ABSENT:UNSIGNED_ABSENT);
      if(retained.stage==='closing') return {status:'absent',reason:CLOSING_ABSENT};
      return observe(clone(retained.input),retained,undefined,{fresh,resend,authorizeResend});
    });
  }
  // The original public signed CREATE of one of this seller's own verified
  // writes, offered to a buyer only as bytes it authenticates on chain itself.
  // Local lookup only: no read, wallet request or journal write. Like every
  // other retained read, the buyer-access check comes first; a refusal offers nothing.
  async function retainedSignedCreate({logicalAddress,artifactKind}) {
    if(!kinds.has(artifactKind)) return null;
    keyFor(logicalAddress);
    try { authorizeJob(artifactKind,logicalAddress.split(':')[2]); } catch { return null; }
    const retained=await journal.get(keyFor(logicalAddress));
    if(retained?.stage!=='verified' || retained.input?.artifactKind!==artifactKind || retained.input?.writer!==claim || retained.input?.logicalAddress!==logicalAddress
      || !projectionAuthentic(retained.signedProjection,{transactionRef:{value:retained.hash}})) return null;
    try { authorizeRetained(retained); } catch { return null; }
    return structuredClone(retained.signedProjection);
  }
  // A projection is caller data until it authenticates locally: its content is
  // JSON within one signed CREATE's size, its hash is the hash of that content,
  // the seller signed that hash, and the receipt names that transaction. Only
  // then may its job and kind choose the access check.
  const projectionContentText=(content)=>{
    if(content===null || typeof content!=='object') return null;
    try { return JSON.stringify(boundedResolutionValue(content,{maxBytes:SIGNED_CREATE_MAX_BYTES,maxValues:8192,maxDepth:32,maxListEntries:4096})); } catch { return null; }
  };
  const projectionWithinBudget=projection=>{
    try { boundedResolutionValue(projection,{maxBytes:SIGNED_PROJECTION_MAX_BYTES,maxValues:8192,maxDepth:34,maxListEntries:4096});return true; } catch { return false; }
  };
  // demosdk 4.0.18 sign/GCRGeneration duplicates the CREATE and its metadata.
  // Long OS strings also cover fee byte overhead after the denomination fork.
  const sdkSignedCandidate=transaction=>{
    const content=clone(transaction.content),op=content.data[1],amount='9007199254740991000000000',from=content.from_ed25519_address;
    content.amount='0';content.transaction_fee={network_fee:amount,rpc_fee:amount,additional_fee:'0',rpc_address:null};
    content.gcr_edits=[{type:'balance',operation:'remove',isRollback:false,account:from,txhash:'',amount},
      {type:'storageProgram',target:op.storageAddress,isRollback:false,txhash:'',context:{operation:'CREATE_STORAGE_PROGRAM',sender:from,data:{variables:op,metadata:op.metadata}}},
      {type:'balance',account:from,operation:'remove',amount,txhash:'',isRollback:false},{type:'nonce',operation:'add',account:from,amount:1,txhash:'',isRollback:false}];
    return {...transaction,content,hash:'0'.repeat(64),signature:{type:'ed25519',data:'0x'+'0'.repeat(128)}};
  };
  const projectionShapeAdmitted=p=>projectionWithinBudget(p)&&HASH.test(p?.hash ?? '')&&projectionContentText(p.content)!==null;
  const projectionAuthentic=(projection,receipt)=>{
    if(!projectionShapeAdmitted(projection)) return false;
    const text=projectionContentText(projection.content);
    return text!==null && sha256Hex(text)===projection.hash
      && projection.signature?.type==='ed25519' && verifyDemosSignature({address:owner,message:selectedTransactionMessage(projection.hash),signature:projection.signature.data})
      && receipt.transactionRef.value===projection.hash;
  };
  async function verifyReceipt({logicalAddress,artifact,artifactKind,receipt,writer=claim,verifier=writer,signedProjection,deliveryBinding,fresh=false,passive=false},{onIndeterminate}={}) {
    // The request itself is checked first, with no read: this anchor's writer, an artifact of a kind it publishes in that writer's signed shape,
    // and a receipt naming a transaction hash.
    if(writer!==claim || !kinds.has(artifactKind) || !artifactValid(artifactKind,artifact,claim,verifier,vetMode) || !HASH.test(receipt?.transactionRef?.value ?? '')) return 'invalid';
    // A passive check answers every read it cannot make or trust 'indeterminate', and says why.
    const passively=passive&&passiveReader!==null,leftOpen=error=>{if(!passively) throw error;onIndeterminate?.(error);return 'indeterminate';};
    const projection=signedProjection ?? await publicProjection(receipt.transactionRef.value).catch(error=>{leftOpen(error);return null;});
    const requestJob=artifact?.jobId ?? `listing:${artifact?.listingId}`;
    if(!projection) { authorizeJob(artifactKind,requestJob); return 'indeterminate'; }
    if(!projectionAuthentic(projection,receipt)) return 'invalid';
    // Authorize the signed transaction's own job before the cache, the binder or the receipt reader; a request naming another job or kind
    // than that transaction is invalid without any read.
    const bound=createBinding(projection);
    authorizeJob(bound.artifactKind,bound.jobId);
    if(bound.artifactKind!==artifactKind || bound.jobId!==requestJob) return 'invalid';
    const input={logicalAddress,artifact:clone(artifact),artifactKind,writer,receiptContentHash:contentHash(artifact),...(verifier!==writer?{verifier}:{}),...(deliveryBinding?{deliveryBinding:clone(deliveryBinding)}:{})};
    const cacheable=cachedKinds.has(artifactKind),cacheKey=cacheScope(input,projection,receipt);
    if(cacheable&&!fresh&&immutable.get(cacheKey)){await sourceCapability.observeBinding();return 'valid';}
    const request={receipt,logicalAddress,artifact,expectedWriter:writer,artifactKind,...(deliveryBinding?{deliveryBinding}:{}),receiptContentHash:contentHash(artifact),signedProjection:projection};
    const verdict=await (passively?passiveVerdict(request,{onIndeterminate}).catch(leftOpen):reader.verifyReceipt(request,{onIndeterminate}));
    if(cacheable&&verdict==='invalid') immutable.delete(cacheKey);
    return verdict;
  }
  const resumeParts={observeSource,journal,keyFor,claim,owner,pins:sourceCapability.pins,kinds,signRpc,underPublicationLocks,authorizeRetained,retainedValidInVetMode,signedNothing,retainedHash,publicProjection,projectionAuthentic,createBinding,qualify,withheldReopen,runCreate,lane:SELLER_WALLET_LANE,observe,lateWriteWatch,now,approvedCreateRequests,approveRecorded:wallet.approveRecorded,releaseRecordedUnsent:wallet.releaseRecordedUnsent,resumeGateKey:approvalQueueKey,approvalQueue:(work)=>journal.withWalletLock(approvalQueueKey,work)};
  resumeParts.reconcileApprovals=()=>reconcileApprovals?.(request=>retainedApprovalIncluded(resumeParts,request));
  return Object.freeze({reconcileApprovals:()=>resumeParts.approvalQueue(resumeParts.reconcileApprovals),source:'dacs-devnet-demo-native-artifacts/v1',authority:sourceCapability.demoArtifactPublication.authority,writer:claim,vetMode,publish,read,readRetained,retainedSignedCreate,hasIntent,verifyReceipt,
    resumeRetained:(request)=>resumeRetainedCreate(resumeParts,request),withheldCreates:(request)=>withheldCreatesOf(resumeParts,request)});
}
