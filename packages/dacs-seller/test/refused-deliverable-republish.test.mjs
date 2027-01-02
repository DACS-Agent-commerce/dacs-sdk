// A Deliverable CREATE the node refused is not on the chain, and once the chain proves for its own hash that it can never run it never
// will be. The delivery capability over the real anchor then answers it as absent (marked dead), and the one new submission the
// seller makes through its own authorization check signs exactly one replacement.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import {fixtureListing} from './fixtures/listings.mjs';
import {seller} from './helpers/protocol-fixture.mjs';
import {anchorFixture,signSdkCreate} from './helpers/anchor-isolated-fixture.mjs';
import {provableEnds} from './helpers/transport-tries.mjs';
import {createDevnetPurchasedReportProducer} from '../src/devnet-demo/deliverable.mjs';
import {createDevnetDemoDeliveryCapability} from '../src/devnet-demo/native-delivery.mjs';
import {isDeadRefusedCreate,mayPublishAgain,reconcileNativeDemDelivery,readNativeDemDelivery,submitNativeDemDelivery} from '../src/dacs/native-dem-delivery-consumer.mjs';

const JOB='01ARZ3NDEKTSV4RRFFQ69G5FAW';
// The seller asks again for a signed CREATE, and replaces a dead one, only after its saved confirmation interval.
const CONFIRMATION_WAIT_MS=600_000;
const resendWith=(authorizeResend)=>({resend:true,authorizeResend});

// The wallet signs and keeps the first CREATE and the node refuses its broadcast; the next one it signs is accepted.
async function refusedDeliverable({now}={}){
 const w=await anchorFixture({artifactKinds:['Deliverable'],signRpc:async()=> 'TEST rpc authentication',now});
 const listing=fixtureListing(seller),listingRef={listingId:listing.listingId,version:listing.listingVersion,contentHash:core.contentHash(listing)},agreement={jobId:JOB,listingRef};
 const report=createDevnetPurchasedReportProducer({producer:w.seller,produce:()=>'Bound purchased content'})({agreement,listing,settlementId:'settlement-1'});
 const logicalAddress=`dacs4:deliverable:${JOB}`,receiptContentHash=core.contentHash(report);
 const deliveryBinding={version:'1',profile:'dacs-native-delivery-publication/v1',jobId:JOB,phase:'deliver-storage-program',phaseIndex:0,listing:listingRef,
  agreementHash:report.agreementHash,fulfilmentId:'fulfilment-1',purchaseAmount:{currency:'DEM',amount:'2.5'},payloadHash:receiptContentHash};
 const input={jobId:JOB,logicalAddress,report,receiptContentHash,deliveryBinding};
 const included=new Set(),outcomes=['refused','accepted'],resends=[];
 w.source.observeBinding=async()=>{};
 w.source.binding=async({hash})=>({disposition:included.has(hash)?'included':'pending'});
 w.source.recoverStorageWrite=async({signedTransaction})=>{resends.push(signedTransaction.hash);};
 const {use,over}=provableEnds(w,{identifyUsed:true});
 w.controls.reader.read=async()=>({status:'present',artifact:report,receipt:{contentHash:receiptContentHash,transactionRef:{value:'a'.repeat(64)},writer:w.seller},demosEvidence:{}});
 w.controls.reader.verifyReceipt=async()=> 'valid';
 w.controls.request=async request=>{
  const refused=outcomes.shift()==='refused',signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1}),{hash}=signedTransaction;
  await w.journal.put('demo/wallet/lane',{stage:refused?'broadcast-started':'broadcast-accepted',hash,signedTransaction});
  await w.sourceJournal.put(`source/${hash}`,{stage:'signed',hash,signedTransaction});
  if(refused)return {success:false,error:{code:'broadcast_rejected'}};
  included.add(hash);
  return {success:true,data:{hash}};
 };
 // A new capability over a new anchor each time: the seller restarted.
 const capability=()=>createDevnetDemoDeliveryCapability({authority:'TEST-local',anchor:{...w.open(),authority:'TEST-local'}});
 const stages=[];
 const authorize=stage=>{stages.push(stage);return true;};
 assert.equal((await submitNativeDemDelivery(capability(),input,authorize)).status,'indeterminate','the node refused the first CREATE');
 assert.equal(w.captured.length,1);
 return {w,use,over,input,capability,authorize,stages,resends};
}

test('a refused Deliverable CREATE whose nonce is still free is not absent: it is read and reconciled as uncertain, and nothing is signed or sent',async()=>{
 const {w,input,capability,resends}=await refusedDeliverable();
 const read=await readNativeDemDelivery(capability(),input);
 assert.equal(read.status,'indeterminate');assert.equal(mayPublishAgain(read),false);
 assert.equal((await reconcileNativeDemDelivery(capability(),input)).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.deepEqual(resends,[]);
});
test('after another write took its nonce, a refused Deliverable CREATE stays uncertain; once the chain proves it over it reads as dead and reconciles as absent without asking the wallet',async()=>{
 const {w,use,over,input,capability,resends}=await refusedDeliverable(),check=()=>true;
 use(1);
 const used=await readNativeDemDelivery(capability(),input,resendWith(check));
 assert.equal(used.status,'indeterminate');assert.equal(isDeadRefusedCreate(used),false);assert.equal(mayPublishAgain(used),false);
 assert.equal((await reconcileNativeDemDelivery(capability(),input)).status,'indeterminate');
 await over();
 const read=await readNativeDemDelivery(capability(),input,resendWith(check));
 assert.equal(isDeadRefusedCreate(read),true);assert.equal(mayPublishAgain(read),true);
 assert.equal((await reconcileNativeDemDelivery(capability(),input)).status,'absent');
 assert.equal(w.captured.length,1);assert.deepEqual(resends,[]);
});
test('the new submission signs one replacement through the seller\'s authorization, and a later submission or read signs nothing',async()=>{
 const clock={time:1800000000000},{w,use,over,input,capability,authorize,stages}=await refusedDeliverable({now:()=>clock.time});
 use(1);await over();clock.time+=CONFIRMATION_WAIT_MS;
 const accepted=await submitNativeDemDelivery(capability(),input,authorize);
 assert.equal(accepted.status,'accepted',accepted.reason);
 // Each send asks the intent check, the signing check at its approval before the pass, the intent check again after the approval,
 // the signing check just before the pass opens and the signing check in the pass.
 const send=['intent','signing','intent','signing','signing'];
 assert.deepEqual(stages,[...send,...send],'the replacement is asked through the same checks as the first send');
 assert.equal(w.captured.length,2);assert.deepEqual(w.captured.map(request=>request.transaction.content.nonce),[1,2]);
 assert.equal((await readNativeDemDelivery(capability(),input)).status,'present');
 assert.equal((await submitNativeDemDelivery(capability(),input,authorize)).status,'accepted');
 assert.equal(w.captured.length,2,'one wallet signature for the replacement');
});
// The Deliverable is the retained report, with no re-derived time, so its replacement does not wait on a standing clock either.
test('a dead refused Deliverable CREATE is replaced once with the clock a second later, across a restart',async()=>{
 const clock={time:1800000000000},{w,use,over,input,capability,authorize}=await refusedDeliverable({now:()=>clock.time});
 use(1);await over();clock.time+=CONFIRMATION_WAIT_MS+1000;
 assert.equal((await submitNativeDemDelivery(capability(),input,authorize)).status,'accepted');
 assert.equal((await submitNativeDemDelivery(capability(),input,authorize)).status,'accepted');
 assert.equal(w.captured.length,2,'one wallet signature for the replacement');
});
test('a withdrawn authorization signs no replacement for a dead refused Deliverable CREATE',async()=>{
 const clock={time:1800000000000},{w,use,over,input,capability}=await refusedDeliverable({now:()=>clock.time});
 use(1);await over();clock.time+=CONFIRMATION_WAIT_MS;
 await assert.rejects(submitNativeDemDelivery(capability(),input,()=>false),{code:'not-authorized'});
 assert.equal(w.captured.length,1);
});
