import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{ existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeSellerApproval,createExactOperatorApproval,parsePolicyLedger,heldPolicyBudget,serializedPolicy,SELLER_LEDGER_HEADER_FORMAT,SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { sellerRecordsPurchaseResolver } from '../src/devnet-demo/seller-purchase-source.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { spyOnFsync } from './helpers/fsync-spy.mjs';
import { address,seller,buyer,pin,sourceBinding,artifactAuthority,T0,JOBS,PAYMENT_TX_REF,deliveredHashFor,requestFor,confirmationFor,realPurchaseResolver } from './helpers/d5-policy-fixtures.mjs';
const LOCK_FILE='seller-state.lock';
const purchase=()=>({jobId:JOBS[0],seller,buyer,listingPin:pin,sourceBinding,verifiedAgreementBinding:sourceBinding,agreementHash:'e'.repeat(64),amountOs:'1000000000',paymentObserved:true,paymentTxRef:{...PAYMENT_TX_REF},prePaymentOpen:false});
// An Agreement still unpaid, as seller records see it (buyer cancellation unknown).
const unpaid=()=>({...purchase(),paymentObserved:false,paymentTxRef:null,prePaymentOpen:null});
const policyInputs=(resolvePurchase,change={})=>({address,seller,sourceBinding,artifactAuthority,listingPin:()=>pin,resolvePurchase,paymentPhaseIndex:()=>2,deliveryPhaseIndex:()=>3,deliveredPayloadHash:deliveredHashFor,...change});
async function fixture(t,resolvePurchase=()=>null,{limits={},ledgerRetryMs}={}){
 const dir=await mkdtemp(join(tmpdir(),'TEST-approval-regression-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const evidencePath=join(dir,'ledger');
 const settings={maxTotalOs:'10000000000',evidencePath,now:()=>T0,sellerApproval:{mode:'manual'}};
 const policyFor=(resolve=resolvePurchase)=>createExactOperatorApproval({...settings,sellerApproval:{mode:'policy',...limits},policy:policyInputs(resolve),...(ledgerRetryMs?{ledgerRetryMs}:{})});
 return {p:policyFor(),policyFor,evidencePath,settings,read:async()=>parsePolicyLedger(await readFile(evidencePath,'utf8'))};
}

for(const held of [false,true])test(`restart settles included policy approvals once and keeps unreadable inclusion held (${held})`,async t=>{
 const f=await fixture(t,held?unpaid:purchase),r=requestFor({artifactKind:held?'FinalityCommitmentRecord':'Deliverable'});
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true});
 assert.equal(await a(r),true);
 const restarted=f.policyFor(),again=composeSellerApproval({mode:'policy',policy:restarted,manual:()=>true});
 for(const included of [async()=>false,async()=>{throw new Error('TEST inclusion unavailable');}]){
  assert.equal((await restarted.reconcile(included)).held.length,1);
  assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,null);
 }
 let reads=0;
 const included=async request=>{reads++;assert.deepEqual(request,r);return true;};
 await Promise.all([again.reconcile(included),again.reconcile(included)]);
 assert.equal(reads,1,'only the first fresh ledger read needs inclusion');
 const ledger=await f.read(),row=ledger.rows.find(entry=>entry.signAuthorized);
 assert.equal(row.outcome,'spent');
 assert.equal(heldPolicyBudget(ledger.rows,T0).writes,1);
 assert.equal(heldPolicyBudget(ledger.rows,T0+3_600_001).writes,0);
 const completions=(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse).filter(line=>line.outcome==='spent');
 assert.equal(completions.length,1);
 if(held)assert.equal(completions[0].attemptId,row.attemptId);
});

test('resume reconciliation settles an included approval still owned by the current process and leaves uncertain ones held',async t=>{
 const f=await fixture(t,purchase),r=requestFor();
 assert.equal(await f.p.prepare(r),true);
 await f.p.reconcile(async()=>false);
 assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,null);
 await f.p.reconcile(async()=>true);
 assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,'spent');
 await f.p.settle(r,'spent');
 assert.equal((await readFile(f.evidencePath,'utf8')).split('\n').filter(line=>line.includes('"outcome":"spent"')).length,1);
});

test('C-1 real asynchronous seller resolver completes a manually approved unknown Vet',async t=>{
 const f=await fixture(t,sellerRecordsPurchaseResolver({sessionOf:()=>null}));let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),r=requestFor({artifactKind:'CompositeVerificationRecord'});
 assert.equal(await a(r),true);assert.equal(prompts,1);assert.equal(await a.confirm(confirmationFor(r)),true);
 await a.settle(r,'spent');assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,'spent');
});

test('C-2 real seller projection reaches manual approval and confirms an unpaid commitment',async t=>{
 const resolve=realPurchaseResolver(),found=await resolve(JOBS[0]),f=await fixture(t,resolve);let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),r=requestFor({artifactKind:'FinalityCommitmentRecord',artifact:{agreementHash:found.agreementHash}});
 assert.equal(await a(r),true);assert.equal(prompts,1);assert.equal(await a.confirm(confirmationFor(r)),true);
 await a.settle(r,'spent');assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,'spent');
});

test('a manual approval whose ledger is two missing directories deep is refused when it is created, before any prompt',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'TEST-approval-ledger-depth-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let prompts=0;
 assert.throws(()=>createExactOperatorApproval({maxTotalOs:'10000000000',evidencePath:join(dir,'missing','leaf','ledger'),sellerApproval:{mode:'manual'},authorize:()=>{prompts++;return true;}}),/approval ledger directory .*cannot be created/);
 assert.equal(prompts,0);assert.equal(existsSync(join(dir,'missing')),false);
});

test('a manual approval whose ledger directory is missing but whose parent exists is created without creating the directory',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'TEST-approval-ledger-leaf-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 createExactOperatorApproval({maxTotalOs:'10000000000',evidencePath:join(dir,'leaf','ledger'),sellerApproval:{mode:'manual'},authorize:()=>true});
 assert.equal(existsSync(join(dir,'leaf')),false);
});

test('D-1 a request changed during manual approval receives no sign authority',async t=>{
 const f=await fixture(t),r=requestFor({artifactKind:'CompositeVerificationRecord'});
 const manual=createExactOperatorApproval({...f.settings,authorize:()=>{r.content.exactCreate='{"changed":true}';return true;}});
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual});
 assert.equal(await a(r),false);
 const ledger=await f.read();assert.equal(ledger.rows.some(row=>row.signAuthorized),false);assert.equal(heldPolicyBudget(ledger.rows,T0).writes,0);
});

test('D-1 a request changed during an asynchronous policy read receives no approval',async t=>{
 const r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});
 const f=await fixture(t,async()=>{r.content.exactCreate='{"changed":true}';return purchase();});
 assert.equal(await f.p.prepare(r),false);assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
});

test('D-1 direct manual approval refuses changed bytes and retains immutable approved bytes',async t=>{
 const f=await fixture(t),changed=requestFor();
 const manual=createExactOperatorApproval({...f.settings,authorize:()=>{changed.content.exactCreate='{}';return true;}});
 assert.equal(await manual(changed),false);
 const r=requestFor(),approve=createExactOperatorApproval({...f.settings,authorize:()=>true});
 assert.equal(await approve(r),true);assert(Object.isFrozen(r));assert(Object.isFrozen(r.content.debit));
 assert.throws(()=>{r.content.exactCreate='{}';},TypeError);
 const lines=(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(lines.at(-1).requestBytes,JSON.stringify(r));
});

test('a plain manual approval is refused while another writer holds the ledger lock, and writes no line',async t=>{
 const f=await fixture(t),r=requestFor(),approve=createExactOperatorApproval({...f.settings,authorize:()=>true});
 const lockDirectory=`${f.evidencePath}.policy-lock`;await mkdir(lockDirectory,{recursive:true,mode:0o700});
 const writer=await acquireSellerStateLock(lockDirectory,{now:()=>T0});
 await assert.rejects(approve(r),{code:'seller_state_locked'});
 writer.release();
 assert.equal(existsSync(f.evidencePath),false);assert.equal(Object.isFrozen(r),false);
});

test('a plain manual approval is recorded once the ledger lock is free, and releases the lock',async t=>{
 const f=await fixture(t),r=requestFor(),approve=createExactOperatorApproval({...f.settings,authorize:()=>true});
 assert.equal(await approve(r),true);
 assert.equal(existsSync(join(`${f.evidencePath}.policy-lock`,LOCK_FILE)),false);
 const lines=(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(lines.at(-1).decision,'approved');assert.equal(lines.at(-1).requestBytes,JSON.stringify(r));
});

test('a plain manual approval whose request changes while it waits for the ledger lock is refused, writes no line and does not freeze',async t=>{
 const f=await fixture(t),r=requestFor();let approved;const answered=new Promise(done=>{approved=done;});
 const approve=createExactOperatorApproval({...f.settings,authorize:()=>{approved();return true;}});
 let release;const gate=new Promise(done=>{release=done;});
 const writer=serializedPolicy(f.evidencePath,()=>gate),pending=approve(r);
 await answered;await new Promise(done=>setImmediate(done));
 r.content.exactCreate='{"changed":true}';release();await writer;
 assert.equal(await pending,false);
 assert.equal(existsSync(f.evidencePath),false);assert.equal(Object.isFrozen(r),false);
});

test('a held attempt\'s manual approval whose request changes while it waits for the ledger lock is refused, writes no line and does not freeze',async t=>{
 const f=await fixture(t),r=requestFor({artifactKind:'CompositeVerificationRecord'});let approved;const answered=new Promise(done=>{approved=done;});
 assert.equal((await f.p.decide(r)).outcome,'held');
 const [attemptId]=[...(await f.read()).attempts.keys()],before=await readFile(f.evidencePath,'utf8');
 const approve=createExactOperatorApproval({...f.settings,authorize:()=>{approved();return true;}});
 let release;const gate=new Promise(done=>{release=done;});
 const writer=serializedPolicy(f.evidencePath,()=>gate),pending=approve(r,undefined,{attemptId});
 await answered;await new Promise(done=>setImmediate(done));
 r.content.exactCreate='{"changed":true}';release();await writer;
 assert.equal(await pending,false);
 assert.equal(await readFile(f.evidencePath,'utf8'),before);assert.equal(Object.isFrozen(r),false);
});

for(const [state,found] of [
 ['closed',{...unpaid(),prePaymentOpen:false}],
 ['paid',{...purchase(),prePaymentOpen:null}],
 ['indeterminate',{...unpaid(),paymentObserved:null}],
 ['access-refused',false],
])test(`D-2 a held purchase becoming ${state} during manual approval is released without sign authority`,async t=>{
 let current=null;const f=await fixture(t,async()=>current);let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;current=found;return true;}});
 assert.equal(await a(requestFor({artifactKind:'CompositeVerificationRecord'})),false);assert.equal(prompts,1);
 const ledger=await f.read();assert.equal(ledger.rows.some(row=>row.signAuthorized),false);assert.equal(heldPolicyBudget(ledger.rows,T0).writes,0);
 assert.equal([...ledger.attempts.values()][0].outcome,'released');
});

// A purchase resolver that fails is not a refusal: before payment a refusal is final for the artifact, so
// nothing is decided or written and a retry decides.
const timeout=()=>Object.assign(new Error('purchase source timed out'),{code:'ETIMEDOUT'});
const policyChecksFailed=async(f)=>(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse).filter(line=>line.policyReason==='policy-check-failed');
test('a purchase resolver failure before payment leaves a Vet undecided, and a retry reaches manual approval',async t=>{
 let reads=0;const f=await fixture(t,async()=>{if(++reads===1)throw timeout();return null;});let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),r=requestFor({artifactKind:'CompositeVerificationRecord'});
 await assert.rejects(a(r),{code:'ETIMEDOUT'});assert.equal(prompts,0);
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
 assert.equal(await a(r),true);assert.equal(prompts,1);assert.equal((await f.read()).rows.filter(row=>row.signAuthorized).length,1);
});
test('a purchase resolver failure at confirmation (its purchase reread) leaves a held Vet unconfirmed and not rejected',async t=>{
 let reads=0,failAt=null;const f=await fixture(t,async()=>{if(++reads===failAt)throw timeout();return null;});
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true}),r=requestFor({artifactKind:'CompositeVerificationRecord'});
 assert.equal(await a(r),true);failAt=reads+1;
 await assert.rejects(a.confirm(confirmationFor(r)),{code:'ETIMEDOUT'});
 assert.deepEqual(await policyChecksFailed(f),[]);assert.equal((await f.read()).rows.find(row=>row.signAuthorized).outcome,null);
 await a.settle(r,'released');assert.equal(heldPolicyBudget((await f.read()).rows,T0).writes,0);
});

test('C-4 synchronous abort during a manual callback records no decision',async t=>{
 const f=await fixture(t),controller=new AbortController();
 const a=createExactOperatorApproval({...f.settings,signal:controller.signal,authorize:()=>{controller.abort();return true;}});
 await assert.rejects(a(requestFor()),{code:'operator_closing'});
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
});

test('C-4 synchronous abort also ends an unanswered manual callback',async t=>{
 const f=await fixture(t),controller=new AbortController();
 const a=createExactOperatorApproval({...f.settings,signal:controller.signal,authorize:()=>{controller.abort();return new Promise(()=>{});}});
 await assert.rejects(a(requestFor()),{code:'operator_closing'});
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
});

for(const stage of ['decision','signing','completion'])test(`C-3 ${stage} append preserves an unterminated ledger record`,async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});
 if(stage==='completion'){
  assert.equal(await f.p.prepare(r),true);await writeFile(f.evidencePath,(await readFile(f.evidencePath,'utf8')).trimEnd());
  await f.p.settle(r,'spent');assert.equal((await f.read()).rows[0].outcome,'spent');
 }else{
  const header={format:SELLER_LEDGER_HEADER_FORMAT,journals:Object.fromEntries(SELLER_ISSUANCE_JOURNALS.map(name=>[name,'a'.repeat(32)])),recordedAt:T0};
  await writeFile(f.evidencePath,JSON.stringify(header));
  const approve=stage==='signing'?f.p.prepare:createExactOperatorApproval({...f.settings,authorize:()=>true});
  assert.equal(await approve(r),true);assert.equal((await f.read()).rows.length,1);
 }
});

test('D-3 completion syncs its file before reporting success',async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});assert.equal(await f.p.prepare(r),true);
 const spy=spyOnFsync();
 try{await f.p.settle(r,'spent');}finally{spy.restore();}
 assert(spy.synced.includes(f.evidencePath));
});

for(const stage of ['file','directory'])test(`C-5 ${stage} sync failure prevents signature approval`,async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'}),original=fs.fsyncSync,cause=new Error(`TEST ${stage} sync failed`);
 try{
  fs.fsyncSync=fd=>{if(fs.fstatSync(fd).isDirectory()===(stage==='directory'))throw cause;return original(fd);};syncBuiltinESMExports();
  const answer=await f.p.prepare(r).catch(error=>{assert.equal(error,cause);return false;});assert.equal(answer,false);
 }finally{fs.fsyncSync=original;syncBuiltinESMExports();}
});

test('C-5 manual approval publishes its newly created ledger directory before returning',async t=>{
 const f=await fixture(t),evidencePath=join(f.evidencePath+'-new','ledger'),spy=spyOnFsync();
 try{
  const a=createExactOperatorApproval({...f.settings,evidencePath,authorize:()=>true});assert.equal(await a(requestFor()),true);
 }finally{spy.restore();}
 const {synced}=spy;
 assert(synced.includes(evidencePath));assert(synced.includes(f.evidencePath+'-new'));assert(synced.includes(join(f.evidencePath,'..')));
});

test('D-1 direct held authorization cannot change retained bytes during its final resolver read',async t=>{
 const r=requestFor({artifactKind:'CompositeVerificationRecord'});let reads=0;
 const f=await fixture(t,async()=>{if(++reads===2)r.content.exactCreate='{"changed":true}';return null;});
 assert.equal((await f.p.decide(r)).outcome,'held');
 assert.equal(await f.p.authorizeHeld(r,true),'refused');assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
 await f.p.settle(r,'released');assert.equal(heldPolicyBudget((await f.read()).rows,T0).writes,0);
});

const lastLine=async(f)=>JSON.parse((await readFile(f.evidencePath,'utf8')).trim().split('\n').at(-1));

// Sign authority for a write after payment rereads the paid purchase immediately before its append.
for(const [label,request] of [['payment evidence',()=>requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'})],['a Deliverable',()=>requestFor()]]){
 test(`a paid purchase that is no longer paid before sign authority gives ${label} no sign authority`,async t=>{
  let reads=0;const f=await fixture(t,async()=>++reads===1?purchase():unpaid());
  assert.equal(await f.p.prepare(request()),false);assert.equal(reads,2);
  assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);assert.equal((await lastLine(f)).policyReason,'payment-not-observed');
 });
 test(`a still-paid purchase gives ${label} sign authority after its final reread`,async t=>{
  let reads=0;const f=await fixture(t,async()=>{reads++;return purchase();});
  assert.equal(await f.p.prepare(request()),true);assert.equal(reads,2);assert.equal((await f.read()).rows.filter(row=>row.signAuthorized).length,1);
 });
}

// One open sign authority per exact request, in this process and after a restart.
for(const [label,again] of [
 ['the same request',(f,r)=>f.p.prepare(r)],
 ['an exact copy',(f,r)=>f.p.prepare(structuredClone(r))],
 ['an exact copy after a restart',(f,r)=>f.policyFor().prepare(structuredClone(r))],
])test(`repeating an exact preparation as ${label} adds no second open sign authority`,async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});
 assert.equal(await f.p.prepare(r),true);assert.equal(await again(f,r),false);
 assert.equal((await f.read()).rows.filter(row=>row.signAuthorized).length,1);assert.equal((await lastLine(f)).policyReason,'sign-authorization-open');
 assert.equal(await f.p(r,confirmationFor(r)),true);
});
test('an exact request is sign-authorized again once its earlier sign authority ended',async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});
 assert.equal(await f.p.prepare(r),true);await f.p.settle(r,'released');
 assert.equal(await f.p.prepare(structuredClone(r)),true);assert.equal((await f.read()).rows.filter(row=>row.signAuthorized&&row.outcome===null).length,1);
});

test('a policy approval of an artifact that is not valid for its kind is rejected as artifact-structure with no sign authority',async t=>{
 const f=await fixture(t,purchase),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem',artifact:{evidenceVersion:'invalid',outcome:'invalid'}});
 assert.equal(await f.p.prepare(r),false);
 assert.equal((await lastLine(f)).decision,'rejected');assert.equal((await lastLine(f)).policyReason,'artifact-structure');
 assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
});

// The rebuilt lifecycle: fixed policy outcomes, one closed manual table, one sign gate (rvd-sdk-365-21c-r4).
const payDem=()=>requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem'});
const ledgerLines=async(f)=>(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse);
const openSignRows=async(f)=>(await f.read()).rows.filter(row=>row.signAuthorized&&row.outcome===null);
const OVER_CAP={limits:{maxWriteTotalOs:'1000000000'}};
test('D-1 a copy with another purpose at the same wallet nonce gets no second open sign authority',async t=>{
 const f=await fixture(t,purchase),r=payDem(),other=structuredClone(r);other.purpose='TEST another purpose';
 assert.equal(await f.p.prepare(r),true);assert.equal(await f.p.prepare(other),false);
 assert.equal((await lastLine(f)).policyReason,'sign-authorization-open');assert.equal((await openSignRows(f)).length,1);
});
test('D-2 a purchase that turns unpaid during the manual wait gets neither sign authority nor confirmation',async t=>{
 let current=purchase();const f=await fixture(t,async()=>current,OVER_CAP);
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{current=unpaid();return true;}});
 assert.equal(await a(payDem()),false);assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
 assert.equal([...(await f.read()).attempts.values()][0].reason,'confirmation-refused');
 current=purchase();const b=composeSellerApproval({mode:'policy',policy:(await fixture(t,async()=>current)).p,manual:()=>assert.fail('no prompt')}),r=payDem();
 assert.equal(await b(r),true);current=unpaid();assert.equal(await b.confirm(confirmationFor(r)),false);
});
test('D-3 a purchase read that times out after payment rejects with no prompt and no decision line',async t=>{
 const f=await fixture(t,async()=>{throw timeout();},OVER_CAP);let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}});
 for(const r of [payDem(),requestFor()])await assert.rejects(a(r),{code:'ETIMEDOUT'});
 assert.equal(prompts,0);await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
});
const LEDGER_WAIT_LIMIT_MS=10_000;
// Resolves once the policy reports the ledger unreadable (it then waits, unsigned and not refused).
// Rejects if no report comes within limitMs, so a missing report fails the test instead of hanging the file.
function ledgerWait(t,limitMs=LEDGER_WAIT_LIMIT_MS){
 const write=process.stderr.write;let timer;
 const waiting=new Promise((done,fail)=>{
  timer=setTimeout(fail,limitMs,new Error(`the policy did not report an unreadable ledger within ${limitMs} ms`));
  process.stderr.write=function(text,...rest){if(String(text).startsWith('seller-policy-ledger unreadable')){clearTimeout(timer);done();}return write.call(this,text,...rest);};
 });
 t.after(()=>{clearTimeout(timer);process.stderr.write=write;});
 return waiting;
}
test('waiting for the unreadable-ledger report rejects with a clear message when none comes',{timeout:5_000},async t=>{
 await assert.rejects(ledgerWait(t,10),{message:'the policy did not report an unreadable ledger within 10 ms'});
});
for(const [label,end] of [['stop ends the wait',async(f,a,pending)=>{await f.p.stop();await assert.rejects(pending,{code:'seller_approval_stopped'});}],
 ['a repaired ledger is decided again',async(f,a,pending)=>{await writeFile(f.evidencePath,'');assert.equal(await pending,true);}]])test(`D-4 a torn ledger at restart holds paid evidence with no prompt: ${label}`,async t=>{
 const f=await fixture(t,purchase,{...OVER_CAP,ledgerRetryMs:1});t.after(()=>f.p.stop());let prompts=0;await writeFile(f.evidencePath,'{"format":');
 const waiting=ledgerWait(t),a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),pending=a(payDem());
 await waiting;assert.equal(prompts,0);await end(f,a,pending);
});
test('D-5 a second composer on the same ledger is not asked to approve a copy with open sign authority',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem();let prompts=0;const manual=()=>{prompts++;return true;};
 assert.equal(await composeSellerApproval({mode:'policy',policy:f.p,manual})(r),true);assert.equal(prompts,1);
 // The open sign line is contention the caller may ask again, never a refusal of these bytes.
 await assert.rejects(composeSellerApproval({mode:'policy',policy:f.policyFor(),manual})(structuredClone(r)),error=>error.code==='approval_refused'&&error.reason==='sign-authorization-open');
 assert.equal(prompts,1);assert.equal((await f.read()).rows.filter(row=>row.signAuthorized).length,1);
});
test('(a) two held copies of one write: only the first manual answer gets sign authority',async t=>{
 const f=await fixture(t),first=requestFor({artifactKind:'CompositeVerificationRecord'}),second=structuredClone(first);
 for(const r of [first,second])assert.equal((await f.p.decide(r)).outcome,'held');
 assert.equal(await f.p.authorizeHeld(first,true),'signed');assert.equal(await f.p.authorizeHeld(second,true),'refused');
 assert.equal((await openSignRows(f)).length,1);assert.deepEqual([...(await f.read()).attempts.values()].map(attempt=>attempt.outcome),[null,'released']);
});
test('(b) a manual answer after payment is one attempt: a hold line, then a sign line, counted before approval returns',async t=>{
 const f=await fixture(t,purchase,OVER_CAP);let lines=null;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:async()=>{lines=await ledgerLines(f);return true;}});
 assert.equal(await a(payDem()),true);
 assert.deepEqual(lines.map(line=>[line.policyReason,Boolean(line.attemptId)]),[['write-fee-cap',true]]);
 const after=await ledgerLines(f);assert.equal(after.length,2);assert.equal(after[1].attemptId,lines[0].attemptId);
 assert.equal(heldPolicyBudget((await f.read()).rows,T0).writes,1);
});
test('(c) payment not observed is final: it is never offered for manual approval',async t=>{
 const f=await fixture(t,unpaid);let prompts=0;
 assert.equal(await composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}})(payDem()),false);
 assert.equal(prompts,0);const line=await lastLine(f);assert.equal(line.policyReason,'payment-not-observed');assert.equal(line.attemptId,undefined);
});
test('D-6 confirm after a Listing or manual-mode approval is false and writes nothing',async t=>{
 const f=await fixture(t),listing=requestFor();listing.content.artifactKind='Listing';
 for(const [mode,r] of [['policy',listing],['manual',requestFor()]]){
  const a=composeSellerApproval({mode,policy:f.p,manual:Object.assign(()=>true,{approvedCreateRequests:async()=>[]})});
  assert.equal(await a(r),true);assert.equal(await a.confirm(confirmationFor(r)),false);
 }
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
});
const listingRequest=()=>{const r=requestFor({artifactKind:'CompositeVerificationRecord'});r.content.artifactKind='Listing';r.content.jobId='listing:TEST-listing';return r;};
const composedWithRecordingManual=async t=>{
 const f=await fixture(t),dir=await mkdtemp(join(tmpdir(),'TEST-approval-manual-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const manual=createExactOperatorApproval({...f.settings,evidencePath:join(dir,'manual-ledger'),sellerApproval:{mode:'manual'},authorize:()=>true});
 t.after(()=>manual.stop());
 return {f,approve:composeSellerApproval({mode:'policy',policy:f.p,manual}),scope:{seller,address,sourceBinding}};
};
test('in policy mode the recorded approvals include the Listing the manual approval answered, which the policy never records',async t=>{
 const{f,approve,scope}=await composedWithRecordingManual(t),r=listingRequest();
 assert.equal(await approve(r),true);
 assert.deepEqual((await approve.approvedCreateRequests(scope)).map(row=>row.request),[r]);
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'},'the policy ledger holds nothing for a Listing');
});
test('in policy mode a Listing whose manual approval keeps no record of its answers is refused before it is asked, and another write still asks it',async t=>{
 const f=await fixture(t);let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}});
 await assert.rejects(a(listingRequest()),error=>error.code==='approval_refused'&&error.reason==='listing-answer-not-recorded');
 assert.equal(prompts,0);
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'},'the refusal wrote nothing');
 assert.equal(await a(requestFor({artifactKind:'CompositeVerificationRecord'})),true,'a write the policy holds needs no manual record');
 assert.equal(prompts,1);
});
test('a shutdown that ends a held manual answer releases the attempt and keeps the closing error',async t=>{
 const f=await fixture(t),closing=Object.assign(new Error('TEST closing'),{code:'operator_closing'});
 await assert.rejects(composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{throw closing;}})(requestFor({artifactKind:'CompositeVerificationRecord'})),closing);
 assert.equal([...(await f.read()).attempts.values()][0].reason,'manual-undecided','an answer that ended undecided is neither a release nor a decline');
});
for(const [label,change] of [['message',v=>{v.response.data.message='x'.repeat(2_000_000);}],['oversized hash',v=>{v.response.data.transaction.hash='x'.repeat(2_000_000);}],
 ['object hash',v=>{v.response.data.transaction.hash={a:'y'.repeat(1_000_000)};}]])test(`a confirmation retains the executed transaction it checked, not the node's ${label} (rvc C-2, cold F1, rvd D-2)`,async t=>{
 const f=await fixture(t,purchase),r=payDem(),v=confirmationFor(r);change(v);
 assert.equal(await f.p.prepare(r),true);assert.equal(await f.p(r,v),true);
 assert.ok((await readFile(f.evidencePath)).length<64*1024);
 if(label!=='message')assert.equal((await ledgerLines(f)).at(-1).confirmation.hash,null);
});

// The closed manual table, for every write kind and every reason a policy can give.
const REASONS=['request-shape','debit','write-fee-cap','create-bytes','artifact','artifact-structure','logical-address','purchase','purchase-closed','payment-not-observed','payment-already-observed',
 'seller-record-missing','cancellation-unknown','evaluated-party','listing','agreement','parties','payment-amount','payment-tx','deliverable','delivery-binding','request-changed',
 'sign-authorization-open','operator-fee-budget','job-write-limit','hourly-write-limit','hourly-dem-limit'];
const MANUAL_TABLE={before:['seller-record-missing','cancellation-unknown'],after:['write-fee-cap','job-write-limit','hourly-write-limit','hourly-dem-limit']};
for(const [kind,phase] of [['CompositeVerificationRecord','before'],['FinalityCommitmentRecord','before'],['Deliverable','after'],['SettlementEvidence','after']])test(`the composer asks manual for a held ${kind} only for its table reasons`,async()=>{
 const asked=[],released=[];
 for(const reason of REASONS){
  const request={content:{artifactKind:kind}};
  const policy={decide:async()=>({outcome:'held',reason,attemptId:'TEST',requestBytes:JSON.stringify(request)}),authorizeHeld:async()=>'refused',releaseHeld:async(held,why)=>{released.push([reason,why]);},settle:async()=>{}};
  await composeSellerApproval({mode:'policy',policy,manual:()=>{asked.push(reason);return true;}})(request);
 }
 assert.deepEqual(asked,MANUAL_TABLE[phase]);
 assert.deepEqual(released,REASONS.filter(reason=>!MANUAL_TABLE[phase].includes(reason)).map(reason=>[reason,'confirmation-refused']));
});

// Purchase authority read last before every sign and confirmation line: a purchase that changes on that read
// stops the line (rvc r2 C-1 for the confirmation).
for(const [label,write,current,changed,options] of [
 ['an automatic write after payment',payDem,purchase,unpaid,{}],
 ['a held write after payment',payDem,purchase,unpaid,OVER_CAP],
 ['a held write before payment',()=>requestFor({artifactKind:'FinalityCommitmentRecord'}),unpaid,()=>({...unpaid(),prePaymentOpen:false}),{}],
]){
 const run=async(t,flipAt)=>{
  let reads=0;const f=await fixture(t,async()=>++reads===flipAt?changed():current(),options);
  const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true}),r=write(),signed=await a(r),signReads=reads;
  return{f,r,signed,signReads,confirmed:signed&&await a.confirm(confirmationFor(r)),confirmReads:reads};
 };
 test(`${label}: the last purchase read before its sign line and before its confirmation line decides`,async t=>{
  const clean=await run(t,0);assert.deepEqual([clean.signed,clean.confirmed],[true,true]);
  const beforeSign=await run(t,clean.signReads);assert.equal(beforeSign.signed,false);assert.equal((await beforeSign.f.read()).rows.some(row=>row.signAuthorized),false);
  const beforeConfirm=await run(t,clean.confirmReads);assert.deepEqual([beforeConfirm.signed,beforeConfirm.confirmed],[true,false]);
  assert.equal((await beforeConfirm.f.read()).rows.find(row=>row.signAuthorized).outcome,'released');
 });
}

// Stop ends a pending manual callback even with no external signal, and records no decision.
test('stop ends an unanswered manual callback with no external signal',async t=>{
 const f=await fixture(t);let asked=0;
 const a=createExactOperatorApproval({...f.settings,authorize:()=>{asked++;return new Promise(()=>{});}});
 const outcome=assert.rejects(a(requestFor()),{code:'operator_closing'});
 assert.equal(asked,1);await a.stop();await outcome;
 await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
 await assert.rejects(a(requestFor()),{code:'seller_approval_stopped'});
});

// Every exit of a held attempt ends it, and no line is written for an attempt that has ended (cold F1, cold2 F1).
const vetRequest=()=>requestFor({artifactKind:'CompositeVerificationRecord'});
const attemptReasons=async(f)=>[...(await f.read()).attempts.values()].map(attempt=>attempt.reason);
const WEEK_MS=7*24*3_600_000;
for(const [label,prepare] of [['prepare',(f,r)=>f.p.prepare(r)],['policy-mode approve',(f,r)=>f.p(r)]])test(`a held write prepared through ${label} opens no attempt and holds no budget`,async t=>{
 const f=await fixture(t);assert.equal(await prepare(f,vetRequest()),false);
 const ledger=await f.read();assert.equal(ledger.attempts.size,0);assert.equal(heldPolicyBudget(ledger.rows,T0+WEEK_MS).writes,0);
});
test('a held preparation at the hourly write limit leaves a restarted composer able to ask and approve a Vet',async t=>{
 const f=await fixture(t,()=>null,{limits:{maxWritesPerHour:1}});let prompts=0;
 assert.equal(await f.p.prepare(vetRequest()),false);
 assert.equal(await composeSellerApproval({mode:'policy',policy:f.policyFor(),manual:()=>{prompts++;return true;}})(vetRequest()),true);assert.equal(prompts,1);
});
test('a sign gate that throws after a manual yes releases the held attempt and keeps the error',async t=>{
 let reads=0;const f=await fixture(t,async()=>{if(++reads===2)throw timeout();return null;});
 await assert.rejects(composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true})(vetRequest()),{code:'ETIMEDOUT'});
 assert.deepEqual(await attemptReasons(f),['sign-authorization-failed']);
});
test('a retry after a sign gate error is counted once and approved under a one-write hourly limit',async t=>{
 let reads=0;const f=await fixture(t,async()=>{if(++reads===2)throw timeout();return null;},{limits:{maxWritesPerHour:1}});let prompts=0;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),r=vetRequest();
 await assert.rejects(a(r),{code:'ETIMEDOUT'});assert.equal(await a(r),true);assert.equal(prompts,2);
});
for(const [label,end,code] of [['ends with the closing error',fail=>fail(Object.assign(new Error('TEST closing'),{code:'operator_closing'})),'operator_closing'],
 ['answers no',(fail,answer)=>answer(false),'seller_approval_stopped']])test(`a manual answer that ${label} after the policy stopped still releases the held attempt`,async t=>{
 const f=await fixture(t);let answer,fail,asked;const prompted=new Promise(done=>{asked=done;});
 const pending=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>new Promise((done,reject)=>{answer=done;fail=reject;asked();})})(vetRequest());
 await prompted;await f.p.stop();end(fail,answer);
 await assert.rejects(pending,{code});assert.deepEqual(await attemptReasons(f),['operator-released']);
});
// A manual approval on f's ledger whose first prompt waits for answer(value); any later prompt answers no.
function deferredManual(settings){
 let answer,asked,prompts=0;const prompted=new Promise(done=>{asked=done;});
 const manual=createExactOperatorApproval({...settings,authorize:()=>{if(++prompts>1)return false;asked();return new Promise(done=>{answer=done;});}});
 return{manual,prompted,answer:value=>answer(value)};
}
test('a second approval of a request whose manual answer is pending rejects, writes nothing and leaves the first answer valid',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),d=deferredManual(f.settings),a=composeSellerApproval({mode:'policy',policy:f.p,manual:d.manual}),r=payDem();
 const first=a(r);await d.prompted;const lines=(await ledgerLines(f)).length;
 await assert.rejects(a(r),{code:'seller_approval_pending'});assert.equal((await ledgerLines(f)).length,lines);
 d.answer(true);assert.equal(await first,true);
 const ledger=await f.read();assert.equal(ledger.attempts.size,1);assert.equal((await openSignRows(f)).length,1);
});
for(const [label,end] of [['the wallet released it',(f,a,r)=>a.settle(r,'released')],['the policy released it',(f,a,r)=>f.p.releaseHeld(r,'operator-released')]])
 test(`a manual answer that arrives after ${label} writes nothing and leaves the ledger readable`,async t=>{
  const f=await fixture(t,purchase,OVER_CAP),d=deferredManual(f.settings),a=composeSellerApproval({mode:'policy',policy:f.p,manual:d.manual}),r=payDem();
  const pending=a(r);await d.prompted;await end(f,a,r);const lines=(await ledgerLines(f)).length;
  d.answer(true);assert.equal(await pending,false);
  assert.equal((await ledgerLines(f)).length,lines);assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
 });
// A policy whose decide returns after `change(request)` altered the request, as if it changed while the composer waited.
const changingAfterDecide=(f,change)=>Object.assign((...args)=>f.p(...args),f.p,{decide:async request=>{const decision=await f.p.decide(request);change(request);return decision;}});
test('a request changed after the policy held it is not asked about, writes no manual line and ends released',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem();let prompts=0;
 const manual=createExactOperatorApproval({...f.settings,authorize:()=>{prompts++;return true;}});
 assert.equal(await composeSellerApproval({mode:'policy',policy:changingAfterDecide(f,request=>{request.purpose='TEST changed';}),manual})(r),false);
 assert.equal(prompts,0);assert.deepEqual(await attemptReasons(f),['confirmation-refused']);
 assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);assert.equal((await ledgerLines(f)).some(line=>line.decision&&!line.approvalMode),false);
});
test('a request changed and changed back around the policy hold is not asked about',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem(),original=r.purpose;let prompts=0;
 const pending=composeSellerApproval({mode:'policy',policy:changingAfterDecide(f,request=>{request.purpose=original;}),manual:()=>{prompts++;return true;}})(r);
 r.purpose='TEST changed';assert.equal(await pending,false);
 assert.equal(prompts,0);assert.deepEqual(await attemptReasons(f),['confirmation-refused']);assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
});
test('a request changed before the policy captures it is shown to manual as the bytes its sign line keeps',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem();let shown=null;
 const pending=composeSellerApproval({mode:'policy',policy:f.p,manual:request=>{shown=request.purpose;return true;}})(r);
 r.purpose='TEST changed';assert.equal(await pending,true);
 assert.equal(shown,'TEST changed');assert.equal((await openSignRows(f))[0].request.purpose,'TEST changed');
});
test('a manual approval on the same ledger answers for the bytes the policy captured, not the earlier request',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem();let asked=null;
 const manual=createExactOperatorApproval({...f.settings,authorize:answer=>{asked=answer;return true;}});
 const pending=composeSellerApproval({mode:'policy',policy:f.p,manual})(r);
 r.purpose='TEST changed';assert.equal(await pending,true);
 assert.equal(asked.request.purpose,'TEST changed');assert.equal(asked.approvalHash,(await openSignRows(f))[0].approvalHash);
});
test('a Vet request changed into a held write of another kind is asked about once and leaves no open attempt',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=vetRequest();let prompts=0;
 const pending=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}})(r);
 Object.assign(r,payDem());assert.equal(await pending,true);assert.equal(prompts,1);
 assert.deepEqual([...(await f.read()).attempts.values()].filter(attempt=>attempt.outcome===null&&!attempt.reservation),[]);
});
test('a manual answer for bytes changed during the wait writes no sign line and leaves the ledger readable',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),r=payDem();
 assert.equal(await composeSellerApproval({mode:'policy',policy:f.p,manual:createExactOperatorApproval({...f.settings,authorize:()=>{r.purpose='TEST changed';return true;}})})(r),false);
 assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);assert.deepEqual(await attemptReasons(f),['confirmation-refused']);
});
test('a manual approval on another ledger writes no line for an attempt it does not have',async t=>{
 const f=await fixture(t,purchase,OVER_CAP),other=f.evidencePath+'-manual';
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:createExactOperatorApproval({...f.settings,evidencePath:other,authorize:()=>true})});
 assert.equal(await a(payDem()),false);await assert.rejects(readFile(other),{code:'ENOENT'});
 assert.deepEqual(await attemptReasons(f),['manual-declined']);
});
// A held attempt whose sign line was written but not synced, and whose cleanup append also failed.
async function unsyncedSignLine(t){
 const f=await fixture(t),r=vetRequest();let syncs=0,appends=0;
 assert.equal((await f.p.decide(r)).outcome,'held');
 const spy=spyOnFsync({onSync:path=>{if(path===f.evidencePath&&++syncs===1)throw new Error('TEST sync failed');}});
 const {openSync}=fs;
 try{
  fs.openSync=(path,flags,...rest)=>{if(flags==='a+'&&++appends===2)throw new Error('TEST append failed');return openSync(path,flags,...rest);};
  syncBuiltinESMExports();
  // Not 'unsigned': its sign line is still open on the ledger (cold F2).
  await assert.rejects(f.p.authorizeHeld(r,true),{message:'TEST sync failed'});
 }finally{fs.openSync=openSync;spy.restore();}
 assert.equal((await openSignRows(f)).length,1);
 return{f,r};
}
for(const [label,end,stillOpen] of [['decided again',(f,r)=>assert.rejects(f.p.decide(r),{code:'seller_approval_pending'}),1],
 ['released',(f,r)=>f.p.releaseHeld(r,'operator-released'),0],['settled as released',(f,r)=>f.p.settle(r,'released'),0]])
 test(`a request whose sign line failed to sync and clean up stays readable when it is ${label}`,async t=>{
  const{f,r}=await unsyncedSignLine(t);await end(f,r);
  assert.equal((await openSignRows(f)).length,stillOpen);assert.equal((await f.policyFor().reconcile()).held.length,stillOpen);
 });

test('exact manual approval still authorizes the exact bytes the operator saw, whatever their structure',async t=>{
 const f=await fixture(t),r=requestFor({artifactKind:'SettlementEvidence',phase:'pay-dem',artifact:{evidenceVersion:'invalid'}});
 const manual=createExactOperatorApproval({...f.settings,authorize:()=>true});
 assert.equal(await manual(r),true);
 const rows=(await readFile(f.evidencePath,'utf8')).trim().split('\n').map(JSON.parse);
 assert.equal(rows.at(-1).requestBytes,JSON.stringify(r));
});

// A manual yes after payment waives exactly the cap or limit its attempt recorded; the others still refuse.
const policyWith=(f,limits,resolve=purchase)=>createExactOperatorApproval({...f.settings,sellerApproval:{mode:'policy',...limits},policy:policyInputs(resolve)});
// `count` paid writes of one job, each signed and spent.
async function spentWrites(f,count){for(let i=0;i<count;i++){const r=payDem();assert.equal(await f.p.prepare(r),true);await f.p.settle(r,'spent');}}
const signLines=async(f)=>(await f.read()).rows.filter(row=>row.signAuthorized).length;
const TOTAL_OS=BigInt(payDem().content.debit.totalOs);
for(const [label,limits,full,spent] of [
 ['over the fee cap at the hourly write limit',{maxWritesPerHour:1,maxWriteTotalOs:'1000000000'},'hourly-write-limit',1],
 ['at the hourly write limit over the hourly DEM limit',{maxWritesPerHour:1,maxWriteTotalOs:TOTAL_OS.toString(),maxTotalOsPerHour:(TOTAL_OS+1n).toString()},'hourly-dem-limit',1],
 ['at the job write limit and the hourly write limit',{maxWritesPerHour:6},'hourly-write-limit',6]])
 test(`a paid write ${label} waits for the limit a manual yes could not waive: nobody is asked, no attempt opens and nothing is signed`,async t=>{
  const f=await fixture(t,purchase);await spentWrites(f,spent);const signed=await signLines(f);let prompts=0;
  const a=composeSellerApproval({mode:'policy',policy:policyWith(f,limits),manual:()=>{prompts++;return true;}});
  await assert.rejects(a(payDem()),{code:'operator_closing',detail:full});
  assert.equal(prompts,0);assert.equal(await signLines(f),signed);assert.equal((await f.read()).attempts.size,0);assert.equal((await lastLine(f)).policyReason,full);
 });
test('a manual yes for a fee-cap hold with room under the hourly limit is signed',async t=>{
 const f=await fixture(t,purchase);await spentWrites(f,1);const p=policyWith(f,{maxWritesPerHour:2,maxWriteTotalOs:'1000000000'}),r=payDem();
 assert.equal((await p.decide(r)).reason,'write-fee-cap');assert.equal(await p.authorizeHeld(r,true),'signed');
});
test('a manual yes for a job-write-limit hold with room under the hourly limits is signed',async t=>{
 const f=await fixture(t,purchase);await spentWrites(f,6);const p=policyWith(f,{maxWritesPerHour:7}),r=payDem(),signed=await signLines(f);
 assert.equal((await p.decide(r)).reason,'job-write-limit');assert.equal(await p.authorizeHeld(r,true),'signed');
 assert.equal(await signLines(f),signed+1);
});
for(const [label,limits,expected] of [
 ['hourly write limit',{maxWritesPerHour:1},'hourly-write-limit'],
 ['hourly DEM limit',{maxWritesPerHour:2,maxWriteTotalOs:TOTAL_OS.toString(),maxTotalOsPerHour:(TOTAL_OS+1n).toString()},'hourly-dem-limit']])
 test(`a commitment at the ${label} is deferred with operator_closing and approved once the hour clears`,async t=>{
  let currentNow=T0,prompts=0;
  const f=await fixture(t,()=>({...unpaid(),prePaymentOpen:true})),first=requestFor({artifactKind:'FinalityCommitmentRecord'}),commitment=requestFor({artifactKind:'FinalityCommitmentRecord',job:JOBS[1],nonce:2});
  assert.equal(await f.p.prepare(first),true);await f.p.settle(first,'spent');
  const p=createExactOperatorApproval({...f.settings,now:()=>currentNow,sellerApproval:{mode:'policy',...limits},
   policy:policyInputs(jobId=>jobId===JOBS[1]?{...unpaid(),jobId:JOBS[1],paymentObserved:false,paymentTxRef:null,prePaymentOpen:true}:purchase())});
  const a=composeSellerApproval({mode:'policy',policy:p,manual:()=>{prompts++;return true;}});
  const signedBefore=await signLines(f);
  await assert.rejects(a(commitment),{code:'operator_closing',detail:expected});
  await assert.rejects(a(commitment),{code:'operator_closing',detail:expected});
  assert.deepEqual([prompts,await signLines(f),(await f.read()).attempts.size],[0,signedBefore,0]);
  assert.equal((await lastLine(f)).policyReason,expected);
  const refusals=(await f.read()).rows.filter(row=>row.decision==='rejected'&&row.jobId===JOBS[1]).length;
  assert.equal(refusals,1,'repeated waits log once');
  currentNow=T0+3_600_000;
  assert.equal(await a(commitment),true);
  assert.equal(await signLines(f),signedBefore+1);
 });

// stop() ends every wait on injected code inside a policy operation, with nothing decided or written.
function hangingResolver(answer=()=>null){
 const state={hang:true,resolve:null};let mark;state.entered=new Promise(done=>{mark=done;});
 state.resolver=async jobId=>{if(!state.hang)return answer(jobId);mark();return new Promise(done=>{state.resolve=()=>done(answer(jobId));});};
 return state;
}
const ledgerBytes=f=>readFile(f.evidencePath,'utf8').catch(error=>error.code);
test('stop ends a decision whose purchase resolver never settles, and a decision queued behind it',async t=>{
 const h=hangingResolver(),f=await fixture(t,h.resolver),first=f.p.decide(vetRequest()),queued=f.p.decide(vetRequest());
 await h.entered;await f.p.stop();
 for(const pending of [first,queued])await assert.rejects(pending,{code:'seller_approval_stopped'});
 assert.equal(await ledgerBytes(f),'ENOENT');
});
test('a purchase resolver that settles after stop writes no ledger line',async t=>{
 const h=hangingResolver(),f=await fixture(t,h.resolver),pending=f.p.decide(vetRequest());
 await h.entered;await f.p.stop();await assert.rejects(pending,{code:'seller_approval_stopped'});
 h.resolve();await new Promise(done=>setImmediate(done));assert.equal(await ledgerBytes(f),'ENOENT');
});
test('stop ends a sign gate whose purchase resolver hangs after a manual yes, and releases the attempt',async t=>{
 const h=hangingResolver();h.hang=false;const f=await fixture(t,h.resolver);
 const pending=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{h.hang=true;return true;}})(vetRequest());
 await h.entered;await f.p.stop();await assert.rejects(pending,{code:'seller_approval_stopped'});
 assert.deepEqual([...(await f.read()).attempts.values()].map(attempt=>[attempt.outcome,attempt.reason]),[['released','operator-released']]);
 assert.equal((await f.read()).rows.some(row=>row.signAuthorized),false);
});
test('stop ends a confirmation whose purchase reread hangs, leaving its sign line open and unconfirmed',async t=>{
 const h=hangingResolver(purchase);h.hang=false;const f=await fixture(t,h.resolver),r=payDem();
 assert.equal(await f.p.prepare(r),true);h.hang=true;const pending=f.p(r,confirmationFor(r)),lines=(await ledgerLines(f)).length;
 await h.entered;await f.p.stop();await assert.rejects(pending,{code:'seller_approval_stopped'});
 assert.equal((await ledgerLines(f)).length,lines);assert.equal((await openSignRows(f)).length,1);
});
test('stop ends a restart reconcile whose issuance never settles',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);assert.equal(await f.p(r,confirmationFor(r)),true);
 let mark;const entered=new Promise(done=>{mark=done;});
 const p=createExactOperatorApproval({...f.settings,sellerApproval:{mode:'policy'},policy:policyInputs(purchase,{issuance:()=>{mark();return new Promise(()=>{});}})});
 const pending=p.reconcile();await entered;await p.stop();
 assert.deepEqual((await pending).held.map(row=>row.state),['issuance-unknown']);
});

// The manual line's time is checked as every policy line's is (rvd D-4, dspre F5).
for(const at of [-1,1.5,Number.MAX_SAFE_INTEGER+1,'1'])test(`a manual answer at clock ${String(at)} rejects and writes no line`,async t=>{
 const f=await fixture(t),a=createExactOperatorApproval({...f.settings,now:()=>at,authorize:()=>true});
 await assert.rejects(a(requestFor()),RangeError);await assert.rejects(readFile(f.evidencePath),{code:'ENOENT'});
});
test('policy mode without its purchase and source context is refused',async t=>{
 const f=await fixture(t);
 assert.throws(()=>createExactOperatorApproval({...f.settings,sellerApproval:{mode:'policy'}}),TypeError);
});

// What a request holds is forgotten only once the ledger shows it ended (cold2 F1, cold2 F2, cold F2, rvd D-3).
// failingAppends(t, n, skip): after `skip` more ledger append opens, the next n fail with EIO; returns the restore.
function failingAppends(t,count,skip=0){
 const{openSync}=fs;let left=count;
 const failing=(path,flags,...rest)=>{if(flags==='a+'&&skip-->0)return openSync(path,flags,...rest);if(flags==='a+'&&left>0){left--;throw Object.assign(new Error('TEST append failed'),{code:'EIO'});}return openSync(path,flags,...rest);};
 fs.openSync=failing;
 syncBuiltinESMExports();
 // Restoring twice is harmless. Restore in the reverse of the install order when an fsync spy is also active.
 const restore=()=>{if(fs.openSync===failing)fs.openSync=openSync;syncBuiltinESMExports();};t.after(restore);return restore;
}
test('cold2 F1 a confirmation whose purchase reread failed is confirmed when retried',async t=>{
 let reads=0,failAt=null;const f=await fixture(t,async()=>{if(++reads===failAt)throw timeout();return null;});
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true}),r=vetRequest();
 assert.equal(await a(r),true);failAt=reads+1;
 await assert.rejects(a.confirm(confirmationFor(r)),{code:'ETIMEDOUT'});
 assert.equal(await a.confirm(confirmationFor(r)),true);assert.equal((await f.read()).rows.find(row=>row.signAuthorized).confirmed,'approved');
});
test('rvc C-5 a confirmation without a node answer is false, writes nothing and leaves the write confirmable',async t=>{
 const f=await fixture(t,purchase),a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>assert.fail('no prompt')}),r=payDem();
 assert.equal(await a(r),true);const lines=(await ledgerLines(f)).length;
 assert.equal(await a.confirm(undefined),false);assert.equal((await ledgerLines(f)).length,lines);
 assert.equal(await a.confirm(confirmationFor(r)),true);
});
// Fails the next sync of the ledger file once; returns the function that restores fsync.
function failNextLedgerSync(t,f){
 let armed=true;
 const {restore}=spyOnFsync({onSync:path=>{if(armed&&path===f.evidencePath){armed=false;throw new Error('TEST sync failed');}}});
 t.after(restore);return restore;
}
const confirmationLines=async(f)=>(await ledgerLines(f)).filter(line=>line.confirmation);
test('a confirmation whose line was written but not synced is synced and confirmed when retried',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,confirmationFor(r)),{message:'TEST sync failed'});restore();
 assert.equal((await confirmationLines(f)).length,1);
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,confirmationFor(r)),true);
 assert(synced.includes(f.evidencePath));assert.equal((await confirmationLines(f)).length,1);
 assert.equal((await f.read()).rows.find(row=>row.signAuthorized).confirmed,'approved');
});
test('a confirmation repeated after it was confirmed is true and appends no second line',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 assert.equal(await f.p(r,confirmationFor(r)),true);const lines=(await ledgerLines(f)).length;
 assert.equal(await f.p(r,confirmationFor(r)),true);assert.equal((await ledgerLines(f)).length,lines);
});
test('a retried confirmation carrying another write\'s node answer is false and writes nothing',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,confirmationFor(r)),{message:'TEST sync failed'});restore();
 const lines=(await ledgerLines(f)).length;
 assert.equal(await f.p(r,confirmationFor(vetRequest())),false);assert.equal((await ledgerLines(f)).length,lines);
 assert.equal((await openSignRows(f)).length,1);
});
test('a retried confirmation carrying another transaction hash than the recorded one is false and syncs nothing',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,confirmationFor(r)),{message:'TEST sync failed'});restore();
 const lines=(await ledgerLines(f)).length,other=confirmationFor(r);other.response.data.transaction.hash='a'.repeat(64);
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,other),false);assert.equal(synced.includes(f.evidencePath),false);
 assert.equal((await ledgerLines(f)).length,lines);assert.equal((await openSignRows(f)).length,1);
 assert.equal(await f.p(r,confirmationFor(r)),true);
});
const reversedKeys=(value)=>Object.fromEntries(Object.entries(value).reverse());
test('a retried confirmation whose node answer lists the same content in another key order is synced and confirmed',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,confirmationFor(r)),{message:'TEST sync failed'});restore();
 const reordered=confirmationFor(r),tx=reordered.response.data.transaction;
 tx.content=reversedKeys({...tx.content,transaction_fee:reversedKeys(tx.content.transaction_fee),gcr_edits:tx.content.gcr_edits.map(reversedKeys)});
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,reordered),true);
 assert(synced.includes(f.evidencePath));assert.equal((await confirmationLines(f)).length,1);
});
for(const [label,retryHash] of [['the same malformed hash','not-a-hash'],['another malformed hash','also-not-a-hash']])test(`a retried confirmation whose recorded hash was malformed is false and syncs nothing, with ${label}`,async t=>{
 const f=await fixture(t,purchase),r=payDem(),first=confirmationFor(r),retry=confirmationFor(r);
 first.response.data.transaction.hash='not-a-hash';retry.response.data.transaction.hash=retryHash;
 assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,first),{message:'TEST sync failed'});restore();
 const lines=(await ledgerLines(f)).length;
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,retry),false);assert.equal(synced.includes(f.evidencePath),false);
 assert.equal((await ledgerLines(f)).length,lines);assert.equal((await openSignRows(f)).length,1);
});
test('a retried confirmation whose node answer has no hash is synced and confirmed like its first confirmation',async t=>{
 const f=await fixture(t,purchase),r=payDem(),first=confirmationFor(r),retry=confirmationFor(r);
 delete first.response.data.transaction.hash;delete retry.response.data.transaction.hash;
 assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,first),{message:'TEST sync failed'});restore();
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,retry),true);
 assert(synced.includes(f.evidencePath));assert.equal((await confirmationLines(f)).length,1);
});
test('a retried confirmation that adds a hash to a recorded hashless answer is false and syncs nothing',async t=>{
 const f=await fixture(t,purchase),r=payDem(),first=confirmationFor(r);
 delete first.response.data.transaction.hash;
 assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,first),{message:'TEST sync failed'});restore();
 const lines=(await ledgerLines(f)).length;
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,confirmationFor(r)),false);assert.equal(synced.includes(f.evidencePath),false);
 assert.equal((await ledgerLines(f)).length,lines);
});
test('a retried confirmation with a null node answer is false and syncs nothing',async t=>{
 const f=await fixture(t,purchase),r=payDem();assert.equal(await f.p.prepare(r),true);
 const restore=failNextLedgerSync(t,f);await assert.rejects(f.p(r,confirmationFor(r)),{message:'TEST sync failed'});restore();
 const lines=(await ledgerLines(f)).length;
 const {synced,restore:restoreSpy}=spyOnFsync();t.after(restoreSpy);
 assert.equal(await f.p(r,null),false);assert.equal(synced.includes(f.evidencePath),false);
 assert.equal((await ledgerLines(f)).length,lines);assert.equal((await openSignRows(f)).length,1);
 assert.equal(await f.p(r,confirmationFor(r)),true);
});
for(const [label,release,reason] of [['settled as released',(f,r)=>f.p.settle(r,'released'),'wallet-released'],['released',(f,r)=>f.p.releaseHeld(r,'operator-released'),'operator-released']])
 test(`cold2 F2 a decline whose release append failed is ended when later ${label}, and frees the budget`,async t=>{
  const f=await fixture(t,()=>null,{limits:{maxWritesPerHour:1}}),r=vetRequest();
  assert.equal((await f.p.decide(r)).outcome,'held');
  const restore=failingAppends(t,1);await assert.rejects(f.p.authorizeHeld(r,false),{code:'EIO'});restore();
  await release(f,r);
  assert.deepEqual(await attemptReasons(f),[reason]);assert.equal(heldPolicyBudget((await f.read()).rows,T0+WEEK_MS).writes,0);
  assert.equal(await composeSellerApproval({mode:'policy',policy:f.p,manual:()=>true})(vetRequest()),true);
 });
test('cold2 F2 a composer whose decline could not be released at once releases it as declined before it rejects',async t=>{
 const f=await fixture(t,()=>null,{limits:{maxWritesPerHour:1}});let restore;
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{restore=failingAppends(t,1);return false;}});
 await assert.rejects(a(vetRequest()),{code:'EIO'});restore();
 assert.deepEqual(await attemptReasons(f),['manual-declined']);
});
test('a held write whose sign line can never be saved is asked about three times, then ends undecided, and is approved once the ledger works',async t=>{
 const f=await fixture(t,()=>null,{ledgerRetryMs:1}),r=vetRequest();let prompts=0,broken=true;
 // Each yes finds one failing append: the sign line's. The release line after it is saved.
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;if(broken)failingAppends(t,1);return true;}});
 await assert.rejects(a(r),{code:'operator_closing',detail:'sign_line_not_saved',message:/could not save this write's sign line in 3 tries.*nothing was signed/});
 assert.equal(prompts,3);assert.equal((await openSignRows(f)).length,0);
 assert.deepEqual(await attemptReasons(f),Array(3).fill('sign-authorization-failed'));
 broken=false;assert.equal(await a(r),true);assert.equal(prompts,4);
});
test('a held sign line that could not be appended, nor released, is pending until released, then decided again',async t=>{
 const f=await fixture(t),r=vetRequest();
 assert.equal((await f.p.decide(r)).outcome,'held');
 const restore=failingAppends(t,2);await assert.rejects(f.p.authorizeHeld(r,true),{code:'EIO'});restore();
 await assert.rejects(f.p.decide(r),{code:'seller_approval_pending'});
 await f.p.releaseHeld(r,'sign-authorization-failed');assert.deepEqual(await attemptReasons(f),['sign-authorization-failed']);
 assert.equal((await f.p.decide(r)).outcome,'held');
});
test('an automatic sign line written but not synced, whose release failed, is pending until settled as released',async t=>{
 const f=await fixture(t,purchase),r=payDem();let syncs=0;
 const spy=spyOnFsync({onSync:path=>{if(path===f.evidencePath&&++syncs===1)throw new Error('TEST sync failed');}});
 // Restore in the reverse of the install order, also when the test fails early (helpers/fsync-spy.mjs).
 let restore;t.after(()=>{restore?.();spy.restore();});
 restore=failingAppends(t,1,1);await assert.rejects(f.p.prepare(r),{message:'TEST sync failed'});restore();spy.restore();
 assert.equal((await openSignRows(f)).length,1);await assert.rejects(f.p.prepare(r),{code:'seller_approval_pending'});
 await f.p.settle(r,'released');assert.equal((await openSignRows(f)).length,0);assert.equal(await f.p.prepare(r),true);
});
test('cold F2 a Vet whose sign line failed to sync, and whose release failed, is not refused: the composer releases it and rejects, and a retry is approved',async t=>{
 const f=await fixture(t,()=>null,{ledgerRetryMs:1}),r=vetRequest();let armed=false,prompts=0,restore;
 const spy=spyOnFsync({onSync:path=>{if(armed&&path===f.evidencePath){armed=false;throw new Error('TEST sync failed');}}});
 t.after(()=>{restore?.();spy.restore();});
 // The first manual yes: its sign line is written but its sync fails, and the release of that line fails once.
 const a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{if(++prompts===1){armed=true;restore=failingAppends(t,1,1);}return true;}});
 await assert.rejects(a(r),{message:'TEST sync failed'});restore();
 assert.equal((await openSignRows(f)).length,0);assert.deepEqual(await attemptReasons(f),['sign-authorization-failed']);
 assert.equal(await a(r),true);
});
test('rvd D-3 stop resolves only after the held attempt a shutdown left unanswered is released',async t=>{
 const f=await fixture(t),controller=new AbortController();let asked;const prompted=new Promise(done=>{asked=done;});
 const manual=createExactOperatorApproval({...f.settings,signal:controller.signal,authorize:()=>{asked();return new Promise(()=>{});}});
 const closing=assert.rejects(composeSellerApproval({mode:'policy',policy:f.p,manual})(vetRequest()),{code:'operator_closing'});
 await prompted;controller.abort();await f.p.stop();
 assert.deepEqual(await attemptReasons(f),['operator-released']);
 await closing;assert.deepEqual(await attemptReasons(f),['operator-released']);
});
test('cold F3 a decision that finds a torn context line cuts it and decides, with no stop needed',async t=>{
 const f=await fixture(t,purchase,{ledgerRetryMs:1});t.after(()=>f.p.stop());
 await writeFile(f.evidencePath,'{"format":"dacs-node2-seller-context-admission/v1","event":"ho');
 assert.equal(await Promise.race([f.p.prepare(payDem()),new Promise(done=>setTimeout(done,2_000,'still waiting'))]),true);
});
// Only `{"format":"dacs-node2-seller-` is shared with the attempt and sign lines; one byte more is a context line.
const SHARED_WITH_ATTEMPT='{"format":"dacs-node2-seller-';
test('a decision leaves a torn tail that also starts an attempt line, held and unprompted until it is repaired',async t=>{
 const f=await fixture(t,purchase,{...OVER_CAP,ledgerRetryMs:1});t.after(()=>f.p.stop());let prompts=0;await writeFile(f.evidencePath,SHARED_WITH_ATTEMPT);
 const waiting=ledgerWait(t),a=composeSellerApproval({mode:'policy',policy:f.p,manual:()=>{prompts++;return true;}}),pending=a(payDem());
 await waiting;assert.equal(prompts,0);assert.equal(await readFile(f.evidencePath,'utf8'),SHARED_WITH_ATTEMPT);
 await f.p.stop();await assert.rejects(pending,{code:'seller_approval_stopped'});
});
test('a decision cuts a torn tail that only a context line starts and decides, with no stop needed',async t=>{
 const f=await fixture(t,purchase,{ledgerRetryMs:1});t.after(()=>f.p.stop());
 await writeFile(f.evidencePath,`${SHARED_WITH_ATTEMPT}c`);
 assert.equal(await Promise.race([f.p.prepare(payDem()),new Promise(done=>setTimeout(done,2_000,'still waiting'))]),true);
});
test('cold F4 a release reason outside the ledger format is written as wallet-released',async t=>{
 const f=await fixture(t),r=vetRequest();assert.equal((await f.p.decide(r)).outcome,'held');
 await f.p.releaseHeld(r,'TEST not a reason');assert.deepEqual(await attemptReasons(f),['wallet-released']);
});
