import test,{ after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod,mkdir,mkdtemp,readFile,rm,appendFile } from 'node:fs/promises';
import { existsSync,readFileSync,statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { address,seller,buyer,pin,sourceBinding,artifactAuthority,T0,JOBS,PAYMENT_TX_REF,deliveredHashFor,requestFor,confirmationFor } from './helpers/d5-policy-fixtures.mjs';
import { installNoNetworkTrap } from './helpers/no-network-trap.mjs';

// The real approval ledger over a private temporary directory, a scripted purchase source and scripted manual
// approvers. Nothing here touches a wallet, a journal or the network: a trap fails any fetch or socket call, and the
// file fails if one was made, even when the code under test swallowed the error. The trap is installed before the
// approval module is imported, so a call made while that module loads is recorded too.
const networkTrap=installNoNetworkTrap();
const { composeSellerApproval,createExactOperatorApproval,createSellerContextAdmission,parsePolicyLedger,heldPolicyBudget,serializedPolicy }=await import('../src/devnet-demo/operator-approval.mjs');
after(()=>{networkTrap.restore();assert.deepEqual(networkTrap.calls,[],'the retained approval tests made a network call');});
const MAX_TOTAL_OS='50000000000',LOCK_FILE='seller-state.lock',OPERATION_TIMEOUT_MS=30_000;
const purchase=()=>({seller,buyer,listingPin:pin,sourceBinding,verifiedAgreementBinding:sourceBinding,agreementHash:'e'.repeat(64),amountOs:'1000000000',paymentObserved:true,paymentTxRef:{...PAYMENT_TX_REF},prePaymentOpen:false});
const unpaid=()=>({...purchase(),paymentObserved:false,paymentTxRef:null,prePaymentOpen:true});
const evidence=(options={})=>requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem',...options});
const secondEvidence=()=>evidence({job:JOBS[1],nonce:2});
const artifactWrite=()=>requestFor({artifactKind:'Deliverable',job:JOBS[2],nonce:3});
const sessionWrite=()=>requestFor({artifactKind:'Deliverable',job:JOBS[3],nonce:4});
const executed=(request)=>confirmationFor(request,{executed:true});
// The fixture's writes debit 4 DEM, and a 5 DEM write is its waivable fee-cap refusal, so its policy caps one write at 4 DEM unless a test sets another cap.
const FIXTURE_WRITE_CAP='4000000000';
async function ledgerFixture(t,{limits={},maxTotalOs=MAX_TOTAL_OS,now=()=>T0}={}){
 const directory=await mkdtemp(join(tmpdir(),'p21b1-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const evidencePath=join(directory,'approvals.jsonl'),state={purchase:purchase(),resolved:0,hook:()=>{}};
 const resolvePurchase=async(jobId)=>{state.resolved++;await state.hook();return state.purchase&&{jobId,...state.purchase};};
 const policyInputs={address,seller,sourceBinding,artifactAuthority,listingPin:()=>pin,resolvePurchase,paymentPhaseIndex:()=>2,deliveryPhaseIndex:()=>3,deliveredPayloadHash:deliveredHashFor};
 // A restart is a new approval over the same file.
 const restart=()=>{const approval=createExactOperatorApproval({maxTotalOs,evidencePath,now,sellerApproval:{mode:'policy',maxWriteTotalOs:FIXTURE_WRITE_CAP,...limits},policy:policyInputs});t.after(()=>approval.stop());return approval;};
 const compose=(policy,manual=()=>assert.fail('the operator was asked'))=>composeSellerApproval({mode:'policy',policy,manual});
 return {evidencePath,directory,state,restart,compose,maxTotalOs,policyInputs};
}
const text=(path)=>readFile(path,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
const lines=async(path)=>(await text(path)).split('\n').filter(Boolean).map(line=>JSON.parse(line));
const parsed=async(path)=>parsePolicyLedger(await text(path));
const rowOf=async(path,id)=>(await parsed(path)).rows.find(row=>row.reservationId===id);
const linkedLines=async(path,id)=>(await lines(path)).filter(line=>line.reservationId===id&&line.confirmation);
const completions=async(path,id)=>(await lines(path)).filter(line=>line.reservationId===id&&line.outcome);
const signLines=async(path)=>(await lines(path)).filter(line=>line.format==='dacs-node2-seller-policy-sign-authorization/v1');
const openSigns=async(path)=>(await parsed(path)).rows.filter(row=>row.signAuthorized&&row.outcome===null);
const budget=async(path)=>heldPolicyBudget((await parsed(path)).rows,T0);
// A manual binding also carries its generation's process-local token.
const bindingOf=(prepared)=>({ledgerId:prepared.ledgerId,requestText:prepared.requestText,...(prepared.token?{token:prepared.token}:{})});
const withinTimeout=(work)=>Promise.race([work,new Promise((_,fail)=>setTimeout(()=>fail(new Error('operation did not complete: lock or flight not released')),OPERATION_TIMEOUT_MS).unref())]);
const rejectsWith=(work,code)=>assert.rejects(work,error=>error.code===code);
// The policy lock's identity while it is held: its file text and inode, read from inside a purchase read.
const lockToken=(directory)=>{const path=join(directory,'approvals.jsonl.policy-lock',LOCK_FILE);assert.ok(existsSync(path),'the policy lock is held while the operation runs');const stat=statSync(path,{bigint:true});return `${readFileSync(path,'utf8')}${stat.ino}:${stat.ctimeNs}`;};
const manualApprover=(fixture,{authorize=async()=>true,signal=null,now=()=>T0}={})=>createExactOperatorApproval({maxTotalOs:fixture.maxTotalOs,evidencePath:fixture.evidencePath,sellerApproval:{mode:'manual'},authorize,signal,now});

test('in policy mode retained.prepare writes one sign-authorized line and returns its ledgerId and exact requestText; manual mode returns ledgerId null and writes no reservation',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart());
 const prepared=await approval.retained.prepare(request);
 const signed=await signLines(fixture.evidencePath);
 assert.equal(signed.length,1);assert.equal(prepared.ledgerId,signed[0].reservationId);
 assert.equal(prepared.requestText,JSON.stringify(request));assert.equal(prepared.requestText,signed[0].requestBytes);assert.equal(signed[0].retained,true);
 const manualFixture=await ledgerFixture(t),manual=composeSellerApproval({mode:'manual',policy:manualFixture.restart(),manual:async()=>true});
 const manualPrepared=await manual.retained.prepare(evidence());
 assert.equal(manualPrepared.ledgerId,null);assert.equal(manualPrepared.requestText,JSON.stringify(evidence()));assert.equal(typeof manualPrepared.token,'object');
 assert.deepEqual(await signLines(manualFixture.evidencePath),[]);
});

test('while an evidence authorization is held, another write\'s approve, a mismatched confirmation, a policy refusal and a throwing policy each leave it open; the ledger is read and checked at every barrier',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),{ledgerId}=await approval.retained.prepare(evidence());
 const stillOpen=async(barrier)=>{
  const row=await rowOf(fixture.evidencePath,ledgerId);
  assert.equal(row?.outcome,null,`${barrier}: the authorization is open`);assert.deepEqual(await completions(fixture.evidencePath,ledgerId),[],`${barrier}: no completion line`);
 };
 await stillOpen('after prepare');
 assert.equal(await approval(artifactWrite()),true);await stillOpen('after another write\'s approve');
 assert.equal(await approval.confirm(confirmationFor(evidence())),false);await stillOpen('after a mismatched confirmation');
 fixture.state.purchase=unpaid();
 assert.equal(await approval(secondEvidence()),false);await stillOpen('after a policy refusal');
 fixture.state.hook=()=>{throw new Error('purchase source down');};
 await assert.rejects(approval(artifactWrite()),/purchase source down/);await stillOpen('after a throwing policy');
});

test('a refused first confirmation of a retained authorization appends an unlinked decision line and no completion; a later confirmation links once, and the ledger still parses',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(request);
 const before=(await lines(fixture.evidencePath)).length;
 fixture.state.purchase=false;
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),false);
 const added=(await lines(fixture.evidencePath)).slice(before);
 assert.equal(added.length,1);assert.equal(added[0].decision,'rejected');assert.equal(Object.hasOwn(added[0],'reservationId'),false);
 assert.deepEqual(await completions(fixture.evidencePath,prepared.ledgerId),[]);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).confirmed,null);
 fixture.state.purchase=purchase();
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
 assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).confirmed,'approved');
});

test('a repeated confirmation of an already confirmed retained authorization reruns current purchase/policy and exact-content/debit checks, reuses the counted hold and appends no duplicate linked decision',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(request);
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
 const confirmedText=await text(fixture.evidencePath),resolvedBefore=fixture.state.resolved;
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
 assert.ok(fixture.state.resolved>resolvedBefore,'the purchase was read again');assert.equal(await text(fixture.evidencePath),confirmedText,'no line was appended');
 const otherContent=executed(secondEvidence());
 assert.equal(await approval.retained.confirm(bindingOf(prepared),otherContent),false,'content must equal the exact request');
 fixture.state.purchase={...purchase(),amountOs:'2000000000'};
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),false,'a changed purchase refuses a replay');
 assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);assert.equal((await budget(fixture.evidencePath)).writes,1);
});

test('after a restart, reopen(ledgerId) rebuilds the exact request with no new line, and confirm and settle by id work without the original object',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),prepared=await fixture.compose(fixture.restart()).retained.prepare(request);
 const restarted=fixture.compose(fixture.restart()),before=await text(fixture.evidencePath);
 const reopened=await restarted.retained.reopen(prepared.ledgerId);
 assert.equal(await text(fixture.evidencePath),before,'reopen wrote nothing');
 assert.equal(reopened.ledgerId,prepared.ledgerId);assert.equal(reopened.requestText,prepared.requestText);assert.deepEqual(reopened.request,request);assert.ok(Object.isFrozen(reopened.request));
 assert.equal(await restarted.retained.confirm(bindingOf(reopened),executed(request)),true);
 await restarted.retained.settle(bindingOf(reopened),'spent');
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,1);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).outcome,'spent');
});

test('with maxWritesPerHour 1: prepare, restart, then prepare of the exact request returns the open authorization; reopened and reconfirmed across two restarts, heldPolicyBudget counts one write throughout',async t=>{
 const fixture=await ledgerFixture(t,{limits:{maxWritesPerHour:1}}),request=evidence();
 const prepared=await fixture.compose(fixture.restart()).retained.prepare(request);
 assert.equal((await budget(fixture.evidencePath)).writes,1);
 const second=fixture.compose(fixture.restart()),again=await second.retained.prepare(evidence());
 assert.equal(again.ledgerId,prepared.ledgerId);assert.equal((await signLines(fixture.evidencePath)).length,1);
 await second.retained.reopen(again.ledgerId);assert.equal(await second.retained.confirm(bindingOf(again),executed(request)),true);assert.equal((await budget(fixture.evidencePath)).writes,1);
 const third=fixture.compose(fixture.restart());await third.retained.reopen(prepared.ledgerId);
 assert.equal(await third.retained.confirm(bindingOf(prepared),executed(request)),true);
 assert.equal((await budget(fixture.evidencePath)).writes,1);assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);
});

test('settle(ledgerId, spent) twice appends one completion; settle released after spent refuses approval_settlement_conflict',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(evidence());
 await approval.retained.settle(bindingOf(prepared),'spent');await approval.retained.settle(bindingOf(prepared),'spent');
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,1);
 const settledText=await text(fixture.evidencePath);
 await rejectsWith(approval.retained.settle(bindingOf(prepared),'released'),'approval_settlement_conflict');
 assert.equal(await text(fixture.evidencePath),settledText);
});

test('an authorization the operator released: prepare of the exact request opens a new one; after a crash before the caller links it, open(requestText) returns it, so no second open authorization exists',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),first=await approval.retained.prepare(evidence());
 await approval.retained.settle(bindingOf(first),'released');
 const second=await approval.retained.prepare(evidence());
 assert.notEqual(second.ledgerId,first.ledgerId);assert.equal((await openSigns(fixture.evidencePath)).length,1);
 // The caller crashed before it kept the id: the restart finds the authorization by its exact bytes.
 const restarted=fixture.compose(fixture.restart());
 assert.deepEqual(await restarted.retained.open(second.requestText),{ledgerId:second.ledgerId,requestText:second.requestText});
 assert.equal(await restarted.retained.open(JSON.stringify(secondEvidence())),null);
 assert.equal((await restarted.retained.prepare(evidence())).ledgerId,second.ledgerId);assert.equal((await openSigns(fixture.evidencePath)).length,1);
});

test('a session write through the shared slot keeps its positive release: replacement and confirmation mismatch release it',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),first=artifactWrite(),second=sessionWrite();
 assert.equal(await approval(first),true);assert.equal(await approval(second),true);
 assert.equal((await lines(fixture.evidencePath)).filter(line=>line.outcome==='released'&&line.reason==='replaced').length,1);
 assert.equal(await approval.confirm(confirmationFor(first)),false);
 assert.equal((await lines(fixture.evidencePath)).filter(line=>line.outcome==='released'&&line.reason==='confirmation-mismatch').length,1);
 assert.equal((await openSigns(fixture.evidencePath)).length,0);
});

test('an evidence authorization held while an artifact write is prepared, confirmed and settled: the evidence row is untouched and both totals match the ledger',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(evidence()),write=artifactWrite();
 assert.equal(await approval(write),true);assert.equal(await approval.confirm(confirmationFor(write)),true);await approval.settle(write,'spent');
 const row=await rowOf(fixture.evidencePath,prepared.ledgerId);
 assert.equal(row.outcome,null);assert.equal(row.confirmed,null);
 const counted=await budget(fixture.evidencePath);
 assert.equal(counted.writes,2);assert.equal(counted.totalOs,2n*BigInt(write.content.debit.totalOs));
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,0);
});

test('retained.prepare refuses a request kind other than SettlementEvidence, and reopen refuses an unknown or already settled ledgerId',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart());
 await rejectsWith(approval.retained.prepare(artifactWrite()),'invalid_params');
 assert.equal(await text(fixture.evidencePath),'');
 await rejectsWith(approval.retained.reopen(randomUUID()),'approval_reservation_unavailable');
 const prepared=await approval.retained.prepare(evidence());await approval.retained.settle(bindingOf(prepared),'spent');
 await rejectsWith(approval.retained.reopen(prepared.ledgerId),'approval_reservation_unavailable');
});

test('two processes settling the same ledgerId through the policy lock produce one completion line',{timeout:15_000},async t=>{
 const fixture=await ledgerFixture(t),parent=fixture.compose(fixture.restart()),prepared=await parent.retained.prepare(evidence());
 const child=fork(new URL('./helpers/approval-settle-worker.mjs',import.meta.url),[],{stdio:['ignore','ignore','pipe','ipc']});
 t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}});
 const reading=once(child,'message');child.send({evidencePath:fixture.evidencePath,maxTotalOs:fixture.maxTotalOs,...bindingOf(prepared)});
 assert.deepEqual((await reading)[0],{type:'reading'});
 // The child holds the policy lock between its ledger read and its completion line.
 await rejectsWith(parent.retained.settle(bindingOf(prepared),'spent'),'seller_state_locked');
 assert.deepEqual(await completions(fixture.evidencePath,prepared.ledgerId),[]);
 const result=once(child,'message'),exited=once(child,'exit');child.send({type:'continue'});
 assert.deepEqual((await result)[0],{type:'result',networkCalls:[]});assert.equal((await exited)[0],0);
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,1);
 await parent.retained.settle(bindingOf(prepared),'spent');
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,1);
});

test('the settle worker reports a network call that the code it runs swallowed',{timeout:15_000},async t=>{
 const fixture=await ledgerFixture(t),parent=fixture.compose(fixture.restart()),prepared=await parent.retained.prepare(evidence());
 const child=fork(new URL('./helpers/approval-settle-worker.mjs',import.meta.url),[],{execArgv:['--import',new URL('./helpers/swallowed-fetch-preload.mjs',import.meta.url).href],stdio:['ignore','ignore','pipe','ipc']});
 t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}});
 const reading=once(child,'message');child.send({evidencePath:fixture.evidencePath,maxTotalOs:fixture.maxTotalOs,...bindingOf(prepared)});
 assert.deepEqual((await reading)[0],{type:'reading'});
 const result=once(child,'message'),exited=once(child,'exit');child.send({type:'continue'});
 const [message]=await result;assert.equal(message.type,'result');
 assert.ok(message.networkCalls.length>0&&message.networkCalls.every(name=>name==='fetch'),'the swallowed fetch is reported');assert.equal((await exited)[0],0);
});

test('first retained.prepare through real composeSellerApproval and the real ledger completes with exactly one policy-lock acquisition; an independent ledger operation then completes',async t=>{
 const fixture=await ledgerFixture(t),policy=fixture.restart(),approval=fixture.compose(policy),tokens=new Set();
 fixture.state.hook=()=>{tokens.add(lockToken(fixture.directory));};
 const prepared=await withinTimeout(approval.retained.prepare(evidence()));
 assert.equal(tokens.size,1,'every read inside the operation ran under one acquisition');
 assert.equal(existsSync(join(fixture.directory,'approvals.jsonl.policy-lock',LOCK_FILE)),false,'the lock is released');
 assert.deepEqual(await withinTimeout(approval.retained.open(prepared.requestText)),bindingOf(prepared));
 await withinTimeout(policy.stop());
});

test('first retained.confirm through the real ledger completes with exactly one policy-lock acquisition and one linked confirmation; an independent ledger operation then completes',async t=>{
 const fixture=await ledgerFixture(t),policy=fixture.restart(),approval=fixture.compose(policy),request=evidence(),prepared=await approval.retained.prepare(request),tokens=new Set();
 fixture.state.hook=()=>{tokens.add(lockToken(fixture.directory));};
 assert.equal(await withinTimeout(approval.retained.confirm(bindingOf(prepared),executed(request))),true);
 assert.equal(tokens.size,1);assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);
 assert.equal(existsSync(join(fixture.directory,'approvals.jsonl.policy-lock',LOCK_FILE)),false);
 await withinTimeout(approval.retained.settle(bindingOf(prepared),'spent'));await withinTimeout(policy.stop());
});

test('at deterministic barriers a retained preparation or confirmation refusal or throw releases its single policy lock and tracked flight; the next independent operation completes, with no nested public call',async t=>{
 const fixture=await ledgerFixture(t),policy=fixture.restart(),approval=fixture.compose(policy),request=evidence();
 const independent=async()=>{assert.equal(await withinTimeout(approval.retained.open(JSON.stringify(secondEvidence()))),null);};
 fixture.state.purchase=false;await rejectsWith(withinTimeout(approval.retained.prepare(request)),'approval_refused');await independent();
 fixture.state.purchase=purchase();fixture.state.hook=()=>{throw new Error('purchase source down');};
 await assert.rejects(withinTimeout(approval.retained.prepare(request)),/purchase source down/);await independent();
 fixture.state.hook=()=>{};const prepared=await approval.retained.prepare(request);
 fixture.state.purchase=false;assert.equal(await withinTimeout(approval.retained.confirm(bindingOf(prepared),executed(request))),false);await independent();
 fixture.state.purchase=purchase();fixture.state.hook=()=>{throw new Error('purchase source down');};
 await assert.rejects(withinTimeout(approval.retained.confirm(bindingOf(prepared),executed(request))),/purchase source down/);await independent();
 fixture.state.hook=()=>{};assert.equal(await withinTimeout(approval.retained.confirm(bindingOf(prepared),executed(request))),true);
 await withinTimeout(policy.stop());
});

test('confirm successfully, lose the broadcast answer and restart; unavailable purchase resolution, paymentObserved false or changed bound purchase data each makes reconfirmation false with the same hold; restore valid evidence and exact-byte replay succeeds with no second linked confirmation or budgeted write',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),first=fixture.compose(fixture.restart()),prepared=await first.retained.prepare(request);
 assert.equal(await first.retained.confirm(bindingOf(prepared),executed(request)),true);
 const restarted=fixture.compose(fixture.restart());await restarted.retained.reopen(prepared.ledgerId);
 const changes={'unavailable purchase resolution':null,'paymentObserved false':unpaid(),'changed bound purchase data':{...purchase(),paymentTxRef:{...PAYMENT_TX_REF,blockNumber:10}}};
 for(const [name,changed] of Object.entries(changes)){
  fixture.state.purchase=changed;const before=await text(fixture.evidencePath);
  assert.equal(await restarted.retained.confirm(bindingOf(prepared),executed(request)),false,name);
  assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).outcome,null,`${name}: same hold`);assert.equal((await budget(fixture.evidencePath)).writes,1,name);
  assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1,name);assert.ok((await text(fixture.evidencePath)).startsWith(before));
 }
 fixture.state.purchase=purchase();
 assert.equal(await restarted.retained.confirm(bindingOf(prepared),executed(request)),true);
 assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);assert.equal((await budget(fixture.evidencePath)).writes,1);
});

test('an unreadable ledger refuses prepare, reopen, confirm and settle with its cause kept; nothing is released',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(request);
 await appendFile(fixture.evidencePath,'{"not":"a ledger line"\n');const corrupt=await text(fixture.evidencePath);
 const keepsCause=(error)=>error instanceof Error&&Number.isSafeInteger(error.ledgerLine);
 await assert.rejects(approval.retained.prepare(secondEvidence()),keepsCause);
 await assert.rejects(approval.retained.reopen(prepared.ledgerId),keepsCause);
 await assert.rejects(approval.retained.confirm(bindingOf(prepared),executed(request)),keepsCause);
 await assert.rejects(approval.retained.settle(bindingOf(prepared),'released'),keepsCause);
 assert.equal(await text(fixture.evidencePath),corrupt,'nothing was appended or released');
});

test('retained.prepare refuses with no ledger line, as approve.prepare does for the same request, each mutation in the table: kind swapped to the artifact-create kind, agreement binding empty, null or other, CREATE address not derived from sender, program name and nonce, extra or missing metadata key, duplicate member in the exact bytes, resolved purchase price changed (and each other bound purchase field one at a time); the ledger is byte-identical before and after, and the unmutated request still opens one authorization',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart(),()=>assert.fail('a final refusal never falls back to the operator'));
 const requestMutations={
  'kind swapped to the artifact-create kind':(r)=>{r.content.kind='devnet-demo-artifact-storage-create';},
  'storage address not derived':(r)=>{r.content.storageAddress=`stor-${'0'.repeat(40)}`;},
  'program name not derived':(r)=>{r.content.programName='other-name';},
  'extra metadata key':(r)=>{const create=JSON.parse(r.content.exactCreate);create.metadata.extra='x';r.content.exactCreate=JSON.stringify(create);},
  'missing metadata key':(r)=>{const create=JSON.parse(r.content.exactCreate);delete create.metadata.contentHash;r.content.exactCreate=JSON.stringify(create);},
  'duplicate member in the exact storage bytes':(r)=>{r.content.exactStorageBytes=r.content.exactStorageBytes.replace('{','{"jobId":"duplicate",');},
  'duplicate member in the exact CREATE':(r)=>{r.content.exactCreate=r.content.exactCreate.replace('{','{"operation":"duplicate",');},
 };
 const purchaseMutations={
  'agreement binding empty':{agreementHash:''},'agreement binding null':{agreementHash:null},'agreement binding other':{agreementHash:'not-a-hash'},
  'resolved purchase price':{amountOs:'2000000000'},'payment transaction':{paymentTxRef:{...PAYMENT_TX_REF,txHash:'6'.repeat(64)}},'listing pin':{listingPin:{...pin,version:2}},
  'seller':{seller:`did:demos:agent:${'3'.repeat(64)}`},'job':{jobId:JOBS[4]},
 };
 // A request that is not payment evidence is refused at the boundary, before the policy reads anything.
 const refuse=async(name,request)=>{
  const before=await text(fixture.evidencePath),outcome=await approval.retained.prepare(request).then(()=>'not refused',error=>error.code);
  assert.equal(outcome,name==='kind swapped to the artifact-create kind'?'invalid_params':'approval_refused',name);assert.equal(await text(fixture.evidencePath),before,name);
 };
 for(const [name,mutate] of Object.entries(requestMutations)){const request=evidence();mutate(request);await refuse(name,request);}
 for(const [name,change] of Object.entries(purchaseMutations)){fixture.state.purchase={...purchase(),...change};await refuse(name,evidence());}
 fixture.state.purchase=purchase();
 const prepared=await approval.retained.prepare(evidence());
 assert.equal((await openSigns(fixture.evidencePath)).length,1);assert.equal(prepared.requestText,JSON.stringify(evidence()));
});

test('retained approval refuses a changed buyer chain identity',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart(),()=>assert.fail('a final refusal never falls back to the operator'));
 fixture.state.purchase={...purchase(),sourceBinding:{...sourceBinding,chainIdentity:'f'.repeat(64)}};
 const before=await text(fixture.evidencePath);
 await rejectsWith(approval.retained.prepare(evidence()),'approval_refused');
 assert.equal(await text(fixture.evidencePath),before,'the retained preparation wrote no ledger line');
 assert.equal(await approval(evidence()),false);
 assert.equal((await lines(fixture.evidencePath)).at(-1).policyReason,'purchase','the shared slot names the purchase refusal');
 assert.deepEqual(await openSigns(fixture.evidencePath),[]);
});

test('manual approval runs the same checks as policy approval, table {purchase closed, purchase unpaid, fee cap manually overridden, debit mismatch} × {retained.prepare, retained.confirm}: retained.prepare after a waivable policy refusal asks the operator and gates again after the yes, so a waived write is a ledger authorization with a ledgerId that counts one write; its confirm is true only with the exact-debit and fresh purchase checks passing, false when the debit does not match, and not refused by the policy fee cap that was manually overridden while the debit is within K9\'s 50 DEM ceiling (above it prepare stays refused); a purchase that closes or becomes unpaid during the manual callback refuses the prepare with no sign line',async t=>{
 // The policy's fee cap (3 DEM) is below the request's 4 DEM debit: a definite refusal the operator may waive.
 const fixture=await ledgerFixture(t,{limits:{maxWriteTotalOs:'3000000000'}});let asked=0,during=()=>{};
 const manual=manualApprover(fixture,{authorize:async()=>{asked++;during();return true;}}),approval=fixture.compose(fixture.restart(),manual);
 const request=evidence(),writes=async(count,why)=>assert.equal((await budget(fixture.evidencePath)).writes,count,why);
 const prepared=await approval.retained.prepare(request);
 assert.equal(typeof prepared.ledgerId,'string');assert.equal(asked,1);assert.equal((await signLines(fixture.evidencePath)).length,1);
 await writes(1,'the waived write counts one policy write');
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true,'the overridden fee cap does not refuse the confirm');
 const mismatched=executed(request);mismatched.response.data.transaction.content.transaction_fee.network_fee='2000000000';
 assert.equal(await approval.retained.confirm(bindingOf(prepared),mismatched),false,'debit mismatch');
 await writes(1,'a false confirm leaves the hold unchanged and counts no second write');
 // A purchase that ends while the operator answers is refused after the yes, with no sign line.
 for(const [index,[name,changed]] of [['purchase closes during the manual callback',false],['purchase becomes unpaid during the manual callback',unpaid()]].entries()){
  const other=evidence({job:JOBS[1],nonce:2+index}),signs=(await signLines(fixture.evidencePath)).length;during=()=>{fixture.state.purchase=changed;};
  await rejectsWith(approval.retained.prepare(other),'approval_refused');during=()=>{};fixture.state.purchase=purchase();
  assert.equal((await signLines(fixture.evidencePath)).length,signs,`${name}: no sign line`);assert.equal(await approval.retained.open(JSON.stringify(other)),null,name);
 }
 await writes(1,'a refused waiver counts nothing');
 // Definite policy refusals that no manual answer may waive never reach the operator (an open generation of the same
 // bytes would be returned as it is, so the first is released).
 await approval.retained.settle(bindingOf(prepared),'released');
 const before=asked;fixture.state.purchase=false;await rejectsWith(approval.retained.prepare(request),'approval_refused');
 fixture.state.purchase=unpaid();await rejectsWith(approval.retained.prepare(request),'approval_refused');
 fixture.state.purchase=purchase();const inconsistent=evidence();inconsistent.content.debit.totalOs='4000000001';
 await rejectsWith(approval.retained.prepare(inconsistent),'approval_refused');assert.equal(asked,before);
 // The 50 DEM ceiling: a debit of exactly 50 DEM is confirmed, one OS more is never approved.
 const atCeiling=evidence({rpcFeeDem:'47',nonce:5}),atCeilingDecision=await approval.retained.prepare(atCeiling);
 assert.equal(await approval.retained.confirm(bindingOf(atCeilingDecision),executed(atCeiling)),true);
 const aboveCeiling=evidence({rpcFeeDem:'47.000000001',nonce:6});
 await rejectsWith(approval.retained.prepare(aboveCeiling),'approval_refused');
 await rejectsWith(approval.retained.confirm({ledgerId:null,requestText:JSON.stringify(aboveCeiling)},executed(aboveCeiling)),'approval_reservation_unavailable');
 await writes(1,'only the ceiling write is held');
});

test('confirmRetained refuses an otherwise valid executed confirmation whose fee members disagree with the declared debit, and one carrying a 2 MB unrelated member; it returns false and the ledger grows by 0 bytes',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(request),before=await text(fixture.evidencePath);
 const disagreeing=executed(request);disagreeing.response.data.transaction.content.transaction_fee.rpc_fee='2000000000';
 assert.equal(await approval.retained.confirm(bindingOf(prepared),disagreeing),false);
 const oversized=executed(request);oversized.response.data.unrelated='x'.repeat(2*1024*1024);
 assert.equal(await approval.retained.confirm(bindingOf(prepared),oversized),false);
 assert.equal(await text(fixture.evidencePath),before);assert.equal(Buffer.byteLength(await text(fixture.evidencePath)),Buffer.byteLength(before));
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
});

test('two retained.prepare calls for the same wallet, nonce and exact CREATE that differ only in display-only purpose: the second returns the open row or refuses, and one open sign authority exists afterwards',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),first=evidence(),renamed=evidence();renamed.purpose='A different display-only purpose';
 const prepared=await approval.retained.prepare(first),before=await text(fixture.evidencePath);
 // Only the exact bytes address an open authorization: a display-only difference is refused, not answered with the old row.
 await assert.rejects(approval.retained.prepare(renamed),error=>error.code==='approval_refused'&&error.reason==='sign-authorization-open');
 assert.equal(await text(fixture.evidencePath),before);
 assert.equal((await approval.retained.prepare(evidence())).ledgerId,prepared.ledgerId);assert.equal((await openSigns(fixture.evidencePath)).length,1);
 // The same wallet and nonce with a different CREATE is refused outright.
 const different=evidence({job:JOBS[1]});await rejectsWith(approval.retained.prepare(different),'approval_refused');assert.equal((await openSigns(fixture.evidencePath)).length,1);
});

test('a manual approval whose authorize double aborts the supplied signal and then returns true, table {abort fired inside authorize, signal already aborted before the call, abort fired after authorize resolved true and before the decision is recorded (held at a barrier)} × {retained.prepare in manual mode, shared-slot approve in manual mode}: each refuses operator_closing, no approved line is appended or kept in the in-process map, the ledger is byte-identical to before, the already-aborted case never calls authorize, and the next independent approval completes',async t=>{
 const cases={
  'abort fired inside authorize':{arm:(c)=>({authorize:async()=>{c.abort();return true;}})},
  'signal already aborted before the call':{arm:(c)=>{c.abort();return {authorize:async()=>{throw new Error('authorize was called');}};}},
  'abort fired after authorize resolved and before the decision is recorded':{arm:(c,fire)=>({authorize:async()=>{fire.armed=true;return true;},now:()=>{if(fire.armed)c.abort();return T0;}})},
 };
 for(const [name,{arm}] of Object.entries(cases))for(const route of ['retained.prepare','shared-slot approve']){
  const fixture=await ledgerFixture(t),controller=new AbortController(),request=evidence(),before=await text(fixture.evidencePath);
  const manual=manualApprover(fixture,{...arm(controller,{armed:false}),signal:controller.signal}),approval=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual});
  await rejectsWith(route==='retained.prepare'?approval.retained.prepare(request):approval(request),'operator_closing');
  assert.equal(await text(fixture.evidencePath),before,`${name} / ${route}: the ledger is byte-identical`);
  if(route==='retained.prepare')assert.equal(await approval.retained.open(JSON.stringify(request)),null,`${name}: nothing kept in the in-process map`);
  const next=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual:manualApprover(fixture)});
  assert.equal(route==='retained.prepare'?(await next.retained.prepare(request)).ledgerId:await next(request),route==='retained.prepare'?null:true,`${name} / ${route}: the next approval completes`);
 }
});

test('confirmRetained(ledgerId, c) with c in {null, false, 0, \'\'} on an open sign-authorized reservation returns false and the reservation is still open; no appended line carries its reservationId, parsePolicyLedger still reads the evidence file, another request\'s prepare and approval complete without waiting, and a later exact confirmation links once; the shared-slot approve(request, null) keeps today\'s confirmation-mismatch release and the ledger still parses',async t=>{
 const fixture=await ledgerFixture(t),request=evidence(),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(request);
 for(const falsy of [null,false,0,'']){
  const before=await text(fixture.evidencePath);
  assert.equal(await approval.retained.confirm(bindingOf(prepared),falsy),false,`${String(falsy)||'empty string'}`);
  assert.equal(await text(fixture.evidencePath),before);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).outcome,null);
 }
 assert.equal((await lines(fixture.evidencePath)).filter(line=>line.reservationId===prepared.ledgerId).length,1,'only the sign line carries the reservationId');
 const other=secondEvidence();assert.ok((await withinTimeout(approval.retained.prepare(other))).ledgerId);assert.equal(await withinTimeout(approval(artifactWrite())),true);
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);assert.equal((await linkedLines(fixture.evidencePath,prepared.ledgerId)).length,1);
 const session=fixture.compose(fixture.restart()),write=sessionWrite();
 assert.equal(await session(write),true);assert.equal(await session.confirm(null),false);
 assert.equal((await lines(fixture.evidencePath)).filter(line=>line.outcome==='released'&&line.reason==='confirmation-mismatch').length,1);
 assert.ok((await parsed(fixture.evidencePath)).rows.length>0);
});

const ROOT_IGNORES_PERMISSIONS=process.getuid?.()===0;
test('a sign line whose sync fails after it was written rejects with that error and leaves no open authorization; once the directory syncs, prepare opens one authorization and counts one write',{skip:ROOT_IGNORES_PERMISSIONS},async t=>{
 const fixture=await ledgerFixture(t),outer=join(fixture.directory,'outer'),inner=join(outer,'inner');
 await mkdir(inner,{recursive:true});
 const evidencePath=join(inner,'approvals.jsonl'),request=evidence();
 const approval=fixture.compose(createExactOperatorApproval({maxTotalOs:fixture.maxTotalOs,evidencePath,now:()=>T0,sellerApproval:{mode:'policy'},policy:fixture.policyInputs}));
 // The ledger directory's entry in its parent cannot be synced: the line is written whole, then the append throws.
 await chmod(outer,0o300);
 try{
  await assert.rejects(approval.retained.prepare(request),error=>error.code==='EACCES');
  assert.deepEqual(await openSigns(evidencePath),[]);
 }finally{await chmod(outer,0o700);}
 const prepared=await approval.retained.prepare(request);
 assert.equal((await openSigns(evidencePath)).length,1);assert.equal(prepared.requestText,JSON.stringify(request));assert.equal((await budget(evidencePath)).writes,1);
});

test('a manual authorization lives only in its process: after a restart open(requestText) returns null and prepare asks the operator again',async t=>{
 const fixture=await ledgerFixture(t);let asked=0;
 const manual=async()=>{asked++;return true;},first=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual});
 const prepared=await first.retained.prepare(evidence());
 assert.deepEqual(await first.retained.open(prepared.requestText),bindingOf(prepared));
 const restarted=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual});
 assert.equal(await restarted.retained.open(prepared.requestText),null);
 assert.equal((await restarted.retained.prepare(evidence())).ledgerId,null);assert.equal(asked,2);
 assert.equal(await text(fixture.evidencePath),'');
});

test('settle by id still completes after the approval is stopped, and a second settle of the same outcome is a no-op',async t=>{
 const fixture=await ledgerFixture(t),policy=fixture.restart(),approval=fixture.compose(policy),request=evidence(),prepared=await approval.retained.prepare(request);
 assert.equal(await approval.retained.confirm(bindingOf(prepared),executed(request)),true);
 await policy.stop();
 await approval.retained.settle(bindingOf(prepared),'spent');await approval.retained.settle(bindingOf(prepared),'spent');
 assert.equal((await completions(fixture.evidencePath,prepared.ledgerId)).length,1);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).outcome,'spent');
});

test('the retained ledger\'s revocationGeneration moves by one, synchronously, when a release starts, in manual and policy mode, also when that release then fails; prepare, open, reopen, confirm and a spent or unknown settlement leave it',async t=>{
 const fixture=await ledgerFixture(t),retained=fixture.compose(fixture.restart()).retained,request=evidence();
 const g0=retained.revocationGeneration();
 assert.ok(Number.isSafeInteger(g0)&&g0>=0,'a non-negative safe integer');
 const first=await retained.prepare(request);
 assert.deepEqual(await retained.open(first.requestText),bindingOf(first));await retained.reopen(first.ledgerId);
 assert.equal(await retained.confirm(bindingOf(first),executed(request)),true);
 assert.equal(retained.revocationGeneration(),g0,'prepare, open, reopen and confirm leave it');
 const releasing=retained.settle(bindingOf(first),'released');
 assert.equal(retained.revocationGeneration(),g0+1,'it moved before the release settled');
 await releasing;
 const second=await retained.prepare(secondEvidence());
 await retained.settle(bindingOf(second),'unknown');await retained.settle(bindingOf(second),'spent');
 assert.equal(retained.revocationGeneration(),g0+1,'an unknown or spent settlement leaves it');
 await rejectsWith(retained.settle({ledgerId:second.ledgerId,requestText:'TEST-other'},'released'),'approval_reservation_unavailable');
 assert.equal(retained.revocationGeneration(),g0+2,'a release counts when it starts, also when it then fails');
 const manualFixture=await ledgerFixture(t),manual=composeSellerApproval({mode:'manual',policy:manualFixture.restart(),manual:async()=>true}).retained;
 const m0=manual.revocationGeneration(),grant=await manual.prepare(evidence());
 assert.equal(grant.ledgerId,null);assert.equal(manual.revocationGeneration(),m0,'a manual grant leaves it');
 const ending=manual.settle(bindingOf(grant),'released');
 assert.equal(manual.revocationGeneration(),m0+1,'a manual release moved it before its promise settled');
 await ending;
 assert.equal(await manual.open(grant.requestText),null,'the released grant is closed');
});

const SIGN_FORMAT='dacs-node2-seller-policy-sign-authorization/v1';
const signLineFor=(requestBytes,mark={retained:true})=>JSON.stringify({format:SIGN_FORMAT,reservationId:randomUUID(),approvalHash:createHash('sha256').update(requestBytes).digest('hex'),requestBytes,totalOs:JSON.parse(requestBytes).content.debit.totalOs,recordedAt:T0,...mark})+'\n';

test('open(requestText) refuses with approval_ambiguous when two open authorizations hold the same exact bytes, instead of reporting none',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(evidence());
 await appendFile(fixture.evidencePath,signLineFor(prepared.requestText));
 await rejectsWith(approval.retained.open(prepared.requestText),'approval_ambiguous');
});

test('a retained row whose stored bytes are not the canonical JSON of their request is refused by open and reopen with approval_ledger_mismatch',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),spaced=JSON.stringify(evidence(),null,1),line=signLineFor(spaced);
 await appendFile(fixture.evidencePath,line);
 await rejectsWith(approval.retained.open(spaced),'approval_ledger_mismatch');
 await rejectsWith(approval.retained.reopen(JSON.parse(line).reservationId),'approval_ledger_mismatch');
});

// Every by-id operation and the exact-request lookup refuse a sign row that a session write owns: it is not a retained authorization.
const assertNotRetainable=async(fixture,request,ledgerId)=>{
 const approval=fixture.compose(fixture.restart()),before=await text(fixture.evidencePath),held=await budget(fixture.evidencePath),binding={ledgerId,requestText:JSON.stringify(request)};
 await assert.rejects(approval.retained.prepare(request),error=>error.code==='approval_refused'&&error.reason==='sign-authorization-open');
 assert.deepEqual(await budget(fixture.evidencePath),held,'the session row keeps holding its budget');
 assert.equal(await approval.retained.open(binding.requestText),null);
 await rejectsWith(approval.retained.reopen(ledgerId),'approval_reservation_unavailable');
 await rejectsWith(approval.retained.confirm(binding,executed(request)),'approval_reservation_unavailable');
 await rejectsWith(approval.retained.settle(binding,'released'),'approval_reservation_unavailable');
 assert.equal(await text(fixture.evidencePath),before,'the ledger is byte-identical');await parsed(fixture.evidencePath);
};

test('the sign row of a manually held session write (it carries an attemptId) is no retained authorization: prepare refuses sign-authorization-open, open returns null, reopen, confirm and settle by id reject, and the ledger is unchanged and still parses',async t=>{
 // The policy fee cap (3 DEM) is below the request's 4 DEM debit: the write is held, and the operator's yes signs it with an attemptId.
 const fixture=await ledgerFixture(t,{limits:{maxWriteTotalOs:'3000000000'}}),request=evidence();
 assert.equal(await fixture.compose(fixture.restart(),manualApprover(fixture))(request),true);
 const [signed]=await signLines(fixture.evidencePath);assert.ok(signed.attemptId,'the sign line carries the held attempt');
 await assertNotRetainable(fixture,request,signed.reservationId);
});

test('the sign row a live session write of this process holds in the shared slot is no retained authorization; after a restart it is still none',async t=>{
 const fixture=await ledgerFixture(t),session=fixture.compose(fixture.restart()),request=evidence();
 assert.equal(await session(request),true);
 const [signed]=await signLines(fixture.evidencePath);
 // The same approval that owns the shared slot refuses it by every retained operation.
 const before=await text(fixture.evidencePath);
 await assert.rejects(session.retained.prepare(request),error=>error.reason==='sign-authorization-open');
 assert.equal(await session.retained.open(JSON.stringify(request)),null);
 await rejectsWith(session.retained.settle({ledgerId:signed.reservationId,requestText:JSON.stringify(request)},'released'),'approval_reservation_unavailable');
 assert.equal(await text(fixture.evidencePath),before);
 // The ledger, not this process's memory, says the row is the session's.
 assert.equal(Object.hasOwn(signed,'retained'),false);await assertNotRetainable(fixture,request,signed.reservationId);
});

test('a settled manual authorization ends only its own generation: the same bytes are prepared again under a new token, and a repeat of the first settlement neither cancels nor confirms the later one',async t=>{
 const fixture=await ledgerFixture(t);let asked=0;
 const approval=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual:async()=>{asked++;return true;}}),request=evidence();
 const first=await approval.retained.prepare(request);
 await approval.retained.settle(first,'released');
 const second=await approval.retained.prepare(request);
 assert.equal(asked,2,'released bytes are asked about again');assert.notEqual(second.token,first.token);assert.equal(second.requestText,first.requestText);
 await approval.retained.settle(first,'released');await rejectsWith(approval.retained.settle(first,'spent'),'approval_settlement_conflict');
 await rejectsWith(approval.retained.confirm(first,executed(request)),'approval_reservation_unavailable');
 await rejectsWith(approval.retained.confirm({ledgerId:null,requestText:first.requestText},executed(request)),'approval_reservation_unavailable');
 assert.deepEqual(await approval.retained.open(first.requestText),bindingOf(second));
 assert.equal(await approval.retained.confirm(second,executed(request)),true);
 await approval.retained.settle(second,'spent');assert.equal(await approval.retained.open(second.requestText),null);
 // A settlement that leaves the outcome open settles nothing; one without a token names no generation.
 const other=secondEvidence(),decision=await approval.retained.prepare(other);
 await approval.retained.settle(decision,'unknown');
 await rejectsWith(approval.retained.settle({ledgerId:null,requestText:decision.requestText},'released'),'approval_reservation_unavailable');
 assert.equal(await approval.retained.confirm(decision,executed(other)),true);
 assert.equal(await text(fixture.evidencePath),'');
});

test('a prepare of manual bytes that are pending or open shares that generation and its one prompt; a repeat settlement of an ended generation while the next one is pending leaves the next one to its own answer',async t=>{
 const fixture=await ledgerFixture(t);let asked=0,answer;
 const manual=()=>{asked++;return new Promise(resolve=>{answer=resolve;});};
 const approval=composeSellerApproval({mode:'manual',policy:fixture.restart(),manual}),request=evidence();
 const until=async(count)=>{while(asked<count)await new Promise(resolve=>setImmediate(resolve));};
 const first=approval.retained.prepare(request),concurrent=approval.retained.prepare(evidence());
 await until(1);
 assert.equal(await approval.retained.open(JSON.stringify(request)),null,'a pending answer is not open');
 answer(true);
 const [a,b]=await Promise.all([first,concurrent]);
 assert.equal(asked,1,'one prompt');assert.equal(a.token,b.token);
 assert.equal((await approval.retained.prepare(evidence())).token,a.token);assert.equal(asked,1,'open bytes are not asked about again');
 await approval.retained.settle(a,'released');
 const later=approval.retained.prepare(request);
 await until(2);
 await approval.retained.settle(b,'released');
 answer(true);
 const next=await later;
 assert.notEqual(next.token,a.token);assert.equal(await approval.retained.confirm(next,executed(request)),true);
 await rejectsWith(approval.retained.confirm(a,executed(request)),'approval_reservation_unavailable');
 // A declined answer ends its generation for every caller sharing it; the next prepare asks again.
 await approval.retained.settle(next,'spent');
 const declined=approval.retained.prepare(request),sharing=approval.retained.prepare(evidence());
 await until(3);answer(false);
 await rejectsWith(declined,'approval_refused');await rejectsWith(sharing,'approval_refused');
 const retry=approval.retained.prepare(request);await until(4);answer(true);assert.equal((await retry).ledgerId,null);
});

test('a session sign row is never adopted by another approval object on the same ledger, while its owner lives or after a restart: with maxWritesPerHour 1 no second write is authorized and the owner still confirms; a retained:true row is recovered by any object',async t=>{
 const fixture=await ledgerFixture(t,{limits:{maxWritesPerHour:1}}),owner=fixture.restart(),session=fixture.compose(owner),request=evidence();
 assert.equal(await session(request),true);
 const [signed]=await signLines(fixture.evidencePath);assert.equal(Object.hasOwn(signed,'retained'),false);
 // A second live approval object over the same ledger, while the owner holds the row.
 await assertNotRetainable(fixture,request,signed.reservationId);
 const other=fixture.restart();
 assert.ok((await other.authorizeRetained(secondEvidence())).waiver,'the hourly write limit still counts the session row');
 assert.equal((await signLines(fixture.evidencePath)).length,1);
 assert.equal(await session.confirm(executed(request)),true,'the owner confirms its own write');
 // A restart: the owner's memory is gone, and the ledger still says the row is the session's.
 await owner.stop();
 await assertNotRetainable(fixture,request,signed.reservationId);
 assert.ok((await fixture.restart().authorizeRetained(secondEvidence())).waiver);assert.equal((await budget(fixture.evidencePath)).writes,1);
 const retainedFixture=await ledgerFixture(t),prepared=await retainedFixture.compose(retainedFixture.restart()).retained.prepare(evidence());
 const recovering=retainedFixture.compose(retainedFixture.restart());
 assert.deepEqual(await recovering.retained.open(prepared.requestText),bindingOf(prepared));
 assert.equal((await recovering.retained.reopen(prepared.ledgerId)).requestText,prepared.requestText);
 await recovering.retained.settle(bindingOf(prepared),'released');assert.equal((await rowOf(retainedFixture.evidencePath,prepared.ledgerId)).outcome,'released');
});

test('with a 4 DEM authorization open, a request that differs from its exact bytes in any member (a 51 DEM debit, one debit component, timestamp, job, method, address, kind, CREATE, display-only purpose) is refused with no new line and the hold kept; the original bytes return the one authorization',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart(),()=>assert.fail('a refusal for an open authorization never asks the operator')),request=evidence();
 const prepared=await approval.retained.prepare(request),before=await text(fixture.evidencePath);
 const variants={
  '51 DEM debit':(c)=>{c.debit.rpcFeeDem='48';c.debit.totalDem='51';c.debit.totalOs='51000000000';},
  '60 DEM debit total':(c)=>{c.debit.totalOs='60000000000';},
  'one debit component':(c)=>{c.debit.networkFeeDem='2';},
  timestamp:(c)=>{c.timestamp=8;},
  job:(c)=>{c.jobId=JOBS[1];},
  kind:(c)=>{c.kind='devnet-demo-artifact-storage-create';},
  CREATE:(c)=>{c.exactCreate=evidence({job:JOBS[1]}).content.exactCreate;},
  'display-only purpose':(_,r)=>{r.purpose='A different display-only purpose';},
  method:(_,r)=>{r.method='signTransaction';},
  address:(_,r)=>{r.address=`0x${'4'.repeat(64)}`;},
 };
 for(const [name,mutate] of Object.entries(variants)){
  const changed=evidence();mutate(changed.content,changed);
  await assert.rejects(approval.retained.prepare(changed),error=>name==='kind'?error.code==='invalid_params':error.code==='approval_refused'&&error.reason==='sign-authorization-open',name);
  assert.equal(await text(fixture.evidencePath),before,`${name}: no line`);assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).outcome,null,`${name}: the hold is kept`);
 }
 const again=await approval.retained.prepare(evidence());
 assert.equal(again.ledgerId,prepared.ledgerId);assert.equal(again.requestText,prepared.requestText);assert.equal((await budget(fixture.evidencePath)).writes,1);
});

test('the ledger accepts retained:true only on a payment-evidence sign line without an attemptId, exposes it on the row, and counts the same budgets with or without the mark',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),prepared=await approval.retained.prepare(evidence());
 assert.equal(await approval(artifactWrite()),true);
 const ledger=await text(fixture.evidencePath),rows=parsePolicyLedger(ledger).rows;
 assert.equal(rows.find(row=>row.reservationId===prepared.ledgerId).retained,true);assert.equal(rows.find(row=>row.signAuthorized&&row.reservationId!==prepared.ledgerId).retained,false);
 const edit=(source,change)=>source.split('\n').map(line=>line&&JSON.parse(line).retained?JSON.stringify(change(JSON.parse(line))):line).join('\n');
 const unmarked=edit(ledger,row=>{const line={...row};delete line.retained;return line;});
 assert.notEqual(unmarked,ledger);assert.deepEqual(heldPolicyBudget(parsePolicyLedger(unmarked).rows,T0),heldPolicyBudget(rows,T0));
 const malformed=(source,name)=>assert.throws(()=>parsePolicyLedger(source),/malformed/,name);
 malformed(edit(ledger,row=>({...row,retained:false})),'retained false');malformed(edit(ledger,row=>({...row,retained:'true'})),'retained not true');
 malformed(signLineFor(JSON.stringify(artifactWrite())),'an artifact write');malformed(signLineFor(JSON.stringify(evidence({phase:'deliver-storage-program'}))),'delivery-phase evidence');
 // A held write's sign line carries its attempt: it cannot also be retained.
 const held=await ledgerFixture(t,{limits:{maxWriteTotalOs:'3000000000'}});
 assert.equal(await held.compose(held.restart(),manualApprover(held))(evidence()),true);
 const heldLedger=await text(held.evidencePath),withAttempt=heldLedger.split('\n').map(line=>line&&JSON.parse(line).attemptId&&JSON.parse(line).requestBytes&&JSON.parse(line).format===SIGN_FORMAT?JSON.stringify({...JSON.parse(line),retained:true}):line).join('\n');
 parsePolicyLedger(heldLedger);assert.notEqual(withAttempt,heldLedger);malformed(withAttempt,'retained with an attemptId');
});

test('retained operations cut a context line a crash tore at the ledger tail, as the public path does, instead of failing on it',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),request=evidence(),prepared=await approval.retained.prepare(request);
 const torn=`{"format":"dacs-node2-seller-context-admission/v1","holdId":"${randomUUID()}","jobId":"`;
 const operations={
  prepare:()=>approval.retained.prepare(secondEvidence()),open:()=>approval.retained.open(prepared.requestText),reopen:()=>approval.retained.reopen(prepared.ledgerId),
  confirm:()=>approval.retained.confirm(bindingOf(prepared),executed(request)),settle:()=>approval.retained.settle(bindingOf(prepared),'unknown'),
 };
 for(const [name,operation] of Object.entries(operations)){
  await appendFile(fixture.evidencePath,torn);
  await operation();
  assert.ok(!(await text(fixture.evidencePath)).includes(torn),`${name}: the torn line is cut`);
 }
 assert.equal((await rowOf(fixture.evidencePath,prepared.ledgerId)).confirmed,'approved');
});

test('delivery-phase SettlementEvidence (not the payment-evidence kind) is refused invalid_params before either approval source runs, and by authorizeRetained itself',async t=>{
 const fixture=await ledgerFixture(t),delivery=evidence({phase:'deliver-storage-program'}),policy=fixture.restart();
 assert.equal(delivery.content.artifactKind,'SettlementEvidence');assert.equal(delivery.content.kind,'devnet-demo-artifact-storage-create');
 await rejectsWith(fixture.compose(policy).retained.prepare(delivery),'invalid_params');
 await rejectsWith(composeSellerApproval({mode:'manual',policy,manual:()=>assert.fail('the operator was asked')}).retained.prepare(delivery),'invalid_params');
 await rejectsWith(policy.authorizeRetained(delivery),'invalid_params');
 assert.equal(await text(fixture.evidencePath),'');
});

test('settle(id, unknown) needs an open retained authorization, and a confirm or settle whose requestText is not that authorization\'s bytes is refused; nothing is appended',async t=>{
 const fixture=await ledgerFixture(t),approval=fixture.compose(fixture.restart()),request=evidence(),prepared=await approval.retained.prepare(request),before=await text(fixture.evidencePath);
 await rejectsWith(approval.retained.settle({ledgerId:randomUUID(),requestText:prepared.requestText},'unknown'),'approval_reservation_unavailable');
 const foreign={ledgerId:prepared.ledgerId,requestText:JSON.stringify(secondEvidence())};
 await rejectsWith(approval.retained.confirm(foreign,executed(request)),'approval_reservation_unavailable');
 await rejectsWith(approval.retained.settle(foreign,'released'),'approval_reservation_unavailable');
 await approval.retained.settle(bindingOf(prepared),'unknown');
 assert.equal(await text(fixture.evidencePath),before);
});

// A refusal the operator may waive: 5 DEM against the fixture's 4 DEM fee cap, so the policy refuses only write-fee-cap.
const waivable=(options={})=>evidence({rpcFeeDem:'2',...options});

for(const [reason,limits] of [['hourly-write-limit',{maxWritesPerHour:1}],['hourly-dem-limit',{maxTotalOsPerHour:'5000000000'}]]){
 test(`a manual yes for a ${reason} refusal with room under every other limit is signed`,async t=>{
  const fixture=await ledgerFixture(t,{limits}),asked=[];
  const manual=manualApprover(fixture,{authorize:async()=>{asked.push(1);return true;}}),{retained}=fixture.compose(fixture.restart(),manual);
  await retained.prepare(evidence());
  assert.equal(asked.length,0,'the first write is within the limit');
  assert.equal((await fixture.restart().authorizeRetained(secondEvidence())).waiver!==undefined,true);
  assert.equal(typeof (await retained.prepare(secondEvidence())).ledgerId,'string');
  assert.equal(asked.length,1);assert.equal((await signLines(fixture.evidencePath)).length,2);
  const refused=(await lines(fixture.evidencePath)).filter(line=>line.decision==='rejected').map(line=>line.policyReason);
  assert.deepEqual([...new Set(refused)],[reason]);
 });
}

for(const [cap,prior,request] of [['fee',1,waivable],['job',6,evidence]]){
 for(const [reason,limits] of [['hourly-write-limit',{maxWritesPerHour:prior}],['hourly-dem-limit',{maxTotalOsPerHour:String(prior*4_000_000_000+1_000_000_000)}]]){
  test(`retained sweeps wait for ${reason} before asking once about the ${cap} cap`,async t=>{
   let at=T0,asked=0;
   const now=()=>at,fixture=await ledgerFixture(t,{limits,now});
   const manual=manualApprover(fixture,{now,authorize:()=>{asked++;return true;}});
   const {retained}=fixture.compose(fixture.restart(),manual);
   for(let nonce=1;nonce<=prior;nonce++){
    const held=await retained.prepare(evidence({nonce}));
    await retained.settle(bindingOf(held),'spent');
   }
   const before=await text(fixture.evidencePath),next=()=>request({nonce:prior+1});
   for(const elapsed of [60_000,180_000,3_599_999]){
    at=T0+elapsed;
    await assert.rejects(retained.prepare(next()),{code:'approval_refused',reason});
    assert.equal(asked,0);
    assert.equal(await text(fixture.evidencePath),before);
   }
   at=T0+3_600_001;
   const approved=await retained.prepare(next());
   assert.equal(typeof approved.ledgerId,'string');
   assert.deepEqual(await fixture.compose(fixture.restart()).retained.prepare(next()),bindingOf(approved));
   assert.equal(asked,1);
   assert.equal((await signLines(fixture.evidencePath)).length,prior+1);
   assert.equal(heldPolicyBudget((await parsed(fixture.evidencePath)).rows,at).writes,1);
  });
 }
}

test('a nonce taken after the fee waiver keeps the sign gate closed through later sweeps',async t=>{
 let at=T0,asked=0;
 const told=waitsTold(t),now=()=>at,fixture=await ledgerFixture(t,{now}),other=fixture.restart();
 const answer=manualApprover(fixture,{now,authorize:()=>{asked++;return true;}});
 const {retained}=fixture.compose(fixture.restart(),async(...args)=>{
  const yes=await answer(...args);
  await other.authorizeRetained(evidence({job:JOBS[1]}));
  return yes;
 });
 const wait=()=>assert.rejects(retained.prepare(waivable()),{code:'approval_refused',reason:'sign-authorization-open'});
 await wait();
 const before=await text(fixture.evidencePath);
 for(const elapsed of [60_000,180_000,3_600_001]){at=T0+elapsed;await wait();}
 assert.deepEqual(told(),[[JOBS[0],'write-fee-cap'],[JOBS[0],'sign-authorization-open']]);
 assert.equal(asked,1);
 assert.equal(await text(fixture.evidencePath),before);
 assert.equal(await retained.open(JSON.stringify(waivable())),null);
 assert.equal((await openSigns(fixture.evidencePath)).length,1);
});

test('a waived refusal is gated again after the operator\'s yes: a purchase that closes or becomes unpaid, or another limit reached during the answer, refuses approval_refused with its own reason, asks the operator once and appends no sign line; a waiver no caller was given is invalid_params',async t=>{
 const fixture=await ledgerFixture(t,{limits:{maxWritesPerHour:1}});let asked=0,during=async()=>{};
 const manual=manualApprover(fixture,{authorize:async()=>{asked++;await during();return true;}}),approval=fixture.compose(fixture.restart(),manual);
 const refusedWith=async(request,reason,why,otherSigns=0)=>{
  const before=asked,signs=(await signLines(fixture.evidencePath)).length;
  await assert.rejects(approval.retained.prepare(request),error=>error.code==='approval_refused'&&error.reason===reason,why);
  assert.equal(asked,before+1,`${why}: the operator is asked once`);assert.equal((await signLines(fixture.evidencePath)).length,signs+otherSigns,`${why}: no sign line of its own`);
  assert.equal(await approval.retained.open(JSON.stringify(request)),null,why);
 };
 during=async()=>{fixture.state.purchase=false;};await refusedWith(waivable(),'purchase-closed','purchase closed');
 fixture.state.purchase=purchase();
 during=async()=>{fixture.state.purchase=unpaid();};await refusedWith(waivable(),'payment-not-observed','purchase unpaid');
 fixture.state.purchase=purchase();
 // The fee cap is what the operator waived; the hourly write limit another write fills meanwhile is not.
 during=async()=>{await fixture.restart().authorizeRetained(evidence({job:JOBS[1],nonce:2}));};
 await refusedWith(waivable(),'hourly-write-limit','another write fills the hourly limit',1);
 assert.equal((await budget(fixture.evidencePath)).writes,1);
 await rejectsWith(fixture.restart().authorizeRetainedWaived({}),'invalid_params');
});

test('a waived write is a ledger authorization: it counts against maxWritesPerHour, holds its wallet nonce against another request and a session approval, and after a restart open, reopen, prepare and confirm find it without asking the operator',async t=>{
 const fixture=await ledgerFixture(t,{limits:{maxWritesPerHour:1}});let asked=0;
 const manual=manualApprover(fixture,{authorize:async()=>{asked++;return true;}}),approval=fixture.compose(fixture.restart(),manual),policy=fixture.restart();
 const first=await approval.retained.prepare(evidence()),second=secondEvidence();
 assert.equal(asked,0);
 const waived=await approval.retained.prepare(second);
 assert.equal(asked,1);assert.equal(typeof waived.ledgerId,'string');assert.equal((await signLines(fixture.evidencePath)).length,2);
 assert.equal((await budget(fixture.evidencePath)).writes,2,'the waived write counts beside the first');
 // Released, the first no longer holds a slot: the waived write still does, so a third write is held, not signed.
 await approval.retained.settle(bindingOf(first),'released');
 assert.equal((await budget(fixture.evidencePath)).writes,1);
 assert.ok((await policy.authorizeRetained(evidence({job:JOBS[2],nonce:3}))).waiver,'the waived write still holds the hourly slot');
 // Its wallet nonce is held: no other request for it is signed, by a retained or a session approval.
 const sameNonce=evidence({job:JOBS[4],nonce:2}),signs=(await signLines(fixture.evidencePath)).length;
 await assert.rejects(policy.authorizeRetained(sameNonce),error=>error.code==='approval_refused'&&error.reason==='sign-authorization-open');
 await assert.rejects(fixture.compose(fixture.restart())(sameNonce),error=>error.code==='approval_refused'&&error.reason==='sign-authorization-open');
 assert.equal((await signLines(fixture.evidencePath)).length,signs);
 // After a restart nothing is lost with the process.
 const restarted=fixture.compose(fixture.restart(),()=>assert.fail('the operator was asked after a restart'));
 assert.deepEqual(await restarted.retained.open(waived.requestText),bindingOf(waived));
 assert.equal((await restarted.retained.reopen(waived.ledgerId)).requestText,waived.requestText);
 assert.deepEqual(await restarted.retained.prepare(second),bindingOf(waived));
 assert.equal(await restarted.retained.confirm(bindingOf(waived),executed(second)),true);
 await restarted.retained.settle(bindingOf(waived),'spent');assert.equal((await completions(fixture.evidencePath,waived.ledgerId)).length,1);
});

test('the job write limit counts a waived write once: five live writes and a sixth waived is signed at the limit, a seventh is refused job-write-limit after the yes, and a released write frees the seventh',async t=>{
 const fixture=await ledgerFixture(t);let asked=0;
 const manual=manualApprover(fixture,{authorize:async()=>{asked++;return true;}}),approval=fixture.compose(fixture.restart(),manual);
 const live=[];for(let nonce=1;nonce<=5;nonce++)live.push(await approval.retained.prepare(evidence({nonce})));
 assert.equal(asked,0);
 const sixth=await approval.retained.prepare(waivable({nonce:6}));
 assert.equal(typeof sixth.ledgerId,'string','the sixth write of the job, with the operator\'s own decision line for it, is within the limit');
 await assert.rejects(approval.retained.prepare(waivable({nonce:7})),error=>error.code==='approval_refused'&&error.reason==='job-write-limit');
 await approval.retained.settle(bindingOf(live[0]),'released');
 assert.equal(typeof (await approval.retained.prepare(waivable({nonce:7}))).ledgerId,'string','the waived sixth and its decision line count as one write');
 assert.equal(asked,3);
});

test('repeated job-write-limit and write-fee-cap refusals tell the operator once per order and reason',async t=>{
 const prefix='seller-policy-held-write not signed for now: ',written=[],write=process.stderr.write;
 t.mock.method(process.stderr,'write',function capture(text,...rest){written.push(String(text));return Reflect.apply(write,this,[text,...rest]);});
 const told=()=>written.filter(line=>line.startsWith(prefix)).map(line=>JSON.parse(line.slice(prefix.length)));
 const fixture=await ledgerFixture(t);
 const policy=fixture.restart(),manual=manualApprover(fixture,{authorize:async()=>true}),approval=fixture.compose(policy,manual);
 const live=[];for(let nonce=1;nonce<=5;nonce++)live.push(await approval.retained.prepare(evidence({nonce})));
 await approval.retained.prepare(waivable({nonce:6}));
 await assert.rejects(approval.retained.prepare(waivable({nonce:7})),error=>error.code==='approval_refused'&&error.reason==='job-write-limit');
 await assert.rejects(approval.retained.prepare(waivable({nonce:7})),error=>error.code==='approval_refused'&&error.reason==='job-write-limit');
 assert.deepEqual(told(),[
  {reason:'write-fee-cap',jobId:JOBS[0],artifactKind:'SettlementEvidence'},
  {reason:'job-write-limit',jobId:JOBS[0],artifactKind:'SettlementEvidence'},
 ]);
 await approval.retained.settle(bindingOf(live[0]),'released');
 assert.equal(typeof (await approval.retained.prepare(waivable({nonce:7}))).ledgerId,'string');
});

// The lines that tell the operator which paid write is not signed for now, as `[order, reason]`.
const waitsTold=(t)=>{
 const prefix='seller-policy-held-write not signed for now: ',written=[],write=process.stderr.write;
 t.mock.method(process.stderr,'write',function capture(text,...rest){written.push(String(text));return Reflect.apply(write,this,[text,...rest]);});
 return ()=>written.filter(line=>line.startsWith(prefix)).map(line=>JSON.parse(line.slice(prefix.length))).map(({jobId,reason})=>[jobId,reason]);
};

test('payment evidence above the operator maximum tells the operator once per order, and again after a restart, with nothing asked, signed or written',async t=>{
 const told=waitsTold(t),fixture=await ledgerFixture(t,{maxTotalOs:FIXTURE_WRITE_CAP}),orders=[waivable(),waivable({job:JOBS[1],nonce:2})];
 const refused=async(approval)=>{
  for(const request of [...orders,...orders])await assert.rejects(approval.retained.prepare(request),{code:'approval_refused',reason:'operator-fee-budget'});
 };
 const lines=[[JOBS[0],'operator-fee-budget'],[JOBS[1],'operator-fee-budget']];
 await refused(fixture.compose(fixture.restart()));
 assert.deepEqual(told(),lines);
 await refused(fixture.compose(fixture.restart()));
 assert.deepEqual(told(),[...lines,...lines]);
 // A final refusal does not wait, so it gets no such line.
 fixture.state.purchase=false;
 await assert.rejects(fixture.compose(fixture.restart()).retained.prepare(evidence()),{code:'approval_refused',reason:'purchase-closed'});
 assert.deepEqual(told(),[...lines,...lines]);
 assert.equal(await text(fixture.evidencePath),'');
});

test('a wallet number another write holds is told to the operator once, whether it is taken before the check or during the answer',async t=>{
 const told=waitsTold(t),fixture=await ledgerFixture(t),policy=fixture.restart();let during=async()=>{};
 const manual=manualApprover(fixture,{authorize:async()=>{await during();return true;}}),{retained}=fixture.compose(fixture.restart(),manual);
 const taken=(request)=>assert.rejects(retained.prepare(request),{code:'approval_refused',reason:'sign-authorization-open'});
 await policy.authorizeRetained(evidence());
 for(let sweep=0;sweep<2;sweep++)await taken(evidence({job:JOBS[1]}));
 assert.deepEqual(told(),[[JOBS[1],'sign-authorization-open']]);
 during=async()=>{await policy.authorizeRetained(evidence({job:JOBS[3],nonce:2}));};
 for(let sweep=0;sweep<2;sweep++)await taken(waivable({job:JOBS[2],nonce:2}));
 assert.deepEqual(told().slice(1),[[JOBS[2],'write-fee-cap'],[JOBS[2],'sign-authorization-open']]);
 assert.equal((await signLines(fixture.evidencePath)).length,2);
});

for(const [reason,limits] of [['hourly-write-limit',{maxWritesPerHour:1}],['hourly-dem-limit',{maxTotalOsPerHour:'5000000000'}]]){
 test(`${reason} on a paid order is told to the operator once, also when it is reached during the answer, and asks no more than its own waiver`,async t=>{
  const told=waitsTold(t),fixture=await ledgerFixture(t,{limits}),policy=fixture.restart();let asked=0,during=async()=>{};
  const {retained}=fixture.compose(fixture.restart(),manualApprover(fixture,{authorize:async()=>{asked++;await during();return false;}}));
  await policy.authorizeRetained(evidence());
  for(let sweep=0;sweep<2;sweep++)await assert.rejects(retained.prepare(secondEvidence()),{code:'approval_refused',reason:'manual-declined'});
  assert.deepEqual([told(),asked],[[[JOBS[1],reason]],2]);
  const other=await ledgerFixture(t,{limits}),late=other.restart();
  const answering=other.compose(other.restart(),manualApprover(other,{authorize:async()=>{await late.authorizeRetained(evidence());return true;}}));
  await assert.rejects(answering.retained.prepare(waivable({job:JOBS[2],nonce:3})),{code:'approval_refused',reason});
  assert.deepEqual(told().slice(1),[[JOBS[2],'write-fee-cap'],[JOBS[2],reason]]);
  assert.equal((await signLines(other.evidencePath)).length,1);
 });
}

test('two retained.prepare calls for the same waived refusal share one operator answer and one sign line; two different requests for one wallet nonce, both waived, sign one and refuse the other sign-authorization-open',async t=>{
 const fixture=await ledgerFixture(t);let asked=0,open;const answered=new Promise(done=>{open=done;});
 const manual=manualApprover(fixture,{authorize:async()=>{asked++;await answered;return true;}}),approval=fixture.compose(fixture.restart(),manual),probe=fixture.restart();
 const [one,two]=[approval.retained.prepare(waivable()),approval.retained.prepare(waivable())];
 // Both gate reads were queued ahead of this one, so both callers are waiting on the operator's answer.
 await probe.openRetained(JSON.stringify(waivable()));open();
 const [first,second]=await Promise.all([one,two]);
 assert.equal(asked,1);assert.equal(first.ledgerId,second.ledgerId);assert.equal((await signLines(fixture.evidencePath)).length,1);
 const other=await ledgerFixture(t);asked=0;let release;const held=new Promise(done=>{release=done;});
 const racing=composeSellerApproval({mode:'policy',policy:other.restart(),manual:manualApprover(other,{authorize:async()=>{asked++;await held;return true;}})});
 const pair=[racing.retained.prepare(waivable()),racing.retained.prepare(waivable({job:JOBS[1]}))];
 await other.restart().openRetained(JSON.stringify(waivable()));release();
 const settled=await Promise.allSettled(pair);
 assert.equal(asked,2);assert.equal(settled.filter(entry=>entry.status==='fulfilled').length,1);
 assert.equal(settled.find(entry=>entry.status==='rejected').reason.reason,'sign-authorization-open');assert.equal((await openSigns(other.evidencePath)).length,1);
});

test('a declined waiver is approval_refused manual-declined and a stop during the answer is operator_closing, each with no sign line, and the next prepare completes',async t=>{
 const fixture=await ledgerFixture(t);let answer=async()=>false;
 const manual=manualApprover(fixture,{authorize:()=>answer()}),approval=fixture.compose(fixture.restart(),manual);
 await assert.rejects(approval.retained.prepare(waivable()),error=>error.code==='approval_refused'&&error.reason==='manual-declined');
 let reached;const asking=new Promise(done=>{reached=done;});answer=()=>{reached();return new Promise(()=>{});};
 const stopping=approval.retained.prepare(waivable());await asking;await manual.stop();
 await rejectsWith(stopping,'operator_closing');
 assert.deepEqual(await signLines(fixture.evidencePath),[]);
 const next=composeSellerApproval({mode:'policy',policy:fixture.restart(),manual:manualApprover(fixture)});
 assert.equal(typeof (await next.retained.prepare(waivable())).ledgerId,'string');
});

// The operator's yes is the answer to a refusal line it names by waiverId: it counts nothing itself, the write is its
// sign line. A manual line that names no refusal is a write of its own.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256=(value)=>createHash('sha256').update(value).digest('hex');
const waivedAndReleased=async(approval,count)=>{
 for(let nonce=1;nonce<=count;nonce++)await approval.retained.settle(bindingOf(await approval.retained.prepare(waivable({nonce}))),'released');
};
const answeringFixture=async(t)=>{
 const fixture=await ledgerFixture(t),manual=manualApprover(fixture,{authorize:async()=>{await fixture.state.answering();return true;}});
 fixture.state.answering=async()=>{};
 return {fixture,manual,approval:fixture.compose(fixture.restart(),manual)};
};

// Five ordinary writes after the one already on the ledger (nonce 1) make six, the job's limit: a seventh is refused
// job-write-limit, which a manual yes may waive, so it comes back as a waiver instead of a sign line.
const seventhWriteIsRefused=async(fixture,why)=>{
 const later=fixture.compose(fixture.restart());
 for(let nonce=2;nonce<=6;nonce++)assert.equal(typeof (await later.retained.prepare(evidence({nonce}))).ledgerId,'string',`${why}: write ${nonce} is signed`);
 assert.ok((await fixture.restart().authorizeRetained(evidence({nonce:7}))).waiver,`${why}: the seventh write of the job is refused`);
};
const refusalsAndAnswers=async(path)=>{
 const waiverLines=(await lines(path)).filter(line=>line.waiverId);
 return {refusals:waiverLines.filter(line=>line.approvalMode==='policy'),answers:waiverLines.filter(line=>!line.approvalMode)};
};

test('six waived writes of a job, each released, free its job write limit: a later ordinary write, from a restart, is signed without a waiver or a prompt, and the next six are signed and the thirteenth is refused',async t=>{
 const {fixture,approval}=await answeringFixture(t);
 await waivedAndReleased(approval,6);
 assert.equal((await openSigns(fixture.evidencePath)).length,0);
 const later=fixture.compose(fixture.restart());
 for(let nonce=7;nonce<=12;nonce++)assert.equal(typeof (await later.retained.prepare(evidence({nonce}))).ledgerId,'string',`ordinary write ${nonce} is signed`);
 assert.ok((await fixture.restart().authorizeRetained(evidence({nonce:13}))).waiver,'six live writes fill the job limit');
});

test('a waiver whose purchase becomes unpaid during the answer, six times, counts no write: the seventh ordinary write is signed',async t=>{
 const {fixture,approval}=await answeringFixture(t);
 fixture.state.answering=async()=>{fixture.state.purchase=unpaid();};
 for(let nonce=1;nonce<=6;nonce++){
  fixture.state.purchase=purchase();
  await assert.rejects(approval.retained.prepare(waivable({nonce})),error=>error.code==='approval_refused'&&error.reason==='payment-not-observed');
 }
 assert.equal((await signLines(fixture.evidencePath)).length,0);
 fixture.state.answering=async()=>{};fixture.state.purchase=purchase();
 assert.equal(typeof (await fixture.compose(fixture.restart()).retained.prepare(evidence({nonce:7}))).ledgerId,'string');
 assert.equal((await openSigns(fixture.evidencePath)).length,1);
});

test('the same bytes waived, released and waived again count one write, not two: with four more writes the sixth of the job is signed and the seventh is refused',async t=>{
 const {fixture,approval}=await answeringFixture(t);
 await approval.retained.settle(bindingOf(await approval.retained.prepare(waivable({nonce:1}))),'released');
 const again=await approval.retained.prepare(waivable({nonce:1}));
 assert.equal(typeof again.ledgerId,'string');
 const later=fixture.compose(fixture.restart());
 for(let nonce=2;nonce<=6;nonce++)assert.equal(typeof (await later.retained.prepare(evidence({nonce}))).ledgerId,'string',`write ${nonce} is signed`);
 assert.ok((await fixture.restart().authorizeRetained(evidence({nonce:7}))).waiver);
});

test('an operator yes linked to its refusal, whose process stops before the sign line, counts no write after a restart, six times; the same yes without the link counts one write',async t=>{
 const {fixture,manual}=await answeringFixture(t);
 for(let nonce=1;nonce<=6;nonce++){
  const {waiver,waiverId}=await fixture.restart().authorizeRetained(waivable({nonce}));
  assert.ok(waiver);assert.match(waiverId,UUID);
  assert.equal(await manual(waivable({nonce}),undefined,{waiverId}),true,'the operator said yes; no sign line follows');
 }
 assert.equal((await signLines(fixture.evidencePath)).length,0);
 assert.equal(typeof (await fixture.compose(fixture.restart()).retained.prepare(evidence({nonce:7}))).ledgerId,'string');
 const unlinked=await answeringFixture(t);
 assert.equal(await unlinked.manual(waivable({nonce:1})),true);
 await seventhWriteIsRefused(unlinked.fixture,'an unlinked answer is a write of its own');
});

test('released waived writes do not refuse a session write or a context hold of the job at the job write limit',async t=>{
 const {fixture,approval}=await answeringFixture(t);
 await waivedAndReleased(approval,6);
 assert.equal((await fixture.restart().decide(evidence({nonce:7}),{attempt:false})).outcome,'approved');
 const other=await ledgerFixture(t),otherApproval=other.compose(other.restart(),manualApprover(other));
 await waivedAndReleased(otherApproval,6);
 const admission=createSellerContextAdmission({evidencePath:other.evidencePath,sellerApproval:{mode:'policy'},now:()=>T0});
 assert.equal(await admission.reserve({jobId:JOBS[0],effect:'a'.repeat(64),writes:1,hold:'released waivers hold nothing'}),null);
});

test('a waived write settled spent counts one write: with five more the job is at its limit and the seventh is refused',async t=>{
 const {fixture,approval}=await answeringFixture(t);
 await approval.retained.settle(bindingOf(await approval.retained.prepare(waivable({nonce:1}))),'spent');
 const later=fixture.compose(fixture.restart());
 for(let nonce=2;nonce<=6;nonce++)await later.retained.prepare(evidence({nonce}));
 assert.ok((await fixture.restart().authorizeRetained(evidence({nonce:7}))).waiver);
});

test('a waivable refusal writes one unlinked refusal line with a waiverId that counts nothing and opens nothing; only the operator\'s line that names that waiverId is its answer',async t=>{
 const {fixture,manual,approval}=await answeringFixture(t),policy=fixture.restart(),request=waivable();
 assert.equal(await manual(waivable()),true,'an earlier manual line for the bytes, with no marker before it');
 const before=(await lines(fixture.evidencePath)).length;
 assert.ok((await policy.authorizeRetained(request)).waiver);
 const written=(await lines(fixture.evidencePath)).slice(before);
 assert.equal(written.length,1);
 assert.deepEqual([written[0].decision,written[0].approvalMode,written[0].policyReason,written[0].retained,written[0].reservationId,written[0].attemptId],['rejected','policy','write-fee-cap',undefined,undefined,undefined]);
 assert.match(written[0].waiverId,UUID);
 const answered=await approval.retained.prepare(waivable());
 const ledger=await parsed(fixture.evidencePath),manualRows=ledger.rows.filter(row=>!row.policy);
 assert.deepEqual(manualRows.map(row=>row.retainedAnswer??false),[false,true],'only the line that names the refusal is the answer');
 assert.equal((await lines(fixture.evidencePath)).filter(line=>line.waiverId&&!line.approvalMode).length,1);
 assert.deepEqual(ledger.rows.filter(row=>row.retained===true).map(row=>row.reservationId),[answered.ledgerId],'the refusal line is no authorization');
 assert.equal(await approval.retained.open(JSON.stringify(request)).then(found=>found.ledgerId),answered.ledgerId);
});

test('a refusal line and its answer are read strictly: waiverId is a uuid on a policy rejected payment-evidence line without a link, the answer names one unanswered refusal of the same bytes, and neither opens an authorization',async t=>{
 const {fixture,approval}=await answeringFixture(t),request=waivable();
 const {waiverId}=await fixture.restart().authorizeRetained(request);
 assert.ok(waiverId);
 const marker=(await lines(fixture.evidencePath)).find(line=>line.waiverId),encode=(...rows)=>rows.map(row=>`${JSON.stringify(row)}\n`).join('');
 assert.doesNotThrow(()=>parsePolicyLedger(encode(marker)));
 assert.equal(await approval.retained.open(JSON.stringify(request)),null,'a refusal is no open authorization');
 const unknownId='00000000-0000-4000-8000-000000000001';
 await rejectsWith(approval.retained.reopen(unknownId),'approval_reservation_unavailable');
 await rejectsWith(approval.retained.settle({ledgerId:unknownId,requestText:JSON.stringify(request)},'released'),'approval_reservation_unavailable');
 const artifact=JSON.stringify(artifactWrite());
 const mutations={
  'waiverId as a number':{waiverId:1},'waiverId not a uuid':{waiverId:'waiver'},'waiverId empty':{waiverId:''},
  'on an approved line':{decision:'approved',policyReason:null,recordedAt:T0},
  'with an attemptId':{attemptId:randomUUID()},'with a reservationId':{reservationId:randomUUID()},'with a hold marker':{policyHold:'write-fee-cap'},
  'a reason no waiver has':{policyReason:'purchase-closed'},
  'on a request that is not payment evidence':{requestBytes:artifact,approvalHash:sha256(artifact)},
 };
 for(const [name,change] of Object.entries(mutations))assert.throws(()=>parsePolicyLedger(encode({...marker,...change})),/malformed/,name);
 assert.throws(()=>parsePolicyLedger(encode(marker,marker)),/malformed/,'a refusal waiverId seen twice');
 // The answer: a manual line (no approvalMode) that names the refusal.
 const answer={format:marker.format,approvalHash:marker.approvalHash,requestBytes:marker.requestBytes,method:marker.method,address:marker.address,totalOs:marker.totalOs,decision:'approved',waiverId,recordedAt:T0};
 const answered=parsePolicyLedger(encode(marker,answer));
 assert.deepEqual(answered.rows.map(row=>row.retainedAnswer??false),[false,true]);
 const otherBytes=JSON.stringify(waivable({nonce:2})),otherId=randomUUID();
 const answerMutations={
  'an answer naming an unknown id':[marker,{...answer,waiverId:otherId}],
  'an answer naming an id of another request':[marker,{...answer,requestBytes:otherBytes,approvalHash:sha256(otherBytes)}],
  'an answer before the refusal it names':[answer,marker],
  'a second answer for the same id':[marker,answer,answer],
  'an answer on a policy line':[marker,{...answer,approvalMode:'policy',policyReason:'write-fee-cap',decision:'rejected'}],
  'an answer with an attemptId':[marker,{...answer,attemptId:randomUUID()}],
  'an answer with a reservationId':[marker,{...answer,reservationId:randomUUID()}],
  'a manual confirmation naming a refusal':[marker,{...answer,manualApproved:true,confirmation:{}}],
  'a held line naming a refusal':[marker,{...answer,approvalMode:'policy',policyHold:'write-fee-cap',confirmation:{}}],
  'an answer with no request bytes':[marker,{format:answer.format,approvalHash:answer.approvalHash,decision:'approved',waiverId}],
 };
 for(const [name,rows] of Object.entries(answerMutations))assert.throws(()=>parsePolicyLedger(encode(...rows)),/malformed/,name);
 assert.doesNotThrow(()=>parsePolicyLedger(encode(marker,{...answer,decision:'rejected'})),'a declined answer also answers its refusal');
});

// An unanswered refusal (the operator was never asked, or never answered) must not swallow a later manual approval of the
// same bytes: that approval is a write of its own, counted against the job's limit.
test('a refusal that was never answered counts no write and swallows no later manual approval of the same bytes: a stopped prompt, a throwing prompt, and a restart before the prompt followed by a session approval or a manual-mode retained.prepare each leave the job one write nearer its limit',async t=>{
 const stopped=await ledgerFixture(t);let reached;
 const asking=new Promise(done=>{reached=done;}),hanging=manualApprover(stopped,{authorize:()=>{reached();return new Promise(()=>{});}});
 const stopping=stopped.compose(stopped.restart(),hanging).retained.prepare(waivable({nonce:1}));await asking;await hanging.stop();
 await rejectsWith(stopping,'operator_closing');
 assert.equal((await refusalsAndAnswers(stopped.evidencePath)).refusals.length,1);assert.equal((await refusalsAndAnswers(stopped.evidencePath)).answers.length,0);
 assert.equal(await manualApprover(stopped)(waivable({nonce:1})),true);
 await seventhWriteIsRefused(stopped,'stopped prompt');

 const throwing=await ledgerFixture(t);
 const failing=manualApprover(throwing,{authorize:async()=>{throw new Error('prompt crashed');}});
 await assert.rejects(throwing.compose(throwing.restart(),failing).retained.prepare(waivable({nonce:1})),/prompt crashed/);
 assert.equal(await manualApprover(throwing)(waivable({nonce:1})),true);
 await seventhWriteIsRefused(throwing,'throwing prompt');

 const crashed=await ledgerFixture(t);
 assert.ok((await crashed.restart().authorizeRetained(waivable({nonce:1}))).waiver,'the refusal is written, then the process ends before the prompt');
 assert.equal(await manualApprover(crashed)(waivable({nonce:1})),true,'a manual-mode session approval after the restart');
 await seventhWriteIsRefused(crashed,'restart then session approval');

 const crashedRetained=await ledgerFixture(t);
 assert.ok((await crashedRetained.restart().authorizeRetained(waivable({nonce:1}))).waiver);
 const manualMode=composeSellerApproval({mode:'manual',policy:crashedRetained.restart(),manual:manualApprover(crashedRetained)});
 assert.equal((await manualMode.retained.prepare(waivable({nonce:1}))).ledgerId,null);
 await seventhWriteIsRefused(crashedRetained,'restart then manual-mode retained.prepare');
});

test('two concurrent prepares of the same waived bytes share one prompt: exactly one answer line, carrying the first refusal\'s waiverId, and the second refusal stays unanswered and swallows no later manual approval',async t=>{
 const fixture=await ledgerFixture(t);let open;const answered=new Promise(done=>{open=done;});
 const approval=fixture.compose(fixture.restart(),manualApprover(fixture,{authorize:async()=>{await answered;return true;}})),probe=fixture.restart();
 const [one,two]=[approval.retained.prepare(waivable()),approval.retained.prepare(waivable())];
 await probe.openRetained(JSON.stringify(waivable()));open();
 const [first]=await Promise.all([one,two]);
 const {refusals,answers}=await refusalsAndAnswers(fixture.evidencePath);
 assert.equal(refusals.length,2);assert.equal(answers.length,1);assert.equal(answers[0].waiverId,refusals[0].waiverId,'the answer names the first refusal');
 assert.notEqual(refusals[0].waiverId,refusals[1].waiverId);
 await approval.retained.settle(bindingOf(first),'released');
 assert.equal(await manualApprover(fixture)(waivable()),true);
 await seventhWriteIsRefused(fixture,'after the shared prompt');
});

test('a waiver answer whose request changes while it waits for the ledger lock is refused, writes no line and does not freeze',async t=>{
 const fixture=await ledgerFixture(t);let approved;const answered=new Promise(done=>{approved=done;});
 const manual=manualApprover(fixture,{authorize:()=>{approved();return true;}}),request=waivable(),{waiverId}=await fixture.restart().authorizeRetained(request);
 assert.match(waiverId,UUID);const before=await text(fixture.evidencePath);
 let release;const gate=new Promise(done=>{release=done;});
 const writer=serializedPolicy(fixture.evidencePath,()=>gate),pending=manual(request,undefined,{waiverId});
 await answered;await new Promise(done=>setImmediate(done));
 request.content.exactCreate='{"changed":true}';release();await writer;
 assert.equal(await pending,false);
 assert.equal(await text(fixture.evidencePath),before);assert.equal(Object.isFrozen(request),false);
});

test('a manual approval written while a waiver prompt is pending is a write of its own, also when the prompt then stops',async t=>{
 const fixture=await ledgerFixture(t);let reached;
 const asking=new Promise(done=>{reached=done;}),hanging=manualApprover(fixture,{authorize:()=>{reached();return new Promise(()=>{});}});
 const stopping=fixture.compose(fixture.restart(),hanging).retained.prepare(waivable({nonce:1}));await asking;
 assert.equal(await manualApprover(fixture)(waivable({nonce:1})),true,'an unrelated approval of the same bytes, while the prompt is pending');
 await hanging.stop();await rejectsWith(stopping,'operator_closing');
 assert.equal((await parsed(fixture.evidencePath)).rows.some(row=>row.retainedAnswer),false);
 await seventhWriteIsRefused(fixture,'pending prompt then stop');
});

for(const [first,second] of [[true,true],[true,false],[false,true],[false,false]])test(`a held attempt records one manual answer: answering ${first} then ${second} for the same attemptId leaves one manual line and approves nothing the second time`,async t=>{
 const fixture=await ledgerFixture(t,{limits:{maxWriteTotalOs:'3000000000'}}),request=evidence();
 const held=await fixture.restart().decide(request);assert.equal(held.outcome,'held');
 const answers=[first,second],manual=manualApprover(fixture,{authorize:async()=>answers.shift()});
 assert.equal(await manual(request,undefined,{attemptId:held.attemptId}),first);
 const afterFirst=await text(fixture.evidencePath);
 assert.equal(await manual(request,undefined,{attemptId:held.attemptId}),false,'the second answer approves nothing');
 assert.equal(await text(fixture.evidencePath),afterFirst,'the second answer writes no line');
 const manualLines=(await lines(fixture.evidencePath)).filter(line=>line.attemptId===held.attemptId&&!line.approvalMode);
 assert.deepEqual(manualLines.map(line=>line.decision),[first?'approved':'rejected']);
 assert.doesNotThrow(()=>parsePolicyLedger(afterFirst));
});

test('a manual answer that names a waiverId is recorded only for an open, unanswered refusal of the same bytes: an unknown, malformed, other-request, repeated or attemptId-combined id writes nothing and answers false, and the ledger still parses',async t=>{
 const {fixture,manual}=await answeringFixture(t),{waiverId}=await fixture.restart().authorizeRetained(waivable());
 const unchanged=async(work,why)=>{const before=await text(fixture.evidencePath);assert.equal(await work(),false,why);assert.equal(await text(fixture.evidencePath),before,`${why}: nothing written`);};
 await unchanged(()=>manual(waivable(),undefined,{waiverId:randomUUID()}),'an unknown waiverId');
 await unchanged(()=>manual(waivable(),undefined,{waiverId:'waiver'}),'a malformed waiverId');
 await unchanged(()=>manual(waivable({nonce:2}),undefined,{waiverId}),'a refusal of other bytes');
 await unchanged(()=>manual(waivable(),undefined,{waiverId,attemptId:randomUUID()}),'a waiverId with an attemptId');
 const before=(await lines(fixture.evidencePath)).length;
 assert.equal(await manual(waivable(),undefined,{waiverId}),true);
 const added=(await lines(fixture.evidencePath)).slice(before);
 assert.equal(added.length,1);assert.equal(added[0].waiverId,waiverId);assert.equal(added[0].decision,'approved');
 await unchanged(()=>manual(waivable(),undefined,{waiverId}),'a second answer for the same waiverId');
 assert.doesNotThrow(()=>parsePolicyLedger(readFileSync(fixture.evidencePath,'utf8')));
 assert.equal((await parsed(fixture.evidencePath)).rows.filter(row=>row.retainedAnswer).length,1);
});
