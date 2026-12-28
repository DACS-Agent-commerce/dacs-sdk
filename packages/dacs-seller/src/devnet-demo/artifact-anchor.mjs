import { RESTAMPED_FIELDS, artifactValid, deliveryBindingValid, publicationScope, restampedOnly } from './artifact-publication-input.mjs';
import { boundedResolutionValue, resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { createImmutableReadbacks } from '../util/immutable-readbacks.mjs';
import { reportNativeRefusal } from '../dacs/native-observation-evidence.mjs';
import { lateWriteWatchOpen, watchLateWrite } from './late-write-watch.mjs';
import { createWriteExclusionRule } from './write-exclusion.mjs';
// Application-owned native publication for the real demo composition. Every
// CREATE is produced by the packaged seller wallet and then accepted only
// after an independent source read, original signed projection, and SDK
// portable receipt verification. Before asking again the seller checks both journals and
// the wallet history. A commitment replacement keeps its saved write at the same number
// whenever a wallet request remains possible. A lost operator CREATE may resend its
// original bytes, one growing gap after the last
// try, but only when the caller asks for it and its own authorization check, asked again right
// before the send, says yes. Reads never resend by default. Replacement requires the original
// CREATE's closing proof, an available account number and fresh approval.
// The read marks the proven end for the authorized publisher.
import { deadRefusedCreate, isDeadRefusedCreate, provenUnsignedAbsence } from '../dacs/native-dem-delivery-consumer.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteRpcSigner } from './storage-write-recovery.mjs';
import { operatorBuyerAccessConfig } from './buyer-access.mjs';
import { OPERATOR_CLOSING } from './operator-approval.mjs';
import { runAheadOperation } from './create-operation.mjs';
import { keepVetCleanupReads } from './vet-cleanup-read.mjs';
import { canonicalize, contentHash, isCanonicalJobId, logicalToStorageProgramName, sha256Hex, sellerFulfilmentVetModeOf } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2TxRef } from '../dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { createAnchorProjectionChecker, keptCreates, projectionShapeAdmitted, savedSignatureDomainEntries, sdkSignedCandidate } from './artifact-projection-check.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { checkReleasedApproval, confirmationDue, continueJobCreate, resumeSupersededOriginal, retainedJobCreate } from './job-create-continuation.mjs';
import { reviewPriorWrites } from './prior-source-proofs.mjs';
import { reconcileUnsentNumber } from './kept-unsent-number.mjs';
import { approvalsOf, retainedApprovalIncluded, resumeRetainedCreate, unsignedProofOf, withheldCreatesOf } from './retained-resume.mjs';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_HTTP_PATHS, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { resumeRouteKinds } from '../dacs/explicit-resume.mjs';
import { requestChainCheck } from '../dacs/request-chain-check.mjs';
export { LISTING_RESUME_ACTION, refusedBeforeRegister } from './retained-resume.mjs';
import { MAX_LISTING_CREATES, NEVER_ASKED, RELEASE_NOT_ALLOWED, askedOf, createRetainedCreateRecovery, operationOf, recoveryKeyOf, signedCreateOf, signedHashOf } from './retained-create-recovery.mjs';
import { assertSavedWrite, savedReplacementAnswer, savedReplacementInput, savedWriteTime, signedReplacementReason } from './saved-replacement.mjs';
import { UNSIGNED, judgeSigned } from './signed-judge.mjs';
import { blockingSourceRows, isBlockingWalletLaneRow, isReleasedRow } from './wallet-lane-hold.mjs';
import { broadcastRejected, publicationSnapshot } from './publication-snapshot.mjs';
import { deliverySweep } from './delivery-sweep.mjs';
import { proveCreateEnded } from './create-end-proof.mjs';
import { DEVNET_AGREEMENT_PROFILE, DEVNET_DEMO_ARTIFACT_KIND, DEVNET_DEMO_ARTIFACT_POLICY, isDevnetDemoTransport } from '../dacs/devnet-source.mjs';

const clone=(v)=>JSON.parse(canonicalize(v));
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const exactHash=(v)=>sha256Hex(canonicalize(v));
const HASH=/^[0-9a-f]{64}$/;
// A retained intent that provably signed nothing (see signedNothing) reads as
// a proven absence, so callers publish it again, which asks the wallet again;
// a 'closing' row with a signed CREATE reads as plain absence.
const NO_INTENT_ABSENT='no seller-owned demo CREATE intent';
const UNSIGNED_ABSENT='No signed transaction is retained for this CREATE, so publishing it asks again.';
const CLOSING_ABSENT='A shutdown interrupted this CREATE.';
const CLOSING_UNSIGNED=CLOSING_ABSENT+' '+UNSIGNED_ABSENT;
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
// Only the CREATE's own proof can release it. A record naming another transaction keeps it held.
const released=(answer)=>answer?.disposition==='failed' && answer.resolved===true && answer.neverExecuted===true
  && answer.noResend===true && answer.consumedByHash===undefined && typeof answer.hash==='string' && HASH.test(answer.hash) && Number.isSafeInteger(answer.nonce);
const endedByNumber=(answer)=>answer?.disposition==='failed' && answer.resolved===true && HASH.test(answer.consumedByHash ?? '');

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
// options.withheldReopen: the wallet's {register, reopen, eligibility} for a retained CREATE; a TypeError without them. options.approvedCreateRequests: () => the recorded approved CREATE requests, without which a job's resume refuses; a job's resume asks the wallet view's approveRecorded for a new approval of the matching one.
function assembleArtifactAnchor({sourceCapability,journal,walletFactory,network,signer,buyerAccess=null,now=()=>Date.now(),vetMode:vetModeOption,binding,observeIdentity,runCreate,stopped,qualify,withheldReopen,evidenceResend,approvedCreateRequests=null,reconcileApprovals=null,journalRoom=null,passiveSource=null,readNetworkInfo=null,domainLatch},ports={}) {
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
  const authorizeRetained=(retained,authorize=authorizeJob)=>{
    if(retained?.stage==='expired'&&retained.commitmentClose?.proven&&retained.input?.artifactKind==='FinalityCommitmentRecord') fail('agreement_deadline_passed','the commitment is closed to transmission');
    const binding=createBinding(retained?.transaction);authorize(binding.artifactKind,binding.jobId);
    if(retained?.vetClose) fail('not_resumable','the withheld Vet is closed to transmission');
  };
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
  // The provider keeps its own prefixed lane. CREATE number locks and key-call rows
  // use the artifact journal's shared keys. Preserve the provider's JSON insertion order.
  const storedKey=key=>key===JSON.stringify([network,sourceCapability.pins.chainIdentity,owner]) ? `demo/wallet/${key}` : key;
  const wallet=walletFactory({anchorJournal:{
    entries:journal.entries,
    get:key=>journal.get(storedKey(key)),
    put:(key,value)=>journal.put(storedKey(key),structuredClone(value)),
    withWalletLock:(key,work)=>journal.withWalletLock(storedKey(key),work),
  }});
  if(!wallet || typeof wallet.request!=='function' || typeof wallet.getPublicAccount!=='function' || typeof wallet.getWriteProfile!=='function') throw new TypeError('the packaged seller wallet contract is unavailable');
  const owner=wallet.getPublicAccount()?.address;
  const claim=owner ? `did:demos:agent:${owner.slice(2)}` : null;
  const checker=createAnchorProjectionChecker({owner,sourceCapability,readNetworkInfo,domainLatch,readsNode:readNetworkInfo!==null||isDevnetDemoTransport(sourceCapability)||Boolean(activeRig())});
  const projectionAuthentic=(projection,receipt,options)=>checker.projectionAuthentic(projection,receipt,options);
  const reader=ports.reader ?? createDemosSr2Adapter({rpcUrl:sourceCapability.pins.endpoint,journal:createInMemoryDemosSr2Journal(),sourceCapability,binding,observeIdentity,ownWriter:claim,now,chainCheck:requestChainCheck});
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
  // The transport holds dispatch records. The artifact journal keeps domains on CREATE intents and on transactions with a hash.
  const historyOf=({sourceRows,walletRows})=>[...sourceRows,...walletRows.filter(([key,row])=>key.startsWith('demo/')&&savedSignatureDomainEntries(row).length>0)];
  const readHistory=async()=>historyOf({sourceRows:await sourceCapability.journal.entries(),walletRows:await journal.entries()});
  // The hash signed for the address's CREATE (the replacement of `supersedes`), judged over the rows `state` was read with; fails indeterminate when that is not known.
  const signedIn=(state,address,supersedes,second)=>signedHashOf({entries:async()=>historyOf(state)},{pins:sourceCapability.pins,owner,operationId:operationOf(keyFor(address),supersedes).operationId,second});
  // `second` reads what the caller's second record says of the wallet's request, by default the publication row; null when that record leaves it open.
  const signedNothing=async(address,row,second=async()=>askedOf(row,row?.supersedes))=>{
    const state=await snapshot();
    if(state.classify(address,row)!=='unsigned') return false;
    const said=await second();
    return said!==null&&!await signedIn(state,address,row?.supersedes,said);
  };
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
  // The transaction the wallet's history names at `nonce`: { status: 'found', hash }, or another status.
  const transactionAt=nonce=>resolveWithDeadline(({signal,limit,pages})=>sourceCapability.chainReader().findTransferAtNonce(owner,nonce,{limit,pages,signal}),RELEASE_SEARCH);
  // Holds the lost CREATE `hash` once its nonce is used: its bytes are never sent again. Answers null while that nonce is free, else
  // `observed` once the reason of the hold is kept. The history only names the transaction that used the nonce, for the operator: it
  // proves nothing about `hash`, which ends only by the source's proof for that hash. A journal error is thrown.
  async function holdIfNonceUsed(hash,projection,observed) {
    const {type,nonce}=projection?.content ?? {};
    if(observed.disposition==='failed' && observed.resolved===false && projection) { await keepReason(hash,projection,Number.isSafeInteger(observed.failure?.blockNumber)?'failed_in_block':'withheld_before_send'); return observed; }
    if(observed.disposition!=='pending' || type!=='storageProgram' || !Number.isSafeInteger(nonce)) return null;
    let reason='number_used_read_failed';
    try {
      if(await accountNonce()<nonce) return null;
      if(!Number.isSafeInteger(observed.tries?.count)) reason=RELEASE_NOT_ALLOWED;
      else {
        const found=await transactionAt(nonce);
        reason=found.status!=='found'?'number_used_other_not_found':found.hash===hash?'write_seen_in_history':'number_used_proof_refused';
      }
    } catch(error) {
      for(let cause=error;cause;cause=cause.cause) if(String(cause.code).startsWith('journal')) throw error;
    }
    await keepReason(hash,projection,reason);
    return observed;
  }

  // release: a CREATE whose nonce is used is held with the reason (holdIfNonceUsed) and never resent. Every read that may resend does
  // this first.
  // A resend is off unless asked for, and then only after authorizeResend (the
  // caller's own check, asked under the recovery lock right before the resend is
  // recorded) answers exactly true. Anything else sends nothing and records nothing;
  // a throw from it reaches the caller with its cause. While the host's stop check
  // answers stopped, or the kit's guard is off, the read answers its readback and
  // resends nothing, and the resend's recovery id is queued as suspended
  // (retained-create-recovery.mjs).
  async function observeSource(hash,projection,writeProof,{resend=false,release=resend,authorizeResend,currentAuthorization=authorizeResend}={}) {
    if(resend&&typeof authorizeResend!=='function')fail('invalid','a resend needs the caller\'s authorization check');
    const observed=await recovery.readBack(owner,hash,writeProof);
    const held=release?await holdIfNonceUsed(hash,projection,observed):null;
    if(held) return held;
    if(!await recovery.resendIfEligible(hash,projection,observed,{resend,authorizeResend,currentAuthorization})) return observed;
    return recovery.readBack(owner,hash);
  }
  // The one place a retained CREATE is sent again: its exact stored bytes, only from an active read, when the transport says it is due.
  const recovery=createRetainedCreateRecovery({journal,sourceCapability,runCreate,stopped,qualify,signRpc,claim,keyFor,lane:SELLER_WALLET_LANE,now,
    canResend:async(retained,projection,payment)=>{
      if(payment) {
        const decision=evidenceResend?.(projection);
        if(decision!=='bridge') return decision===true;
        // The transport rechecks both exact copies, the submission profile and the resend count under its lane lock.
        const intent=await sourceCapability.journal.get('devnet/native-transfer/'+projection.hash);
        return intent?.hash===projection.hash&&intent.stage==='broadcast-accepted'&&intent.storageWriteSubmission==='accepted'
          &&intent.closing===undefined&&(intent.storageWriteResends??0)===0&&JSON.stringify(intent.signedTransaction)===JSON.stringify(projection);
      }
      if(!retained||!confirmationDue(retained,now())||retained.hash&&retained.hash!==projection.hash||
        retained.signedTransaction&&JSON.stringify(retained.signedTransaction)!==JSON.stringify(projection)) return false;
      if(!approvedCreateRequests) return false;
      const lines=await approvalsOf(resumeParts,retained,projection);
      return lines.length>0&&!lines.some(line=>line.closing||line.neverRuns);
    },
    projectionAuthentic:(projection,receipt)=>projectionAuthentic(projection,receipt)});

  // The lane reconcilers' own resend of another job's lost write (named
  // exception closed-access-resend, below): no caller check applies. A publish
  // with resend: false sends none, and still keeps why a CREATE whose nonce was used holds the wallet.
  const laneResend={resend:true,release:true,authorizeResend:()=>true};
  async function requireLaneReadback(label,hash,projection,observed) {
    if(observed.disposition==='included'||(released(observed)&&observed.hash===hash&&observed.nonce===projection?.content?.nonce)) return;
    const message=`the retained seller ${label} requires readback (${observed.disposition})${await recovery.waitsFor(hash,observed,projection)}`;
    const pending=observed.disposition==='pending'&&createBinding(projection).artifactKind==='FinalityCommitmentRecord';
    throw Object.assign(new Error(message),{code:'indeterminate',...(pending?{pendingCommitment:hash}:{})});
  }
  async function reconcilePriorSourceLane(mayResend) {
    const pending=blockingSourceRows(await sourceCapability.journal.entries(),await journal.entries(),{owner,includeProvenOnChainFailure:true}).map(([,value])=>value).filter((value)=>!isReleasedRow(value));
    const active=await reviewPriorWrites(pending,sourceCapability.journal,hash=>recovery.readBack(owner,hash),fail);
    const hashes=new Set(active.map((value)=>value.hash).filter((value)=>typeof value==='string'&&value.length>0));
    if(hashes.size>1) fail('indeterminate','more than one retained seller source transaction requires readback');
    if(hashes.size===1){
      // Named exception (closed-access-resend): an unchanged resend may finish
      // another job's lost write after access closed.
      // It adds no transaction signature, approval or nonce; refusing it would
      // fence this lane. The source reports it (operator.mjs logs it).
      const hash=[...hashes][0],projection=await publicProjection(hash),observed=await observeSource(hash,projection,undefined,{...laneResend,resend:mayResend(projection)});
      await requireLaneReadback('source transaction',hash,projection,observed);
    }
  }

  // The wallet overwrites its accepted row: keep every signed CREATE in its artifact intent before another request. Only started
  // rows need readback before releasing the lane; accepted rows are never resent, a refused one is while its nonce is free.
  // A released or superseded hash skips only the artifact-lock step (this publish holds it, or the replacement owns the address).
  async function reconcilePriorWalletLane(releasedHash,mayResend) {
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
      const observed=await observeSource(value.hash,projection,undefined,skipped?{release:true}:{...laneResend,resend:mayResend(projection)});
      await requireLaneReadback('wallet CREATE',value.hash,projection,observed);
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
  async function observe(input,retained,writeProof,{fresh=false,resend=false,release=resend,authorizeResend,currentAuthorization,watch}={},onRefusal) {
    const kept=await retainedJobCreate(resumeParts,retained,{resend});
    if(kept) {
      if(kept.answer) return kept.answer;
      if(kept.released&&onRefusal&&retained.supersedes===undefined) await onRefusal(kept.projection);
      return deadRefusedCreate('the chain proves that the retained CREATE can never run');
    }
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
    if(cached){await sourceCapability.observeBinding({chainCheck:requestChainCheck()});return cached;}
    let included=await observeSource(hash,projection,writeProof,{resend,release,authorizeResend,currentAuthorization});
    if(watch) included=await watch(included,hash,projection,()=>observeSource(hash,projection,writeProof,{resend:false}));
    const refused=onRefusal&&retained.supersedes===undefined;
    if(released(included)) {
      const earlier=retained.supersedes?.earlier;
      if(retained.stage==='verified'||included.hash!==hash||included.nonce!==projection.content.nonce||!(await snapshot()).unused.has(hash))
        fail('indeterminate','the released CREATE differs from the retained write');
      if(retained.supersedes&&!Array.isArray(earlier)) return {status:'rejected',reason:'another replacement requires a complete list of earlier CREATE hashes',noResend:true};
      if(earlier&&earlier.length+2>=MAX_LISTING_CREATES) return {status:'rejected',reason:'the seller CREATE replacement limit is reached',noResend:true};
      if(refused) await onRefusal(projection);
      return deadRefusedCreate(`the chain proves that the CREATE ${hash} can never run`);
    }
    if(endedByNumber(included)) return {status:'indeterminate',reason:`the CREATE ${hash} stays held until its own chain proof is available`,noResend:true};
    if(included.disposition!=='included') return {status:'indeterminate',reason:`the original demo CREATE has no authenticated inclusion readback (${included.disposition}: ${included.reason ?? included.error ?? 'no reason'})${included.tries?await recovery.waitsFor(hash,included,projection):''}`,noResend:true};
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
  // The number is read after the proof, never taken from the ended CREATE: a replacement takes the same one while it is next. Once it is
  // used, the replacement takes the next one only when the wallet's history names a transaction other than the ended CREATEs there.
  async function nextCreateNonce(supersedes) {
    await requireStillReleased(supersedes);
    const current=await accountNonce(),priorNonce=supersedes?.transaction.content.nonce;
    if(supersedes && current+1!==priorNonce) {
      if(deliverySweep.active()) fail('indeterminate','the delivery write needs its original account number');
      const user=current<priorNonce?null:await transactionAt(priorNonce);
      if(user?.status!=='found'||[...(supersedes.earlier??[]),supersedes.hash].includes(user.hash)) fail('indeterminate','the released account number is no longer next');
    }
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
  // Proves for every CREATE a replacement supersedes, by its own hash, that it can never run: right before the replacement is prepared
  // and again right before it is signed. Otherwise nothing is asked or signed, and the intent stays askable.
  async function requireStillReleased(supersedes) {
    if(!supersedes) return;
    if(deliverySweep.active()&&supersedes.approvalHash) fail('indeterminate','the delivery write needs its closing block');
    if(supersedes.approvalHash) return checkReleasedApproval(resumeParts,supersedes);
    const {hash,earlier,transaction}=supersedes;
    if(earlier===undefined) fail('indeterminate',`the CREATE ${hash} this write replaces was ended by an earlier version because its account number was used, which does not prove that it never runs; it stays held and nothing was signed`);
    if(!Array.isArray(earlier)||earlier.length+2>MAX_LISTING_CREATES) fail('indeterminate','invalid CREATE history');
    for(const prior of [...earlier,hash]) {
      const state=await snapshot(),projection=state.projection(prior);
      const row=state.unused.has(prior)&&state.sourceRows.find(([key])=>key===`devnet/native-transfer/${prior}`)?.[1];
      if(!projection||!row) fail('indeterminate','the retained CREATE proof is unavailable');
      deliverySweep.checkSigned(resumeParts,supersedes,prior,projection);
      const seen=await observeSource(prior,projection,undefined,{release:!deliverySweep.active()});
      if(!released(seen)||seen.hash!==prior||seen.nonce!==projection.content.nonce||(prior===hash&&seen.nonce!==transaction.content.nonce))
        fail('indeterminate',`the CREATE ${prior} this write replaces requires readback (${seen.disposition}); nothing was signed`);
      await proveCreateEnded({source:sourceCapability,row,signed:projection,address:owner});
    }
  }
  // True when the source journal retains a signed CREATE of this wallet at `nonce` or later: another writer took the lane.
  async function nonceTakenBySource(nonce) {
    return (await liveSourceRows()).some(([,row])=>row?.signedTransaction?.content?.from===owner && row.signedTransaction.content.nonce>=nonce);
  }
  // publish takes the operator's approval before the create pass (wallet.approveAhead, on the exact request the wallet
  // presents), with no lane or fence held; the pass uses it once, only for the same bytes. Its rejections (guard off, a
  // stop, a stop check that is not synchronous) reject publish with the intent askable; a policy refusal for another
  // write's open sign line on the nonce (sign-authorization-open) keeps it askable with its prior request history. One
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
    let value=clone(artifact), receiptContentHash=contentHash(value);const jobId=value.jobId ?? `listing:${value.listingId}`, requestHash=receiptContentHash;
    if((artifactKind==='Deliverable')!==Boolean(deliveryBinding) || (deliveryBinding && !deliveryBindingValid(deliveryBinding,value,logicalAddress,receiptContentHash))) fail('invalid','demo Deliverable is not bound to the exact Agreement, Listing, fulfilment, amount and payload');
    let input={logicalAddress,artifact:value,artifactKind,writer,receiptContentHash,...(verifier!==writer?{verifier}:{}),...(deliveryBinding?{deliveryBinding:clone(deliveryBinding)}:{})};
    const requested=resend;
    if(deliverySweep.active()) resend=false;
    const mayResendPrior=projection=>{
      if(!requested||!deliverySweep.active()) return requested;
      const prior=createBinding(projection).jobId;
      return artifactKind==='Deliverable'&&isCanonicalJobId(prior)&&prior!==jobId&&projection.content.data[1].data?.jobId===prior;
    };
    const resendOptions={resend:resend&&authorize!==undefined,authorizeResend:authorize,currentAuthorization};
    // The wallet's request for the prepared CREATE: a new copy for the approval and for the pass.
    const createWalletRequest=(transaction)=>({method:'sendTransaction',params:[{kind:DEVNET_DEMO_ARTIFACT_KIND,profile:DEVNET_AGREEMENT_PROFILE,network,owner:writer,
      artifactKind,jobId,logicalAddress,contentHash:receiptContentHash,envelopeHash:exactHash(value),transaction:structuredClone(transaction)}]});
    // The signed CREATE the wallet's history records for the replacement of `supersedes`, or null.
    const signedReplacement=(row,supersedes)=>supersedes?signedCreateOf({entries:readHistory},{pins:sourceCapability.pins,owner,operationId:operationOf(keyFor(logicalAddress),supersedes).operationId,second:askedOf(row,supersedes)}):null;
    // Phase 1, under the publication locks: the retained publication's answer ({ answer }), or the prepared CREATE
    // ({ intent, transaction, nonce }) with its intent stored.
    let unaskedStage='unsigned';
    const prepare=async()=>{
      const retained=await journal.get(keyFor(logicalAddress));
      let supersedes=retained?.supersedes, saved=null;
      if(retained) {
        authorizeRetained(retained);
        // With no recorded signature, a replacement commitment still checks its saved write before asking again.
        // Only a Listing can be asked again after an operator refusal, and only at the caller's request.
        const deniedListing=reaskDenied===true&&artifactKind==='Listing'&&retained.stage==='denied'&&retained.error==='user_rejected';
        const state=await snapshot(), unsigned=state.classify(logicalAddress,retained,{reaskDenied:deniedListing})==='unsigned';
        // The unsigned replacement of an order's commitment is published with the content its row saved (saved-replacement.mjs).
        if(unsigned&&supersedes&&RESTAMPED_FIELDS[artifactKind]) saved=savedReplacementInput(retained,input,{restampedOnly,valid:(kept)=>artifactValid(artifactKind,kept,writer,verifier,vetMode)});
        if(saved) ({artifact:value,receiptContentHash}=input=saved);
        const sameInput=retained.inputHash===exactHash(input);
        // A retry may carry a new provisional time, which the caller stamps again on each attempt. Only a new publication may
        // carry it, and only within the same scope: a proven unsigned attempt signed nothing, and a released CREATE can
        // never land, so no immutable intent is left to contradict. A released CREATE's replacement may differ only
        // in the re-stamped fields (RESTAMPED_FIELDS), and in none once its own content is saved.
        if(!sameInput&&(publicationScope(retained.input)!==publicationScope(input)||retained.supersedes&&(retained.stage==='intent'||!restampedOnly(retained.input,input)))) scopeConflict(logicalAddress,retained,input);
        const kept=await retainedJobCreate(resumeParts,retained,{state,publish:true});
        if(kept?.answer) return sameInput?kept:scopeConflict(logicalAddress,retained,input);
        if(kept?.released) {
          supersedes=sameInput||restampedOnly(retained.input,input)?kept.released:scopeConflict(logicalAddress,retained,input);
          if(resend)await kept.resumeClosed?.(currentAuthorization);
        }
        else if(unsigned&&!supersedes&&await signedIn(state,logicalAddress,undefined,askedOf(retained))) fail('indeterminate','the original CREATE was signed and awaits readback; it is not signed again');
        else if(!unsigned) {
          if(!sameInput&&(retained.stage==='verified'||!restampedOnly(retained.input,input))) scopeConflict(logicalAddress,retained,input);
          const watching=awaitInclusion&&retained.stage==='issued'&&lateWriteWatchOpen(retained.issuedAt,now());
          const answer=await observe(retained.input,retained,undefined,{...(watching?{watch:lateWriteWatch(retained.issuedAt,authorize)}:sameInput?resendOptions:{}),release:true});
          if(!isDeadRefusedCreate(answer)) return sameInput?{answer}:scopeConflict(logicalAddress,retained,input);
          if(!confirmationDue(retained,now())) return {answer:{status:'indeterminate',reason:'the next confirmation is not due',noResend:true}};
          supersedes={hash:await retainedHash(input,retained),transaction:clone(retained.transaction),earlier:supersedes?[...supersedes.earlier,supersedes.hash]:[]};
        }
        if(askedOf(retained,supersedes)!==NEVER_ASKED) unaskedStage='intent';
      }
      if(!retained) {
        const state=await snapshot();
        if(state.addresses.has(logicalAddress)) return {answer:{status:'indeterminate',reason:'signed CREATE retained without an intent',noResend:true}};
        if(await signedIn(state,logicalAddress,undefined,askedOf(null))) fail('indeterminate','signed CREATE retained without an intent; it is not signed again');
      }
      deliverySweep.checkPublication(input,supersedes);
      // A recorded replacement signature ends signing for this operation, even without a send record.
      const made=await signedReplacement(retained,supersedes);
      if(made) return {answer:{status:'indeterminate',reason:signedReplacementReason(made,retained?.supersedes?.hash===supersedes?.hash&&retained.transaction),noResend:true}};
      if(resend&&retained?.supersedes&&!['denied','rejected','verified'].includes(retained.stage)) await resumeSupersededOriginal(resumeParts,retained,currentAuthorization);
      authorizeJob(artifactKind,jobId);
      await qualify({phase:'publish'});
      // Reconcile any kept unsent number before asking the operator, then reconcile lane rows.
      const held=await reconcileUnsentNumber(resumeParts,{excludeHash:supersedes?.hash});
      if(held) return held;
      await reconcilePriorSourceLane(mayResendPrior);
      await reconcilePriorWalletLane(supersedes?.hash,mayResendPrior);
      const nonce=await nextCreateNonce(supersedes), programName=logicalToStorageProgramName(logicalAddress), storageAddress=deriveStorageAddress(owner,programName,nonce,'');
      if(deliverySweep.active()&&supersedes) await resumeSupersededOriginal(resumeParts,{input,supersedes},currentAuthorization);
      const transaction=buildStorageProgramCreatePayload({from:owner,storageAddress,programName,logicalAddress,signedListing:value,nonce,timestamp:saved?savedWriteTime(retained,nonce,now()):now()});
      transaction.content.from_ed25519_address=owner;
      transaction.content.network=network;
      transaction.content.chainIdentity=sourceCapability.pins.chainIdentity;
      const metadata=transaction.content.data[1].metadata;
      metadata.contentHash=receiptContentHash;
      metadata.envelopeHash=exactHash(value);
      metadata.artifactKind=artifactKind;
      metadata.networkBinding=clone(sourceCapability.transportBinding);
      metadata.artifactBinding={version:'1',policy:DEVNET_DEMO_ARTIFACT_POLICY,authority:sourceCapability.demoArtifactPublication.authority,artifactKind,jobId,logicalAddress,writer};
      if(deliveryBinding) metadata.deliveryBinding=clone(deliveryBinding);
      if(saved&&askedOf(retained,supersedes)!==NEVER_ASKED) assertSavedWrite(retained,transaction);
      // Include the SDK's execution edits before persisting or requesting a signature.
      if(!projectionShapeAdmitted(sdkSignedCandidate(transaction))) fail('invalid','demo CREATE exceeds signed projection limits');
      const currentDomain=await checker.readCurrentDomain();
      const intent={stage:'intent',inputHash:exactHash(input),input:clone(input),transaction:clone(transaction),signatureDomain:checker.savedDomainOf(currentDomain),...(supersedes?{supersedes}:{})};
      if(unaskedStage==='intent'&&retained.asked===true) intent.asked=true;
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
        await journal.put(keyFor(logicalAddress),{...intent,stage:unaskedStage,error:'nonce-lane-changed'});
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
        await journal.put(keyFor(logicalAddress),{...intent,stage:unaskedStage,error:'sign-authorization-open'});
        return {status:'indeterminate',reason:`sign-authorization-open: ${answer.error.message ?? 'another write holds this wallet nonce'}`.slice(0,240),noResend:true};
      }
      if(ahead.approval) {
        // The pass opens only while the approval hold is current. A hold that a stop ended is left to the pass, whose own stop
        // check refuses it as seller_stopped and records the suspension. The wallet answers its signing hook only for the exact
        // approved bytes, the stored intent was compared above, and the pass checks the operation's authorization last before it signs.
        if(ahead.approval.revision()===null&&stopped()!==true) fail('approval_ask_expired','the approval is no longer current; nothing was signed');
        const recheckedDomain=await checker.readCurrentDomain();
        if(!checker.sameDomain(recheckedDomain,issueDomain)) {
          await journal.put(keyFor(logicalAddress),{...intent,stage:unaskedStage,error:'signature-domain-changed'});
          fail('indeterminate','signature domain changed while approval was pending; nothing was signed');
        }
        issueDomain=recheckedDomain;
        if(await nonceTakenBySource(nonce)||await nextCreateNonce(intent.supersedes)!==nonce) {
          await journal.put(keyFor(logicalAddress),{...intent,stage:unaskedStage,error:'nonce-lane-changed'});
          fail('indeterminate','source wallet nonce lane changed during CREATE reservation');
        }
        // Another process may have saved and signed the same content while the operator answered.
        const made=await signedReplacement(intent,intent.supersedes);
        if(made) fail('indeterminate',signedReplacementReason(made,transaction));
        // Save before the final authorization checks. An outstanding approval must still match this row, including the mark.
        if(!intent.asked) {
          intent={...intent,asked:true};
          await journal.put(keyFor(logicalAddress),intent);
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
        // the wallet kept under this operation, the pass clears the suspension that says the same: that mark of the suspension is the
        // second record. Any other CREATE, one that was signed and one whose history has a gap stay suspended.
        const operation=operationOf(keyFor(logicalAddress),intent.supersedes), resumesUnsigned=resumeRouteKinds(DACS_SELLER_HTTP_PATHS.payments).includes(artifactKind)
          &&(await judgeSigned(await readHistory(),{lane:nativeWalletLaneKey(sourceCapability.pins,owner),address:owner,operationId:operation.operationId,neverAsked:true})).verdict===UNSIGNED;
        networkGuard.assertWrite();
        answer=await runCreate({...operation,lane:SELLER_WALLET_LANE,operationClass,currentAuthorization,approvalRef:ahead.approval,resumesUnsigned},
          async()=>{
            if(deliverySweep.active()&&intent.supersedes) {
              if(await nextCreateNonce(intent.supersedes)!==nonce) fail('indeterminate','the delivery account number changed');
              deliverySweep.checkPublication(input,intent.supersedes);
            }
            networkGuard.assertWrite();return wallet.request(createWalletRequest(transaction),{approval:ahead.approval});});
      }
      if(answer?.error?.code===OPERATOR_CLOSING) {
        // A shutdown leaves the approval undecided and keeps the request history.
        await journal.put(keyFor(logicalAddress),{...intent,stage:unaskedStage==='intent'?'intent':'closing',error:OPERATOR_CLOSING});
        return {status:'indeterminate',reason:`${OPERATOR_CLOSING}: ${answer.error.message ?? 'the operator is closing'}`.slice(0,240),noResend:true};
      }
      if(!answer?.success) {
        // The wallet journals signed bytes before submission. A completed failure applies to this attempt alone.
        // Keep the earlier request history even when the operator declines this attempt.
        const state=await snapshot();
        const signed=state.live([...state.sourceRows,...state.walletRows]).some(([,row])=>!state.rejected(row) && row?.signedTransaction?.content?.from===owner && row.signedTransaction.content.nonce===nonce);
        const code=answer?.error?.code;
        if(code==='user_rejected') {
          refusalProof('operator-denied',logicalAddress,intent.inputHash);
          if(unaskedStage==='intent') intent={...intent,asked:true};
        }
        const stage=code==='user_rejected'?'denied':code==='broadcast_rejected'?'rejected':answer?.success===false&&!signed?unaskedStage:'issued';
        // A refusal before any signature has no bytes to confirm. The Vet cleanup accepts only the plain denied row.
        const tries=artifactKind==='Listing'||(stage==='denied'&&!signed)?{}:{confirmationTries:{count:0,lastAt:now()}};
        await journal.put(keyFor(logicalAddress),{...intent,...tries,stage,error:code ?? 'wallet-response-missing'});
        if(code==='confirm_rejected'&&artifactKind!=='Listing') process.stderr.write(`Seller wallet held. The node refused confirmation of ${artifactKind} at number ${nonce}. Check the balance and fees.\n`);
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
    if(Object.hasOwn(prepared,'answer')) {
      const answer=resend?await continueJobCreate(prepared.answer,currentAuthorization,{authorize,awaitInclusion}):prepared.answer;
      return savedReplacementAnswer(answer,input,requestHash);
    }
    const {operationId}=operationOf(keyFor(logicalAddress),prepared.intent.supersedes);
    const ahead=await runAheadOperation({operationId,operationClass,currentAuthorization},
      ()=>wallet.approveAhead(createWalletRequest(prepared.transaction),authorizeSigning?{authorize:authorizeSigning}:undefined));
    try { return savedReplacementAnswer(await journal.withWalletLock(approvalQueueKey,()=>underPublicationLocks(logicalAddress,()=>issue(ahead,prepared))),input,requestHash); }
    finally { await ahead.approval?.release(); }
  }
  // observe's watch for a CREATE the wallet answered for at issuedAt: its late-write wait, judged by the exclusion rule
  // of that exact signed CREATE.
  function lateWriteWatch(issuedAt,authorize) {
    return (first,hash,projection,readBack)=>watchLateWrite({first,readBack,issuedAt,now,sleep,authorize,
      excluded:createWriteExclusionRule({hash,nonce:projection.content.nonce,signedReference:projection.content.reference_block,readRpc:(path,body,limits)=>sourceCapability.readRpc(path,body,limits),readAccountNonce:accountNonceSnapshot})});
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
      if(await signedNothing(logicalAddress,retained)) return deliverySweep.review(resumeParts,retained,provenUnsignedAbsence(retained.stage==='closing'?CLOSING_UNSIGNED:UNSIGNED_ABSENT),nextCreateNonce);
      if(retained.stage==='closing') return {status:'absent',reason:CLOSING_ABSENT};
      return deliverySweep.review(resumeParts,retained,await observe(input,retained,undefined,{fresh,resend,authorizeResend}),nextCreateNonce);
    });
  }
  // publish stores its intent before it asks the wallet to sign anything, and
  // this read holds the address's lock, so an address with no intent row (and
  // no signed CREATE retained anywhere for it) was never asked of the wallet:
  // the proven absence a held native Deliverable needs to be asked again. The wallet's history must be whole and hold no record of it.
  async function noIntentAbsence(logicalAddress) {
    return await signedNothing(logicalAddress,null) ? provenUnsignedAbsence(NO_INTENT_ABSENT) : {status:'absent',reason:NO_INTENT_ABSENT};
  }
  // Passive: whether this seller's journal retains a CREATE intent for the
  // address. No readback, resend or write, and nothing is authorized by it.
  async function hasIntent(logicalAddress) {
    return Boolean(await journal.get(keyFor(logicalAddress)));
  }
  const readRetained=(input,options)=>readRetainedUnder(authorizeJob,input,options);
  // authorizeAccess(artifactKind, jobId) throws for a job this read may not answer: authorizeJob, or the Vet cleanup reader's check of its row.
  async function readRetainedUnder(authorizeAccess,{logicalAddress,artifactKind,writer=claim,fresh=false,proofOfNoIntent=false},{resend=false,authorizeResend}={},onRefusal) {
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
      // As in read, the wallet history decides whether an absence carries proof.
      if(await signedNothing(logicalAddress,retained)) return deliverySweep.review(resumeParts,retained,provenUnsignedAbsence(retained.stage==='closing'?CLOSING_UNSIGNED:UNSIGNED_ABSENT),nextCreateNonce);
      if(retained.stage==='closing') return {status:'absent',reason:CLOSING_ABSENT};
      return deliverySweep.review(resumeParts,retained,await observe(clone(retained.input),retained,undefined,{fresh,resend,authorizeResend},onRefusal),nextCreateNonce);
    });
  }
  // A buyer with access can authenticate the original bytes of a verified CREATE on chain.
  // This local lookup checks access first and makes no wallet request or journal write.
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
    // The journals are read for the signed CREATE only when the caller gave none.
    const projection=signedProjection ?? await publicProjection(receipt.transactionRef.value).catch(error=>{leftOpen(error);return null;});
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
    if(cacheable&&!fresh&&immutable.get(cacheKey)){await sourceCapability.observeBinding({chainCheck:requestChainCheck()});return 'valid';}
    const request={receipt,logicalAddress,artifact,expectedWriter:writer,artifactKind,...(deliveryBinding?{deliveryBinding}:{}),receiptContentHash:contentHash(artifact),signedProjection:projection,isKept};
    const verdict=await (passively?passiveVerdict(request,{onIndeterminate}).catch(leftOpen):reader.verifyReceipt(request,{onIndeterminate}));
    if(cacheable&&verdict==='invalid') immutable.delete(cacheKey);
    return verdict;
  }
  const resumeParts={journalRoom,readRpc:(...args)=>sourceCapability.readRpc(...args),accountNonce,stopped,historyOf,domainFromRow:checker.domainFromRow,resume:resumeRetainedCreate,approvals:(row,tx)=>approvalsOf(resumeParts,row,tx),observeSource,journal,keyFor,claim,owner,pins:sourceCapability.pins,kinds,signRpc,underPublicationLocks,authorizeRetained,retainedValidInVetMode,signedNothing,snapshot,hasOperationHistory,retainedHash,publicProjection,projectionAuthentic,createBinding,qualify,withheldReopen,runCreate,lane:SELLER_WALLET_LANE,observe,lateWriteWatch,now,approvedCreateRequests,approveRecorded:wallet.approveRecorded,releaseRecordedUnsent:wallet.releaseRecordedUnsent,resumeGateKey:approvalQueueKey,approvalQueue:(work)=>journal.withWalletLock(approvalQueueKey,work)};
  resumeParts.reconcileApprovals=operationId=>reconcileApprovals?.(request=>retainedApprovalIncluded(resumeParts,request),operationId);
  const anchor=Object.freeze({reconcileApprovals:()=>resumeParts.approvalQueue(()=>resumeParts.reconcileApprovals()),source:'dacs-devnet-demo-native-artifacts/v1',authority:sourceCapability.demoArtifactPublication.authority,writer:claim,vetMode,publish,read,readRetained,retainedSignedCreate,hasIntent,verifyReceipt,readNetworkInfo:checker.readNetworkInfo,
    resumeRetained:(request)=>resumeRetainedCreate(resumeParts,request),withheldCreates:(request)=>withheldCreatesOf(resumeParts,request),unsignedProof:(request)=>unsignedProofOf(resumeParts,request)});
  keepVetCleanupReads(anchor,()=>({writer:claim,claim,owner,pins:sourceCapability.pins,keyFor,createBinding,snapshot,approvedCreateRequests,unsignedProof:(authorize,input)=>unsignedProofOf(resumeParts,input,authorize),
    readRetained:(authorize,input,check)=>readRetainedUnder(authorize,input,{},check),verifyReceipt:(authorize,input)=>verifyReceiptUnder(authorize,input)}),
    {...resumeParts,source:sourceCapability.journal,signedIn,checker});
  return anchor;
}
