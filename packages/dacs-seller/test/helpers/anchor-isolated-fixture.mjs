import { bindCommitmentWindow } from '../../src/devnet-demo/commitment-window.mjs';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import * as core from '@kynesyslabs/dacs';
import { seller as fixtureSeller, buyer as fixtureBuyer } from './protocol-fixture.mjs';
import { privateModule } from './private-module.mjs';
import { createOperatorBuyerAccess } from '../../src/devnet-demo/buyer-access.mjs';
import { DEVNET_DEMO_ARTIFACT_POLICY } from '../../src/dacs/devnet-source.mjs';
const {assembleArtifactAnchor}=await privateModule(new URL('../../src/devnet-demo/artifact-anchor.mjs',import.meta.url),['assembleArtifactAnchor']);
// The isolated anchor has no wallet session: its runCreate calls the work at once, with RPC-authentication signers unchanged.
// It has no effect boundary either, so a stop the anchor sees before a recovery pass is recorded nowhere.
export const passThroughRunCreate=Object.assign(async(op,work)=>work({guardedSigner:sign=>sign}),{recordStoppedBeforePass:()=>{}});
const WITHDRAWN=Object.freeze({success:false,error:Object.freeze({code:'internal_error',message:'TEST withdrawn after approval'})});
// The anchor with publish's pass class and check filled in when a test gives none (the isolated wallet never asks the check).
export const withPassDefaults=anchor=>Object.freeze({...anchor,publish:input=>anchor.publish({operationClass:'job-create',currentAuthorization:()=>true,...input})});
/** A withheld-broadcast reopen whose three members fail the test when reached: the isolated anchor has no wallet history. */
export const unreachableReopen=()=>Object.freeze({register:()=>assert.fail('TEST withheldReopen.register reached'),reopen:async()=>assert.fail('TEST withheldReopen.reopen reached'),
 eligibility:async()=>assert.fail('TEST withheldReopen.eligibility reached')});
export function memoryJournal(){const rows=new Map(),tails=new Map();return {rows,get:async key=>structuredClone(rows.get(key)??null),put:async(key,value)=>rows.set(key,structuredClone(value)),
 compareAndPut:async(key,expected,value)=>{if(!isDeepStrictEqual(rows.get(key)??null,expected??null))throw Object.assign(new Error('the record changed before this write'),{code:'journal-fenced'});rows.set(key,structuredClone(value));},
 entries:async()=>[...rows].map(([k,v])=>[k,structuredClone(v)]),withWalletLock:async(key,work)=>{const previous=tails.get(key)??Promise.resolve();let release;const gate=new Promise(r=>release=r);tails.set(key,gate);await previous;try{return await work();}finally{release();if(tails.get(key)===gate)tails.delete(key);}}};}
// sleep (optional): replaces the anchor's wait between readbacks of a pending CREATE. pins (optional): the source's network and
// chain identity, which the anchor's wallet network follows. transportBinding (optional, none by default): the source's network
// binding, which the anchor writes into each CREATE's metadata. passiveSource (optional, none by default): the connection an anchor
// makes its passive receipt checks over, at the endpoint `pins` names. journal and sourceJournal (optional, in memory by default).
export async function anchorFixture({journal=memoryJournal(),sourceJournal=memoryJournal(),writer,signRpc=null,artifactKinds=['FinalityCommitmentRecord','CompositeVerificationRecord'],now=()=>1800000000000,vetMode,sleep,pins={network:'local-only',chainIdentity:'local-only'},transportBinding={},passiveSource=null}={}){
 writer??={claim:fixtureSeller.claim,sign:fixtureSeller.signBytes};
 const owner='0x'+writer.claim.slice(16),seller=writer.claim,captured=[],heldChecks=new WeakMap(),refusedHolds=new WeakSet();
 // The write's own check, when it has one, must answer exactly true; a throw is a refusal.
 const heldApproval=request=>{const requestText=JSON.stringify(request),approvalHash=core.sha256Hex(requestText);const hold=Object.freeze({requestText,approvalHash,revision:()=>approvalHash,keyReached:()=>controls.keyReached?controls.keyReached():refusedHolds.has(hold)?false:undefined,release:async()=>{},finish:async()=>{}});return hold;};
 // This wallet answers a request without success only before its key, or after it kept the signed CREATE. A test of another wallet sets controls.keyReached.
 const answerOf=async(approval,answer)=>{const told=await answer;if(approval&&told?.success===false)refusedHolds.add(approval);return told;};
 const checked=authorize=>{if(!authorize)return true;try{return authorize()===true;}catch{return false;}};
 // controls.qualify: the composition's qualification step the anchor preflights; by default it answers one fixed generation.
 // This local-only source has no TP-1 binding, so node qualification itself is tested in node-qualification.test.mjs.
 // controls.keyReached, controls.reconcileApprovals and controls.proveUnanswered (optional): the hold's answer whether the key was
 // reached, the policy ledger's reconciler and the proof for a wallet request that never answered.
 // controls.usedBy: the transactions the wallet's history names, by the account number each used; none by default.
 const controls={nonce:0,usedBy:new Map(),request:null,qualify:async()=>'TEST-connection-generation',reader:{read:async()=>({status:'absent'}),verifyReceipt:async()=>'indeterminate'}};
 const source={pins:{endpoint:'https://unused.invalid',...pins},demoArtifactPublication:{authority:'local',artifactKinds},transportBinding,journal:sourceJournal,withWalletNonceLock:({owner,network,chainIdentity},work)=>sourceJournal.withWalletLock(`nonce/${network}/${chainIdentity}/${owner}`,work),readRpc:async()=>({result:200,response:controls.nonce,require_reply:false,extra:null}),
  chainReader:()=>({findTransferAtNonce:async(address,nonce)=>controls.usedBy.has(nonce)?{status:'found',hash:controls.usedBy.get(nonce)}:{status:'unknown'}})};
 const buyerAccess=createOperatorBuyerAccess({openBuyerAccess:false,custodyBuyer:fixtureBuyer.claim,buyerForJob:()=>controls.accessClosed?null:fixtureBuyer.address});
 // controls.runCreate, controls.stopped and controls.withheldReopen (optional): the runCreate, the host stop check and the
 // wallet's withheld-broadcast reopen of anchors opened after they are set. controls.approvedCreateRequests (optional) is the
 // anchor's reader of recorded approvals; controls.approveRecorded (optional) the wallet's new approval of one of them, which
 // by default gives a hold. controls.evidenceResend (optional) answers whether kept payment evidence may go out again.
 const open=()=>withPassDefaults(assembleArtifactAnchor({runCreate:controls.runCreate??passThroughRunCreate,stopped:controls.stopped??(()=>false),qualify:input=>controls.qualify(input),
  withheldReopen:Object.hasOwn(controls,'withheldReopen')?controls.withheldReopen:unreachableReopen(),sourceCapability:source,journal,buyerAccess,readNetworkInfo:controls.readNetworkInfo,approvedCreateRequests:controls.approvedCreateRequests??null,evidenceResend:controls.evidenceResend,...(controls.reconcileApprovals?{reconcileApprovals:controls.reconcileApprovals}:{}),...(controls.proveUnanswered?{proveUnanswered:controls.proveUnanswered}:{}),walletFactory:()=>({getPublicAccount:()=>({address:owner}),getWriteProfile:()=>({demoArtifactPublication:{policy:DEVNET_DEMO_ARTIFACT_POLICY}}),guardsSigning:controls.guardsSigning!==false,
  // As the operator custody wallet: approveAhead captures the request and awaits the operator's approval (controls.approval),
  // then the write's own check runs; a refusal is its answer, an acceptance a hold. The request run on that hold asks the
  // write's check again before anything is signed; a request without a hold is approved and checked in the request.
  approveRecorded:async request=>controls.approveRecorded?controls.approveRecorded(request):{approval:heldApproval(request)},
  approveAhead:async(request,{authorize}={})=>{captured.push(structuredClone(request.params[0]));await controls.approval?.(request.params[0]);
   if(controls.approvalAnswer)return {answer:controls.approvalAnswer};
   if(!checked(authorize))return {answer:WITHDRAWN};
   const approval=heldApproval(request);
   heldChecks.set(approval,authorize);return {approval};},
  request:async(request,{authorize,approval}={})=>{
   if(approval===undefined){captured.push(structuredClone(request.params[0]));await controls.approval?.(request.params[0]);}
   if(!checked(approval===undefined?authorize:heldChecks.get(approval)))return answerOf(approval,WITHDRAWN);
   return answerOf(approval,controls.request?controls.request(request.params[0]):{success:false,error:{code:'capture-without-signing'}});}}),network:pins.network,signer:writer,now,vetMode,passiveSource},{reader:controls.reader,signRpc,...(sleep?{sleep}:{})}));
 const deadline=now()+86_400_000;
 bindCommitmentWindow(journal,()=>({agreementHash:'a'.repeat(64),agreement:{terms:{deadline}}}),now);
 const artifact=jobId=>core.signComponentArtifact({finalityCommitmentVersion:'1',jobId,agreementHash:'a'.repeat(64),listingRef:{listingId:'TEST-publication',version:1,contentHash:'b'.repeat(64)},parties:[fixtureBuyer.claim,seller],pattern:'fixed-price',createdAt:now()},core.FINALITY_COMMITMENT_SEPARATOR,{signer:seller,algorithm:'ed25519',sign:writer.sign});
 const publish=async(anchor,jobId)=>anchor.publish({logicalAddress:core.finalityCommitmentAddress(jobId),artifact:await artifact(jobId),artifactKind:'FinalityCommitmentRecord'});
 return {owner,seller,journal,sourceJournal,captured,controls,source,open,publish,artifact};
}

// The isolated wallet approves the requested CREATE before signSdkCreate adds its execution edits and one DEM network fee.
// Each reopened anchor reads the original decision, independently of what the journals now hold.
export function recordCommitmentApprovals(w) {
 const decisions=[];
 const ask=w.controls.approval;
 w.controls.approval=async input=>{
  await ask?.(input);
  const {jobId,transaction:{content:c}}=input,create=c.data[1],m=create.metadata;
  const debit={storageFeeDem:'1',sellerAmountDem:'0',sdkGasDem:'1',networkFeeDem:'1',rpcFeeDem:'0',additionalFeeDem:'0',totalDem:'3',totalOs:'3000000000',note:'TEST'};
  const request={method:'sendTransaction',address:w.owner,content:{kind:'devnet-demo-artifact-storage-create',artifactKind:m.artifactKind,jobId,owner:w.seller,wallet:w.owner,
   logicalAddress:m.logicalAddress,storageAddress:c.to,programName:create.programName,contentHash:m.contentHash,envelopeHash:m.envelopeHash,exactStorageBytes:JSON.stringify(create.data),
   exactCreate:JSON.stringify(create),...(m.deliveryBinding?{deliveryBinding:m.deliveryBinding}:{}),nonce:c.nonce,timestamp:c.timestamp,network:c.network,chainIdentity:c.chainIdentity,debit}};
  decisions.push({request,approved:true,approvalHash:core.sha256Hex(JSON.stringify(request))});
 };
 w.controls.approvedCreateRequests=async()=>structuredClone(decisions);
}

export async function recoveryFixture(options) {
 let time=1800000000000;
 const w=await anchorFixture({...options,now:()=>time});
 recordCommitmentApprovals(w);
 return {...w,advance:(ms=600_000)=>{time+=ms;}};
}

// Use the installed SDK's execution edits rather than signing the request unchanged.
// `referenceBlock` is the block the signed bytes name, as a wallet signs them; without it they name none.
export async function signSdkCreate(transaction,{postFork=false,writer=fixtureSeller,referenceBlock}={}){
 const {createNodeWalletSession}=await import('@kynesyslabs/dacs-client/node-wallet');
 await createNodeWalletSession.prepareSdk();
 const {GCRGeneration}=await import('@kynesyslabs/demosdk/websdk');
 const signed=structuredClone(transaction);signed.hash='';signed.content.gcr_edits=await GCRGeneration.generate(signed);
 signed.content.transaction_fee={network_fee:1,rpc_fee:0,additional_fee:0,rpc_address:null};
 if(referenceBlock!==undefined)signed.content.reference_block=referenceBlock;
 if(postFork){signed.content.amount='0';for(const field of ['network_fee','rpc_fee','additional_fee'])signed.content.transaction_fee[field]=String(BigInt(signed.content.transaction_fee[field])*1000000000n);for(const edit of signed.content.gcr_edits)if(edit.type==='balance')edit.amount=String(BigInt(edit.amount)*1000000000n);}
 if(referenceBlock!==undefined)signed.content.reference_block=referenceBlock;
 signed.hash=core.sha256Hex(JSON.stringify(signed.content));signed.signature={type:'ed25519',data:'0x'+writer.signBytes(Buffer.from(signed.hash)).toString('hex')};return signed;
}
