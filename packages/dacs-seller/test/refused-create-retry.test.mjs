// A CREATE the node refused is retried from its stored bytes while its nonce is free, and holds every other CREATE until then. It is
// replaced by one new signature once the chain proves for its own hash that it can never run: at the same nonce while it is free, else at the next one.
// A used nonce alone replaces nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {finalityCommitmentAddress, sha256Hex} from '@kynesyslabs/dacs';
import { proveCreateEnded } from '../src/devnet-demo/create-end-proof.mjs';
import {recoveryFixture,signSdkCreate} from './helpers/anchor-isolated-fixture.mjs';
import {countTries,provableEnds,reviewedBuild} from './helpers/transport-tries.mjs';
import {isDeadRefusedCreate} from '../src/dacs/native-dem-delivery-consumer.mjs';

test('the CREATE proof deadline holds the write even when the binding reader ignores cancellation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'create-proof-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const content = { nonce: 1, reference_block: 1 }, hash = sha256Hex(JSON.stringify(content));
  const row = { hash, storageWriteReferenceBlock: 1, closing: { build: '1.0.0-rc.33', block: 12 } };
  let binding, finish, calls = 0;
  const source = {
    pins: {}, journal, checkRoute: async () => 'late',
    observeBinding: limits => new Promise(resolve => { binding = limits; finish = resolve; }),
    readRpc: async () => { calls++; },
  };
  const key = 'devnet/native-transfer/' + hash;
  await journal.put(key, row);
  const outcome = journal.withWalletLock(key, () => proveCreateEnded({ source, address: 'seller', row, signed: { hash, content } }))
    .then(() => 'ended', error => error.code);
  await new Promise(setImmediate);
  assert.equal(typeof finish, 'function');
  assert.deepEqual(journal.inspectLocks().map(lock => lock.key), [key]);
  t.mock.timers.tick(30_000);
  assert.equal(await Promise.race([outcome, new Promise(resolve => setImmediate(resolve, 'pending'))]), 'indeterminate');
  assert.deepEqual(journal.inspectLocks(), []);
  await journal.withWalletLock(key, async () => assert.deepEqual(await journal.get(key), row));
  assert.equal(binding.signal.aborted, true);
  finish({ connectionId: 'late' });
  await new Promise(setImmediate);
  assert.equal(calls, 0);
  assert.deepEqual(await journal.get(key), row);
});
const JOBS=['01ARZ3NDEKTSV4RRFFQ69G5FAW','01ARZ3NDEKTSV4RRFFQ69G5FAX'];
// A resend is on only where the caller passes the check in.
const allowResend=()=>({resend:true,authorizeResend:async()=>true});
const METHODS={
 publish:(anchor,input)=>anchor.publish({...input,authorize:async()=>true}),
 read:(anchor,input)=>anchor.read(input,allowResend()),
 readRetained:(anchor,input)=>anchor.readRetained(input,allowResend()),
};

// outcomes: what the wallet does on each request, in order.
//  refused: signs, journals the bytes, the node refuses the broadcast
//  refused-unsigned: reports a refusal without any journaled bytes
//  ambiguous: signs, journals the bytes, the outcome is unknown
//  accepted: signs, journals the bytes, the CREATE is included
//  crash-unsigned / crash-signed: the process dies before / after signing
// The wallet's approvals are recorded, and a kept CREATE waits ten minutes for its next try. publish() signs a job's artifact once and
// lets that wait pass after each call. With restamped, each publish signs it at the current time, and only advance() moves the clock.
async function refusedWorld(outcomes,{resendLands=false,restamped=false}={}){
 const w=await recoveryFixture({signRpc:async()=> 'TEST rpc authentication'}),resends=[],signed=[],included=new Set(),artifacts=new Map();
 const artifactOf=async job=>{if(restamped)return w.artifact(job);if(!artifacts.has(job))artifacts.set(job,await w.artifact(job));return artifacts.get(job);};
 const publish=async(anchor,job)=>{
  try{return await anchor.publish({logicalAddress:finalityCommitmentAddress(job),artifact:await artifactOf(job),artifactKind:'FinalityCommitmentRecord'});}
  finally{if(!restamped)w.advance();}
 };
 w.source.observeBinding=async()=>{};
 w.source.binding=async({hash})=>({disposition:included.has(hash)?'included':'pending'});
 // A resend that lands uses its account number.
 w.source.recoverStorageWrite=async({signedTransaction})=>{resends.push(structuredClone(signedTransaction));if(resendLands){included.add(signedTransaction.hash);w.controls.nonce=signedTransaction.content.nonce;}};
 const tries=countTries(w.source),{use,over}=provableEnds(w,{identifyUsed:true});
 w.controls.reader.read=async address=>{
  const row=[...w.journal.rows.values()].find(r=>r.input?.logicalAddress===address);
  return {status:'present',artifact:row.input.artifact,receipt:{contentHash:row.input.receiptContentHash,transactionRef:{value:'a'.repeat(64)}},demosEvidence:{}};
 };
 w.controls.reader.verifyReceipt=async()=> 'valid';
 w.controls.request=async request=>{
  const outcome=outcomes.shift();
  if(outcome==='crash-unsigned')throw new Error('TEST wallet died before signing');
  if(outcome==='refused-unsigned')return {success:false,error:{code:'broadcast_rejected'}};
  // Each later signature names a later reference block, so a replacement at the same nonce is another transaction.
  const signedTransaction=await signSdkCreate(request.transaction,{referenceBlock:1+signed.length}),{hash}=signedTransaction;
  signed.push(signedTransaction);
  const accepted=outcome==='accepted'||outcome==='crash-signed';
  await w.journal.put('demo/wallet/lane',{stage:accepted?'broadcast-accepted':'broadcast-started',hash,signedTransaction});
  await w.sourceJournal.put(`source/${hash}`,{stage:'signed',hash,signedTransaction});
  if(accepted)included.add(hash);
  if(outcome==='crash-signed')throw new Error('TEST wallet died after signing');
  if(outcome==='refused')return {success:false,error:{code:'broadcast_rejected'}};
  if(outcome==='ambiguous')return {success:false,error:{code:'internal_error'}};
  return {success:true,data:{hash}};
 };
 const artifactRow=job=>[...w.journal.rows.values()].find(row=>row.input?.artifact.jobId===job);
 // Why the source still holds the refused CREATE of `job`, as its recovery row keeps it.
 const reason=async()=>(await w.journal.get(`demo/recovery/${signed[0].hash}`))?.reason;
 return {...w,publish,resends,tries,use,over,reason,signed,included,artifactRow,input:job=>artifactRow(job).input};
}
const requestedNonces=(w)=>w.captured.map(request=>request.transaction.content.nonce);

for(const [method,call] of Object.entries(METHODS))test(`${method} sends a refused CREATE's stored bytes again once while its nonce is free`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 const [original]=w.signed,input=w.input(JOBS[0]);
 assert.equal((await call(w.open(),input)).status,'present');
 assert.deepEqual(w.resends,[original]);
 assert.equal((await call(w.open(),input)).status,'present');
 assert.equal(w.resends.length,1);assert.equal(w.captured.length,1);
});
for(const [method,call] of Object.entries(METHODS))test(`${method} resends a refused CREATE that does not land once per try the transport calls due`,async()=>{
 const w=await refusedWorld(['refused']);
 await w.publish(w.open(),JOBS[0]);
 const [original]=w.signed,input=w.input(JOBS[0]);
 for(let i=0;i<3;i++){
  const result=await call(w.open(),input);
  assert.equal(result.status,'indeterminate');assert.match(result.reason,/\(pending: .*; write [0-9a-f]{64};/);
 }
 assert.deepEqual(w.resends,[original]);assert.equal(w.captured.length,1);
 w.tries.due();
 for(let i=0;i<2;i++)assert.equal((await call(w.open(),input)).status,'indeterminate');
 assert.deepEqual(w.resends,[original,original]);assert.equal(w.captured.length,1);
 assert.equal((await w.artifactRow(JOBS[0])).stage,'rejected');
});
for(const method of ['read','readRetained'])test(`a passive ${method} never resends a refused CREATE`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 for(let i=0;i<2;i++)assert.equal((await w.open()[method](w.input(JOBS[0]),{resend:false})).status,'indeterminate');
 assert.equal(w.resends.length,0);
});
for(const method of ['read','readRetained'])test(`${method} sends a refused CREATE again only once its first ten minutes have passed`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true,restamped:true});
 await w.publish(w.open(),JOBS[0]);w.advance(599_999);
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'indeterminate');
 assert.equal(w.resends.length,0);
 w.advance(1);
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'present');
 assert.deepEqual(w.resends,[w.signed[0]]);assert.equal(w.captured.length,1);
});
test('publishing another artifact first sends a refused CREATE whose readback is pending again, unchanged, while its nonce is free',async()=>{
 const w=await refusedWorld(['refused','accepted'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'present');
 assert.deepEqual(w.resends,[w.signed[0]]);assert.deepEqual(requestedNonces(w),[1,2]);assert.equal(w.signed.length,2);
});
test('no other CREATE is asked for or signed at the nonce of a refused CREATE until that one is released',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);
 for(let i=0;i<2;i++)await assert.rejects(w.publish(w.open(),JOBS[1]),{code:'indeterminate',message:/wallet CREATE requires readback \(pending\)/});
 assert.equal(w.captured.length,1);assert.deepEqual(w.resends,[w.signed[0]]);
 w.use(1);
 for(let i=0;i<2;i++)await assert.rejects(w.publish(w.open(),JOBS[1]),{code:'indeterminate',message:/wallet CREATE requires readback \(pending\)/},'a used nonce releases nothing');
 assert.equal(w.captured.length,1);
 await w.over();
 assert.equal((await w.publish(w.open(),JOBS[1])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,2]);assert.equal(w.resends.length,1);
});
for(const method of ['read','readRetained'])test(`${method} on a refused CREATE sends nothing while the nonce cannot be read, and keeps that reason`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=null;
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'indeterminate');
 assert.equal(w.resends.length,0);assert.equal(await w.reason(),'number_used_read_failed');
 assert.equal((await w.open()[method](w.input(JOBS[0]),{resend:false})).status,'indeterminate');
});
test('publish on a refused CREATE asks and sends nothing while the nonce cannot be read',async()=>{
 const w=await refusedWorld(['refused','accepted'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=null;
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);assert.equal(await w.reason(),'number_used_read_failed');
});
test('a retained wallet CREATE row without a hash still fences publishing another artifact',async()=>{
 const w=await refusedWorld(['accepted']);
 w.controls.nonce=5;
 await w.journal.put('demo/wallet/lane',{stage:'broadcast-started',signedTransaction:{content:{from:w.owner,nonce:1,type:'storageProgram'}}});
 await assert.rejects(w.publish(w.open(),JOBS[1]),/differs from its original public projection/);
 assert.equal(w.captured.length,0);
});

test('a refused CREATE whose nonce another transaction used is held, and once the chain proves it over replaced by exactly one new signature, then answered from the new row',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);
 const [original]=w.signed;w.use(1);
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.equal(await w.reason(),'number_used_proof_refused');
 await w.over();
 for(let i=0;i<3;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,2]);assert.equal(w.signed.length,2);assert.equal(w.resends.length,0);
 assert.equal(w.artifactRow(JOBS[0]).supersedes.hash,original.hash);
});
test('a refused CREATE that the chain proves over while its nonce is free is replaced by exactly one new signature, then answered from the new row',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);
 const [original]=w.signed;await w.over();
 const result=await w.publish(w.open(),JOBS[0]);
 assert.equal(result.status,'present');
 assert.equal(w.captured.length,2);assert.deepEqual(requestedNonces(w),[1,1]);assert.equal(w.resends.length,0);
 assert.equal(w.artifactRow(JOBS[0]).supersedes.hash,original.hash);
 for(let i=0;i<3;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal((await w.open().readRetained(w.input(JOBS[0]))).status,'present');
 assert.equal(w.captured.length,2);assert.equal(w.signed.length,2);
});
for(const method of ['read','readRetained'])test(`${method} on a refused CREATE whose nonce another transaction used, and later on the proven one, neither asks the wallet nor replaces the row`,async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);w.use(1);
 for(let i=0;i<2;i++)assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'indeterminate');
 await w.over();
 for(let i=0;i<2;i++)assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'rejected');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
 assert.equal(w.artifactRow(JOBS[0]).stage,'rejected');assert.equal(w.artifactRow(JOBS[0]).supersedes,undefined);
});
test('a refused CREATE whose nonce passed is not replaced while the transaction that used it is not found',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);assert.equal(await w.reason(),'number_used_other_not_found');
});
test('a refused CREATE found included late is answered from its own bytes with no new signature',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;w.included.add(w.signed[0].hash);
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});
test('an ambiguous signed CREATE whose nonce passed stays fenced: no resend, no new signature',async()=>{
 const w=await refusedWorld(['ambiguous','accepted']);
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 await assert.rejects(w.publish(w.open(),JOBS[1]),/requires readback|nonce RPC has not caught up/);
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});
test('a refusal with no retained signed bytes has nothing to resend or prove and stays fenced',async()=>{
 const w=await refusedWorld(['refused-unsigned','accepted'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});
test('a replacement that is refused too stays rejected and held once its nonce is used: the wallet is asked once',async()=>{
 const w=await refusedWorld(['refused','refused','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 w.use(1);
 for(let i=0;i<3;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,2);assert.equal(w.resends.length,0);
 assert.equal(w.artifactRow(JOBS[0]).stage,'rejected');
});
test('a wallet that dies before signing the replacement is asked again from the same replacement row',async()=>{
 const w=await refusedWorld(['refused','crash-unsigned','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();
 w.controls.keyReached=()=>false; // The wallet itself says that it had not reached its key.
 await assert.rejects(w.publish(w.open(),JOBS[0]),/died before signing/);
 assert.equal(w.artifactRow(JOBS[0]).stage,'intent');
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,1,1]);assert.equal(w.signed.length,2);
});
test('a wallet that dies after signing the replacement is not asked again',async()=>{
 const w=await refusedWorld(['refused','crash-signed','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();
 await assert.rejects(w.publish(w.open(),JOBS[0]),/died after signing/);
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal(w.captured.length,2);assert.equal(w.signed.length,2);
});

// Resend authorization: the caller's check is asked fresh, right before the bytes are sent.
const countedCheck=(answer)=>{const check=async()=>{check.calls++;return typeof answer==='function'?answer():answer;};check.calls=0;return check;};
for(const method of ['read','readRetained'])test(`${method} with default options never sends a refused CREATE again`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 for(let i=0;i<2;i++)assert.equal((await w.open()[method](w.input(JOBS[0]))).status,'indeterminate');
 assert.equal(w.resends.length,0);
});
for(const method of ['read','readRetained'])test(`${method} with a resend and no authorization check is refused before anything is sent`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 const result=await w.open()[method](w.input(JOBS[0]),{resend:true});
 assert.equal(result.status,'rejected');assert.match(result.reason,/authorization/);
 assert.equal(w.resends.length,0);
});
for(const method of ['read','readRetained'])test(`${method} sends a refused CREATE again only after its authorization check passes, asked once at send time`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true}),authorizeResend=countedCheck(true);
 await w.publish(w.open(),JOBS[0]);
 assert.equal((await w.open()[method](w.input(JOBS[0]),{resend:true,authorizeResend})).status,'present');
 assert.equal(authorizeResend.calls,1);assert.equal(w.resends.length,1);
});
for(const method of ['read','readRetained'])test(`${method} sends nothing when the authorization check refuses, and a later passing check still sends once`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true}),refuse=countedCheck(false);
 await w.publish(w.open(),JOBS[0]);
 for(let i=0;i<2;i++)assert.equal((await w.open()[method](w.input(JOBS[0]),{resend:true,authorizeResend:refuse})).status,'indeterminate');
 assert.equal(refuse.calls,2);assert.equal(w.resends.length,0);
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'present');
 assert.equal(w.resends.length,1);
});
for(const method of ['read','readRetained'])test(`${method} sends nothing when the authorization check throws, and keeps its cause`,async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 const lost=countedCheck(()=>{throw Object.assign(new Error('TEST purchase cancelled'),{code:'purchase_cancelled'});});
 await assert.rejects(w.open()[method](w.input(JOBS[0]),{resend:true,authorizeResend:lost}),{code:'purchase_cancelled'});
 assert.equal(w.resends.length,0);
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'present');
 assert.equal(w.resends.length,1);
});
test('a check that answers anything but true sends nothing',async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true});
 await w.publish(w.open(),JOBS[0]);
 for(const answer of [undefined,'yes',1,{}])await w.open().readRetained(w.input(JOBS[0]),{resend:true,authorizeResend:countedCheck(answer)});
 assert.equal(w.resends.length,0);
});
test('publish on a retained refused CREATE sends it again only through its authorize check',async()=>{
 const w=await refusedWorld(['refused'],{resendLands:true}),authorize=countedCheck(false);
 await w.publish(w.open(),JOBS[0]);
 assert.equal((await w.open().publish(w.input(JOBS[0]))).status,'indeterminate');
 assert.equal(w.resends.length,0);
 assert.equal((await w.open().publish({...w.input(JOBS[0]),authorize})).status,'indeterminate');
 assert.equal(authorize.calls,1);assert.equal(w.resends.length,0);
 assert.equal((await w.open().publish({...w.input(JOBS[0]),authorize:countedCheck(true)})).status,'present');
 assert.equal(w.resends.length,1);assert.equal(w.captured.length,1);
});
test('publish on an accepted CREATE that is not yet readable never sends it again without an authorize check',async()=>{
 const w=await refusedWorld(['accepted']);
 w.source.binding=async()=>({disposition:'pending'});
 await w.publish(w.open(),JOBS[0]);
 assert.equal(w.resends.length,0);
});

// Only a try that may have sent the bytes is counted; the next one then waits until the transport calls it due.
const slotWorld=async(answers)=>{
 const w=await refusedWorld(['refused']);
 w.source.recoverStorageWrite=async({signedTransaction})=>{
  const answer=answers.shift();w.resends.push(structuredClone(signedTransaction));
  if(answer.lands)w.included.add(signedTransaction.hash);
  return answer.report;
 };
 const tries=countTries(w.source);
 await w.publish(w.open(),JOBS[0]);
 return {...w,tries};
};
for(const method of ['read','readRetained'])test(`${method}: a refused CREATE whose resend was reported unsent is sent at the next read`,async()=>{
 const w=await slotWorld([{report:{disposition:'pending',resent:false}},{lands:true}]);
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'indeterminate');
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'present');
 assert.equal(w.resends.length,2);
});
for(const method of ['read','readRetained'])test(`${method}: a refused CREATE whose resend was sent is sent again only once the next try is due`,async()=>{
 const w=await slotWorld([{report:{disposition:'pending',resent:true}},{lands:true}]);
 for(let i=0;i<3;i++)assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'indeterminate');
 assert.equal(w.resends.length,1);
 w.tries.due();
 assert.equal((await w.open()[method](w.input(JOBS[0]),allowResend())).status,'present');
 assert.deepEqual(w.resends,[w.signed[0],w.signed[0]]);
});
test('a resend whose outcome is not reported counts as sent',async()=>{
 const w=await slotWorld([{report:undefined},{lands:true}]);
 for(let i=0;i<3;i++)await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(w.resends.length,1);
});
test('a resend that throws counts as sent',async()=>{
 const w=await slotWorld([{report:undefined},{lands:true}]);
 w.source.recoverStorageWrite=async()=>{w.resends.push('thrown');throw new Error('TEST transport died');};
 countTries(w.source);
 await assert.rejects(w.open().readRetained(w.input(JOBS[0]),allowResend()),/transport died/);
 await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(w.resends.length,1);
});

// A refused CREATE the source released is answered `rejected` and marked: the marked answer (never a copy of it) is the callers'
// proof that publishing it again cannot make a second CREATE. Only an active read looks up which transaction used its number.
for(const method of ['read','readRetained'])test(`${method} holds a refused CREATE whose number another transaction used, and releases it once the chain proves it over`,async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);w.use(1);
 const {chainReader}=w.source;let searches=0;
 w.source.chainReader=()=>{searches++;return chainReader();};
 const held=await w.open()[method](w.input(JOBS[0]));
 assert.equal(held.status,'indeterminate');assert.equal(isDeadRefusedCreate(held),false);assert.equal(searches,0,'a passive read does not search');
 const used=await w.open()[method](w.input(JOBS[0]),allowResend());
 assert.equal(used.status,'indeterminate');assert.equal(isDeadRefusedCreate(used),false);assert.equal(searches,1);
 await w.over();
 const result=await w.open()[method](w.input(JOBS[0]),allowResend());
 assert.equal(result.status,'rejected');assert.equal(isDeadRefusedCreate(result),true);
 assert.equal(isDeadRefusedCreate({...result}),false,'a copy confers no proof');
 assert.equal(isDeadRefusedCreate(await w.open()[method](w.input(JOBS[0]))),true,'a passive read then reads it released');assert.equal(searches,1);
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);assert.equal(w.artifactRow(JOBS[0]).stage,'rejected');
});
test('a wallet journal that fails while the used number is looked up fails the read and keeps no reason',async()=>{
 const w=await refusedWorld(['refused']);
 await w.publish(w.open(),JOBS[0]);w.use(1);
 const broken=Object.assign(new Error('TEST the wallet journal is closed'),{code:'journal-closed'});
 w.source.chainReader=()=>({findTransferAtNonce:async()=>{throw broken;}});
 await assert.rejects(w.open().readRetained(w.input(JOBS[0]),allowResend()),error=>error===broken||error.cause===broken);
 assert.equal(await w.reason(),undefined);assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);
});
test('a refused CREATE whose nonce is still free is not marked dead',async()=>{
 const w=await refusedWorld(['refused']);
 await w.publish(w.open(),JOBS[0]);
 const result=await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(result.status,'indeterminate');assert.equal(isDeadRefusedCreate(result),false);
});
test('a refused CREATE whose nonce passed is not marked dead while the transaction that used it is not found',async()=>{
 const w=await refusedWorld(['refused']);
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;
 const result=await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(result.status,'indeterminate');assert.equal(isDeadRefusedCreate(result),false);
});
test('a replacement that was refused too is not marked dead when its nonce is used: the wallet is asked once',async()=>{
 const w=await refusedWorld(['refused','refused','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();
 await w.publish(w.open(),JOBS[0]);w.use(1);
 const result=await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(result.status,'indeterminate');assert.equal(isDeadRefusedCreate(result),false);
 assert.equal(w.captured.length,2);
});

// The seller re-derives some fields on each attempt (the commitment's createdAt), so a retry's input can differ from the
// retained intent's. A dead refused CREATE is replaced all the same; a live or uncertain one keeps the conflict.
const CLOCK_START=1800000000000,LATER_MS=600_000;
const clockedRefusedWorld=async(outcomes)=>{
 const w=await refusedWorld(outcomes,{restamped:true}),{advance}=w;
 return {...w,advance:()=>advance(LATER_MS)};
};
test('a dead refused CREATE is replaced by one signature when the retry input carries a later createdAt',async()=>{
 const w=await clockedRefusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);const [original]=w.signed;
 await w.over();w.advance();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,1]);assert.equal(w.resends.length,0);
 assert.equal(w.artifactRow(JOBS[0]).supersedes.hash,original.hash);
 assert.equal(w.artifactRow(JOBS[0]).input.artifact.createdAt,CLOCK_START+LATER_MS);
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal(w.captured.length,2);
});
test('a dead refused CREATE whose retry input changed is replaced after a resend too',async()=>{
 const w=await clockedRefusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);w.advance();
 await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(w.resends.length,1,'the refused bytes were sent again');
 await w.over();w.advance();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,1]);
});
test('a dead refused CREATE is not replaced by an artifact that differs beyond the re-stamped fields',async()=>{
 const w=await clockedRefusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);
 const address=w.input(JOBS[0]).logicalAddress;
 await w.over();w.advance();
 // Another job's record, signed by the same seller, at this job's address: only createdAt and the signature may change.
 await assert.rejects(w.open().publish({logicalAddress:address,artifact:await w.artifact(JOBS[1]),artifactKind:'FinalityCommitmentRecord',authorize:async()=>true}),{code:'conflict'});
 assert.equal(w.captured.length,1);assert.equal(w.artifactRow(JOBS[0]).supersedes,undefined);
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal(w.captured.length,2);
});
const CHANGED_INPUT_KEPT={
 'its nonce is still free':async()=>{},
 'the transaction that used its nonce is not found':async w=>{w.controls.nonce=1;},
 'its refused bytes were sent again and the transaction that used its nonce is not found':async w=>{
  w.advance();await w.open().readRetained(w.input(JOBS[0]),allowResend());w.controls.nonce=1;
  assert.equal(w.resends.length,1,'the refused bytes were sent again');
 },
};
for(const [label,arrange] of Object.entries(CHANGED_INPUT_KEPT))test(`a different artifact for the address is a conflict while ${label}`,async()=>{
 const w=await clockedRefusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);await arrange(w);w.advance();
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'conflict'});
 assert.equal(w.captured.length,1);assert.equal(w.artifactRow(JOBS[0]).supersedes,undefined);
});
test('a different artifact for the address is a conflict while the signed CREATE is ambiguous, also once another transaction used its nonce, until the chain proves it over',async()=>{
 const w=await clockedRefusedWorld(['ambiguous','accepted']);
 await w.publish(w.open(),JOBS[0]);w.controls.nonce=1;w.advance();
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'conflict'});
 assert.equal(w.captured.length,1);
 w.use(1);
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'conflict'});
 assert.equal(w.captured.length,1);
 await w.over();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,2]);
});
test('an ambiguous signed CREATE is replaced for a later createdAt once the chain proves it over while its nonce is free',async()=>{
 const w=await clockedRefusedWorld(['ambiguous','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();w.advance();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,1]);
});
test('a replacement that was refused too is not replaced again for a later createdAt',async()=>{
 const w=await clockedRefusedWorld(['refused','refused','accepted']);
 await w.publish(w.open(),JOBS[0]);await w.over();w.advance();
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 w.use(1);w.advance();
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'conflict'});
 assert.equal(w.captured.length,2);
});

// Once the refused bytes were sent again, the resend itself may have used the nonce: a replacement needs the proof for its own hash.
const resentRefusedWorld=async()=>{
 const w=await refusedWorld(['refused','accepted']);
 await w.publish(w.open(),JOBS[0]);
 await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(w.resends.length,1,'the refused bytes were sent again');
 return w;
};
test('a resend that lands after the replacement check signs no replacement',async()=>{
 const w=await resentRefusedWorld();
 w.controls.nonce=1;
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1,'no second signature while the node may not show the resend yet');
 w.included.add(w.signed[0].hash);
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal(w.captured.length,1);assert.equal(w.artifactRow(JOBS[0]).supersedes,undefined);
});
test('a resent refused CREATE is not marked dead while the transaction that used its nonce is not found',async()=>{
 const w=await resentRefusedWorld();
 w.controls.nonce=1;
 const result=await w.open().readRetained(w.input(JOBS[0]),allowResend());
 assert.equal(result.status,'indeterminate');assert.equal(isDeadRefusedCreate(result),false);
});
// What the wallet's history shows at the used nonce, and the reason the refused CREATE is held for.
const readbackOf=(w,answer)=>{const {binding}=w.source;w.source.binding=async(query)=>answer(query,await binding(query));};
const NO_PROOF={
 'the history names another transaction and the source refuses a proof by it':['number_used_proof_refused',(w)=>readbackOf(w,(query,answer)=>{if(query.consumedByHash!==undefined)throw Object.assign(new Error('TEST proof refused'),{code:'readback_unverified'});return answer;})],
 'the history names another transaction and the source answers without a release':['number_used_proof_refused',(w)=>readbackOf(w,(query,answer)=>({...answer,resolved:false,consumedByHash:w.controls.usedBy.get(1)}))],
 'the history read fails':['number_used_read_failed',(w)=>{w.source.chainReader=()=>({findTransferAtNonce:async()=>{throw new Error('TEST read failed');}});}],
 'the history names the refused CREATE itself':['write_seen_in_history',(w)=>w.controls.usedBy.set(1,w.signed[0].hash)],
};
for(const [label,[reason,prove]] of Object.entries(NO_PROOF))test(`a resent refused CREATE is not replaced when ${label}`,async()=>{
 const w=await resentRefusedWorld();
 w.use(1);prove(w);
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
 assert.equal(w.captured.length,1);assert.equal(w.resends.length,1);assert.equal(await w.reason(),reason);
});
// What the node answers one read of the proof with, once the transport proved the refused CREATE over.
const NOT_PROVEN_AGAIN={
 'a block cannot be read':[()=>(message,data)=>message==='getBlockByNumber'&&data.blockNumber===20?{result:500,response:null,require_reply:false,extra:null}:undefined,/the node did not answer getBlockByNumber/],
 'the last block is not reached':[()=>(message)=>message==='getLastBlockNumber'?{result:200,response:27,require_reply:false,extra:null}:undefined,/once block 28 is confirmed/],
 'the node shows the CREATE as pending':[(w)=>(message,data)=>message==='getTransactionStatus'&&data.hash===w.signed[0].hash?{result:200,response:{state:'pending'},require_reply:false,extra:''}:undefined,/does not clearly show/],
};
for(const [label,[answer,missing]] of Object.entries(NOT_PROVEN_AGAIN))test(`a refused CREATE that was proven over is not replaced when ${label} right before the replacement, and is replaced once after a full read`,async()=>{
 const w=await resentRefusedWorld();
 await w.over();w.controls.proofRead=answer(w);
 for(let i=0;i<2;i++)await assert.rejects(w.publish(w.open(),JOBS[0]),error=>error.code==='indeterminate'&&missing.test(error.message)&&/stays held and nothing was signed$/.test(error.message));
 assert.equal(w.captured.length,1);
 w.controls.proofRead=null;
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,1]);
});
// A node whose confirmed block 5 lists the refused CREATE as failed; `parts` changes one of its answers.
const failedRecord=(w,parts={})=>(message,data)=>{
 const {hash,content,signature}=w.signed[0],own=data?.hash===hash,answer=response=>({result:200,response,require_reply:false,extra:null});
 const always={activated:true,activationHeight:0};
 if(message==='getNetworkInfo')return answer({nodeVersion:reviewedBuild,forks:{l2psSettlement:always,l2psGate:always,referenceBlockRoom10:always,...(parts.fork===false?{}:{nonceEnforcement:always})}});
 if(own&&message==='getTransactionStatus')return answer({state:parts.state??'failed',blockNumber:5});
 if(own&&message==='getTxByHash')return answer({hash,content,signature:parts.signature??signature,status:parts.body??'failed',blockNumber:5});
 if(message==='getBlockByNumber'&&data.blockNumber===5)return answer({number:5,status:'confirmed',hash:'5'.padStart(64,'b'),content:{previousHash:'4'.padStart(64,'b'),ordered_transactions:parts.listed===false?[]:[hash]}});
};
for(const [label,parts] of [['its status is not failed',{state:'included'}],['its body is not failed',{body:'confirmed'}],['its body has another signature',{signature:{type:'ed25519',data:'00'}}],['the block does not list it',{listed:false}],
 ['the build does not say that a listed hash is never applied again',{fork:false}]])
 test(`a CREATE that a confirmed block shows as failed is not replaced when ${label}, and is replaced once at the number the node names next when status, body and block agree`,async()=>{
  const w=await resentRefusedWorld();
  await w.over();w.controls.proofRead=failedRecord(w,parts);
  for(let i=0;i<2;i++)await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'indeterminate',message:/stays held and nothing was signed$/});
  assert.equal(w.captured.length,1);
  const blocks=[], read=failedRecord(w);
  w.controls.proofRead=(message,data)=>{
   if(message==='getBlockByNumber')blocks.push(data.blockNumber);
   return read(message,data);
  };
  if(parts.fork===false){
   const {hash}=w.signed[0], resends=w.resends.length;
   await assert.rejects(w.publish(w.open(),JOBS[0]),{
    code:'indeterminate',
    message:`the chain does not prove that the CREATE ${hash} can never run (the saved seller scan belongs to a different proof context); it stays held and nothing was signed`,
   });
   assert.deepEqual(blocks,[]);
   assert.deepEqual([w.signed.length,w.captured.length,w.resends.length],[1,1,resends]);
  }
  assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
  if(parts.fork===false)assert.equal(blocks[0],w.signed[0].content.reference_block);
  assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
  assert.deepEqual(requestedNonces(w),[1,1],'the failed CREATE gave its number back');
  assert.equal(w.signed.length,2);
 });
test('a resent refused CREATE is replaced once when the chain proves it over, at the next nonce when another transaction used its own',async()=>{
 const w=await resentRefusedWorld();
 w.use(1);await w.over();
 assert.equal(isDeadRefusedCreate(await w.open().readRetained(w.input(JOBS[0]),allowResend())),true);
 for(let i=0;i<2;i++)assert.equal((await w.publish(w.open(),JOBS[0])).status,'present');
 assert.deepEqual(requestedNonces(w),[1,2]);assert.equal(w.resends.length,1);assert.equal(w.artifactRow(JOBS[0]).supersedes.hash,w.signed[0].hash);
});
for(const [label,nonce] of [['an extra field',{nonce:1,blockHeight:10,extra:1}],['a negative height',{nonce:1,blockHeight:-1}],['a height that is not a number',{nonce:1,blockHeight:'10'}],['a nonce that is a numeric string',{nonce:'1',blockHeight:10}],['no nonce',{blockHeight:10}],['a list',[1,10]]])
 test(`a nonce reply with ${label} proves nothing: the refused CREATE is neither marked dead nor replaced`,async()=>{
  const w=await refusedWorld(['refused','accepted']);
  await w.publish(w.open(),JOBS[0]);w.use(1);w.controls.nonce=nonce;
  assert.equal((await w.publish(w.open(),JOBS[0])).status,'indeterminate');
  const result=await w.open().readRetained(w.input(JOBS[0]),allowResend());
  assert.equal(result.status,'indeterminate');assert.equal(isDeadRefusedCreate(result),false);
  assert.equal(w.captured.length,1);assert.equal(w.resends.length,0);assert.equal(await w.reason(),'number_used_read_failed');
 });
test('a refused CREATE whose resend never went out is released by the same proof only',async()=>{
 const w=await refusedWorld(['refused','accepted']);
 w.source.recoverStorageWrite=async({signedTransaction})=>{w.resends.push(signedTransaction.hash);return {resent:false};};
 await w.publish(w.open(),JOBS[0]);
 await w.open().readRetained(w.input(JOBS[0]),allowResend());
 w.controls.nonce=1;
 assert.equal(isDeadRefusedCreate(await w.open().readRetained(w.input(JOBS[0]),allowResend())),false,'the nonce alone proves nothing');
 w.use(1);
 assert.equal(isDeadRefusedCreate(await w.open().readRetained(w.input(JOBS[0]),allowResend())),false,'nor does the transaction that used it');
 await w.over();
 assert.equal(isDeadRefusedCreate(await w.open().readRetained(w.input(JOBS[0]),allowResend())),true);
});

test('an rc.33 closing mark cannot authorize another CREATE signature', async () => {
 const w=await refusedWorld(['refused','accepted']);
 w.controls.legacyProof=true;
 await w.publish(w.open(),JOBS[0]);w.use(1);
 await w.over();
 const sent=w.resends.length;
 await assert.rejects(w.publish(w.open(),JOBS[0]),{code:'indeterminate',
  message:`the chain does not prove that the CREATE ${w.signed[0].hash} can never run (only the reviewed clean rc.35 build can prove the end of a write); it stays held and nothing was signed`});
 assert.deepEqual([w.captured.length,w.signed.length,w.resends.length],[1,1,sent]);
});
