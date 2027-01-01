import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identityBundleHash } from '@kynesyslabs/dacs';
import { openPartyVetStore } from '../src/devnet-demo/party-vet-store.mjs';
import { productionFixture } from './helpers/vet-production-fixture.mjs';
import { JOB, NOW, seller } from './helpers/protocol-fixture.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
const reply=value=>Buffer.from(JSON.stringify(value));
const message=bundle=>Buffer.from(`dacs-bundle-presentation:v1:${identityBundleHash(bundle)}`);
const indeterminate=error=>error.code==='seller_presentation_indeterminate';
// An answered lookup without a matching receipt is no failed lookup: it carries its own message and no cause.
const noReceipt=error=>indeterminate(error)&&/^the wallet has no matching seller presentation receipt/.test(error.message)&&error.cause===undefined;
// A directly driven seller session needs the same durable lifecycle membership
// jobVet's admission records, or authorizeEffect refuses the fixture job.
const INCARNATION='TEST-incarnation';
const lifecycle=()=>({incarnation:INCARNATION,epoch:0,state:'open',times:[]});
async function sessionFixture(t,store){
 const f=productionFixture();t.after(()=>f.base.close());if(store)f.config.store=store;
 const provider=await f.provider(),job={jobId:JOB,binding:{buyerIdentityBundle:f.input().buyerIdentityBundle},incarnation:INCARNATION,open:()=>true,writeStarted:false};
 await provider.state.update(JOB,()=>({binding:job.binding,writeStarted:false,lifecycle:lifecycle()}));
 return{...f,provider,job,run:async()=>(await f.provider()).sellerSession(job),row:()=>provider.state.read(JOB)};
}
function interruptSave(f,predicate,{after=false}={}){
 const store=f.config.store;let armed=true;
 f.config.store={...store,update:async(key,change)=>{
  let interrupt=false;
  const result=await store.update(key,(old,rows)=>{const next=change(old,rows);interrupt=armed&&predicate(next,old);if(interrupt){armed=false;if(!after)throw new Error('TEST interrupted save');}return next;});
  if(interrupt)throw new Error('TEST interrupted save');return result;
 }};
}
function retainSignerOutcome(f,{reject=false}={}){
 let outcome;
 f.config.wallet.signBytes=(bytes,request)=>{f.controls.signs++;const signature=seller.signBytes(bytes).toString('base64url');outcome={...request,status:'signed',signature};if(reject)throw new Error('TEST signer reply lost');return signature;};
 f.config.wallet.reconcilePresentationSignature=async request=>{
  assert.deepEqual(request,{jobId:outcome.jobId,signer:outcome.signer,reservation:outcome.reservation,signedBytes:outcome.signedBytes});return reply(outcome);
 };
 return()=>outcome;
}

// The buyer Vet record is signed and anchored before the seller presentation.
// An unknown presentation signature must prevent every further signer call.
test('lost presentation save never signs again on an end-to-end retry',async t=>{
 const f=productionFixture();t.after(()=>f.base.close());
 interruptSave(f,(next,old)=>!old?.presentation?.bundle?.presentation&&next?.presentation?.bundle?.presentation);
 await assert.rejects(f.run(),/interrupted save/);assert.equal(f.controls.signs,2);
 assert.equal(f.controls.presentationSigns,1);assert.equal(f.local.writes.length,1);
 const [retry]=await Promise.allSettled([f.run()]);
 assert.equal(f.controls.signs,2,'retry must not sign either presentation or composite after an unknown presentation signature');
 assert.equal(f.controls.presentationSigns,1);assert.equal(f.local.writes.length,1);
 assert.equal(retry.status,'rejected');assert.ok(indeterminate(retry.reason));assert.equal(f.issued.size,1);
});
test('exact bytes and pending reservation are durable before the signer runs',async t=>{
 const f=await sessionFixture(t);let request;
 f.config.wallet.signBytes=async(bytes,identity)=>{
  f.controls.signs++;request=identity;const row=await f.row();
  assert.equal(row.writeStarted,true);assert.equal(row.presentation.signing.state,'pending');
  assert.deepEqual(identity,{jobId:JOB,signer:seller.claim,reservation:row.presentation.signing.reservation,signedBytes:bytes.toString('hex')});
  assert.equal(row.presentation.signing.signedBytes,message(row.presentation.bundle).toString('hex'));
  return seller.signBytes(bytes);
 };
 const bundle=await f.run();assert.ok(request.reservation);assert.equal(f.controls.signs,1);
 assert.equal((await f.row()).presentation.signing.state,'complete');assert.deepEqual(await f.run(),bundle);
});
for(const reject of [false,true])test(`wallet receipt recovers a ${reject?'lost signer reply':'lost signature save'} without signing again`,async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject});
 if(!reject)interruptSave(f,(next,old)=>!old?.presentation?.bundle?.presentation&&next?.presentation?.bundle?.presentation);
 await assert.rejects(f.run(),/lost|interrupted/);const bundle=await f.run();
 assert.equal(bundle.presentation.signatures[0].signature,outcome().signature);assert.equal(f.controls.signs,1);
});
test('a committed signature whose save acknowledgement was lost replays without wallet lookup',async t=>{
 const f=await sessionFixture(t);interruptSave(f,(next,old)=>!old?.presentation?.bundle?.presentation&&next?.presentation?.bundle?.presentation,{after:true});
 await assert.rejects(f.run(),/interrupted save/);await f.run();assert.equal(f.controls.signs,1);
});
test('failed reservation acknowledgement holds without ever calling the signer',async t=>{
 const f=await sessionFixture(t);interruptSave(f,next=>next?.presentation?.signing?.state==='pending',{after:true});
 await assert.rejects(f.run(),/interrupted save/);await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,0);
});
// Runs the callback once, right after the pending reservation is committed and
// before the signer: the moment a refused check leaves a reservation no signer used.
function afterReservation(f,callback){
 const store=f.config.store;let done=false;
 f.config.store={...store,update:async(key,change)=>{
  const result=await store.update(key,change);
  if(!done&&result?.presentation?.signing?.state==='pending'){done=true;callback();}
  return result;
 }};
}
for(const refusal of ['purchase closed','authorization unreadable'])test(`${refusal} after the reservation and before the signer puts the bytes back to prepared`,async t=>{
 const f=await sessionFixture(t);let closed=false,unreadable=false;const read=f.config.store.read;
 f.job.open=()=>!closed;
 f.config.store={...f.config.store,read:async key=>{if(unreadable)throw new Error('TEST authorization read failed');return read(key);}};
 afterReservation(f,()=>{if(refusal==='purchase closed')closed=true;else unreadable=true;});
 await assert.rejects(f.run(),error=>refusal==='purchase closed'?error.code==='not-pending':/authorization read failed/.test(error.message));
 assert.equal(f.controls.signs,0);const held=(await f.row()).presentation.signing;
 assert.deepEqual(held,{state:'prepared',signedBytes:held.signedBytes});
 closed=false;unreadable=false;
 const bundle=await f.run();assert.equal(f.controls.signs,1);assert.equal(f.controls.presentationSigns,1);
 assert.equal((await f.row()).presentation.signing.state,'complete');assert.equal(f.issued.size,1);
 assert.equal(bundle.presentedBy,seller.claim);
});
test('a failed reservation write resumes the prepared exact bytes',async t=>{
 const f=await sessionFixture(t);interruptSave(f,next=>next?.presentation?.signing?.state==='pending');
 await assert.rejects(f.run(),/interrupted save/);const before=(await f.row()).presentation;
 f.config.listing.seller.identity.presentedAt++;
 const bundle=await f.run();assert.equal(message(bundle).toString('hex'),before.signing.signedBytes);assert.equal(f.controls.signs,1);assert.equal(f.issued.size,1);
});
test('concurrent providers reserve only one signer call',async t=>{
 const f=await sessionFixture(t),started=deferred(),gate=deferred();
 f.config.wallet.signBytes=async bytes=>{f.controls.signs++;started.resolve();await gate.promise;return seller.signBytes(bytes);};
 const first=f.run();await started.promise;await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
 gate.resolve();const bundle=await first;assert.deepEqual(await f.run(),bundle);
});
test('providers racing from the unsigned row call the signer once',async t=>{
 const f=await sessionFixture(t);const results=await Promise.allSettled([f.run(),f.run()]);
 assert.ok(results.some(result=>result.status==='fulfilled'));assert.equal(f.controls.signs,1);
 for(const result of results)if(result.status==='rejected')assert.ok(indeterminate(result.reason));
});
test('concurrent receipt lookups keep one identical fenced signature outcome',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const results=await Promise.all([f.run(),f.run()]);assert.deepEqual(results[0],results[1]);assert.equal(f.controls.signs,1);
});
test('a slow receipt cannot overwrite a new reservation',async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const started=deferred(),gate=deferred();f.config.wallet.reconcilePresentationSignature=async()=>{started.resolve();await gate.promise;return reply(outcome());};
 const recovery=f.run(),rejected=assert.rejects(recovery,error=>error.code==='binding-changed');await started.promise;
 await f.provider.state.update(JOB,row=>{row.presentation.signing.reservation='TEST newer reservation';return row;});
 const changed=await f.row();gate.resolve();await rejected;assert.deepEqual(await f.row(),changed);
});
test('two SQLite handles and a reopen retain the same unknown signer reservation',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'TEST-presentation-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const path=join(dir,'vet.sqlite');let one=openPartyVetStore({path,mode:'create'}),two=openPartyVetStore({path,mode:'open'});
 const f=await sessionFixture(t,one),started=deferred(),gate=deferred();
 f.config.wallet.signBytes=async()=>{f.controls.signs++;started.resolve();await gate.promise;throw new Error('TEST signer disconnected');};
 const first=f.run(),rejected=assert.rejects(first,/signer disconnected/);await started.promise;
 f.config.store=two;await assert.rejects(f.run(),indeterminate);gate.resolve();await rejected;one.close();two.close();
 one=openPartyVetStore({path,mode:'open'});t.after(()=>one.close());f.config.store=one;
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
for(const field of ['binding','reservation','bundle'])test(`a slow signature cannot overwrite a changed ${field}`,async t=>{
 const f=await sessionFixture(t),started=deferred(),gate=deferred();
 f.config.wallet.signBytes=async bytes=>{started.resolve();await gate.promise;return seller.signBytes(bytes);};
 const first=f.run(),rejected=assert.rejects(first,error=>error.code==='binding-changed');await started.promise;
 await f.provider.state.update(JOB,row=>{if(field==='binding')row.binding={TEST:'changed'};else if(field==='reservation')row.presentation.signing.reservation='TEST replacement';else row.presentation.bundle.presentedAt++;return row;});
 const changed=await f.row();gate.resolve();await rejected;assert.deepEqual(await f.row(),changed);
});
for(const status of ['absent','unknown','unattempted'])test(`a ${status} wallet lookup never authorizes another signature`,async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async()=>reply({status});
 await assert.rejects(f.run(),noReceipt);assert.equal(f.controls.signs,1);
});
for(const field of ['jobId','signer','reservation','signedBytes','signature'])test(`reconciliation rejects a mismatched ${field}`,async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async()=>reply({...outcome(),[field]:field==='signature'?seller.signBytes(Buffer.from('TEST other bytes')).toString('base64url'):'TEST mismatch'});
 await assert.rejects(f.run(),field==='signature'?indeterminate:noReceipt);assert.equal(f.controls.signs,1);
});
for(const kind of ['object','oversized','malformed'])test(`wallet lookup refuses ${kind} replies before signature use`,async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async()=>kind==='object'?outcome():Buffer.from(kind==='oversized'?' '.repeat(4097):'{');
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
test('wallet lookup accepts genuine receipt bytes from another realm',async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 // A worker or vm-based wallet adapter returns a Uint8Array whose prototype
 // belongs to a different realm, which a plain instanceof refuses.
 const foreignBytes=vm.runInNewContext('value=>new Uint8Array(value)',{});
 f.config.wallet.reconcilePresentationSignature=async()=>foreignBytes(Array.from(reply(outcome())));
 const bundle=await f.run();assert.equal(bundle.presentation.signatures[0].signature,outcome().signature);assert.equal(f.controls.signs,1);
});
test('wallet lookup keeps its connection error as the cause',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const cause=Object.assign(new Error('TEST connection refused'),{code:'ECONNREFUSED'});
 f.config.wallet.reconcilePresentationSignature=async()=>{throw cause;};
 await assert.rejects(f.run(),error=>indeterminate(error)&&error.cause===cause);
});
test('wallet lookup deadline aborts a stalled receipt read',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const entered=deferred();let limits;f.config.wallet.reconcilePresentationSignature=async(_request,options)=>{limits=options;entered.resolve();return new Promise(()=>{});};
 t.mock.timers.enable({apis:['setTimeout']});const rejected=assert.rejects(f.run(),error=>indeterminate(error)&&error.cause?.name==='TimeoutError');
 await entered.promise;t.mock.timers.tick(10001);await rejected;assert.equal(limits.signal.aborted,true);assert.equal(limits.maxBytes,4096);
});
for(const field of ['signedBytes','signature'])test(`retained ${field} is checked before replay`,async t=>{
 const f=await sessionFixture(t);await f.run();
 await f.provider.state.update(JOB,row=>{if(field==='signedBytes')row.presentation.signing.signedBytes='00';else row.presentation.bundle.presentation.signatures[0].signature=seller.signBytes(Buffer.from('TEST changed')).toString('base64url');return row;});
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
for(const state of ['complete','legacy'])test(`a ${state} saved outcome is cryptographically checked before replay`,async t=>{
 const f=await sessionFixture(t);await f.run();const invalid=seller.signBytes(Buffer.from('TEST other message')).toString('base64url');
 await f.provider.state.update(JOB,row=>{row.presentation.bundle.presentation.signatures[0].signature=invalid;
  if(state==='legacy')delete row.presentation.signing;else row.presentation.signing.signature=invalid;return row;
 });
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
test('legacy unsigned rows cannot authorize signing but valid signed rows still replay',async t=>{
 const f=await sessionFixture(t);const bundle=await f.run();
 await f.provider.state.update(JOB,row=>{delete row.presentation.signing;return row;});assert.deepEqual(await f.run(),bundle);
 await f.provider.state.update(JOB,row=>{delete row.presentation.bundle.presentation;return row;});
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
// An earlier version stored whatever string the wallet returned, so a signed row
// may carry hex. It stays valid, and must not read as a replaced presentation.
test('a legacy signed row with a hex signature still reaches evaluation unchanged',async t=>{
 const f=await sessionFixture(t);const bundle=await f.run();const hex=Buffer.from(bundle.presentation.signatures[0].signature,'base64url').toString('hex');
 await f.provider.state.update(JOB,row=>{delete row.presentation.signing;row.presentation.bundle.presentation.signatures[0].signature=hex;return row;});
 const kept=(await f.row()).presentation.bundle;
 assert.deepEqual(await f.run(),kept);
 await f.provider.produceSeller(f.job);
 assert.deepEqual((await f.row()).presentation.bundle,kept);assert.equal(f.controls.signs,1);
});
test('completed presentations from a changed binding cannot replay',async t=>{
 const f=await sessionFixture(t);await f.run();await f.provider.state.update(JOB,row=>({...row,binding:{TEST:'new binding'}}));
 await assert.rejects(f.run(),error=>error.code==='binding-changed');
});
test('invalid direct signer output leaves a pending outcome instead of a saved success',async t=>{
 const f=await sessionFixture(t);f.config.wallet.signBytes=()=>{f.controls.signs++;return seller.signBytes(Buffer.from('TEST wrong message'));};
 await assert.rejects(f.run(),indeterminate);assert.equal((await f.row()).presentation.signing.state,'pending');
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
test('hex signer output is normalized before the fenced result is saved',async t=>{
 const f=await sessionFixture(t);f.config.wallet.signBytes=bytes=>{f.controls.signs++;return seller.signBytes(bytes).toString('hex');};
 const bundle=await f.run();assert.equal(bundle.presentation.signatures[0].signature.length,86);assert.deepEqual(await f.run(),bundle);assert.equal(f.controls.signs,1);
});
test('a receipt with unexpected list fields is refused',async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async()=>reply({...outcome(),extra:[{}]});
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
for(const [name,repeated] of [['a signed receipt that repeats its status',outcome=>`{"status":"signed",${JSON.stringify(outcome).slice(1)}`],
 ['an unsigned receipt that repeats its status',outcome=>{const identity={...outcome};delete identity.signature;return `{"status":"signed",${JSON.stringify({...identity,status:'unsigned'}).slice(1)}`;}]])test(`${name} stays indeterminate and never signs again`,async t=>{
 const f=await sessionFixture(t),outcome=retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async()=>Buffer.from(repeated(outcome()));
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
 assert.equal((await f.row()).presentation.signing.state,'pending');
});
test('a malformed retained signature entry fails with a clear indeterminate error',async t=>{
 const f=await sessionFixture(t);await f.run();await f.provider.state.update(JOB,row=>{row.presentation.bundle.presentation.signatures=[null];return row;});
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
test('cancellation during reservation signs nothing and restores prepared',async t=>{
 const f=await sessionFixture(t),store=f.config.store;let open=true,cancelled=false;f.job.open=()=>open;
 f.config.store={...store,update:async(key,change)=>{const row=await store.update(key,change);if(!cancelled&&row?.presentation?.signing?.state==='pending'){cancelled=true;open=false;}return row;}};
 await assert.rejects(f.run(),error=>error.code==='not-pending');assert.equal(f.controls.signs,0);
 assert.equal((await f.row()).presentation.signing.state,'prepared');
 open=true;await f.run();assert.equal(f.controls.signs,1);
});
test('a purchase cancelled before the reservation never writes a pending reservation',async t=>{
 const f=await sessionFixture(t),store=f.config.store;let open=true,reserved=false;f.job.open=()=>open;
 f.config.store={...store,update:async(key,change)=>{
  const row=await store.update(key,change);
  if(row?.presentation?.signing?.state==='pending')reserved=true;
  if(row?.writeStarted&&row.presentation?.signing?.state==='prepared')open=false;
  return row;
 }};
 await assert.rejects(f.run(),error=>error.code==='not-pending');
 assert.equal(reserved,false);assert.equal((await f.row()).presentation.signing.state,'prepared');assert.equal(f.controls.signs,0);
});
test('expired unknown signatures keep their reservation without requesting another challenge',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.now=()=>NOW+60001;delete f.config.wallet.reconcilePresentationSignature;
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);assert.equal(f.issued.size,1);
});
test('a challenge expiring during the pending reservation is never signed; its reservation is restored and replaced',async t=>{
 const f=await sessionFixture(t),store=f.config.store;let at=NOW;
 f.config.now=()=>at;
 f.config.store={...store,update:async(key,change)=>{
  const row=await store.update(key,change);
  if(row?.presentation?.signing?.state==='pending')at=NOW+60001;
  return row;
 }};
 await assert.rejects(f.run(),error=>error.code==='seller_challenge_expired');
 const kept=(await f.row()).presentation;
 assert.equal(kept.signing.state,'prepared');assert.equal(kept.signing.reservation,undefined);assert.equal(f.controls.signs,0);
 await f.run();
 assert.equal(f.issued.size,2);assert.equal(f.controls.signs,1);
 assert.notEqual((await f.row()).presentation.challenge.sessionNonce,kept.challenge.sessionNonce);
});

const refusal=()=>Object.assign(new Error('TEST operator refused the signature'),{code:'user_rejected'});
const signAfterRefusal=(f,refuse)=>{
 let refused=false;
 f.config.wallet.signBytes=bytes=>{f.controls.signs++;if(!refused){refused=true;refuse();}return seller.signBytes(bytes);};
};
test('a user_rejected refusal restores prepared and the retry signs once',async t=>{
 const f=await sessionFixture(t);signAfterRefusal(f,()=>{throw refusal();});
 await assert.rejects(f.run(),error=>error.code==='user_rejected');
 const kept=(await f.row()).presentation;assert.equal(kept.signing.state,'prepared');assert.equal(kept.signing.reservation,undefined);
 const bundle=await f.run();
 assert.equal(f.controls.signs,2);assert.equal(bundle.presentation.signatures.length,1);assert.equal(f.issued.size,1);
 assert.equal((await f.row()).presentation.signing.state,'complete');
});
for(const [name,error] of [['no code',()=>new Error('TEST signer disconnected')],['an internal_error code',()=>Object.assign(new Error('TEST wallet failed'),{code:'internal_error'})]])test(`a refusal with ${name} stays pending and never signs again`,async t=>{
 const f=await sessionFixture(t);signAfterRefusal(f,()=>{throw error();});
 await assert.rejects(f.run(),/TEST/);const kept=(await f.row()).presentation;assert.equal(kept.signing.state,'pending');
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);assert.deepEqual((await f.row()).presentation,kept);
});
test('a refusal after the challenge expired gets a fresh challenge in place of the unsigned one',async t=>{
 const f=await sessionFixture(t);signAfterRefusal(f,()=>{f.config.now=()=>NOW+60001;throw refusal();});
 await assert.rejects(f.run(),error=>error.code==='user_rejected');const first=(await f.row()).presentation.challenge.sessionNonce;
 const bundle=await f.run();
 assert.equal(f.issued.size,2);assert.equal(f.controls.signs,2);assert.equal(bundle.presentation.signatures.length,1);
 assert.notEqual((await f.row()).presentation.challenge.sessionNonce,first);
});
test('a refusal never overwrites a reservation that changed meanwhile',async t=>{
 const f=await sessionFixture(t);
 f.config.wallet.signBytes=async()=>{f.controls.signs++;await f.provider.state.update(JOB,row=>{row.presentation.signing.reservation='TEST newer reservation';return row;});throw refusal();};
 await assert.rejects(f.run(),error=>error.code==='indeterminate');
 const kept=(await f.row()).presentation.signing;assert.equal(kept.state,'pending');assert.equal(kept.reservation,'TEST newer reservation');
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);
});
test('an authoritative unsigned receipt restores prepared and the retry signs once',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const held=(await f.row()).presentation.signing;
 f.config.wallet.signBytes=bytes=>{f.controls.signs++;return seller.signBytes(bytes);};
 f.config.wallet.reconcilePresentationSignature=async request=>reply({status:'unsigned',...request});
 const bundle=await f.run();
 const done=(await f.row()).presentation.signing;
 assert.equal(f.controls.signs,2);assert.equal(done.state,'complete');assert.notEqual(done.reservation,held.reservation);
 assert.equal(bundle.presentation.signatures.length,1);assert.equal(f.issued.size,1);
});
test('an authoritative unsigned receipt for an expired challenge gets a fresh challenge',async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 const first=(await f.row()).presentation.challenge.sessionNonce;
 f.config.wallet.signBytes=bytes=>{f.controls.signs++;return seller.signBytes(bytes);};
 f.config.wallet.reconcilePresentationSignature=async request=>reply({status:'unsigned',...request});
 f.config.now=()=>NOW+60001;
 await f.run();
 assert.equal(f.issued.size,2);assert.equal(f.controls.signs,2);
 assert.notEqual((await f.row()).presentation.challenge.sessionNonce,first);
});
for(const [name,answer] of [['without its identity',()=>({status:'unsigned'})],['for another reservation',request=>({status:'unsigned',...request,reservation:'TEST other reservation'})]])test(`an unsigned receipt ${name} stays indeterminate`,async t=>{
 const f=await sessionFixture(t);retainSignerOutcome(f,{reject:true});await assert.rejects(f.run(),/reply lost/);
 f.config.wallet.reconcilePresentationSignature=async request=>reply(answer(request));
 await assert.rejects(f.run(),indeterminate);assert.equal(f.controls.signs,1);assert.equal((await f.row()).presentation.signing.state,'pending');
});
// The purchase check that runs right before the signer is the one inside authorizeEffect (its durable read is
// awaited first). Here the purchase closes in the next microtask, so only a check made after that await sees it.
const CHECKS_BEFORE_SIGNER=6;
test('a purchase that closes after the last awaited check signs no presentation and restores the reservation',async t=>{
 const f=await sessionFixture(t);let checks=0,closed=false;
 f.job.open=()=>{const open=!closed;if(++checks===CHECKS_BEFORE_SIGNER)queueMicrotask(()=>{closed=true;});return open;};
 await assert.rejects(f.run(),error=>error.code==='not-pending');
 assert.equal(f.controls.signs,0);assert.equal(checks,CHECKS_BEFORE_SIGNER+1,'a check after the closing ran right before the signer');
 const kept=(await f.row()).presentation.signing;assert.equal(kept.state,'prepared');assert.equal(kept.reservation,undefined);
 f.job.open=()=>true;
 await f.run();assert.equal(f.controls.signs,1);
});
