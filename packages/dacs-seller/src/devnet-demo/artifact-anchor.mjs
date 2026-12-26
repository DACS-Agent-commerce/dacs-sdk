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
// wallet; a lost operator CREATE may resend its original bytes, one growing gap after the last
// try, but only when the caller asks for it and its own authorization check, asked again right
// before the send, says yes. Reads never resend by default. Once the chain proves that another
// transaction used its account number, so that it can never land, the wallet is free and publish
// replaces it once (the new intent's `supersedes`) and asks the wallet for one new signature. Such
// a read answers `rejected`, marked dead (deadRefusedCreate), so a caller with the
// authority to write publishes it again.
import { isNativeDeliveryEvidence } from '../dacs/delivery-evidence.mjs';
import { deadRefusedCreate, isDeadRefusedCreate, provenUnsignedAbsence } from '../dacs/native-dem-delivery-consumer.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteRpcSigner } from './storage-write-recovery.mjs';
import { operatorBuyerAccessConfig } from './buyer-access.mjs';
import { OPERATOR_CLOSING } from './operator-approval.mjs';
import { runAheadOperation } from './create-operation.mjs';
import { keepVetCleanupReads } from './vet-cleanup-read.mjs';
import { ARTIFACT_SEPARATORS, FINALITY_COMMITMENT_SEPARATOR, signedBytes, canonicalize, sameCanonicalClaimIdentity, contentHash,
  isCompositeVerificationRecord, isFinalityCommitmentRecord, isCanonicalJobId, logicalToStorageProgramName, sha256Hex, sellerFulfilmentVetModeOf, SELLER_FULFILMENT_VET_MODES } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2TxRef } from '../dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { createAnchorProjectionChecker, indexKeptSignatureDomains, keptCreates, projectionShapeAdmitted, sdkSignedCandidate } from './artifact-projection-check.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { retainedApprovalIncluded, resumeRetainedCreate, unsignedProofOf, withheldCreatesOf } from './retained-resume.mjs';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { resumeRouteKinds } from '../dacs/explicit-resume.mjs';
export { LISTING_RESUME_ACTION, refusedBeforeRegister } from './retained-resume.mjs';
import { RELEASE_NOT_ALLOWED, createRetainedCreateRecovery, operationOf, recoveryKeyOf, signedHashOf } from './retained-create-recovery.mjs';
import { artifactRowSuppression, blockingSourceRows, isBlockingWalletLaneRow, isReleasedRow } from './wallet-lane-hold.mjs';
import { DEVNET_AGREEMENT_PROFILE, DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES, isDevnetDemoTransport } from '../dacs/devnet-source.mjs';

const clone=(v)=>JSON.parse(canonicalize(v));
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const exactHash=(v)=>sha256Hex(canonicalize(v));
// A retained intent names one publication target. A retry that provably signed
// nothing may re-stamp the artifact's provisional time, but the address, kind,
// writer, verifier and delivery binding stay immutable.
const publicationScope=(input)=>canonicalize({logicalAddress:input?.logicalAddress??null,artifactKind:input?.artifactKind??null,writer:input?.writer??null,verifier:input?.verifier??null,deliveryBinding:input?.deliveryBinding??null});
// The fields the seller stamps again on each attempt, with the signature over them. Only these may differ when a released
// CREATE is replaced; every other artifact field, and every other kind, must match the released intent exactly.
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
const CREATE_RELEASED='another transaction used the account number of the original demo CREATE, so it can never land';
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
// The search of the wallet's history for the transaction that used a lost CREATE's nonce: rows of a page, pages, and the time for all.
const RELEASE_SEARCH=Object.freeze({limit:20,pages:25,timeoutMs:60_000});
// A readback of a CREATE that can never land: the chain proved that the named other transaction used its nonce.
const released=(answer)=>answer?.disposition==='failed' && answer.resolved===true && HASH.test(answer.consumedByHash ?? '');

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
  // A replacement intent names the dead CREATE it supersedes: that CREATE no
  // longer counts for its address and its lane is released like a refused one.
  const {superseded,rejected}=artifactRowSuppression(walletRows);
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
  return {classify,live,addresses,addressHashes,sourceRows,walletRows,keptDomains:indexKeptSignatureDomains(sourceRows,walletRows),superseded,rejected,projection:hash=>{const text=projections.get(hash);return text?JSON.parse(text):null;}};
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
// resends of a retained CREATE run inside it; a TypeError without it. A read that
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
function assembleArtifactAnchor({sourceCapability,journal,walletFactory,network,signer,buyerAccess=null,now=()=>Date.now(),vetMode:vetModeOption,binding,observeIdentity,runCreate,stopped,qualify,withheldReopen,approvedCreateRequests=null,reconcileApprovals=null,journalRoom=null,passiveSource=null,readNetworkInfo=null,domainLatch},ports={}) {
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
  const authorizeRetained=(retained,authorize=authorizeJob)=>{const binding=createBinding(retained?.transaction);authorize(binding.artifactKind,binding.jobId);};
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
  const checker=createAnchorProjectionChecker({owner,sourceCapability,readNetworkInfo,domainLatch,readsNode:readNetworkInfo!==null||isDevnetDemoTransport(sourceCapability)||Boolean(activeRig())});
  const projectionAuthentic=(projection,receipt,options)=>checker.projectionAuthentic(projection,receipt,options);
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
  const snapshot=async()=>{const state=publicationSnapshot(await sourceCapability.journal.entries(),await journal.entries());checker.rememberKeptDomains(state.keptDomains);return state;};
  // The reader's `isKept` for a signed CREATE, answered from this seller's own two journals.
  const keptBy=keptCreates(async()=>{const {sourceRows,walletRows}=await snapshot();return [...sourceRows,...walletRows];});
  const signedNothing=async(address,row)=>(await snapshot()).classify(address,row)==='unsigned'&&!(await signedHashOf(sourceCapability.journal,{pins:sourceCapability.pins,owner,operationId:operationOf(keyFor(address),row?.supersedes).operationId}));
  const hasOperationHistory=async(operationId)=>{
    try {
      const rows=await sourceCapability.journal.entries(),lanes=new Map([[nativeWalletLaneKey(sourceCapability.pins,owner),[]]]);
      for(const row of rows){
        const [k]=row;if(!k.startsWith('eb/'))continue;
        const s=k.indexOf('/',3),enc=s>3?k.slice(3,s):'',lane=enc?decodeURIComponent(enc):'';
        if(!lane||encodeURIComponent(lane)!==enc)throw new TypeError(`invalid history key ${k}`);
        if(!lanes.has(lane))lanes.set(lane,[]);lanes.get(lane).push(row);
      }
      for(const [lane,batch] of lanes){const recs=await createEffectHistoryReader({entries:async()=>batch}).readOperation({lane,operationId});for(const r of recs)if(r.state==='signed'){const b=typeof r.bytes==='string'?Buffer.from(r.bytes,'base64'):null;const p=b&&b.toString('base64')===r.bytes&&sha256Hex(b)===r.artifactHash?JSON.parse(b.toString('utf8')):null;if(!p||typeof p!=='object'||Array.isArray(p))throw new TypeError('invalid signed history record');}if(recs.length>0)return true;}
      return false;
    } catch(cause) { throw Object.assign(new Error('it is unknown whether this operation has a dispatch history; nothing was signed',{cause}),{code:'indeterminate'}); }
  };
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
    if(!rpcEnvelope(response,200,activeRig()?extra=>extra===null || extra==='':null) || snapshot.nonce===null) fail('indeterminate','seller nonce is unavailable');
    return snapshot;
  }
  const accountNonce=async()=>(await accountNonceSnapshot()).nonce;
  async function createReferenceBlock() {
    let answer;
    try { answer=await resolveWithDeadline(limits=>sourceCapability.readRpc('/',{method:'nodeCall',params:[{message:'getLastBlockNumber',data:{}}]},limits),NONCE_READ_LIMITS); }
    catch(cause) { throw Object.assign(new Error('seller CREATE reference block read failed',{cause}),{code:'indeterminate'}); }
    if(!rpcEnvelope(answer,200,extra=>extra===null || extra==='') || !Number.isSafeInteger(answer.response) || answer.response<0) fail('indeterminate','seller CREATE reference block is unavailable');
    return answer.response;
  }
  async function liveSourceRows() {
    const sourceRows=await sourceCapability.journal.entries();
    const state=publicationSnapshot(sourceRows,await journal.entries());
    return state.live(sourceRows).filter(([,row])=>!state.rejected(row)&&!isReleasedRow(row));
  }

  // Keeps why the lost CREATE `hash` still holds the wallet, for the status command and the next refusal; the rest of its recovery row stays.
  const keepReason=(hash,projection,reason)=>journal.withWalletLock(recoveryKeyOf(hash),async()=>{
    const prior=await journal.get(recoveryKeyOf(hash));
    await journal.put(recoveryKeyOf(hash),prior?{...prior,reason}:{stage:'held',projectionHash:exactHash(projection),reason});
  });
  // Frees the wallet from the lost CREATE `hash` once another transaction used its nonce. Answers null while that nonce is free. Else its
  // bytes are never sent again: it answers the released readback, or `observed` once the reason of the hold is kept. The history only names
  // a transaction; the source proves from the chain that it used the nonce, and saves that before it answers. A journal error is thrown.
  async function releaseIfNonceUsed(hash,projection,observed) {
    const {type,nonce}=projection?.content ?? {};
    if(observed.disposition==='failed' && observed.resolved===false && projection) { await keepReason(hash,projection,'failed_in_block'); return observed; }
    if(observed.disposition!=='pending' || type!=='storageProgram' || !Number.isSafeInteger(nonce)) return null;
    let reason='number_used_read_failed';
    try {
      if(await accountNonce()<nonce) return null;
      if(!Number.isSafeInteger(observed.tries?.count)) reason=RELEASE_NOT_ALLOWED;
      else {
        const found=await resolveWithDeadline(({signal,limit,pages})=>sourceCapability.chainReader().findTransferAtNonce(owner,nonce,{limit,pages,signal}),RELEASE_SEARCH);
        const answer=found.status==='found'&&found.hash!==hash?await sourceCapability.binding({phase:'readback',address:owner,hash,consumedByHash:found.hash}):null;
        if(released(answer)) return answer;
        reason=answer?'number_used_proof_refused':found.hash===hash?'write_seen_in_history':'number_used_other_not_found';
      }
    } catch(error) {
      for(let cause=error;cause;cause=cause.cause) if(String(cause.code).startsWith('journal')) throw error;
      if(['readback_unverified','invalid_params'].includes(error?.code)) reason='number_used_proof_refused';
    }
    await keepReason(hash,projection,reason);
    return observed;
  }

  // release: a CREATE whose nonce another transaction used is released, or held with the reason (releaseIfNonceUsed), and never
  // resent. Every read that may resend does this first.
  // A resend is off unless asked for, and then only after authorizeResend (the
  // caller's own check, asked under the recovery lock right before the resend is
  // recorded) answers exactly true. Anything else sends nothing and records nothing;
  // a throw from it reaches the caller with its cause. While the host's stop check
  // answers stopped, or the kit's guard is off, the read answers its readback and
  // resends nothing, and the resend's recovery id is queued as suspended
  // (retained-create-recovery.mjs).
  async function observeSource(hash,projection,writeProof,{resend=false,release=resend,authorizeResend,currentAuthorization=authorizeResend}={}) {
    if(resend&&typeof authorizeResend!=='function')fail('invalid','a resend needs the caller\'s authorization check');
    const observed=await sourceCapability.binding({phase:'readback',address:owner,hash,...(writeProof?{writeProof}:{})});
    const settled=release?await releaseIfNonceUsed(hash,projection,observed):null;
    if(settled) return settled;
    if(!await recovery.resendIfEligible(hash,projection,observed,{resend,authorizeResend,currentAuthorization})) return observed;
    return sourceCapability.binding({phase:'readback',address:owner,hash});
  }
  // The one place a retained CREATE is sent again: its exact stored bytes, only from an active read, when the transport says it is due.
  const recovery=createRetainedCreateRecovery({journal,sourceCapability,runCreate,stopped,qualify,signRpc,claim,keyFor,lane:SELLER_WALLET_LANE,now,
    projectionAuthentic:(projection,receipt)=>projectionAuthentic(projection,receipt)});

  // The lane reconcilers' own resend of another job's lost write (named
  // exception closed-access-resend, below): no caller check applies. A publish
  // with resend: false sends none, and still releases a CREATE whose nonce was used.
  const laneResend={resend:true,release:true,authorizeResend:()=>true};
  async function reconcilePriorSourceLane(resend) {
    const pending=blockingSourceRows(await sourceCapability.journal.entries(),await journal.entries(),{owner,includeProvenOnChainFailure:true}).map(([,value])=>value).filter((value)=>!isReleasedRow(value));
    const hashes=new Set(pending.map((value)=>value.hash).filter((value)=>typeof value==='string'&&value.length>0));
    if(hashes.size>1) fail('indeterminate','more than one retained seller source transaction requires readback');
    if(hashes.size===1){
      // Named exception (closed-access-resend): an unchanged resend may finish
      // another job's lost write after access closed.
      // It adds no transaction signature, approval or nonce; refusing it would
      // fence this lane. The source reports it (operator.mjs logs it).
      const hash=[...hashes][0],observed=await observeSource(hash,await publicProjection(hash),undefined,{...laneResend,resend});
      if(observed.disposition!=='included'&&!released(observed)) fail('indeterminate',`the retained seller source transaction requires readback (${observed.disposition})${await recovery.waitsFor(hash,observed)}`);
    }
  }

  // The wallet overwrites its accepted row: keep every signed CREATE in its artifact intent before another request. Only started
  // rows need readback before releasing the lane; accepted rows are never resent, a refused one is while its nonce is free.
  // A released or superseded hash skips only the artifact-lock step (this publish holds it, or the replacement owns the address).
  async function reconcilePriorWalletLane(releasedHash,resend) {
    const state=await snapshot();
    for(const [key,value] of state.walletRows.filter(([key,value])=>key.startsWith('demo/wallet/')&&value?.signedTransaction?.content?.from===owner)){
      const projection=state.projection(value.hash),address=projection?.content?.data?.[1]?.metadata?.logicalAddress;
      if(!projection||!projectionAuthentic(projection,{transactionRef:{value:value.hash}})||canonicalize(projection)!==canonicalize(value.signedTransaction)) fail('indeterminate','the retained seller wallet CREATE differs from its original public projection');
      const skipped=(releasedHash&&value.hash===releasedHash)||state.superseded.has(value.hash);
      if(!skipped) await journal.withWalletLock(keyFor(address),async()=>{
        const retained=await journal.get(keyFor(address));
        if(!retained||canonicalize(retained.transaction.content.data)!==canonicalize(projection.content.data)) fail('indeterminate','the retained wallet CREATE has no matching artifact intent');
        if(retained.hash&&retained.hash!==value.hash) fail('indeterminate','the retained artifact intent names another signed CREATE');
        if(!retained.signedTransaction) await journal.put(keyFor(address),{...retained,hash:value.hash,signedTransaction:projection});
      });
      if(!isBlockingWalletLaneRow(key,value)||value.stage!=='broadcast-started') continue;
      const observed=await observeSource(value.hash,projection,undefined,skipped?{release:true}:{...laneResend,resend});
      if(observed.disposition!=='included'&&!released(observed)) fail('indeterminate',`the retained seller wallet CREATE requires readback (${observed.disposition})${await recovery.waitsFor(value.hash,observed)}`);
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
    return hashes?.size===1?[...hashes][0]:hashes?null:undefined; // undefined: no signed bytes are kept; null: those of more than one CREATE
  }
  // watch (optional): the late-write wait of a CREATE publish sent (awaitInclusion). It gets the first readback and
  // reads again passively (never a resend) while that is pending; its answer replaces the readback.
  async function observe(input,retained,writeProof,{fresh=false,resend=false,release=resend,authorizeResend,currentAuthorization,watch}={}) {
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
    if(!projectionAuthentic(projection,{transactionRef:{value:hash}},{domain:checker.domainFromRow(retained,hash)})) return {status:'indeterminate',reason:'the original public signed CREATE does not authenticate',noResend:true};
    // The adopted hash and bytes are saved before an active read may send them again. A passive read keeps them local until the
    // authenticated inclusion below saves them, so a pending or failed read leaves the journal as it was.
    if(!retained.signedTransaction) {retained={...retained,hash,signedTransaction:projection};if(resend)await journal.put(keyFor(input.logicalAddress),retained);}
    const cacheable=cachedKinds.has(input.artifactKind),cacheKey=cacheScope(input,projection,retained.receipt ?? null);
    const cached=cacheable&&!fresh?immutable.get(cacheKey):null;
    if(cached){await sourceCapability.observeBinding();return cached;}
    let included=await observeSource(hash,projection,writeProof,{resend,release,authorizeResend,currentAuthorization});
    if(watch) included=await watch(included,hash,projection,()=>observeSource(hash,projection,writeProof,{resend:false}));
    // A replacement is never replaced again: publish asks for one new signature once.
    if(released(included)) return retained.supersedes?{status:'rejected',reason:`${CREATE_RELEASED}; a replacement is not replaced again`,noResend:true}:deadRefusedCreate(CREATE_RELEASED);
    if(included.disposition!=='included') return {status:'indeterminate',reason:`the original demo CREATE has no authenticated inclusion readback (${included.disposition}: ${included.reason ?? included.error ?? 'no reason'})${included.tries?await recovery.waitsFor(hash,included):''}`,noResend:true};
    const own={signedProjection:projection,isKept:keptBy(projection,input.logicalAddress)};
    const record=await reader.read(input.logicalAddress,{expectedWriter:claim,expectedArtifactKind:input.artifactKind,...(input.deliveryBinding?{expectedDeliveryBinding:input.deliveryBinding}:{}),...own});
    if(record.status!=='present' || canonicalize(record.artifact)!==canonicalize(input.artifact) || record.receipt.contentHash!==input.receiptContentHash) {
      if(cacheable) immutable.delete(cacheKey);
      if(record.status==='present') refusalProof('authenticated-contradiction',input.logicalAddress,input.receiptContentHash,contentHash(record.artifact));
      fail('invalid','native demo artifact readback differs from the retained intent');
    }
    const verdict=await reader.verifyReceipt({receipt:record.receipt,logicalAddress:input.logicalAddress,artifact:input.artifact,expectedWriter:claim,artifactKind:input.artifactKind,receiptContentHash:input.receiptContentHash,...own});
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
  // refused signed CREATE keeps its nonce too: released or included, its nonce was used, so the RPC is behind. One with no signed
  // bytes reserves nothing.
  async function nextCreateNonce() {
    const current=await accountNonce();
    const prior=await snapshot();
    const owned=prior.live([...prior.sourceRows,...prior.walletRows]).map(([,row])=>[row,[row?.transaction,row?.signedTransaction].filter(tx=>tx?.content?.from===owner).map(tx=>tx.content.nonce)]);
    if(owned.some(([,nonces])=>nonces.some(n=>!Number.isSafeInteger(n)||n<0))) fail('indeterminate','retained seller nonce is invalid');
    const ahead=owned.filter(([,nonces])=>nonces.some(n=>n>current)).map(([row])=>row);
    if(current===Number.MAX_SAFE_INTEGER||ahead.some(row=>!prior.rejected(row))) fail('indeterminate','seller nonce RPC has not caught up with retained CREATEs');
    const [refused]=ahead.flatMap(row=>[row.hash,...(prior.addressHashes.get((row.signedTransaction ?? row.transaction)?.content?.data?.[1]?.metadata?.logicalAddress) ?? [])]).filter(hash=>typeof hash==='string'&&hash);
    if(refused) {
      const seen=await observeSource(refused,prior.projection(refused),undefined,{resend:false});
      fail('indeterminate',seen.disposition==='included'||released(seen)?'seller nonce RPC has not caught up with retained CREATEs':`a refused seller CREATE requires readback (${seen.disposition})`);
    }
    return current+1;
  }
  // Reads the CREATE a replacement supersedes again, right before the replacement is prepared and again before it is signed: it
  // must still be released. Otherwise nothing is asked or signed, and the intent stays askable.
  async function requireStillReleased(supersedes) {
    if(!supersedes) return;
    const seen=await observeSource(supersedes.hash,await publicProjection(supersedes.hash),undefined,{release:true});
    if(!released(seen)) fail('indeterminate',`the CREATE ${supersedes.hash} this write replaces requires readback (${seen.disposition}); nothing was signed`);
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
        // carry it, and only within the same scope: a proven unsigned attempt signed nothing, and a released CREATE can
        // never land, so no immutable intent is left to contradict. A released CREATE's replacement may differ only
        // in the re-stamped fields (RESTAMPED_FIELDS), and in none once the wallet was asked with no answer kept: it may have signed.
        if(!sameInput&&(publicationScope(retained.input)!==publicationScope(input)||retained.supersedes&&(retained.stage==='intent'||!restampedOnly(retained.input,input)))) scopeConflict(logicalAddress,retained,input);
        if(!unsigned) {
          if(!sameInput&&(retained.stage==='verified'||!restampedOnly(retained.input,input))) scopeConflict(logicalAddress,retained,input);
          const watching=awaitInclusion&&retained.stage==='issued'&&lateWriteWatchOpen(retained.issuedAt,now());
          const answer=await observe(retained.input,retained,undefined,{...(watching?{watch:lateWriteWatch(retained.issuedAt,authorize)}:sameInput?resendOptions:{}),release:true});
          if(!isDeadRefusedCreate(answer)) return sameInput?{answer}:scopeConflict(logicalAddress,retained,input);
          supersedes={hash:await retainedHash(input,retained),transaction:clone(retained.transaction)};
        }
      }
      if(!retained&&(await snapshot()).addresses.has(logicalAddress)) return {answer:{status:'indeterminate',reason:'signed CREATE retained without an intent',noResend:true}};
      // A replacement is signed once, also when the process ended before the wallet kept its bytes: nothing more is asked or signed.
      const made=supersedes&&await signedHashOf(sourceCapability.journal,{pins:sourceCapability.pins,owner,operationId:operationOf(keyFor(logicalAddress),supersedes).operationId});
      if(made) return {answer:{status:'indeterminate',reason:`the replacement ${made} was signed and no record says that it was sent; it is not signed again, a person must decide`,noResend:true}};
      authorizeJob(artifactKind,jobId);
      await qualify({phase:'publish'});
      // Another application seam (for example native SettlementEvidence)
      // may have used this same seller/source nonce lane immediately before
      // delivery. Authenticate and release that exact retained transaction;
      // only retained accepted storage bytes can qualify for recovery.
      await reconcilePriorSourceLane(resend);
      await reconcilePriorWalletLane(supersedes?.hash,resend);
      await requireStillReleased(supersedes);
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
      const currentDomain=await checker.readCurrentDomain();
      const intent={stage:'intent',inputHash:exactHash(input),input:clone(input),transaction:clone(transaction),signatureDomain:checker.savedDomainOf(currentDomain),...(supersedes?{supersedes}:{})};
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
      let answer=ahead.answer, issueDomain=checker.domainFromRow(intent);
      if(answer?.error?.code==='sign-authorization-open') {
        await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'sign-authorization-open'});
        return {status:'indeterminate',reason:`sign-authorization-open: ${answer.error.message ?? 'another write holds this wallet nonce'}`.slice(0,240),noResend:true};
      }
      if(ahead.approval) {
        // The pass opens only while the approval hold is current. A hold that a stop ended is left to the pass, whose own stop
        // check refuses it as seller_stopped and records the suspension. The wallet answers its signing hook only for the exact
        // approved bytes, the stored intent was compared above, and the pass checks the operation's authorization last before it signs.
        if(ahead.approval.revision()===null&&stopped()!==true) fail('approval_ask_expired','the approval is no longer current; nothing was signed');
        const recheckedDomain=await checker.readCurrentDomain();
        if(!checker.sameDomain(recheckedDomain,issueDomain)) {
          await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'signature-domain-changed'});
          fail('indeterminate','signature domain changed while approval was pending; nothing was signed');
        }
        issueDomain=recheckedDomain;
        if(await nonceTakenBySource(nonce)||await nextCreateNonce()!==nonce) {
          await journal.put(keyFor(logicalAddress),{...intent,stage:'unsigned',error:'nonce-lane-changed'});
          fail('indeterminate','source wallet nonce lane changed during CREATE reservation');
        }
        await requireStillReleased(intent.supersedes);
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
        const operation=operationOf(keyFor(logicalAddress),intent.supersedes), resumesUnsigned=resumeRouteKinds(DACS_SELLER_HTTP_PATHS.payments).includes(artifactKind)
          &&!(await hasOperationHistory(operation.operationId));
        networkGuard.assertWrite();
        answer=await runCreate({...operation,lane:SELLER_WALLET_LANE,operationClass,currentAuthorization,approvalRef:ahead.approval,resumesUnsigned},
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
      if(!HASH.test(hash ?? '') || !projection || !projectionAuthentic(projection,{transactionRef:{value:hash}},{domain:issueDomain}) || projection.content.from!==owner || canonicalize(projection.content.data?.[1]?.data)!==canonicalize(value)) {
        await journal.put(keyFor(logicalAddress),{...intent,stage:'issued',error:'wallet-answer-unbound'});
        return {status:'indeterminate',reason:'wallet answer has no matching retained signed CREATE',noResend:true};
      }
      checker.rememberSavedDomain(hash,intent.signatureDomain);
      const issued={...intent,stage:'issued',hash,issuedAt:now()};
      await journal.put(keyFor(logicalAddress),issued);
      return observe(input,issued,answer.data.writeProof,{...resendOptions,...(awaitInclusion?{watch:lateWriteWatch(issued.issuedAt,authorize)}:{})});
    };
    // The operator may take minutes to answer, so no lock is held while the approval is asked: the intent is prepared and
    // stored under the locks, which are taken again for the issue, whose checks find any change made meanwhile.
    const prepared=await journal.withWalletLock(approvalQueueKey,()=>underPublicationLocks(logicalAddress,prepare));
    if(Object.hasOwn(prepared,'answer')) return prepared.answer;
    const {operationId}=operationOf(keyFor(logicalAddress),prepared.intent.supersedes);
    const ahead=await runAheadOperation({operationId,operationClass,currentAuthorization},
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
  // retained CREATE's original bytes again when they are due, and only with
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
  const readRetained=(input,options)=>readRetainedUnder(authorizeJob,input,options);
  // authorizeAccess(artifactKind, jobId) throws for a job this read may not answer: authorizeJob, or the Vet cleanup reader's check of its row.
  async function readRetainedUnder(authorizeAccess,{logicalAddress,artifactKind,writer=claim,fresh=false,proofOfNoIntent=false},{resend=false,authorizeResend}={}) {
    const refusal=resendOptionsRefusal({resend,authorizeResend});
    if(refusal) return refusal;
    if(writer!==claim || !kinds.has(artifactKind) || typeof proofOfNoIntent!=='boolean') return {status:'rejected',reason:'demo retained read scope differs'};
    authorizeAccess(artifactKind,logicalAddress.split(':')[2]);
    return journal.withWalletLock(keyFor(logicalAddress),async()=>{
      const retained=await journal.get(keyFor(logicalAddress));
      if(!retained) return proofOfNoIntent?noIntentAbsence(logicalAddress):{status:'absent',reason:'no seller-owned demo CREATE intent'};
      if(retained.input?.artifactKind!==artifactKind || retained.input?.writer!==writer || retained.input?.logicalAddress!==logicalAddress){refusalProof('immutable-scope-conflict',logicalAddress,retained.inputHash);return {status:'rejected',reason:'retained demo CREATE scope differs'};}
      authorizeRetained(retained,authorizeAccess);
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
      || !projectionAuthentic(retained.signedProjection,{transactionRef:{value:retained.hash}},{domain:checker.domainFromRow(retained,retained.hash)})) return null;
    try { authorizeRetained(retained); } catch { return null; }
    return structuredClone(retained.signedProjection);
  }
  const verifyReceipt=(input,options)=>verifyReceiptUnder(authorizeJob,input,options);
  async function verifyReceiptUnder(authorizeAccess,{logicalAddress,artifact,artifactKind,receipt,writer=claim,verifier=writer,signedProjection,deliveryBinding,fresh=false,passive=false},{onIndeterminate}={}) {
    // The request itself is checked first, with no read: this anchor's writer, an artifact of a kind it publishes in that writer's signed shape,
    // and a receipt naming a transaction hash.
    if(writer!==claim || !kinds.has(artifactKind) || !artifactValid(artifactKind,artifact,claim,verifier,vetMode) || !HASH.test(receipt?.transactionRef?.value ?? '')) return 'invalid';
    // A passive check answers every read it cannot make or trust 'indeterminate', and says why.
    const passively=passive&&passiveReader!==null,leftOpen=error=>{if(!passively) throw error;onIndeterminate?.(error);return 'indeterminate';};
    const ownProjection=await publicProjection(receipt.transactionRef.value).catch(error=>{leftOpen(error);return null;});
    const projection=signedProjection ?? ownProjection;
    const requestJob=artifact?.jobId ?? `listing:${artifact?.listingId}`;
    if(!projection) { authorizeAccess(artifactKind,requestJob); return 'indeterminate'; }
    const isKept=keptBy(projection,logicalAddress);
    const projVerdict=await checker.verifyReceiptProjection({projection,receipt,isKept},{onIndeterminate});
    if(projVerdict!=='valid') return projVerdict;
    // Authorize the signed transaction's own job before the cache, the binder or the receipt reader; a request naming another job or kind
    // than that transaction is invalid without any read.
    const bound=createBinding(projection);
    authorizeAccess(bound.artifactKind,bound.jobId);
    if(bound.artifactKind!==artifactKind || bound.jobId!==requestJob) return 'invalid';
    const input={logicalAddress,artifact:clone(artifact),artifactKind,writer,receiptContentHash:contentHash(artifact),...(verifier!==writer?{verifier}:{}),...(deliveryBinding?{deliveryBinding:clone(deliveryBinding)}:{})};
    const cacheable=cachedKinds.has(artifactKind),cacheKey=cacheScope(input,projection,receipt);
    if(cacheable&&!fresh&&immutable.get(cacheKey)){await sourceCapability.observeBinding();return 'valid';}
    const request={receipt,logicalAddress,artifact,expectedWriter:writer,artifactKind,...(deliveryBinding?{deliveryBinding}:{}),receiptContentHash:contentHash(artifact),signedProjection:projection,isKept};
    const verdict=await (passively?passiveVerdict(request,{onIndeterminate}).catch(leftOpen):reader.verifyReceipt(request,{onIndeterminate}));
    if(cacheable&&verdict==='invalid') immutable.delete(cacheKey);
    return verdict;
  }
  const resumeParts={observeSource,journal,keyFor,claim,owner,pins:sourceCapability.pins,kinds,signRpc,underPublicationLocks,authorizeRetained,retainedValidInVetMode,signedNothing,snapshot,retainedHash,publicProjection,projectionAuthentic,createBinding,qualify,withheldReopen,runCreate,lane:SELLER_WALLET_LANE,observe,lateWriteWatch,now,approvedCreateRequests,approveRecorded:wallet.approveRecorded,releaseRecordedUnsent:wallet.releaseRecordedUnsent,resumeGateKey:approvalQueueKey,approvalQueue:(work)=>journal.withWalletLock(approvalQueueKey,work)};
  resumeParts.reconcileApprovals=()=>reconcileApprovals?.(request=>retainedApprovalIncluded(resumeParts,request));
  const anchor=Object.freeze({reconcileApprovals:()=>resumeParts.approvalQueue(resumeParts.reconcileApprovals),source:'dacs-devnet-demo-native-artifacts/v1',authority:sourceCapability.demoArtifactPublication.authority,writer:claim,vetMode,publish,read,readRetained,retainedSignedCreate,hasIntent,verifyReceipt,readNetworkInfo:checker.readNetworkInfo,
    resumeRetained:(request)=>resumeRetainedCreate(resumeParts,request),withheldCreates:(request)=>withheldCreatesOf(resumeParts,request),unsignedProof:(request)=>unsignedProofOf(resumeParts,request)});
  // Never a member of the anchor. These take no options, so neither can be asked to resend.
  keepVetCleanupReads(anchor,()=>({writer:claim,unsignedProof:(authorize,input)=>unsignedProofOf(resumeParts,input,authorize),readRetained:(authorize,input)=>readRetainedUnder(authorize,input),verifyReceipt:(authorize,input)=>verifyReceiptUnder(authorize,input)}));
  return anchor;
}
