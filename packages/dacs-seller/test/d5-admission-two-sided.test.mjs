import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {paymentEvidenceAddress} from '@kynesyslabs/dacs';
import { address,seller,buyer,pin,sourceBinding,artifactAuthority,T0,JOBS,PAYMENT_TX_REF,deliveredHashFor,requestFor,confirmationFor } from './helpers/d5-policy-fixtures.mjs';
const { composeSellerApproval,createExactOperatorApproval,createSellerContextAdmission,parsePolicyLedger,withContextHolds,heldPolicyBudget,sellerPurchaseSource,releaseSellerContextHolds }=await import('../src/devnet-demo/operator-approval.mjs');
const { sellerRecordsPurchaseResolver,sellerHeldEvidenceJobs }=await import('../src/devnet-demo/seller-purchase-source.mjs');
const { sellerJournalIssuance }=await import('../src/devnet-demo/seller-issuance.mjs');
const { acquireSellerStateLock,SELLER_STATE_LOCK_REFUSALS }=await import('../src/devnet-demo/seller-state-lock.mjs');
async function directory(t){const root=await mkdtemp(join(tmpdir(),'d5-unit-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
const purchase=()=>({jobId:JOBS[0],seller,buyer,listingPin:pin,sourceBinding,verifiedAgreementBinding:sourceBinding,agreementHash:'e'.repeat(64),amountOs:'1000000000',paymentObserved:true,paymentTxRef:{...PAYMENT_TX_REF},prePaymentOpen:false});
const unpaid=(prePaymentOpen)=>({...purchase(),paymentObserved:false,paymentTxRef:null,prePaymentOpen});
const policyInputs=(resolvePurchase,paymentPhaseIndex)=>({address,seller,sourceBinding,artifactAuthority,listingPin:()=>pin,resolvePurchase,paymentPhaseIndex,deliveryPhaseIndex:()=>3,deliveredPayloadHash:deliveredHashFor});
async function policy(t,{resolvePurchase=()=>null,limits={},paymentPhaseIndex=()=>2}={}){
 const evidencePath=join(await directory(t),'approvals.jsonl');
 const p=createExactOperatorApproval({maxTotalOs:'10000000000',evidencePath,now:()=>T0,sellerApproval:{mode:'policy',...limits},policy:policyInputs(resolvePurchase,paymentPhaseIndex)});
 return {p,evidencePath};
}
test('L7 a paid preparation and an unpaid context hold use separate hourly shares',async t=>{
 const {p,evidencePath}=await policy(t,{resolvePurchase:purchase,limits:{maxWriteTotalOs:'4000000000',maxWritesPerHour:2,maxTotalOsPerHour:'8000000000'}}),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});assert.equal(await p.prepare(r),true);
 const before=await readFile(evidencePath,'utf8'),a=createSellerContextAdmission({evidencePath,sellerApproval:{mode:'policy',maxWriteTotalOs:'4000000000',maxWritesPerHour:2,maxTotalOsPerHour:'8000000000'},now:()=>T0});
 assert.equal(await a.reserve({jobId:JOBS[1],effect:'b'.repeat(64),writes:2,hold:'admitted'}),null);
 const after=await readFile(evidencePath,'utf8');assert.ok(after.startsWith(before));
 assert.equal(heldPolicyBudget(withContextHolds(parsePolicyLedger(after).rows),T0).writes,3);
 assert.equal(await a.reserve({jobId:JOBS[2],effect:'c'.repeat(64),writes:1,hold:'full'}),'hourly-write-limit');assert.equal(await readFile(evidencePath,'utf8'),after);
});
