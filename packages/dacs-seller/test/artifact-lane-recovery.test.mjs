import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import {recoveryFixture,signSdkCreate} from './helpers/anchor-isolated-fixture.mjs';
import {countTries,provableEnds} from './helpers/transport-tries.mjs';
import {isDeadRefusedCreate} from '../src/dacs/native-dem-delivery-consumer.mjs';
const jobs=['01ARZ3NDEKTSV4RRFFQ69G5FAW','01ARZ3NDEKTSV4RRFFQ69G5FAX'];
// lands: whether a resend is included; a refused CREATE that does not land stays pending until the chain proves it over.
async function world({sourceCopy=false,refused=false,lands=true}={}){
 const w=await recoveryFixture({signRpc:async()=> 'TEST rpc authentication'}),resends=[];
 let included=false;
 w.source.observeBinding=async()=>{};
 w.source.binding=async()=>({disposition:included?'included':'pending'});
 w.source.recoverStorageWrite=async({signedTransaction})=>{resends.push(structuredClone(signedTransaction));included=lands;};
 countTries(w.source);
 const {use,over}=provableEnds(w);
 w.controls.reader.read=async address=>{
  const row=[...w.journal.rows.values()].find(r=>r.input?.logicalAddress===address);
  return {status:'present',artifact:row.input.artifact,receipt:{contentHash:row.input.receiptContentHash,transactionRef:{value:'a'.repeat(64)}},demosEvidence:{}};
 };
 w.controls.reader.verifyReceipt=async()=> 'valid';
 w.controls.request=async request=>{
  const signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1});
  const row={stage:'broadcast-started',hash:signedTransaction.hash,signedTransaction};
  await w.journal.put('demo/wallet/lane',row);
  if(sourceCopy)await w.sourceJournal.put(`source/${request.jobId}`,row);
  if(refused)return {success:false,error:{code:'broadcast_rejected'}};
  throw new Error('TEST interrupted before source journal');
 };
 return {...w,resends,use,over,include:()=>included=true};
}
// A resend is on only where the caller passes its authorization check in.
const allowResend=async()=>true;
const resendingCall=(anchor,method,input)=>method==='publish'?anchor.publish({...input,authorize:allowResend}):anchor[method](input,{resend:true,authorizeResend:allowResend});
for(const method of ['read','readRetained','publish'])for(const sourceCopy of [false,true])test(`${method} recovers original signed bytes from ${sourceCopy?'both journals':'the wallet alone'} after restart`,async()=>{
 const w=await world({sourceCopy});
 await assert.rejects(w.publish(w.open(),jobs[0]),/interrupted/);
 const original=(await w.journal.get('demo/wallet/lane')).signedTransaction;
 const input=[...w.journal.rows.values()].find(r=>r.input).input;
 w.advance();
 assert.equal((await resendingCall(w.open(),method,input)).status,'present');
 assert.deepEqual(w.resends,[original]);assert.equal(w.captured.length,1);
 assert.equal((await resendingCall(w.open(),method,input)).status,'present');
 assert.equal(w.resends.length,1);
});
for(const sourceCopy of [false,true])test(`a publish with resend: false sends no retained CREATE again, its own or another job's (${sourceCopy?'both journals':'the wallet alone'})`,async()=>{
 const w=await world({sourceCopy});
 await assert.rejects(w.publish(w.open(),jobs[0]),/interrupted/);
 const input=[...w.journal.rows.values()].find(r=>r.input).input;
 assert.notEqual((await w.open().publish({...input,authorize:allowResend,resend:false})).status,'present');
 await assert.rejects(w.open().publish({logicalAddress:core.finalityCommitmentAddress(jobs[1]),artifact:await w.artifact(jobs[1]),artifactKind:'FinalityCommitmentRecord',authorize:allowResend,resend:false}),{code:'indeterminate'});
 assert.equal(w.resends.length,0);assert.equal(w.captured.length,1);
});
for(const refused of [true,false])test(`a publish with resend: false waits for another job's ${refused?'refused':'interrupted'} CREATE, also once another transaction used its number, until the chain proves that it can never run, and sends nothing again`,async()=>{
 const w=await world({sourceCopy:true,refused,lands:false}),publish=(jobId,extra={})=>w.artifact(jobId).then(artifact=>w.open().publish({logicalAddress:core.finalityCommitmentAddress(jobId),artifact,artifactKind:'FinalityCommitmentRecord',...extra}));
 // An interrupted request signs its CREATE and then rejects.
 const signs=async work=>refused?void await work():assert.rejects(work,/interrupted/);
 await signs(()=>publish(jobs[0]));
 const next=()=>publish(jobs[1],{authorize:allowResend,resend:false}),row=()=>w.sourceJournal.get(`source/${jobs[0]}`);
 await assert.rejects(next(),{code:'indeterminate'});
 w.controls.nonce=1;
 await assert.rejects(next(),{code:'indeterminate'},'a used number alone, with no transaction that used it, frees nothing');
 assert.equal((await row()).stage,'broadcast-started');assert.equal(w.captured.length,1);
 w.use(1);
 await assert.rejects(next(),{code:'indeterminate',message:/requires readback \(pending\)/},'the transaction that used the number frees nothing either');
 assert.equal((await row()).stage,'broadcast-started');assert.equal(w.captured.length,1);
 await w.over();
 await signs(next);
 assert.deepEqual([(await row()).stage,(await row()).failure.nonceFence,(await row()).failure.supersededByHash],['failed',0,undefined]);
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);assert.equal(w.resends.length,0);
});
test('a retained CREATE holds the next job until its own proof is saved',async()=>{
 const w=await world({sourceCopy:true,refused:true,lands:false}),key=`source/${jobs[0]}`;
 await w.publish(w.open(),jobs[0]);
 w.use(1);
 const row=await w.sourceJournal.get(key),{hash}=row,{binding}=w.source,consumedByHash=w.controls.usedBy.get(1);
 const ended={...row,nonce:1,stage:'failed',failure:{supersededByHash:consumedByHash,blockNumber:12}};
 for(const name of [key,`devnet/native-transfer/${hash}`])await w.sourceJournal.put(name,ended);
 w.source.binding=async query=>query.hash===hash?{disposition:'failed',hash,nonce:1,noResend:true,resolved:true,consumedByHash}:binding(query);
 const again=async()=>{
  const answer=await w.publish(w.open(),jobs[0]);
  assert.equal(answer.status,'indeterminate');
  assert.equal(answer.reason, `the CREATE ${hash} stays held until its own chain proof is available`);
  assert.equal(answer.noResend, true);
 };
 await again();
 assert.equal(w.captured.length,1);
 await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate'});
 assert.equal(w.captured.length,1);
 await again();
 w.source.binding=binding;
 await w.over();
 await w.publish(w.open(),jobs[1]);
 assert.deepEqual(w.captured.map(r=>[r.jobId,r.transaction.content.nonce]),[[jobs[0],1],[jobs[1],2]]);assert.equal(w.resends.length,0);
});
for(const method of ['read','readRetained','publish'])test(`${method} opens no recovery pass for a write whose readback says it may not be sent again`,async()=>{
 const w=await world({sourceCopy:true}),passes=[],{binding}=w.source;
 await assert.rejects(w.publish(w.open(),jobs[0]),/interrupted/);
 const {hash}=await w.journal.get('demo/wallet/lane'),input=[...w.journal.rows.values()].find(r=>r.input).input;
 w.controls.runCreate=Object.assign(async(op,work)=>{passes.push(op.operationId);return work({guardedSigner:sign=>sign});},{recordStoppedBeforePass:({operationId})=>passes.push(operationId)});
 let closed=true;
 w.source.binding=async query=>({...await binding(query),...(closed?{noFurtherSend:true}:{})});
 w.advance();
 await resendingCall(w.open(),method,input);
 assert.deepEqual([passes,w.resends.length,await w.journal.get(`demo/recovery/${hash}`)],[[],0,null]);
 closed=false;
 await resendingCall(w.open(),method,input);
 assert.deepEqual([passes,w.resends.length],[[`demo/recovery/${hash}`],1]);
});
for(const sourceCopy of [false,true])test(`a refused ${sourceCopy?'source and wallet':'wallet-only'} CREATE holds the wallet lane for another job until it is released, and only its original bytes are sent meanwhile`,async()=>{
 const w=await world({sourceCopy,refused:true,lands:false});
 await w.publish(w.open(),jobs[0]);
 const original=(await w.journal.get('demo/wallet/lane')).signedTransaction;
 w.advance();
 await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate',message:/requires readback \(pending\)/});
 assert.equal(w.captured.length,1,'the next job is not asked for at a number the refused CREATE may still use');
 assert.deepEqual(w.resends,[original]);
 const prior=[...w.journal.rows.values()].find(r=>r.input?.artifact.jobId===jobs[0]);
 assert.deepEqual(prior.signedTransaction,original);
 w.use(1);
 await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate',message:/requires readback \(pending\)/},'a used number frees nothing');
 assert.equal(w.captured.length,1);
 await w.over();
 assert.equal((await w.publish(w.open(),jobs[1])).status,'indeterminate');
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);assert.deepEqual(w.resends,[original]);
});
test('a refused CREATE whose resend lands lets another job go on at the next number',async()=>{
 const w=await world({sourceCopy:true,refused:true});
 await w.publish(w.open(),jobs[0]);
 w.advance();
 await assert.rejects(w.publish(w.open(),jobs[1]),/nonce RPC has not caught up/);
 assert.equal(w.resends.length,1);w.controls.nonce=1;
 await w.publish(w.open(),jobs[1]);
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);assert.equal(w.resends.length,1);
});
test('a broadcast refusal can authenticate late inclusion without another wallet request or resend',async()=>{
 const w=await world({refused:true});await w.publish(w.open(),jobs[0]);w.include();
 const input=[...w.journal.rows.values()].find(r=>r.input).input;
 assert.equal((await w.open().readRetained(input)).status,'present');
 assert.equal(w.resends.length,0);assert.equal(w.captured.length,1);
});
test('an unknown wallet-only signed outcome keeps the lane while retaining the original projection',async()=>{
 const w=await world();await assert.rejects(w.publish(w.open(),jobs[0]),/interrupted/);
 w.source.binding=async()=>({disposition:'indeterminate'});
 await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate'});
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});

test('a wallet-only refused CREATE found included keeps the nonce floor until RPC catches up',async()=>{
 const w=await world({refused:true});await w.publish(w.open(),jobs[0]);w.include();
 await assert.rejects(w.publish(w.open(),jobs[1]),/nonce RPC has not caught up/);
 assert.equal(w.captured.length,1);
 w.controls.nonce=1;await w.publish(w.open(),jobs[1]);assert.equal(w.captured[1].transaction.content.nonce,2);
});

for (const sourceCopy of [false, true]) for (const code of ['stale_plan', 'upstream_unavailable']) test(`a released CREATE does not make an unsigned ${code} successor issued (${sourceCopy})`, async () => {
 const w = await world({sourceCopy, refused: true});
 await w.publish(w.open(), jobs[0]);
 await w.over();
 w.controls.request = async () => ({success: false, error: {code}});
 await w.publish(w.open(), jobs[1]);
 const input = [...w.journal.rows.values()].find(r => r.input?.artifact.jobId === jobs[1]);
 assert.equal(input.stage, 'unsigned');
 await w.publish(w.open(), jobs[1]);
 assert.equal(w.captured.length, 3);
});

async function acceptedWorld(outcomes) {
 const w=await world(), originals=new Map();
 w.include();
 w.controls.request=async request=>{
  const signedTransaction=await signSdkCreate(request.transaction);
  originals.set(request.jobId,signedTransaction);
  const row={stage:'broadcast-started',hash:signedTransaction.hash,signedTransaction};
  await w.journal.put('demo/wallet/lane',row);
  await w.journal.put('demo/wallet/lane',{...row,stage:'broadcast-accepted'});
  w.controls.nonce=request.transaction.content.nonce;
  const outcome=outcomes.shift();
  if(outcome==='crash')throw new Error('TEST accepted before anchor retention');
  if(outcome==='unknown')return {success:false,error:{code:'outcome_unknown'}};
  if(outcome==='unbound')return {success:true,data:{hash:'f'.repeat(64)}};
  return {success:true,data:{hash:signedTransaction.hash}};
 };
 return {...w,originals};
}
const intentFor=(w,job)=>[...w.journal.rows].find(([,row])=>row.input?.artifact.jobId===job);
for(const outcome of ['crash','unknown','unbound','hash-save-crash'])test(`accepted CREATE survives ${outcome}, restart and another wallet request`,async()=>{
 const w=await acceptedWorld([outcome]);
 if(outcome==='hash-save-crash'){
  const put=w.journal.put;let interrupted=false;
  w.journal.put=async(key,row)=>{
   await put(key,row);
   if(!interrupted&&row.stage==='issued'&&row.hash&&!row.signedTransaction){interrupted=true;throw new Error('TEST hash saved before projection');}
  };
 }
 if(outcome.includes('crash'))await assert.rejects(w.publish(w.open(),jobs[0]),/TEST/);
 else await w.publish(w.open(),jobs[0]);
 await w.publish(w.open(),jobs[1]);
 const [,retained]=intentFor(w,jobs[0]);
 assert.equal(retained.hash,w.originals.get(jobs[0]).hash);
 assert.deepEqual(retained.signedTransaction,w.originals.get(jobs[0]));
 assert.equal((await w.open().readRetained(retained.input)).status,'present');
 assert.equal((await w.publish(w.open(),jobs[0])).status,'present');
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);
 assert.equal(w.resends.length,0);
});
for(const [changed,damage] of [['content',row=>{row.signedTransaction.content.timestamp+=1;}],['signature',row=>{row.signedTransaction.signature.data='00'.repeat(64);}]])test(`a wallet lane whose signed ${changed} differs from the public copy stays held until the exact CREATE is read back`,async()=>{
 const w=await world({sourceCopy:true});await assert.rejects(w.publish(w.open(),jobs[0]),/interrupted/);
 w.include();w.controls.nonce=1;
 const original=await w.journal.get('demo/wallet/lane'),damaged=structuredClone(original);damage(damaged);
 await w.journal.put('demo/wallet/lane',damaged);
 for(let restart=0;restart<2;restart++)await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate',message:/differs from its original public projection/});
 assert.deepEqual(await w.journal.get('demo/wallet/lane'),damaged);
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
 await w.journal.put('demo/wallet/lane',original);
 await assert.rejects(w.publish(w.open(),jobs[1]),/interrupted/);
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);assert.equal(w.resends.length,0);
});
test('successive accepted crashes retain each signature before overwriting the wallet lane',async()=>{
 const third='01ARZ3NDEKTSV4RRFFQ69G5FAY',w=await acceptedWorld(['crash','crash']);
 for(const job of jobs)await assert.rejects(w.publish(w.open(),job),/TEST/);
 await w.publish(w.open(),third);
 for(const job of jobs){
  const [,retained]=intentFor(w,job);
  assert.equal((await w.open().readRetained(retained.input)).status,'present');
  assert.deepEqual(retained.signedTransaction,w.originals.get(job));
 }
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2,3]);
 assert.equal(w.resends.length,0);
});
test('wallet reconciliation does not rewrite a verified intent',async()=>{
 const w=await acceptedWorld([]);await w.publish(w.open(),jobs[0]);
 const [key,retained]=intentFor(w,jobs[0]),put=w.journal.put;let rewrites=0;
 w.journal.put=async(k,row)=>{if(k===key)rewrites++;return put(k,row);};
 await w.publish(w.open(),jobs[1]);
 assert.equal(rewrites,0);assert.deepEqual(await w.journal.get(key),retained);
 assert.equal(w.resends.length,0);
});
// Every CREATE is signed and refused, and each signed hash reads back as `dispositions` says (pending by default). `refuse` publishes
// jobs whose numbers another transaction then uses, and lets the chain prove each over. `settle(job, 'included')` marks the transport's row
// of the CREATE too, as its readback does. A test then puts the account number back, as a node behind shows it.
const refusedJobs=[...jobs,'01ARZ3NDEKTSV4RRFFQ69G5FAY','01ARZ3NDEKTSV4RRFFQ69G5FAZ'];
async function refusalWorld({sourceCopy=false}={}){
 const w=await world({sourceCopy,refused:true}),dispositions=new Map(),signed=new Map();
 w.source.binding=async({hash})=>({disposition:dispositions.get(hash)??'pending'});
 const {use,over}=provableEnds(w),request=w.controls.request;
 w.controls.request=async input=>{const answer=await request(input);signed.set(input.jobId,(await w.journal.get('demo/wallet/lane')).hash);return answer;};
 const nonces=()=>w.captured.map(r=>r.transaction.content.nonce);
 const settle=async(job,disposition)=>{
  const hash=signed.get(job);dispositions.set(hash,disposition);
  if(disposition==='included')for(const [key,row] of await w.sourceJournal.entries())if(row?.hash===hash)await w.sourceJournal.put(key,{...row,stage:'observed'});
 };
 return {...w,use,over,signed,nonces,settle,
  async refuse(...refusedNow){
   for(const job of refusedNow){
    await w.publish(w.open(),job);use(nonces().at(-1));await over();
    assert.ok(isDeadRefusedCreate(await resendingCall(w.open(),'readRetained',{logicalAddress:core.finalityCommitmentAddress(job),artifactKind:'FinalityCommitmentRecord'})));
   }
  }};
}
const [A,B,C,D]=refusedJobs;
for(const sourceCopy of [false,true])test(`a refused CREATE included after the wallet lane moved on keeps its nonce until the RPC catches up, across restart (${sourceCopy?'source and wallet':'wallet-only'})`,async()=>{
 const w=await refusalWorld({sourceCopy});
 await w.publish(w.open(),A);await w.settle(A,'included');w.controls.nonce=1;
 await w.refuse(B);
 for(const behind of [0,0]){w.controls.nonce=behind;await assert.rejects(w.publish(w.open(),C),/nonce RPC has not caught up/);}
 assert.deepEqual(w.nonces(),[1,2]);
 w.controls.nonce=2;await w.publish(w.open(),C);
 assert.deepEqual(w.nonces(),[1,2,3]);assert.equal(w.resends.length,0);
});
// The observation 1 lies between them: the node shows the included CREATE's number, and not that another transaction used the next one.
for(const sourceCopy of [false,true])test(`a node that shows only the included CREATE's number gives the next write the number of the CREATE proven over, never the included one's (${sourceCopy?'source and wallet':'wallet-only'})`,async()=>{
 const w=await refusalWorld({sourceCopy});
 await w.publish(w.open(),A);await w.settle(A,'included');w.controls.nonce=1;
 await w.refuse(B);
 w.controls.nonce=1;await w.publish(w.open(),C);
 assert.deepEqual(w.nonces(),[1,2,2]);assert.equal(w.resends.length,0);
 await assert.rejects(w.publish(w.open(),D),{code:'indeterminate',message:/requires readback \(pending\)/},'the next one waits for its own proof');
 assert.deepEqual(w.nonces(),[1,2,2]);
});
test('a refused CREATE that is neither the first nor the live row keeps its nonce once included',async()=>{
 const w=await refusalWorld();
 await w.refuse(A);
 await w.publish(w.open(),B);await w.settle(B,'included');w.controls.nonce=2;
 await w.refuse(C);
 w.controls.nonce=1;
 await assert.rejects(w.publish(w.open(),D),/nonce RPC has not caught up/);
 assert.deepEqual(w.nonces(),[1,2,3]);
});
test('a CREATE ended before an unauthorized publish keeps its nonce while the RPC is behind when it is included after all',async()=>{
 const w=await refusalWorld();await w.refuse(A);
 const anchor=w.open();
 await assert.rejects(anchor.publish({logicalAddress:core.finalityCommitmentAddress(B),artifact:await w.artifact(B),artifactKind:'FinalityCommitmentRecord',authorize:()=>false}),{code:'not-authorized'});
 assert.equal((await w.journal.get('demo/wallet/lane')).stage,'broadcast-accepted');
 w.controls.nonce=0;await w.settle(A,'included');
 for(let restart=0;restart<2;restart++)await assert.rejects(w.publish(w.open(),C),/nonce RPC has not caught up/);
 assert.deepEqual(w.nonces(),[1]);
});
test('a CREATE whose own end is not proven refuses the next write while the RPC is behind, before and after it is included',async()=>{
 const w=await refusalWorld();await w.publish(w.open(),A);w.use(1);
 const anchor=w.open();
 await assert.rejects(anchor.publish({logicalAddress:core.finalityCommitmentAddress(B),artifact:await w.artifact(B),artifactKind:'FinalityCommitmentRecord',authorize:()=>false}),{code:'indeterminate',message:/requires readback \(pending\)/});
 w.controls.nonce=0;
 for(let restart=0;restart<2;restart++)await assert.rejects(w.publish(w.open(),C),{code:'indeterminate',message:/requires readback \(pending\)/});
 assert.deepEqual(w.nonces(),[1]);
 await w.settle(A,'included');
 for(let restart=0;restart<2;restart++)await assert.rejects(w.publish(w.open(),C),/nonce RPC has not caught up/);
 assert.deepEqual(w.nonces(),[1]);
});
test('the number of a CREATE the chain proves over goes to the next write while the node shows it unused',async()=>{
 const w=await refusalWorld();await w.publish(w.open(),A);await w.over();
 await w.publish(w.open(),B);
 assert.deepEqual(w.nonces(),[1,1]);assert.equal(w.resends.length,0);
 await assert.rejects(w.publish(w.open(),C),{code:'indeterminate',message:/requires readback \(pending\)/},'the next one waits for its own proof');
 assert.deepEqual(w.nonces(),[1,1]);
});
test('a refused CREATE whose readback is uncertain keeps its nonce',async()=>{
 const w=await refusalWorld();
 await w.publish(w.open(),A);await w.settle(A,'included');w.controls.nonce=1;await w.refuse(B);
 await w.settle(A,'indeterminate');w.controls.nonce=0;
 await assert.rejects(w.publish(w.open(),C),{code:'indeterminate',message:/refused seller CREATE requires readback \(indeterminate\)/});
 assert.deepEqual(w.nonces(),[1,2]);assert.equal(w.resends.length,0);
});
test('released CREATEs never fence the lane and are never resent',async()=>{
 const w=await refusalWorld();await w.refuse(A,B,C);
 assert.deepEqual(w.nonces(),[1,2,3]);assert.equal(w.resends.length,0);
});
test('a conflicting retained hash refuses wallet lane reuse without another signature',async()=>{
 const w=await acceptedWorld(['crash']);await assert.rejects(w.publish(w.open(),jobs[0]),/TEST/);
 const [key,row]=intentFor(w,jobs[0]);await w.journal.put(key,{...row,hash:'f'.repeat(64)});
 await assert.rejects(w.publish(w.open(),jobs[1]),{code:'indeterminate'});
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});

test('two retained transactions are read in turn and each needs its own saved proof',async()=>{
 const w=await world({refused:true,lands:false}),rows=[];
 for(const job of jobs){
  const one=await world({refused:true,lands:false});
  one.controls.nonce=rows.length;
  await one.publish(one.open(),job);
  const {hash,signedTransaction}=await one.journal.get('demo/wallet/lane');
  const row={hash,signedTransaction,nonce:signedTransaction.content.nonce,stage:'failed',failure:{supersededByHash:'a'.repeat(64),blockNumber:7}};
  const key=`devnet/native-transfer/${hash}`;
  rows.push([key,row]);
  await w.sourceJournal.put(key,row);
 }
 const reads=[],{binding}=w.source,completed=new Set();
 w.source.binding=async query=>{
  const [key,row]=rows.find(([,value])=>value.hash===query.hash)??[];
  if(!row)return binding(query);
  reads.push(row.hash);
  if(!completed.has(row.hash))return {disposition:'pending',hash:row.hash,noResend:true};
  await w.sourceJournal.put(key,{...row,stage:'observed'});
  return {disposition:'included',receipt:{hash:row.hash},noResend:true};
 };
 const next=()=>w.publish(w.open(),'01ARZ3NDEKTSV4RRFFQ69G5FAY');
 await assert.rejects(next(),{code:'indeterminate'});
 assert.deepEqual(reads.splice(0),rows.map(([,r])=>r.hash));
 completed.add(rows[0][1].hash);
 await assert.rejects(next(),{code:'indeterminate'});
 assert.deepEqual(reads.splice(0),rows.map(([,r])=>r.hash));
 assert.equal(w.captured.length,0);
 assert.equal((await w.sourceJournal.get(rows[1][0])).stage,'failed');
 completed.add(rows[1][1].hash);
 w.controls.nonce=2;
 await next();
 assert.deepEqual(reads,[rows[1][1].hash]);
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[3]);
 assert.deepEqual(w.resends,[]);
});

test('without an artifact row both the same and another address reach the retained CREATE resend checks', async () => {
  const recoveries = [];
  for (const job of jobs) {
    const w = await world({ sourceCopy: true, refused: true, lands: false });
    await w.publish(w.open(), jobs[0]);
    const [key] = [...w.journal.rows].find(([, row]) => row.input?.artifact.jobId === jobs[0]);
    w.journal.rows.delete(key);
    w.advance();
    // A signature already visible for this address stops preparation before
    // the lane check. Exercise the later lookup with a newly visible source row.
    if (job === jobs[0]) assert.deepEqual(await w.publish(w.open(), job),
      { status: 'indeterminate', reason: 'signed CREATE retained without an intent', noResend: true });
    const sourceKey = 'source/' + jobs[0], row = await w.sourceJournal.get(sourceKey);
    w.sourceJournal.rows.delete(sourceKey);
    w.journal.rows.delete('demo/wallet/lane');
    let attempts = 0;
    w.controls.qualify = async ({ phase }) => {
      if (phase === 'publish') await w.sourceJournal.put(sourceKey, row);
      if (phase === 'recovery') attempts++;
      return 'TEST-connection-generation';
    };
    await assert.rejects(w.publish(w.open(), job), { code: 'indeterminate', message: /requires readback \(pending\)/ });
    recoveries.push(attempts);
    assert.deepEqual(w.resends, [], 'without a retained approval the recovery cannot send');
    assert.equal(w.captured.length, 1, 'no second wallet request');
  }
  assert.deepEqual(recoveries, [1, 1], 'same address, then another address');
});
