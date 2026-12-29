// Rehosted native recovery assertions; no portal/browser or live wallet needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {access,appendFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as core from '@kynesyslabs/dacs';
import {nativeWalletLaneKey} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {requestFor,sourceBinding,transportBinding} from './helpers/d5-policy-fixtures.mjs';
import {anchorFixture,recoveryFixture,signSdkCreate} from './helpers/anchor-isolated-fixture.mjs';
import {countTries,provableEnds} from './helpers/transport-tries.mjs';
import {checkCommitmentBlocks} from '../src/devnet-demo/commitment-blocks.mjs';
import {isProvenUnsignedAbsence} from '../src/dacs/native-dem-delivery-consumer.mjs';
import {composeSellerApproval,createExactOperatorApproval,OPERATOR_CLOSING} from '../src/devnet-demo/operator-approval.mjs';
import {seller} from './helpers/protocol-fixture.mjs';
import {signedTransaction as signHistoryTransaction} from './helpers/signed-history.mjs';
import {fixtureListing} from './fixtures/listings.mjs';
import {classifyStorageWriteSubmission,storageWriteAbsent,storageWriteConfirmationMatches,storageWriteAccountNonce,rpcEnvelope} from '../src/devnet-demo/storage-write-recovery.mjs';
const JOBS=['01ARZ3NDEKTSV4RRFFQ69G5FAW','01ARZ3NDEKTSV4RRFFQ69G5FAX'];
test('an observed source nonce fences stale RPC preparation, including a restarted anchor',async()=>{
 const w=await anchorFixture();await w.sourceJournal.put('included',{stage:'observed',hash:'a'.repeat(64),signedTransaction:{content:{from:w.owner,nonce:1,type:'storageProgram'}}});
 for(const anchor of [w.open(),w.open()])await assert.rejects(w.publish(anchor,JOBS[0]),/nonce RPC has not caught up/);
 assert.equal(w.captured.length,0);assert.equal(w.journal.rows.size,0);
});
test('different artifacts serialize nonce reservations and retain the floor across restart',async()=>{
 const w=await anchorFixture(),anchor=w.open();w.source.binding=async()=>({disposition:'pending'});
 let firstSigned,signatures=0;w.controls.request=async request=>{signatures++;const signedTransaction=await signSdkCreate(request.transaction);firstSigned??=signedTransaction;await w.journal.put('demo/wallet/signed',{stage:'broadcast-started',hash:signedTransaction.hash,signedTransaction});return {success:false,error:{code:'internal_error'}};};
 // No lock is held while an approval is asked, so both writes are asked at the one nonce; only one is signed and the other is
 // refused when its own issue finds that nonce taken.
 const results=await Promise.allSettled(JOBS.map(id=>w.publish(anchor,id)));
 assert.equal(results.filter(r=>r.status==='rejected').length,1);assert.equal(signatures,1);assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,1]);
 // A restarted anchor refuses before asking: the retained signed bytes keep the floor.
 const asked=w.captured.length;
 await assert.rejects(w.publish(w.open(),JOBS[1]),/requires readback|nonce RPC has not caught up/);assert.equal(w.captured.length,asked);assert.equal(signatures,1);
 w.controls.nonce=1;await w.journal.put('demo/wallet/signed',{stage:'broadcast-accepted',hash:firstSigned.hash,signedTransaction:firstSigned});
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'indeterminate');assert.equal(w.captured[asked].transaction.content.nonce,2);
 assert.deepEqual([...w.journal.rows.values()].find(r=>r.input?.artifact.jobId===JOBS[0]).signedTransaction,firstSigned);
});
test('a publish whose node qualification preflight refuses authorizes no native intent or wallet request',async()=>{
 const w=await anchorFixture();const phases=[];
 w.controls.qualify=async({phase})=>{phases.push(phase);throw Object.assign(new Error('TEST unqualified node build'),{code:'deployment_unqualified'});};
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'deployment_unqualified'});
 assert.deepEqual(phases,['publish']);assert.equal(w.captured.length,0);assert.equal(w.journal.rows.size,0);
});
test('relay acknowledgement is not transaction inclusion and unknown status does not prove absence',()=>{
 const hash='a'.repeat(64),relay={result:200,response:{message:'Transaction relayed to validators'},require_reply:false,extra:null};
 const result=classifyStorageWriteSubmission(relay,hash);assert.notEqual(result?.disposition,'included');
 assert.equal(storageWriteAbsent({result:200,response:{state:'unknown'},require_reply:false,extra:''}),false);
});

for(const code of ['internal_error','capture-without-signing','broadcast_rejected'])test(`${code} before inclusion releases the nonce for a different artifact without RPC advancement`,async()=>{
 const w=await anchorFixture();w.controls.request=async()=>({success:false,error:{code}});
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'indeterminate');
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,1]);
});

// A resend is on only where the caller passes its authorization check in.
const allowResend=async()=>true;
const RESEND={resend:true,authorizeResend:allowResend};
const retainedReads={
 read:(anchor,input)=>anchor.read(input,RESEND),
 readRetained:(anchor,input)=>anchor.readRetained(input,RESEND),
 publish:(anchor,input)=>anchor.publish({...input,authorize:allowResend}),
};
async function signedFailureWorld(code='broadcast_rejected'){
 const w=await recoveryFixture({signRpc:async()=> 'rpc-auth'}),resends=[];
 w.source.binding=async()=>({disposition:'pending'});
 w.source.recoverStorageWrite=async({signedTransaction})=>resends.push(structuredClone(signedTransaction));
 countTries(w.source);
 const {use,over}=provableEnds(w);
 w.controls.request=async request=>{
  const signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1}),hash=signedTransaction.hash;
  await w.journal.put(`demo/wallet/${request.jobId}`,{stage:'broadcast-started',hash,signedTransaction});
  await w.sourceJournal.put(`source/${request.jobId}`,{stage:'signed',hash,signedTransaction});
  return {success:false,error:{code}};
 };
 await w.publish(w.open(),JOBS[0]);
 w.advance();
 const [key,row]=[...w.journal.rows].find(([key])=>key.startsWith('demo/artifact/'));
 return {...w,use,over,key,input:row.input,resends};
}
// The next write waits for the lost one, also once another transaction used the lost one's number, and is asked for at the next number
// once the chain proves that the lost one can never run.
async function nextWriteWaitsForRelease(w){
 await assert.rejects(w.publish(w.open(),JOBS[1]),{code:'indeterminate',message:/requires readback \(pending\)/});
 assert.equal(w.captured.length,1);
 w.use(1);
 await assert.rejects(w.publish(w.open(),JOBS[1]),{code:'indeterminate',message:/requires readback \(pending\)/});
 assert.equal(w.captured.length,1);
 await w.over();
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'indeterminate');
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,2]);assert.equal(w.resends.length,1);
}
for(const [method,read] of Object.entries(retainedReads))test(`a rejected signed CREATE is sent again once until the next try is due, never signed again, and holds the next write through ${method}, retries and reopened anchors until the chain proves it over`,async()=>{
 const w=await signedFailureWorld();
 for(let i=0;i<3;i++){
  const result=await read(w.open(),w.input);
  assert.equal(result.status,'indeterminate');assert.match(result.reason,/\(pending: /);assert.equal(result.noResend,true);
  assert.equal((await w.journal.get(w.key)).stage,'rejected');
 }
 assert.equal(w.captured.length,1);
 assert.deepEqual(w.resends,[(await w.sourceJournal.get(`source/${JOBS[0]}`)).signedTransaction]);
 await nextWriteWaitsForRelease(w);
});
test('a rejection promoted by an older retained read releases its wallet lane by the same proof',async()=>{
 const w=await signedFailureWorld(),row=await w.journal.get(w.key);
 await w.journal.put(w.key,{...row,stage:'issued',hash:(await w.sourceJournal.get(`source/${JOBS[0]}`)).hash});
 for(const read of Object.values(retainedReads))assert.equal((await read(w.open(),w.input)).status,'indeterminate');
 await nextWriteWaitsForRelease(w);
});
for(const [method,read] of Object.entries(retainedReads))test(`an ambiguous signed CREATE remains fenced after ${method} and restart`,async()=>{
 const w=await signedFailureWorld('internal_error');
 assert.equal((await read(w.open(),w.input)).status,'indeterminate');
 await assert.rejects(w.publish(w.open(),JOBS[1]),/retained seller source transaction requires readback/);
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,1);
 assert.deepEqual(w.resends[0],(await w.sourceJournal.get(`source/${JOBS[0]}`)).signedTransaction);
});
for(const method of ['read','readRetained'])test(`${method} with resend:false on an ambiguous signed CREATE sends nothing and writes no recovery row`,async()=>{
 const w=await signedFailureWorld('internal_error'),hash=(await w.sourceJournal.get(`source/${JOBS[0]}`)).hash;
 for(let i=0;i<3;i++)assert.equal((await w.open()[method](w.input,{resend:false})).status,'indeterminate');
 assert.equal(w.resends.length,0);assert.equal(w.captured.length,1);assert.equal(await w.journal.get(`demo/recovery/${hash}`),null);
});
for(const method of ['read','readRetained'])test(`a passive ${method} does not use up the authorized resend`,async()=>{
 const w=await signedFailureWorld('internal_error');
 await w.open()[method](w.input,{resend:false});assert.equal(w.resends.length,0);
 await w.open()[method](w.input,RESEND);await w.open()[method](w.input,RESEND);
 assert.deepEqual(w.resends,[(await w.sourceJournal.get(`source/${JOBS[0]}`)).signedTransaction]);
});
for(const method of ['read','readRetained'])for(const resend of ['false',0,null])test(`${method} refuses a non-boolean resend option (${JSON.stringify(resend)}) and sends nothing`,async()=>{
 const w=await signedFailureWorld('internal_error');
 const result=await w.open()[method](w.input,{resend});
 assert.equal(result.status,'rejected');assert.match(result.reason,/resend option/);assert.equal(w.resends.length,0);
});
for(const method of ['read','readRetained'])test(`${method} waits for an in-flight publisher's definitive outcome`,async()=>{
 const w=await recoveryFixture({signRpc:async()=> 'rpc-auth'});
 let requested,finish,bindingCalls=0,resends=0;
 const inWallet=new Promise(resolve=>requested=resolve),answer=new Promise(resolve=>finish=resolve);
 // The first readback takes a confirmation interval after the wallet answers.
 w.source.binding=async()=>{if(++bindingCalls===1)w.advance();return {disposition:'pending'};};
 w.source.recoverStorageWrite=async()=>{resends++;};
 countTries(w.source);
 const {use,over}=provableEnds(w);
 w.controls.request=async request=>{
  const signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1}),{hash}=signedTransaction;
  await w.journal.put('demo/wallet/rejected',{stage:'broadcast-started',hash,signedTransaction});
  await w.sourceJournal.put('source/rejected',{stage:'signed',hash,signedTransaction});
  requested();await answer;
  return {success:false,error:{code:'broadcast_rejected'}};
 };
 const publication=w.publish(w.open(),JOBS[0]);await inWallet;
 const [key,row]=[...w.journal.rows].find(([key])=>key.startsWith('demo/artifact/'));
 const observation=retainedReads[method](w.open(),row.input);
 // Let the read reach the journal while the wallet answer is still pending.
 await new Promise(resolve=>setImmediate(resolve));
 const callsWhilePending=bindingCalls;finish();
 await publication;const result=await observation;
 // Whether a try is due is decided before the readback, so the interval that passes during it counts for the next read.
 assert.equal(callsWhilePending,0);assert.equal(result.status,'indeterminate');assert.equal(resends,0);
 for(let again=0;again<2;again++){
  assert.equal((await retainedReads[method](w.open(),row.input)).status,'indeterminate');
  assert.equal(resends,1,'the next read sends the same bytes once');
 }
 assert.equal((await w.journal.get(key)).stage,'rejected');
 use(1);
 await assert.rejects(w.publish(w.open(),JOBS[1]),{code:'indeterminate',message:/requires readback \(pending\)/});assert.equal(w.captured.length,1);
 await over();
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'indeterminate');assert.equal(w.captured.length,2);
});
// The lane is held from the reservation scan until the intent is stored, and released while the operator decides; a writer that
// took the CREATE's nonce meanwhile refuses it before its pass.
test('a source writer waiting from the reservation scan enters the shared wallet lane only once the intent is stored, and a CREATE whose nonce it took is refused before it is signed',async()=>{
 const w=await anchorFixture(),put=w.journal.put;let other,entered=false,enteredBeforeIntent=null;
 w.journal.put=async(key,value)=>{
  if(!other&&key.startsWith('demo/artifact/'))other=w.source.withWalletNonceLock({owner:w.owner,network:'local-only',chainIdentity:'local-only'},async()=>{
   entered=true;
   await w.sourceJournal.put('other',{stage:'observed',signedTransaction:{content:{from:w.owner,nonce:w.controls.nonce+1}}});
  });
  const stored=await put(key,value);
  enteredBeforeIntent??=entered;
  return stored;
 };
 w.controls.request=async()=>assert.fail('the CREATE whose nonce was taken reached its pass');
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'indeterminate',message:/nonce lane changed/});await other;
 assert.deepEqual([enteredBeforeIntent,entered],[false,true],'the writer entered only after the intent was stored');
 assert.equal(w.captured[0].transaction.content.nonce,1);
 assert.equal((await w.sourceJournal.get('other')).signedTransaction.content.nonce,1);
 assert.deepEqual([...w.journal.rows.values()].map(({stage,error})=>[stage,error]),[['unsigned','nonce-lane-changed']]);
});
test('a host without a shared source-wallet lane cannot request a new CREATE',async()=>{
 const w=await anchorFixture();delete w.source.withWalletNonceLock;
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'nonce_lane_unavailable'});assert.equal(w.captured.length,0);
});
test('retained readback never resends through an unqualified deployment; qualified recovery preserves original bytes',async()=>{
 const w=await recoveryFixture({signRpc:async()=> 'rpc-auth'}),resends=[];
 w.source.binding=async()=>({disposition:'pending'});
 w.source.recoverStorageWrite=async({signedTransaction})=>resends.push(structuredClone(signedTransaction));
 countTries(w.source);
 await w.publish(w.open(),JOBS[0]);
 const [key,row]=[...w.journal.rows].find(([key])=>key.startsWith('demo/artifact/'));
 // The journal canonicalizes its copy. The wallet signs the field order of the request it approved.
 const approved=w.captured[0].transaction;
 assert.deepEqual(approved,row.transaction);
 const signedTransaction=await signSdkCreate(approved,{referenceBlock:1});
 await w.journal.put(key,{...row,stage:'issued',hash:signedTransaction.hash});
 w.advance();
 await w.sourceJournal.put('original',{stage:'signed',hash:signedTransaction.hash,signedTransaction});
 const qualified=w.controls.qualify;
 w.controls.qualify=async()=>{throw Object.assign(new Error('TEST unqualified node build'),{code:'deployment_unqualified'});};
 const retainedInput={logicalAddress:row.input.logicalAddress,artifactKind:row.input.artifactKind};
 await assert.rejects(w.open().readRetained(retainedInput,RESEND),{code:'deployment_unqualified'});
 assert.equal(resends.length,0);assert.equal(w.captured.length,1);
 w.controls.qualify=qualified;
 const approvals=w.controls.approvedCreateRequests;
 w.controls.approvedCreateRequests=async()=>[];
 assert.equal((await w.open().readRetained(retainedInput,RESEND)).status,'indeterminate');
 assert.equal(resends.length,0,'a due write with no recorded approval stays held');
 w.controls.approvedCreateRequests=approvals;
 assert.equal((await w.open().readRetained(retainedInput,RESEND)).status,'indeterminate');
 for(let i=0;i<3;i++)await w.open().readRetained(retainedInput,RESEND);
 assert.deepEqual(resends,[signedTransaction],'one resend until the next try is due, including provider restart');assert.equal(w.captured.length,1,'recovery never asks the transaction wallet again');
});

test('RPC submission and absence envelopes require exact fields and matching transaction hashes',()=>{
 const hash='a'.repeat(64),ok={result:200,response:{hash},require_reply:false,extra:null};
 assert.equal(classifyStorageWriteSubmission(ok,hash),'unknown');
 for(const answer of [{...ok,result:400},{...ok,require_reply:true},{...ok,extra:{}},{...ok,response:{hash:'b'.repeat(64)}},{...ok,response:{hash,error:'failed'}},{...ok,response:null},{...ok,unexpected:true}])assert.equal(classifyStorageWriteSubmission(answer,hash),'unknown');
 const status={result:200,response:{state:'unknown'},require_reply:false,extra:''},absent={result:400,response:'error',require_reply:false,extra:null};
 assert.equal(storageWriteAbsent(status,absent),true);
 for(const other of [{...absent,result:200},{...absent,extra:''},{...absent,require_reply:true},{...absent,response:{error:true}},{...absent,unexpected:true}])assert.equal(storageWriteAbsent(status,other),false);
 assert.equal(storageWriteAbsent({...status,response:{state:'pending'}},absent),false);
 assert.equal(rpcEnvelope({...ok,extra:undefined},200,null),false);
 for(const n of [-1,'01','1.0',Number.MAX_SAFE_INTEGER+1,{},null])assert.equal(storageWriteAccountNonce(n),null);
 assert.equal(storageWriteAccountNonce('12'),12);
});

// Node e6af8f40 replies: endpointExecution.ts withDisposition and the staked-node
// check, and transactionHandlers.ts getTxByHash.
const mempoolReply=(hash,extra={})=>({result:200,response:null,require_reply:false,extra:{confirmationBlock:12,lastBlockNumber:10,published:true,hash,disposition:'mempool',...extra}});
const notValidatorReply=()=>({result:400,response:{message:'This node is not a staked validator and does not accept transactions; submit to a validator RPC'},require_reply:false,extra:{error:'NOT_A_VALIDATOR'}});
test('a mempool broadcast reply is accepted only when it names the hash that was sent',()=>{
 const hash='a'.repeat(64),reply=mempoolReply(hash);
 assert.equal(classifyStorageWriteSubmission(reply,hash),'accepted');
 assert.equal(classifyStorageWriteSubmission(mempoolReply(hash,{published:false}),hash),'accepted');
 const missing=key=>{const extra={...reply.extra};delete extra[key];return {...reply,extra};};
 for(const answer of [mempoolReply('b'.repeat(64)),mempoolReply(hash.toUpperCase()),mempoolReply(hash,{disposition:'relay'}),mempoolReply(hash,{disposition:undefined}),
  missing('hash'),missing('disposition'),mempoolReply(hash,{error:'TEST'}),{...reply,response:{hash:'b'.repeat(64)}},{...reply,response:{hash,txHash:'b'.repeat(64)}},
  {...reply,response:{hash,error:'TEST'}},{...reply,response:{hash,success:false}},
  {...reply,result:400},{...reply,result:202},{...reply,require_reply:true},{...reply,unexpected:true},null,'accepted',[reply]])
  assert.equal(classifyStorageWriteSubmission(answer,hash),'unknown',JSON.stringify(answer));
 // Neither the other members of extra nor a filled response decide; a response reports a failure by `error` or `success: false`.
 for(const answer of [...['confirmationBlock','lastBlockNumber','published'].map(missing),mempoolReply(hash,{extraKey:1}),
  mempoolReply(hash,{confirmationBlock:-1}),mempoolReply(hash,{confirmationBlock:null}),mempoolReply(hash,{lastBlockNumber:1.5}),mempoolReply(hash,{published:'true'}),
  {...reply,response:{hash}},{...reply,response:{message:'Failed to add transaction to mempool'}}])
  assert.equal(classifyStorageWriteSubmission(answer,hash),'accepted',JSON.stringify(answer));
 assert.equal(classifyStorageWriteSubmission(reply,undefined),'unknown');
 // Neither node 61b8e75 shape names a write in the node's pool.
 assert.equal(classifyStorageWriteSubmission({result:200,response:{hash},require_reply:false,extra:null},hash),'unknown');
 assert.equal(classifyStorageWriteSubmission({result:200,response:{message:'Transaction relayed to validators'},require_reply:false,extra:{confirmationBlock:1}},hash),'unknown');
});
test('both packages use one definition of a taken write and the same storage write recovery',()=>{
 const read=path=>readFileSync(new URL(path,import.meta.url),'utf8'),file='src/devnet-demo/storage-write-recovery.mjs';
 const own=read(`../${file}`),client=read(`../../dacs-client/${file}`);
 assert.match(own,/^import \{ broadcastTaken \} from '@kynesyslabs\/dacs-client\/node-wallet';$/m);
 assert.match(client,/^import \{ broadcastTaken \} from '\.\.\/wallet\/payload-helpers\.mjs';$/m);
 // Beside its import this copy has only the kit's check before a signature, and the import of it.
 const kitCheck="{assertKitOperationAdmitted('storageWriteRpcSigner');return ",code=source=>source.split('\n').filter(line=>!/^(import|\/\/)/.test(line)).join('\n').replace(/\n{2,}/g,'\n');
 assert.equal(own.split(kitCheck).length,2);
 assert.equal(code(own.replace(kitCheck,'').replace(".toString('hex')}`;} : null;",".toString('hex')}` : null;")),code(client));
});
test('a node that is not a staked validator answers a definite refusal, never an acceptance',()=>{
 const hash='a'.repeat(64),reply=notValidatorReply();
 assert.equal(classifyStorageWriteSubmission(reply,hash),'refused-not-validator');
 for(const answer of [{...reply,result:200},{...reply,extra:{error:'OTHER'}},{...reply,extra:{error:'NOT_A_VALIDATOR',hash}},{...reply,extra:'NOT_A_VALIDATOR'},
  {...reply,response:{message:1}},{...reply,response:{message:'x',hash}},{...reply,response:null},{...reply,require_reply:true},{...reply,unexpected:true}])
  assert.notEqual(classifyStorageWriteSubmission(answer,hash),'refused-not-validator',JSON.stringify(answer));
 assert.equal(classifyStorageWriteSubmission({...reply,result:200},hash),'unknown');
});
test('a not-found lookup proves absence only once the node searched through the last block that could execute the write',()=>{
 // No signed network record is selected here, so the longer window counts.
 const status={result:200,response:{state:'unknown'},require_reply:false,extra:''},R=100,LAST=R+11;
 const currentStatus=(checkedThroughBlock)=>({result:404,response:{state:'unknown',checkedThroughBlock},extra:{reason:'not_found'},require_reply:false});
 const notFound=(extra)=>({result:404,response:null,require_reply:false,extra});
 const txAbsent=notFound({reason:'not_found',checkedThroughBlock:LAST});
 const olderTxAbsent={result:400,response:'error',require_reply:false,extra:null};
 assert.equal(storageWriteAbsent(status,txAbsent,R),true);
 assert.equal(storageWriteAbsent(status,notFound({reason:'not_found',checkedThroughBlock:R+50}),R),true);
 assert.equal(storageWriteAbsent({...status,extra:null},txAbsent,R),true);
 assert.equal(storageWriteAbsent(currentStatus(LAST),txAbsent,R),true);
 assert.equal(storageWriteAbsent(currentStatus(R+50),txAbsent,R),true);
 assert.equal(storageWriteAbsent(currentStatus(LAST),olderTxAbsent,R),true);
 for(const through of [LAST-1,R,0,-1,LAST+0.5,String(LAST),null,Number.MAX_SAFE_INTEGER+1]){
  assert.equal(storageWriteAbsent(status,notFound({reason:'not_found',checkedThroughBlock:through}),R),false,String(through));
  assert.equal(storageWriteAbsent(currentStatus(through),txAbsent,R),false,`status:${String(through)}`);
  assert.equal(storageWriteAbsent(currentStatus(through),olderTxAbsent,R),false,`older-tx-status:${String(through)}`);
 }
 for(const reference of [undefined,null,-1,1.5,'100',Number.MAX_SAFE_INTEGER]){
  assert.equal(storageWriteAbsent(status,notFound({reason:'not_found',checkedThroughBlock:Number.MAX_SAFE_INTEGER}),reference),false,String(reference));
  assert.equal(storageWriteAbsent(currentStatus(Number.MAX_SAFE_INTEGER),txAbsent,reference),false,`status-ref:${String(reference)}`);
 }
 for(const badStatus of [
  {...currentStatus(LAST),unexpected:true},
  currentStatus(String(LAST)),
  currentStatus(-1),
  {...currentStatus(LAST),extra:{reason:'other'}},
  {result:200,response:{state:'unknown',checkedThroughBlock:LAST},extra:'',require_reply:false},
  {result:404,response:null,extra:{reason:'not_found'},require_reply:false},
 ]){
  assert.equal(storageWriteAbsent(badStatus,txAbsent,R),false,JSON.stringify(badStatus));
  assert.equal(storageWriteAbsent(badStatus,olderTxAbsent,R),false,JSON.stringify(badStatus));
 }
 for(const answer of [notFound({reason:'not_found'}),notFound({checkedThroughBlock:LAST}),notFound({reason:'not_found',checkedThroughBlock:LAST,extra:1}),notFound({reason:'missing',checkedThroughBlock:LAST}),
  notFound(null),{...notFound({reason:'not_found',checkedThroughBlock:LAST}),response:'error'},{...notFound({reason:'not_found',checkedThroughBlock:LAST}),result:400},
  {...notFound({reason:'not_found',checkedThroughBlock:LAST}),require_reply:true},{result:500,response:null,require_reply:false,extra:{reason:'lookup_failed',error:'TEST'}},
  {result:500,response:null,require_reply:false,extra:{reason:'not_found',checkedThroughBlock:LAST}}])
  assert.equal(storageWriteAbsent(status,answer,R),false,JSON.stringify(answer));
 assert.equal(storageWriteAbsent({...status,response:{state:'pending'}},txAbsent,R),false);
 // The node 61b8e75 answer keeps its reading, with or without a kept reference block.
 for(const reference of [R,undefined])assert.equal(storageWriteAbsent(status,olderTxAbsent,reference),true);
 // A write absent across two current misses below the last block and then confirmed on the third check is never marked absent.
 const sequence=[
  [currentStatus(R),notFound({reason:'not_found',checkedThroughBlock:R})],
  [currentStatus(LAST-1),notFound({reason:'not_found',checkedThroughBlock:LAST-1})],
  [{result:200,response:{state:'included',blockNumber:LAST},require_reply:false,extra:null},{result:200,response:{hash:'a'.repeat(64),status:'confirmed',blockNumber:LAST},require_reply:false,extra:null}],
 ];
 assert.deepEqual(sequence.map(([s,tx])=>storageWriteAbsent(s,tx,R)),[false,false,false]);
 assert.equal(sequence[2][0].response.state,'included');
});
test('confirmation envelopes reject incomplete or malformed node signatures and confirmation projections',()=>{
 const response={data:{valid:true,reference_block:1,message:'ok',gas_operation:null,transaction:{}},signature:{type:'ed25519',data:'0x'+'a'.repeat(128)},rpc_public_key:{type:'ed25519',data:'0x'+'b'.repeat(64)}};
 assert.equal(storageWriteConfirmationMatches(response),true);
 for(const mutate of [r=>{r.data.valid=false},r=>{r.data.reference_block=-1},r=>{r.data.gas_operation={}},r=>{delete r.signature},r=>{r.signature.data='0x01'},r=>{r.rpc_public_key.type='other'},r=>{r.data.unexpected=true}]){const changed=structuredClone(response);mutate(changed);assert.equal(storageWriteConfirmationMatches(changed),false);}
});

test('an uncoordinated source journal change after the first scan refuses before the wallet request',async()=>{
 const w=await anchorFixture(),put=w.journal.put;let inserted=false;
 w.journal.put=async(key,value)=>{
  if(!inserted&&key.startsWith('demo/artifact/')){inserted=true;await w.sourceJournal.put('uncoordinated',{stage:'signed',hash:'f'.repeat(64),signedTransaction:{content:{from:w.owner,nonce:1,type:'storageProgram'}}});}
  return put(key,value);
 };
 await assert.rejects(w.publish(w.open(),JOBS[0]),/source wallet nonce lane changed/);assert.equal(w.captured.length,0);
 assert.equal([...w.journal.rows.values()].find(row=>row.transaction).stage,'unsigned');
});

// A held native Deliverable is asked again only on the reader's proven absence
// (README: the delivery capability's contract). publish stores its intent before
// it asks the wallet to sign, so an address with no intent and no signed CREATE
// retained anywhere was never signed; every other absence stays plain.
test('a read of an address that was never asked of the wallet proves the absence; one with a retained signed CREATE or an unknown outcome does not',async()=>{
 const w=await anchorFixture(),anchor=w.open(),jobId=JOBS[0],logicalAddress=core.finalityCommitmentAddress(jobId);
 w.source.binding=async()=>({disposition:'pending'});
 const read=async()=>anchor.read({logicalAddress,artifact:await w.artifact(jobId),artifactKind:'FinalityCommitmentRecord'});
 const signedFor={stage:'signed',hash:'a'.repeat(64),signedTransaction:{content:{from:w.owner,nonce:1,data:['storageProgram',{metadata:{logicalAddress}}]}}};
 const never=await read();
 assert.equal(never.status,'absent');assert.equal(isProvenUnsignedAbsence(never),true,'no intent, no signed CREATE retained: proven unsigned');
 assert.equal(w.captured.length,0);
 // A signed CREATE for this address retained by the wallet, whose intent row is gone: not proven.
 await w.journal.put('demo/wallet/signed',signedFor);
 const lost=await read();
 assert.equal(lost.status,'absent');assert.notEqual(isProvenUnsignedAbsence(lost),true,'a retained signed CREATE for the address is no proof');
 // The source's own journal retains one: not proven either.
 w.journal.rows.delete('demo/wallet/signed');
 await w.sourceJournal.put('source/signed',signedFor);
 assert.notEqual(isProvenUnsignedAbsence(await read()),true,'a signed CREATE retained by the source is no proof');
 w.sourceJournal.rows.delete('source/signed');
 assert.equal(isProvenUnsignedAbsence(await read()),true);
 // The wallet was asked and answered success:false while it journaled a signed CREATE: unknown, never the proof.
 w.controls.request=async request=>{await w.journal.put('demo/wallet/signed',{stage:'broadcast-started',hash:'a'.repeat(64),signedTransaction:request.transaction});return {success:false,error:{code:'internal_error'}};};
 await w.publish(anchor,jobId);
 assert.equal(w.captured.length,1);
 assert.notEqual(isProvenUnsignedAbsence(await read()),true,'a failure that left a signed CREATE is no proof');
});

// SDK #365 sweep: a wallet refusal that signed nothing, and a kill while the
// wallet was asked, stranded a paid order (the reader never proved the absence
// and publish never asked again).
const unsignedFixture=async()=>{
 const w=await anchorFixture(),anchor=w.open(),jobId=JOBS[0],logicalAddress=core.finalityCommitmentAddress(jobId);
 const input={logicalAddress,artifact:await w.artifact(jobId),artifactKind:'FinalityCommitmentRecord'};
 const rows=()=>[...w.journal.rows].filter(([key])=>key.startsWith('demo/artifact/')).map(([,row])=>row);
 return {w,anchor,jobId,logicalAddress,input,rows};
};
for(const code of ['internal_error','capture-without-signing','sdk_error'])test(`a wallet ${code} that signed nothing is a proven absence, and publishing asks the wallet again from a fresh intent`,async()=>{
 const {w,anchor,input,rows}=await unsignedFixture();
 w.controls.request=async()=>({success:false,error:{code}});
 assert.equal((await anchor.publish(input)).status,'indeterminate');
 assert.equal(rows()[0].stage,'unsigned');
 for(const read of [()=>anchor.read(input),()=>w.open().read(input),()=>w.open().readRetained(input)]){
  const out=await read();assert.equal(out.status,'absent');assert.equal(isProvenUnsignedAbsence(out),true,'nothing signed: proven absence, also after a restart');
 }
 let attempts=0;w.controls.request=async request=>{attempts++;return {success:false,error:{code}};};
 assert.equal((await w.open().publish(input)).status,'indeterminate');
 assert.equal(attempts,1,'exactly one new wallet request');assert.equal(w.captured.length,2);
 assert.deepEqual(w.captured.map(r=>r.transaction.content.nonce),[1,1],'no nonce was consumed');assert.equal(rows().length,1);
});
test('a process killed while the wallet was asked (an intent, nothing signed) is a proven absence; a signed CREATE retained for the address is not',async()=>{
 const {w,anchor,input,rows}=await unsignedFixture();
 w.source.binding=async()=>({disposition:'pending'});
 w.controls.request=async()=>{throw new Error('killed');};
 await assert.rejects(anchor.publish(input),/killed/);
 assert.equal(rows()[0].stage,'intent');
 assert.equal(isProvenUnsignedAbsence(await w.open().read(input)),true,'the wallet journals before it sends: no signed CREATE retained, so none was sent');
 // The wallet journaled its signed CREATE before the kill: the outcome is unknown.
 await w.journal.put('demo/wallet/signed',{stage:'broadcast-started',hash:'a'.repeat(64),signedTransaction:w.captured[0].transaction});
 const held=await w.open().read(input);
 assert.notEqual(isProvenUnsignedAbsence(held),true,'a retained signed CREATE is no proof');
 assert.notEqual(isProvenUnsignedAbsence(await w.open().readRetained(input)),true);
 assert.equal((await w.open().publish(input)).status,'indeterminate','a retained signed CREATE is only read back');
 assert.equal(w.captured.length,1,'a signed CREATE is never asked of the wallet again');
 // The source retains it instead.
 w.journal.rows.delete('demo/wallet/signed');
 await w.sourceJournal.put('source/signed',{stage:'signed',hash:'a'.repeat(64),signedTransaction:w.captured[0].transaction});
 assert.notEqual(isProvenUnsignedAbsence(await w.open().read(input)),true);
});
test('only a row that carries no hash or signed transaction can be an unsigned proof',async()=>{
 const {w,anchor,input,rows}=await unsignedFixture();
 w.controls.request=async()=>({success:false,error:{code:'internal_error'}});
 await anchor.publish(input);
 const [key,row]=[...w.journal.rows].find(([k])=>k.startsWith('demo/artifact/'));
 for(const changed of [{...row,hash:'b'.repeat(64)},{...row,signedTransaction:row.transaction},{...row,stage:'issued'},{...row,stage:'denied',error:'user_rejected'},{...row,stage:'rejected',error:'broadcast_rejected'}]){
  await w.journal.put(key,changed);
  assert.notEqual(isProvenUnsignedAbsence(await w.open().read(input)),true,JSON.stringify(Object.keys(changed))+changed.stage);
 }
});

// unsignedProof is the seller's own reading of its journals, for ending an order whose
// admission names no buyer. It answers the proven absence or null, and nothing else.
const ownProof=async(w,{logicalAddress,artifactKind})=>{
 const kept=JSON.stringify([[...w.journal.rows],[...w.sourceJournal.rows]]),asked=w.captured.length,read=w.source.readRpc;
 w.source.readRpc=()=>assert.fail('the seller\'s own proof reads no node');
 try{return await w.open().unsignedProof({logicalAddress,artifactKind});}
 finally{w.source.readRpc=read;assert.equal(JSON.stringify([[...w.journal.rows],[...w.sourceJournal.rows]]),kept,'nothing is written');assert.equal(w.captured.length,asked,'the wallet is not asked');}
};
// The approval ledger that proof reads: a real file, written by the real manual approver and read by the approval the host composes.
// `answer(request, yes)` records the operator's answer to the write `write(changes)` makes, of `unsignedFixture`'s address by default.
const approvalLedger=async(t,w)=>{
 const directory=await mkdtemp(join(tmpdir(),'TEST-approval-ledger-')),path=join(directory,'seller-approvals.jsonl');
 t.after(()=>rm(directory,{recursive:true,force:true}));
 let yes=true;
 const policy={address:w.owner,seller:w.seller,sourceBinding,listingPin:()=>null,resolvePurchase:async()=>null};
 const approver=mode=>createExactOperatorApproval({maxTotalOs:'50000000000',evidencePath:path,sellerApproval:{mode},policy,authorize:async()=>yes,now:()=>1800000000000});
 const manual=approver('manual'),composed=composeSellerApproval({mode:'policy',policy:approver('policy'),manual});
 const write=changes=>requestFor({artifactKind:'FinalityCommitmentRecord',job:JOBS[0],walletAddress:w.owner,writer:w.seller,...changes});
 const answer=async(request,approved=true)=>{yes=approved;assert.equal(await manual(request),approved);};
 w.controls.approvedCreateRequests=asked=>composed.approvedCreateRequests({seller:w.seller,address:w.owner,sourceBinding,...asked});
 return {path,write,answer,forget:()=>rm(path,{force:true}),append:line=>appendFile(path,line),usable:()=>w.controls.approvedCreateRequests()};
};
const OTHER_ORDER={job:JOBS[1]};
test('with the buyer access closed the seller\'s own journals prove an address that was never asked for and one whose intent ended unsigned; every read for the buyer still refuses buyer_access_closed',async t=>{
 const {w,input,rows}=await unsignedFixture(),ledger=await approvalLedger(t,w);await ledger.answer(ledger.write(OTHER_ORDER));
 const refusedToBuyers=async()=>{for(const read of [()=>w.open().read(input),()=>w.open().readRetained(input),()=>w.open().readRetained({...input,fresh:true,proofOfNoIntent:true})])await assert.rejects(read(),{code:'buyer_access_closed'});};
 w.controls.accessClosed=true;
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'no intent and no signed CREATE');
 await refusedToBuyers();
 w.controls.accessClosed=false;w.controls.request=async()=>({success:false,error:{code:'internal_error'}});
 assert.equal((await w.open().publish(input)).status,'indeterminate');
 assert.equal(rows()[0].stage,'unsigned');
 w.controls.accessClosed=true;
 assert.equal(await ownProof(w,input),null,'the ledger names only the other order');
 await ledger.answer(ledger.write(),false);
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'the ledger records the refusal of this intent');
 await refusedToBuyers();
});
test('the seller\'s own proof takes an intent that has not ended only when the approval ledger names no approval of its address',async()=>{
 const {w,input,rows}=await unsignedFixture();
 w.controls.request=async()=>{throw new Error('killed');};
 await assert.rejects(w.open().publish(input),/killed/);
 assert.equal(rows()[0].stage,'intent');
 const approved=logicalAddress=>async()=>[{request:{content:{logicalAddress}}}];
 for(const [label,ledger,proven] of [['no ledger to ask',null,false],['an approval of this address',approved(input.logicalAddress),false],['an approval of another address',approved(core.finalityCommitmentAddress(JOBS[1])),false],['no approval',async()=>[],false],['a recorded refusal',async()=>[{request:{content:input},approved:false}],true]]){
  w.controls.approvedCreateRequests=ledger;
  assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),proven,label);
 }
 w.controls.approvedCreateRequests=async()=>{throw new Error('TEST unreadable ledger');};
 await assert.rejects(ownProof(w,input),/TEST unreadable ledger/);
});
test('the seller\'s own proof answers null for an address with any other record, and rejects when a journal cannot be read',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w);await ledger.answer(ledger.write(OTHER_ORDER));
 const signedFor={stage:'signed',hash:'a'.repeat(64),signedTransaction:{content:{from:w.owner,nonce:1,data:['storageProgram',{metadata:{logicalAddress:input.logicalAddress}}]}}};
 const heldBySigned=async label=>{for(const [journal,key] of [[w.journal,'demo/wallet/signed'],[w.sourceJournal,'source/signed']]){
  await journal.put(key,signedFor);assert.equal(await ownProof(w,input),null,`${label}: ${key}`);journal.rows.delete(key);}};
 await heldBySigned('no intent');
 w.controls.request=async()=>({success:false,error:{code:'internal_error'}});
 await w.open().publish(input);
 await ledger.answer(ledger.write(),false);
 await heldBySigned('an unsigned intent');
 const [key,row]=[...w.journal.rows].find(([k])=>k.startsWith('demo/artifact/'));
 for(const changed of [{...row,hash:'b'.repeat(64)},{...row,signedTransaction:row.transaction},{...row,supersedes:'c'.repeat(64)},...['issued','denied','rejected','verified'].map(stage=>({...row,stage})),
  ...[{artifactKind:'CompositeVerificationRecord'},{writer:'did:demos:agent:'+'d'.repeat(64)},{logicalAddress:core.finalityCommitmentAddress(JOBS[1])}].map(other=>({...row,input:{...row.input,...other}}))]){
  await w.journal.put(key,changed);
  assert.equal(await ownProof(w,input),null,JSON.stringify([changed.stage,Object.keys(changed),changed.input.artifactKind,changed.input.writer]));
 }
 await w.journal.put(key,row);
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true);
 for(const [journal,member] of [[w.journal,'get'],[w.journal,'entries'],[w.sourceJournal,'entries']]){
  const readable=journal[member];journal[member]=async()=>{throw new Error('TEST unreadable journal');};
  await assert.rejects(ownProof(w,input),/TEST unreadable journal/);journal[member]=readable;
 }
});

// The seller's journals as the proof can find them for the address of `input`: `keep(state)` puts its one row at that state, or removes it.
const ROW_STATES=['intent','unsigned','no row'];
const provenIn=async(w,input)=>{
 w.controls.request=async()=>({success:false,error:{code:'internal_error'}});
 await w.open().publish(input);
 const [key,row]=[...w.journal.rows].find(([k])=>k.startsWith('demo/artifact/'));
 return {key,keep:state=>state==='no row'?w.journal.rows.delete(key):w.journal.put(key,{...row,stage:state}),
  // Whether the address is proven at each row state.
  async states(){const found={};for(const state of ROW_STATES){await this.keep(state);const proof=await ownProof(w,input);assert.ok(proof===null||isProvenUnsignedAbsence(proof));found[state]=proof!==null;}return found;}};
};
test('an unsigned commitment waits for its manual decision and stays held through a concurrent approval',async t=>{
 const {channelWorld}=await import('./helpers/approval-channel-world.mjs');
 const {w,input}=await unsignedFixture(),proof=await provenIn(w,input),world=await channelWorld(t);
 const reader=world.composed(),request=()=>requestFor({artifactKind:input.artifactKind});
 const history=scope=>reader.approvedCreateRequests(scope);
 w.controls.approvedCreateRequests=history;
 const answer=(attemptId,decision)=>promisify(execFile)(process.execPath,[
  '--experimental-vm-modules',fileURLToPath(new URL('./helpers/answer-held-commitment.mjs',import.meta.url)),world.dataDirectory,attemptId,decision,
 ]);
 const first=request(),held=await world.policy.decide(first);
 assert.equal(held.outcome,'held');
 assert.equal(first.content.logicalAddress,input.logicalAddress);
 assert.equal(world.ledger().rows.some(row=>row.openAttempt),true);
 await proof.keep('intent');
 assert.equal(await ownProof(w,input),null,'the policy is waiting for the operator');
 assert.deepEqual(world.ledger().written,[]);
 await proof.keep('no row');
 assert.equal(await ownProof(w,input),null,'the hold still names the address');
 await answer(held.attemptId,'decline');
 assert.equal(await world.policy.authorizeHeld(first,false),'refused');
 assert.deepEqual(world.ledger().written.map(line=>line.approved),[false]);
 assert.deepEqual(await proof.states(),{intent:true,unsigned:true,'no row':false});

 const next=await world.policy.decide(request());
 assert.equal(next.outcome,'held');
 await proof.keep('unsigned');
 // Save the answer in another process after the proof takes its ledger snapshot.
 w.controls.approvedCreateRequests=async scope=>{
  const snapshot=await history(scope);
  await answer(next.attemptId,'approve');
  return snapshot;
 };
 assert.equal(await ownProof(w,input),null,'the earlier decline answers only its own attempt');
 w.controls.approvedCreateRequests=history;
 assert.deepEqual(world.ledger().written.map(line=>line.approved),[false,true]);
 assert.deepEqual(await proof.states(),{intent:false,unsigned:false,'no row':false});
});
test('an approval of a write to the address keeps it unproven whatever node, network, wallet or shape its ledger line has, with an open intent, an unsigned one or no row; the list of usable approvals names only this seller\'s own',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w),proof=await provenIn(w,input);
 const {network,chainIdentity,endpoint,pinVersion,transportAuthority}=sourceBinding,own=ledger.write();
 const lines={'the same node':own,'another node address':ledger.write({sourceBinding:transportBinding({network,chainIdentity,endpoint:'https://node9.test.invalid/',pinVersion,transportAuthority})}),
  'another network':ledger.write({sourceBinding:transportBinding({network:'demos-testnet',chainIdentity:'c'.repeat(64),endpoint,pinVersion,transportAuthority})}),
  'another wallet':ledger.write({walletAddress:'0x'+'b'.repeat(64),writer:'did:demos:agent:'+'b'.repeat(64)}),
  'another shape':{...own,content:{...own.content,testMember:true}},'no address in its request':{...own,content:{...own.content,logicalAddress:undefined}}};
 for(const [label,request] of Object.entries(lines)){
  await ledger.forget();await ledger.answer(ledger.write(OTHER_ORDER),false);await ledger.answer(request);
  assert.deepEqual(await proof.states(),{intent:false,unsigned:false,'no row':false},label);
  assert.equal(new Set((await ledger.usable()).map(line=>line.approvalHash)).size,label==='the same node'?1:0,`${label}: usable approvals`);
 }
 // The same approvals of another order's write say nothing about this address.
 await ledger.forget();await ledger.answer(own,false);await ledger.answer(ledger.write(OTHER_ORDER));
 await proof.keep('intent');assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'the operator declined the write of an open intent');
 await proof.keep('unsigned');assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'and of an unsigned one');
});
test('a ledger that is missing or begun again beside a journal row, an unreadable line and an approval that keeps no request prove nothing',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w),proof=await provenIn(w,input);
 const otherRow=['demo/artifact/TEST-other-order',{stage:'unsigned'}];
 await ledger.answer(ledger.write());await ledger.forget();
 for(const [label,text] of [['the file is missing',null],['the file is empty','']]){
  if(text!==null)await ledger.append(text);
  for(const state of ['intent','unsigned']){await proof.keep(state);assert.equal(await ownProof(w,input),null,`${label}: ${state}`);}
  await proof.keep('no row');
  for(const journal of [w.journal,w.sourceJournal]){await journal.put(...otherRow);assert.equal(await ownProof(w,input),null,`${label}: another row is kept`);journal.rows.delete(otherRow[0]);}
 }
 // The next order's answer begins the file again. Each retained intent needs its own decision.
 await ledger.answer(ledger.write(OTHER_ORDER));
 assert.deepEqual(await proof.states(),{intent:false,unsigned:false,'no row':true});
 // An answer of the earlier format keeps no request: an approval may be of any address, a refusal is of none.
 const bare=decision=>`${JSON.stringify({format:'dacs-node2-operator-approval-evidence/v1',approvalHash:'f'.repeat(64),decision,recordedAt:1})}\n`;
 await ledger.append(bare('rejected'));
 assert.deepEqual(await proof.states(),{intent:false,unsigned:false,'no row':true});
 await ledger.append(bare('approved'));
 assert.deepEqual(await proof.states(),{intent:false,unsigned:false,'no row':false});
 await ledger.append('{"format":"dacs-node2-operator-approval-ev');
 for(const state of ROW_STATES){await proof.keep(state);await assert.rejects(ownProof(w,input),SyntaxError,state);}
});
test('a retained commitment waits for its own decision in the approval ledger',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w),proof=await provenIn(w,input);
 const row=await w.journal.get(proof.key);
 for(const stage of ['unsigned','closing']){
  await w.journal.put(proof.key,{...row,stage,...(stage==='closing'?{error:OPERATOR_CLOSING}:{})});
  await ledger.answer(ledger.write(),false);
  assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,stage);
  await ledger.forget();await ledger.answer(ledger.write(OTHER_ORDER),false);
  assert.equal(await ownProof(w,input),null,stage);
  await ledger.append('{"format":');
  await assert.rejects(ownProof(w,input),SyntaxError);
  await ledger.forget();
 }
});
test('a journal row that is gone while the ledger or the dispatch history still names the address proves nothing',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w),proof=await provenIn(w,input);
 for(const approved of [true,false]){
  await ledger.forget();await ledger.answer(ledger.write(OTHER_ORDER));await ledger.answer(ledger.write(),approved);await proof.keep('no row');
  assert.equal(await ownProof(w,input),null,approved?'an approval':'a refusal');
 }
 await ledger.forget();await ledger.answer(ledger.write(OTHER_ORDER));
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'nothing names it');
 const tx=signHistoryTransaction(w.captured[0].transaction.content);
 const lane=nativeWalletLaneKey(w.source.pins,w.owner),bytes=Buffer.from(JSON.stringify(tx));
 for(const state of ['signed','dispatch-started']){
  const record={operationId:proof.key,lane,artifactHash:core.sha256Hex(bytes),bytes:bytes.toString('base64'),passId:'TEST-pass',state},key=`eb/${encodeURIComponent(lane)}/${record.artifactHash}/TEST-pass/${state}`;
  await w.sourceJournal.put(key,record);assert.equal(await ownProof(w,input),null,`a ${state} record of its operation`);
 }
});
test('a seller that never asked for an approval proves every address with no ledger file, and an address nobody names is proven beside other orders\' rows and approvals',async t=>{
 const {w,input}=await unsignedFixture(),ledger=await approvalLedger(t,w);
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'no file and no row');
 await assert.rejects(access(ledger.path),{code:'ENOENT'},'the proof writes no ledger');
 await ledger.append('');
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'an empty file and no row');
 w.controls.request=async()=>({success:false,error:{code:'internal_error'}});
 await w.publish(w.open(),JOBS[1]);await ledger.answer(ledger.write(OTHER_ORDER));
 assert.equal(isProvenUnsignedAbsence(await ownProof(w,input)),true,'another order\'s row and approval');
});

// A Listing the operator refused is asked again only on the same proof as any
// unsigned intent: no signed CREATE for its address retained in either journal.
const deniedListing=async()=>{
 const w=await anchorFixture({writer:{claim:seller.claim,sign:seller.signBytes},artifactKinds:['Listing']}),listing=fixtureListing(seller,{now:1800000000000});
 const input={logicalAddress:core.listingAddress(seller.claim,listing.listingId,listing.listingVersion),artifact:listing,artifactKind:'Listing',reaskDenied:true};
 w.controls.request=async()=>({success:false,error:{code:'user_rejected'}});
 assert.equal((await w.open().publish(input)).status,'rejected');
 return {w,input};
};
test('a refused Listing is asked again when no signed CREATE is retained for it',async()=>{
 const {w,input}=await deniedListing();
 await w.open().publish(input);
 assert.equal(w.captured.length,2);
});
for(const journal of ['source','wallet'])test(`a refused Listing is not asked again once the ${journal} journal retains a signed CREATE for it`,async()=>{
 const {w,input}=await deniedListing(),signed={stage:'signed',hash:'a'.repeat(64),signedTransaction:w.captured[0].transaction};
 if(journal==='source')await w.sourceJournal.put('source/signed',signed);else await w.journal.put('demo/wallet/signed',signed);
 // The node has caught up with that CREATE, so only the proof can stop a second ask.
 w.controls.nonce=1;w.source.binding=async()=>({disposition:'pending'});w.source.recoverStorageWrite=async()=>{};
 for(let i=0;i<2;i++)await w.open().publish(input).catch(error=>assert.notEqual(error.code,undefined,String(error)));
 assert.equal(w.captured.length,1,'a signed CREATE is never asked of the wallet again');
});

for (const restart of [false, true]) for (const otherJob of [false, true]) test(`interrupted unsigned intent releases its nonce for ${otherJob ? 'another' : 'the same'} job, restart=${restart}`, async () => {
  const w = await anchorFixture(), anchor = w.open();
  w.controls.request = async () => { throw new Error('TEST process died inside wallet request'); };
  await assert.rejects(w.publish(anchor, JOBS[0]), /process died/);
  let asks = 0;
  w.controls.request = async () => { asks++; return { success: false, error: { code: 'capture-without-signing' } }; };
  const result = await w.publish(restart ? w.open() : anchor, JOBS[otherJob ? 1 : 0]);
  assert.equal(result.status, 'indeterminate');
  assert.equal(asks, 1, 'the wallet is asked exactly once more');
  assert.deepEqual(w.captured.map((request) => request.transaction.content.nonce), [1, 1]);
});

test('operator refusal is stable across publication and both read methods after reopening',async()=>{
 const {w,input}=await deniedListing();
 const request={...input,reaskDenied:false};
 for(const read of Object.values(retainedReads))assert.equal((await read(w.open(),request)).status,'rejected');
 assert.equal(w.captured.length,1);
});

test('the Listing history counts the replacement and not the CREATE it replaced, and a CREATE an earlier version ended alone stays the publication',async()=>{
 const {readListingCreateHistory}=await import('../src/cli/seller-composition.mjs');
 const address=seller.address,logicalAddress='dacs1:listing:TEST-listing:1',lane='devnet/native-wallet/TEST';
 const create=nonce=>{
  const content={type:'storageProgram',from:address,nonce,data:['storageProgram',{operation:'CREATE_STORAGE_PROGRAM',metadata:{logicalAddress,artifactKind:'Listing',artifactBinding:{version:'1'}}}]};
  return signHistoryTransaction(content);
 };
 const signed=(tx,operationId)=>{
  const bytes=Buffer.from(JSON.stringify(tx)),record={operationId,lane,artifactHash:core.sha256Hex(bytes),bytes:bytes.toString('base64'),passId:'TEST-pass',state:'signed'};
  return [`eb/${encodeURIComponent(lane)}/${record.artifactHash}/TEST-pass/signed`,record];
 };
 const lost=create(1),replacement=create(2),history=[signed(lost,'demo/artifact/TEST'),signed(replacement,`demo/replacement/${lost.hash}`)];
 const kept=(tx,fields)=>[`devnet/native-transfer/${tx.hash}`,{hash:tx.hash,nonce:tx.content.nonce,signedTransaction:tx,...fields}];
 const sent=kept(replacement,{stage:'broadcast-accepted',storageWriteSubmission:'accepted',storageWriteSubmissionProfile:'hash-or-validator-relay/v3'});
 const releasedRow=kept(lost,{stage:'failed',failure:{supersededByHash:'b'.repeat(64),blockNumber:7}});
 const read=rows=>readListingCreateHistory({transport:{journal:{entries:async()=>rows}},address,logicalAddress});
 const found=await read([...history,releasedRow,sent,[lane,sent[1]]]);
 assert.deepEqual([found.signed.tx,found.signed.operationId,found.records.length,found.submission],[replacement,`demo/replacement/${lost.hash}`,1,'accepted']);
 const unrelated=signHistoryTransaction({from:address,nonce:2,type:'native'});
 const stillHeld=await read([history[0],releasedRow,signed(unrelated,`demo/replacement/${lost.hash}`)]);
 assert.deepEqual([stillHeld.signed.tx,stillHeld.signed.operationId,stillHeld.submission],[lost,'demo/artifact/TEST',null]);
 // Its number was used, which proves nothing about it: nothing is published beside it, also when a later write holds the lane.
 for(const later of [[],[[lane,{hash:'c'.repeat(64),stage:'observed'}]]]){
  const alone=await read([history[0],releasedRow,...later]);
  assert.deepEqual([alone.signed.tx,alone.signed.operationId,alone.records.length,alone.submission],[lost,'demo/artifact/TEST',1,null]);
 }
 const proven=kept(create(1),{stage:'failed',failure:{nonceFence:0,blockNumber:7},storageWriteTries:{count:1},closing:{build:'1.0.0-rc.33',block:{number:7,hash:'a'.repeat(64)}}});
 proven[1].signedTransaction.content.data[1].metadata.artifactBinding={version:'1'};
 assert.equal(proven[1].hash,lost.hash);
 assert.deepEqual(await read([history[0],proven]),{signed:null,records:[],submission:null},'a CREATE proven over alone is no publication');
 for(const failure of [undefined,{withheld:true}])await assert.rejects(read([...history,kept(lost,{stage:'failed',failure}),sent,[lane,sent[1]]]),{code:'listing_publication_unresolved',detail:'history-unavailable'},'two CREATEs of which none is released');
 // Each release leaves the same number free. The first CREATE is part of the publication total.
 const rows=[],original='demo/artifact/TEST';
 let operation=original;
 for(let attempt=1;attempt<=5;attempt++){
  const {content}=create(1);
  content.timestamp=attempt;
  const tx=signHistoryTransaction(content);
  rows.push(signed(tx,operation));
  if(attempt===5){
   await assert.rejects(read(rows),{code:'listing_publication_unresolved',detail:'history-unavailable'});
   break;
  }
  const current=await read(rows);
  assert.equal(current.signed.tx.hash,tx.hash);
  if(attempt>1)assert.deepEqual(current.signed.suspensionOf,[original]);
  rows.push(kept(tx,{stage:'failed',failure:{nonceFence:0,blockNumber:7},storageWriteTries:{count:1},closing:{build:'1.0.0-rc.33',block:{number:7,hash:'a'.repeat(64)}}}));
  operation=`demo/replacement/${tx.hash}`;
 }
});

// A signed CREATE the node accepted but has not included: the seller's intent row holds no hash, and only the source journal
// retains the exact signed bytes. `counts` and `resends` log every RPC effect signature and every recovery send.
async function pendingAcceptedWorld(){
 const counts={rpcSignatures:0,recoveries:0},resends=[];
 const w=await recoveryFixture({signRpc:async()=>{counts.rpcSignatures++;return 'rpc-auth';}});
 w.source.binding=async()=>({disposition:'pending'});
 w.source.recoverStorageWrite=async({signedTransaction})=>{counts.recoveries++;resends.push(structuredClone(signedTransaction));return {};};
 countTries(w.source);
 w.controls.request=async request=>{
  const signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1});
  await w.sourceJournal.put(`source/${request.jobId}`,{stage:'signed',hash:signedTransaction.hash,signedTransaction});
  return {success:false,error:{code:'internal_error'}};
 };
 await w.publish(w.open(),JOBS[0]);
 const [key,row]=[...w.journal.rows].find(([key])=>key.startsWith('demo/artifact/'));
 const signed=await w.sourceJournal.get(`source/${JOBS[0]}`);
 w.advance();
 const retainedInput={logicalAddress:row.input.logicalAddress,artifactKind:row.input.artifactKind};
 return {...w,counts,resends,key,signed,input:row.input,retainedInput,journalState:()=>JSON.stringify([...w.journal.rows])};
}
const PASSIVE={resend:false};
const passiveReads=w=>({
 'read, default options':()=>w.open().read(w.input),
 'readRetained, default options':()=>w.open().readRetained(w.retainedInput),
 'read, fresh and passive':()=>w.open().read({...w.input,fresh:true},PASSIVE),
 'readRetained, fresh and passive':()=>w.open().readRetained({...w.retainedInput,fresh:true},PASSIVE),
 'readRetained, proof of no intent':()=>w.open().readRetained({...w.retainedInput,fresh:true,proofOfNoIntent:true},PASSIVE),
});
const settledOutcome=read=>read().then(out=>out.status,error=>`threw ${error.message}`);
const noEffects=w=>assert.deepEqual(w.counts,{rpcSignatures:0,recoveries:0});

test('NEW-D1b-preauth-projection',async()=>{
 const w=await pendingAcceptedWorld(),before=w.journalState();
 assert.equal(JSON.parse(before).find(([key])=>key===w.key)[1].hash,undefined,'the seller intent holds no hash');
 for(const [name,read] of Object.entries(passiveReads(w)))for(const repeat of [1,2]){
  assert.equal(await settledOutcome(read),'indeterminate',`${name} ${repeat}`);
  assert.equal(w.journalState(),before,`${name} ${repeat}: the pending read adopted nothing`);
 }
 w.source.binding=async()=>{throw new Error('TEST source unavailable');};
 for(const [name,read] of Object.entries(passiveReads(w))){
  assert.match(await settledOutcome(read),/threw TEST source unavailable|indeterminate/,name);
  assert.equal(w.journalState(),before,`${name}: a failed read adopted nothing`);
 }
 noEffects(w);
 // Authenticated inclusion checkpoints the adopted hash and bytes, and only that.
 w.source.binding=async()=>({disposition:'included'});
 const receipt={contentHash:w.input.receiptContentHash,nativeAddress:'TEST-native-address',transactionRef:{kind:'demos',value:w.signed.hash}};
 w.controls.reader.read=async()=>({status:'present',artifact:w.input.artifact,receipt,demosEvidence:{}});
 w.controls.reader.verifyReceipt=async()=>'valid';
 assert.equal((await w.open().read(w.input)).status,'present');
 const checkpoint=await w.journal.get(w.key);
 assert.deepEqual([checkpoint.stage,checkpoint.hash,checkpoint.signedTransaction],['verified',w.signed.hash,w.signed.signedTransaction]);
 assert.deepEqual([...w.journal.rows].filter(([key])=>key.startsWith('demo/recovery/')),[],'no recovery row was written');
 noEffects(w);
});

test('NEW-D1b-final-effect-authorization',async()=>{
 const w=await pendingAcceptedWorld(),recoveryRows=()=>[...w.journal.rows].filter(([key])=>key.startsWith('demo/recovery/'));
 await w.journal.put(w.key,{...await w.journal.get(w.key),stage:'issued',hash:w.signed.hash});
 // The caller's authority is open until the awaited qualification preflight runs, and closed when that check is done.
 let authorityOpen=true,asked=0;
 const qualified=w.controls.qualify;
 w.controls.qualify=async(input)=>{authorityOpen=false;return qualified(input);};
 const closing={resend:true,authorizeResend:async()=>{asked++;return authorityOpen;}};
 assert.equal((await w.open().readRetained(w.retainedInput,closing)).status,'indeterminate');
 assert.equal(asked,1,'the authority is asked once, after the awaited preparation');
 noEffects(w);
 assert.deepEqual(recoveryRows(),[],'no recovery intent was recorded');
 assert.deepEqual(await w.sourceJournal.get(`source/${JOBS[0]}`),w.signed,'the retained signed bytes are unchanged');
 // The same read with authority held through the end sends the exact retained bytes once.
 w.controls.qualify=qualified;
 const open={resend:true,authorizeResend:async()=>true};
 for(let reads=0;reads<2;reads++)await w.open().readRetained(w.retainedInput,open);
 assert.deepEqual(w.resends,[w.signed.signedTransaction],'one resend of the exact original bytes');
});

test('native passive read and readRetained never recover a pending accepted CREATE, including completed proposal and commitment checks and a closed attempt',async()=>{
 const w=await pendingAcceptedWorld(),hashed=async()=>w.journal.put(w.key,{...await w.journal.get(w.key),stage:'issued',hash:w.signed.hash});
 const recoveryKey=`demo/recovery/${w.signed.hash}`;
 for(const variant of ['no recovery row','issued recovery row','intent recovery row','retained hash']){
  if(variant==='retained hash')await hashed();
  else if(variant!=='no recovery row')await w.journal.put(recoveryKey,{stage:variant.split(' ')[0],projectionHash:'f'.repeat(64)});
  const before=w.journalState();
  for(const [name,read] of Object.entries(passiveReads(w)))for(const repeat of [1,2]){
   assert.equal(await settledOutcome(read),'indeterminate',`${variant} ${name} ${repeat}`);
   assert.equal(w.journalState(),before,`${variant} ${name} ${repeat}: no recovery row or intent changed`);
  }
  w.source.binding=async()=>{throw new Error('TEST source timeout');};
  for(const [name,read] of Object.entries(passiveReads(w)))assert.match(await settledOutcome(read),/threw TEST source timeout|indeterminate/,`${variant} ${name} timeout`);
  assert.equal(w.journalState(),before,`${variant}: a failed source read changed nothing`);
  w.source.binding=async()=>({disposition:'pending'});
 }
 noEffects(w);
 // A reopened anchor over the same journals reads the same way.
 assert.equal((await w.open().readRetained({...w.retainedInput,fresh:true},PASSIVE)).status,'indeterminate');
 noEffects(w);
 // The explicitly authorized control resends the retained bytes once until the next try is due, through the same journals.
 countTries(w.source);
 await w.journal.rows.delete(recoveryKey);
 const active=w.open();
 for(let reads=0;reads<2;reads++)await active.readRetained(w.retainedInput,{resend:true,authorizeResend:async()=>true});
 assert.deepEqual([w.counts.recoveries,w.resends[0]],[1,w.signed.signedTransaction]);
});

test('a commitment window needs readable transaction hashes in every block', async () => {
  const hash = 'ab'.repeat(32), closingBlock = { number: 2, hash: 'c'.repeat(64) };
  const checkpoints = [];
  const scan = entries => checkCommitmentBlocks({
    hash, reference: 1, referenceBlock: 1, closingBlock, start: closingBlock, needed: 2,
    build: '1.0.0-rc.33', pins: { network: 'demos-testnet', chainIdentity: 'd'.repeat(64) },
    signal: new AbortController().signal, verify: async () => {}, checkpoint: async mark => checkpoints.push(mark),
    reads: { node: async (_, { blockNumber }) => ({
      number: blockNumber, status: 'confirmed', hash: blockNumber === 2 ? closingBlock.hash : 'e'.repeat(64),
      content: { previousHash: 'e'.repeat(64), ordered_transactions: blockNumber === 2 ? entries : [] },
    }) },
  });
  const held = detail => error => {
    assert.equal(error.code, 'storage_write_fate_unproven');
    assert.match(error.cause.message, detail);
    return true;
  };
  for (const tx of [null, 0, { hash }, '', hash.slice(1), hash + '0', 'z'.repeat(64)]) {
    await assert.rejects(scan(['d'.repeat(64), tx]), held(/block 2 cannot be read/));
  }
  for (const tx of [hash.toUpperCase(), '0x' + hash, '0X' + hash.toUpperCase()]) {
    await assert.rejects(scan([tx]), held(/block 2 lists the commitment/));
  }
  assert.equal(checkpoints.length, 0);
  assert.equal(await scan(['0x' + 'B'.repeat(64)]), true);
  assert.equal(checkpoints.length, 1);
});
